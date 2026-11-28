using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Channels;
using System.Threading.Tasks;
using CliWrap;
using CliWrap.Builders;
using CliWrap.EventStream;
using FlyleafLib.MediaPlayer.AsrOmissions;
using FlyleafLib.MediaFramework.MediaDecoder;
using FlyleafLib.MediaFramework.MediaDemuxer;
using FlyleafLib.MediaFramework.MediaStream;
using FlyleafLib.Vad;
using Whisper.net;
using Whisper.net.LibraryLoader;
using Whisper.net.Logger;
using static FlyleafLib.Logger;

namespace FlyleafLib.MediaPlayer;

#nullable enable

// TODO: L: Pause and resume ASR

/// <summary>
/// Running ASR from a media file
/// </summary>
/// <remarks>
/// Read in a separate thread from the video playback.
/// Note that multiple threads cannot seek to multiple locations for a single AVFormatContext,
/// so it is necessary to open it with another avformat_open_input for the same video.
/// </remarks>
public class SubtitlesASR
{
    public sealed record OmissionPlaybackSource(long MediaGeneration, AudioStream Audio, long AudioDelay);

    public readonly record struct OmissionPlaybackReport(AsrOmissionReport Report, OmissionPlaybackSource? Source);

    private readonly SubtitlesManager _subtitlesManager;
    private readonly Config _config;
    private readonly Lock _locker = new();
    private readonly Lock _lockerSubs = new();
    private CancellationTokenSource? _cts = null;
    private long _slotRevision;
    private bool _detectAsrOmissions;
    private readonly OmissionPlaybackReport[] _omissionReports =
        [new(AsrOmissionReport.Initial(false, false), null), new(AsrOmissionReport.Initial(false, false), null)];
    // Guarded by _lockerSubs (HC-37). Private so no consumer can enumerate it without the lock; external readers
    // (e.g. the audio screamer) use SnapshotSubIndexes().
    private readonly HashSet<int> SubIndexSet = new();
    // Slots preserving completed cues from a different omission mode are still ASR tracks for source reset.
    private readonly HashSet<int> _retainedSlots = new();

    /// <summary>A thread-safe snapshot of the currently-active ASR sub-indexes, taken under <c>_lockerSubs</c>.</summary>
    public int[] SnapshotSubIndexes()
    {
        lock (_lockerSubs)
        {
            return SubIndexSet.Concat(_retainedSlots).ToArray();
        }
    }

    private readonly LogHandler Log;

    public SubtitlesASR(SubtitlesManager subtitlesManager, Config config)
    {
        _subtitlesManager = subtitlesManager;
        _config = config;

        Log = new LogHandler(("[#1]").PadRight(8, ' ') + " [SubtitlesASR  ] ");
    }

    // F-04: pause gate for the interactive ASR run. The consumer awaits this at a chunk boundary; pausing keeps
    // already-produced subtitles (unlike TryCancel, which clears them) and back-pressures the producer.
    private readonly PauseTokenSource _pauseSource = new();

    /// <summary>True while the interactive ASR run is paused at a chunk boundary (accumulated subtitles kept).</summary>
    public bool IsPaused => _pauseSource.IsPaused;

    /// <summary>Whether this slot can attach to another slot's cues without starting an ASR engine.</summary>
    public bool CanAttach(int slot)
    {
        lock (_lockerSubs)
            return SubIndexSet.Count > 0 && !SubIndexSet.Contains(slot);
    }

    /// <summary>Sharing an existing run requires the same request-scoped omission mode.</summary>
    public bool CanAttach(int slot, bool detectAsrOmissions)
    {
        lock (_lockerSubs)
            return _detectAsrOmissions == detectAsrOmissions && SubIndexSet.Count > 0 && !SubIndexSet.Contains(slot);
    }

    /// <summary>Returns the current detached review report for a subtitle slot.</summary>
    public AsrOmissionReport GetOmissionReport(int slot) => GetOmissionPlaybackReport(slot).Report;

    /// <summary>Returns the review report and its originating audio together, including for a shared ASR run.</summary>
    public OmissionPlaybackReport GetOmissionPlaybackReport(int slot)
    {
        lock (_lockerSubs)
            return _omissionReports[slot];
    }

    /// <summary>Retires a run before admission for its restart while preserving its existing cues.</summary>
    public void CancelForRestart()
    {
        try { _cts?.Cancel(); }
        catch (ObjectDisposedException) { /* The previous ASR run has already retired its token. */ }
    }

    /// <summary>
    /// Pause the interactive ASR run at the next chunk boundary, keeping already-produced subtitles. No-op when
    /// ASR is not running. A chunk is transcribed atomically, so the chunk in flight (incl. the external
    /// faster-whisper process) finishes first; the producer then back-pressures on the bounded channel.
    /// </summary>
    public void Pause()
    {
        CancellationTokenSource? cts = _cts;
        if (cts == null || cts.IsCancellationRequested)
            return; // not running

        _pauseSource.Pause();
        _config.Subtitles.player.IsASRPaused = true;
    }

    /// <summary>Resume the interactive ASR run after <see cref="Pause"/>. Idempotent / safe when not paused.</summary>
    public void Resume()
    {
        _pauseSource.Resume();
        _config.Subtitles.player.IsASRPaused = false;
    }

    /// <summary>
    /// Check that ASR is executable
    /// </summary>
    /// <param name="err">error information</param>
    /// <param name="actionHint">recoverable-action hint (see KnownErrorActionKeys); empty when none</param>
    /// <returns></returns>
    public bool CanExecute(out string err, out string actionHint, Config? runConfig = null)
    {
        Config config = runConfig ?? _config;
        actionHint = "";

        if (config.Subtitles.ASREngine == SubASREngineType.WhisperCpp)
        {
            // whisper.cpp loads its native runtime in-process; without the VC++ redistributable that load
            // aborts the whole app (README). Preflight the CRT here so the user gets an actionable message
            // instead of a crash. faster-whisper is a self-contained external exe, so it is not checked.
#if WINDOWS
            if (!VcRedistChecker.IsRuntimePresent(out _))
            {
                err = VcRedistChecker.BuildMissingMessage("Speech-to-text (whisper.cpp)");
                actionHint = KnownErrorActionKeys.InstallVcRedist;
                return false;
            }
#endif

            if (config.Subtitles.WhisperCppConfig.Model == null)
            {
                err = "whisper.cpp model is not set. Please download it from the settings.";
                actionHint = KnownErrorActionKeys.DownloadWhisperModel;
                return false;
            }

            if (!File.Exists(config.Subtitles.WhisperCppConfig.GetModelFilePath()))
            {
#if WINDOWS
                err = $"whisper.cpp model file '{config.Subtitles.WhisperCppConfig.Model.ModelFileName}' does not exist in the folder. Please download it from the settings.";
#else
                err = $"whisper.cpp model file does not exist: '{config.Subtitles.WhisperCppConfig.GetModelFilePath()}'. Place the selected ggml model at this path.";
#endif
                actionHint = KnownErrorActionKeys.DownloadWhisperModel;
                return false;
            }
        }
        else if (config.Subtitles.ASREngine == SubASREngineType.FasterWhisper)
        {
#if WINDOWS
            if (config.Subtitles.FasterWhisperConfig.UseManualEngine)
            {
                if (!File.Exists(config.Subtitles.FasterWhisperConfig.ManualEnginePath))
                {
                    err = "faster-whisper engine does not exist in the manual path.";
                    return false;
                }
            }
            else
            {
                if (!File.Exists(FasterWhisperConfig.DefaultEnginePath))
                {
                    err = "faster-whisper engine is not downloaded. Please download it from the settings.";
                    return false;
                }
            }
#else
            if (!config.Subtitles.FasterWhisperConfig.ValidateEngine(out err))
                return false;
#endif

            if (config.Subtitles.FasterWhisperConfig.UseManualModel)
            {
                if (!Directory.Exists(config.Subtitles.FasterWhisperConfig.ManualModelDir))
                {
                    err = "faster-whisper manual model directory does not exist.";
                    return false;
                }
            }
        }

        err = "";

        return true;
    }

    /// <summary>
    /// Open media file and read all subtitle data from audio
    /// </summary>
    /// <param name="subIndex">0: Primary, 1: Secondary</param>
    /// <param name="url">media file path</param>
    /// <param name="streamIndex">Audio streamIndex</param>
    /// <param name="type">Demuxer type</param>
    /// <param name="curTime">Current playback timestamp, from which whisper is run</param>
    /// <returns>true: process completed, false: run in progress</returns>
    public bool Execute(int subIndex, string url, int streamIndex, MediaType type, TimeSpan curTime, Action? startupAcknowledged = null,
        Config? runConfig = null, bool attachOnly = false, bool confirmProcessExit = false,
        CancellationToken startCancellation = default, Func<bool>? isCurrentInput = null,
        bool detectAsrOmissions = false, OmissionPlaybackSource? omissionSource = null)
    {
        startCancellation.ThrowIfCancellationRequested();
        long revision;
        // When Dual ASR: Copy the other ASR result and return early. HC-37: read SubIndexSet under _lockerSubs
        // (every mutation uses it) instead of racing the raw HashSet.
        lock (_lockerSubs)
        {
            CheckInput();
            revision = _slotRevision;
            if (CanAttach(subIndex, detectAsrOmissions))
            {
                SubIndexSet.Add(subIndex);
                _retainedSlots.Remove(subIndex);
                int otherIndex = (subIndex + 1) % 2;
                _omissionReports[subIndex] = _omissionReports[otherIndex];

                // HC-37: snapshot the other track's cues under its own _subsLocker (SnapshotSubs) rather than
                // enumerating its live Subs while that track's ASR may still be appending.
                List<SubtitleData> otherSubs = _subtitlesManager[otherIndex].SnapshotSubs();
                if (otherSubs.Count > 0)
                {
                    bool enableTranslated = _config.Subtitles[subIndex].EnabledTranslated;

                    // Copy other ASR result
                    _subtitlesManager[subIndex]
                        .Load(otherSubs.Select(s =>
                        {
                            SubtitleData clone = s.Clone();
#if !WINDOWS
                            // Speaker labels were explicitly analyzed for the other subtitle slot.
                            clone.SpeakerId = null;
#endif

                            if (!enableTranslated)
                            {
                                clone.TranslatedText = null;
                                clone.EnabledTranslated = true;
                            }

                            return clone;
                        }));

                    if (!_subtitlesManager[otherIndex].IsLoading)
                    {
                        // Copy the language source if one of them is already done.
                        _subtitlesManager[subIndex].LanguageSource = _subtitlesManager[otherIndex].LanguageSource;
                    }
                }

                startupAcknowledged?.Invoke();
                return false;
            }
            if (attachOnly)
                throw new OperationCanceledException("The ASR run for the other subtitle slot is no longer available.");
        }

        // If it has already been executed, cancel it to start over from the current playback position.
        bool alreadyRunning;
        bool replacingDifferentMode;
        lock (_lockerSubs)
        {
            alreadyRunning = SubIndexSet.Contains(subIndex);
            replacingDifferentMode = SubIndexSet.Count > 0 && _detectAsrOmissions != detectAsrOmissions;
        }
        if (alreadyRunning)
        {
            Dictionary<int, List<SubtitleData>> prevSubs = new();
            HashSet<int> prevSubIndexSet;
            lock (_lockerSubs)
            {
                // HC-37: snapshot the active set and back up each track's cues under the lock. The raw
                // `[.. SubIndexSet]` copy raced concurrent mutation, and `.Subs.ToList()` read each SubManager's
                // Subs off its own _subsLocker; SnapshotSubs takes that lock (HC-18 contract).
                prevSubIndexSet = [.. SubIndexSet];
                foreach (int i in SubIndexSet)
                {
                    prevSubs[i] = _subtitlesManager[i].SnapshotSubs();
                }
            }
            // Cancel preceding execution and wait
            CancelForRestart();
            lock (_locker) { /* Wait for the run whose cues are being preserved. */ }

            // restore previous result
            lock (_lockerSubs)
            {
                CheckInput();
                if (revision != _slotRevision || !SubIndexSet.Contains(subIndex))
                    throw new OperationCanceledException("The subtitle source changed before ASR could restart.");
                foreach (int i in prevSubIndexSet)
                {
                    // A concurrent dual-ASR detach keeps the remaining worker alive.
                    // Restore its cues without reattaching a slot the user has since disabled.
                    if (!SubIndexSet.Contains(i) || (replacingDifferentMode && i != subIndex)) continue;
                    _subtitlesManager[i].Load(prevSubs[i]);
                    // Re-enable spinner
                    _subtitlesManager[i].StartLoading();
                }
            }
        }
        else if (replacingDifferentMode)
            CancelForRestart(); // Keep the other slot's existing cues and review report until it is reset.

        lock (_locker)
        {
            startCancellation.ThrowIfCancellationRequested();
            // HC-37: SubIndexSet is guarded by _lockerSubs everywhere else; add under it here too (was _locker),
            // keeping the established _locker -> _lockerSubs nesting order.
            lock (_lockerSubs)
            {
                CheckInput();
                if (revision != _slotRevision || (alreadyRunning && !SubIndexSet.Contains(subIndex)))
                    throw new OperationCanceledException("The subtitle source changed before ASR could start.");
                if (_detectAsrOmissions != detectAsrOmissions)
                {
                    // Keep the other track visible, but stop appending to it from an incompatible run.
                    _retainedSlots.UnionWith(SubIndexSet);
                    SubIndexSet.Clear();
                }
                SubIndexSet.Add(subIndex);
                _retainedSlots.Remove(subIndex);
                _detectAsrOmissions = detectAsrOmissions;
                OmissionPlaybackReport initial = new(AsrOmissionReport.Initial(detectAsrOmissions,
                    (runConfig ?? _config).Subtitles.ASREngine == SubASREngineType.FasterWhisper), omissionSource);
                foreach (int slot in SubIndexSet) _omissionReports[slot] = initial;
                _cts?.Dispose();
                _cts = new CancellationTokenSource();
            }

            // UI status flag (e.g. the ASR chip): true only while actively transcribing. Reset in the
            // finally below so it always clears on completion, cancellation, or error.
            _config.Subtitles.player.IsASRRunning = true;
            try
            {
            CancellationToken token = _cts!.Token;
            using CancellationTokenRegistration startupCancellation = startCancellation.Register(_cts.Cancel);
            // A fresh run must never start paused (e.g. left paused before a seek-triggered restart).
            _pauseSource.Resume();
            _config.Subtitles.player.IsASRPaused = false;
            startupAcknowledged?.Invoke();
            // F-19 slice 2: enable VAD cue-boundary snapping only on the interactive ASR path (batch re-segments
            // post-hoc without per-chunk audio, so it does not run VAD). Gated by the config toggle; fail-soft.
            Config effectiveConfig = runConfig ?? _config;
            using AudioReader reader = new(effectiveConfig, subIndex, enableVadSnapping: effectiveConfig.Subtitles.VadCueSnapping,
                confirmProcessExit: confirmProcessExit, detectAsrOmissions: detectAsrOmissions);
            reader.Open(url, streamIndex, type, token);

            if (token.IsCancellationRequested)
            {
                return true;
            }

            reader.ReadAll(curTime, data =>
            {
                lock (_lockerSubs)
                {
                    if (token.IsCancellationRequested || revision != _slotRevision) return;
                    // F-18: normalize an ALL-CAPS ASR artifact (a faster-whisper(-XXL) quirk) to sentence-case
                    // before re-segmentation. Gated; a non-all-caps cue is returned unchanged.
                    string? asrText = data.Text;
                    if (_config.Subtitles.FixAllCaps && !string.IsNullOrEmpty(asrText))
                        asrText = SubtitleCaseFixer.FixAllCaps(asrText);

                    // Re-segment an over-long ASR cue into short, capped-line cues (proportional timings) so
                    // a single subtitle does not fill the frame. Gated by the config toggle; cues that already
                    // fit pass through unchanged.
                    List<(string Text, TimeSpan Start, TimeSpan End)> cues = _config.Subtitles.ResegmentSubtitles
                        ? SubtitleSegmenter.Resegment(asrText, data.StartTime, data.EndTime, _config.Subtitles.SubtitleSegmentOptions, data.Words, data.Speech)
                        : [(asrText, data.StartTime, data.EndTime)];

                    foreach (int i in SubIndexSet)
                    {
                        bool isInit = false;
                        if (_subtitlesManager[i].LanguageSource == null)
                        {
                            isInit = true;

                            // Delete subtitles after the first subtitle to be added (leave the previous one)
                            _subtitlesManager[i].DeleteAfter(data.StartTime);

                            // Set language
                            // Can currently only be set for the whole, not per subtitle
                            _subtitlesManager[i].LanguageSource = Language.Get(data.Language);
                        }

                        foreach ((string text, TimeSpan startTime, TimeSpan endTime) in cues)
                        {
                            SubtitleData sub = new()
                            {
                                Text = text,
                                StartTime = startTime,
                                EndTime = endTime,
                                // Per-cue source language (T-10). With per-segment detection off this mirrors the
                                // pinned transcript language; on, it is the segment's own auto-detected language.
                                Language = Language.Get(data.Language),
#if DEBUG
                                ChunkNo = data.ChunkNo,
                                StartTimeChunk = data.StartTimeChunk,
                                EndTimeChunk = data.EndTimeChunk,
#endif
                            };

                            _subtitlesManager[i].Add(sub);
                        }

                        if (isInit)
                        {
                            _subtitlesManager[i].SetCurrentTime(new TimeSpan(_config.Subtitles.player.CurTime));
                        }
                    }
                }
            }, token, _pauseSource.Token);

            if (!token.IsCancellationRequested)
            {
                lock (_lockerSubs)
                {
                    if (revision == _slotRevision && !token.IsCancellationRequested)
                        foreach (int slot in SubIndexSet) _omissionReports[slot] = _omissionReports[slot] with { Report = reader.OmissionReport };
                }
                Utils.PlayCompletionSound();
                // Also surface a non-blocking visual confirmation (the UI subscribes to ASRCompleted).
                _config.Subtitles.player.RaiseASRCompleted();
            }

            // HC-37: hold _lockerSubs across the whole enumeration instead of an unlocked foreach with a
            // per-iteration lock inside (which raced concurrent SubIndexSet mutation -> InvalidOperationException).
            lock (_lockerSubs)
            {
                foreach (int i in SubIndexSet)
                {
                    // Stop spinner (required when dual ASR)
                    _subtitlesManager[i].StartLoading().Dispose();
                }
            }
            }
            finally
            {
                _config.Subtitles.player.IsASRRunning = false;
                // Always clear the paused state on completion/cancellation/error so the next run starts clean.
                _pauseSource.Resume();
                _config.Subtitles.player.IsASRPaused = false;
            }
        }

        return true;

        void CheckInput()
        {
            if (isCurrentInput?.Invoke() == false)
                throw new OperationCanceledException("The audio source changed before ASR could start.");
        }
    }

    public void TryCancel(bool isWait) => CancelSlots(isWait, preserveRetainedSlots: false);

    private void CancelSlots(bool isWait, bool preserveRetainedSlots)
    {
        CancellationTokenSource? cts;
        lock (_lockerSubs)
        {
            cts = _cts;
            _slotRevision++;
            OmissionPlaybackReport reset = new(AsrOmissionReport.Initial(false, false), null);
            foreach (int slot in SubIndexSet)
            {
                _omissionReports[slot] = reset;
                _subtitlesManager[slot].Clear();
            }
            // A coordinated restart may already have requested cancellation. Reset still retires the slots so
            // an ASR command for replacement media cannot attach to the canceled run.
            SubIndexSet.Clear();
            if (!preserveRetainedSlots)
            {
                foreach (int slot in _retainedSlots) _subtitlesManager[slot].Clear();
                _retainedSlots.Clear();
                Array.Fill(_omissionReports, reset);
            }
        }

        try { cts?.Cancel(); }
        catch (ObjectDisposedException) { /* Another reset already retired this exact run. */ }
        if (!isWait || cts == null) return;

        lock (_locker)
        {
            if (!ReferenceEquals(_cts, cts)) return;
            // Dispose after the worker exits. A newer owner must keep its own cancellation source.
            cts.Dispose();
            _cts = null;
        }
    }

    public void Reset(int subIndex)
    {
        // HC-37: read and mutate SubIndexSet under _lockerSubs (the Contains/Count checks were unlocked).
        lock (_lockerSubs)
        {
            _omissionReports[subIndex] = new(AsrOmissionReport.Initial(false, false), null);
            if (!SubIndexSet.Contains(subIndex))
            {
                if (_retainedSlots.Remove(subIndex)) _subtitlesManager[subIndex].Clear();
                return;
            }

            if (SubIndexSet.Count == 2)
            {
                // When Dual ASR: only the state is cleared without stopping ASR execution.
                SubIndexSet.Remove(subIndex);
                _subtitlesManager[subIndex].Clear();
                return;
            }
        }

        // cancel asynchronously as it takes time to cancel.
        CancelSlots(isWait: false, preserveRetainedSlots: true);
    }
}

public class AudioReader : IDisposable
{
    const int SampleRate = 16_000;
    const int WavHeaderSize = 44;
    static readonly TimeSpan AlignmentClockTolerance = TimeSpan.FromMilliseconds(100);
    private readonly Config _config;
    private readonly int _subIndex;
    private readonly Func<bool>? _preferCpu;
    private readonly bool _confirmProcessExit;
    private readonly bool _detectAsrOmissions;
    private readonly bool _targetedAsrOmissions;
    internal AsrOmissionReport OmissionReport { get; private set; }
    internal bool StrictAlignment { get; init; }
    internal SrtAlignmentAudioWindow? AlignmentWindow { get; init; }
    internal Func<ReadOnlyMemory<short>, CancellationToken, Task<short[]?>>? SeparatePhantomEvidence { get; init; }
    internal Action<string>? ObserveSuppressedLanguage { get; init; }

    // F-19 slice 2: when true, run Silero VAD over each chunk's PCM and attach the speech segments so
    // re-segmentation can snap cue boundaries onto pauses. Only the interactive ASR path enables it (batch leaves
    // it false). Fail-soft — a missing model / ONNX load failure just skips snapping.
    private readonly bool _enableVadSnapping;

    private OfflineDemuxer.IsolatedDemuxer? _demuxer;
    private AudioDecoder? _decoder;
    private AudioStream? _stream;

    private unsafe AVPacket* _packet = null;
    private unsafe AVFrame* _frame = null;

    // Shared swr → S16 mono resampler (HC-44 slice 1). Owns the SwrContext + reusable output buffer; the same
    // helper backs WaveformReader. The F-02 denoise / T-09 silence / WAV write stay here in ResampleTo.
    private readonly S16MonoResampler _resampler = new();

    private bool _isFile;

    private readonly LogHandler Log;

    /// <param name="preferCpu">Optional per-chunk device policy for the faster-whisper engine (batch only):
    /// when it returns true a chunk is transcribed on CPU instead of the configured GPU device. Null keeps
    /// the configured device (the interactive ASR path passes nothing, so its behaviour is unchanged).</param>
    public AudioReader(Config config, int subIndex, Func<bool>? preferCpu = null, bool enableVadSnapping = false,
        bool confirmProcessExit = false, bool detectAsrOmissions = false, bool targetedAsrOmissions = false)
    {
        _config = config;
        _subIndex = subIndex;
        _preferCpu = preferCpu;
        _enableVadSnapping = enableVadSnapping;
        _confirmProcessExit = confirmProcessExit;
        _detectAsrOmissions = detectAsrOmissions;
        _targetedAsrOmissions = detectAsrOmissions && targetedAsrOmissions;
        OmissionReport = AsrOmissionReport.Initial(detectAsrOmissions,
            config.Subtitles.ASREngine == SubASREngineType.FasterWhisper);
        Log = new LogHandler(("[#1]").PadRight(8, ' ') + " [AudioReader   ] ");
    }

    public void Open(string url, int streamIndex, MediaType type, CancellationToken token)
    {
        _demuxer = OfflineDemuxer.OpenIsolated(_config, type, _subIndex + 1, "DemuxerA:", url, token, out string? error);

        if (error != null)
        {
            if (token.IsCancellationRequested)
                return;

            throw new InvalidOperationException($"demuxer open error: {error}");
        }

        Demuxer demuxer = _demuxer.Demuxer;
        if (StrictAlignment && (demuxer.IsLive || demuxer.Duration <= 0 || demuxer.VideoStreams.Count == 0 ||
            !demuxer.AVStreamToStream.TryGetValue(streamIndex, out var stream) || stream is not AudioStream))
            throw new InvalidOperationException("The selected audio stream is no longer available in the local video.");
        _stream = (AudioStream)demuxer.AVStreamToStream[streamIndex];

        _decoder = new AudioDecoder(_config, _subIndex + 1);
        _decoder.Log.Prefix = _decoder.Log.Prefix.Replace("Decoder: ", "DecoderA:");

        if (!_decoder.Open(_stream))
        {
            if (token.IsCancellationRequested)
                return;

            throw new InvalidOperationException($"decoder open error");
        }

        _isFile = File.Exists(url);
    }

    private record struct AudioChunk(MemoryStream Stream, int ChunkNumber, TimeSpan Start, TimeSpan End,
        int DecodePass = 0, bool TrustedClock = false, bool FileEnd = false, TimeSpan InputFrameEnd = default,
        bool DecodeError = false, IReadOnlyList<int>? Discontinuities = null)
    {
        internal int Samples => PcmSampleCount(Stream);
    }

    internal static int PcmSampleCount(MemoryStream wave) =>
        wave.Length is > WavHeaderSize and <= int.MaxValue && (wave.Length - WavHeaderSize) % sizeof(short) == 0
            ? (int)((wave.Length - WavHeaderSize) / sizeof(short))
            : 0;

    internal static bool HasTrustedOmissionClock(bool trustedClock, bool decodeError, IReadOnlyList<int>? discontinuities) =>
        trustedClock && !decodeError && discontinuities is not { Count: > 0 };

    private static ReadOnlySpan<short> Pcm(AudioChunk chunk) =>
        MemoryMarshal.Cast<byte, short>(chunk.Stream.GetBuffer().AsSpan(WavHeaderSize, chunk.Samples * sizeof(short)));

    internal static bool CanBorrowPhantomContext(TimeSpan left, int samples, TimeSpan leftFrameEnd, TimeSpan right)
    {
        const long ticksPerSample = TimeSpan.TicksPerSecond / SampleRate;
        if (left < TimeSpan.Zero || right <= left || leftFrameEnd <= left || samples <= 0)
            return false;
        return Math.Abs((right - left).Ticks - samples * ticksPerSample) <= ticksPerSample &&
            Math.Abs((right - leftFrameEnd).Ticks) <= ticksPerSample;
    }

    internal static bool HasContinuousPhantomWindow(AsrPhantomCandidate candidate, IReadOnlyList<int>? cuts)
    {
        if (cuts is null)
            return true;
        // Include the usual acoustic padding and a second margin for buffered resampling/denoise output.
        const int margin = 2 * AsrPhantomFilter.PaddingSamples;
        return cuts.All(cut => cut < (long)candidate.StartSample - margin || cut > (long)candidate.EndSample + margin);
    }

    private static TimeSpan PcmDuration(MemoryStream wave) =>
        TimeSpan.FromSeconds((wave.Length - WavHeaderSize) / (double)(SampleRate * sizeof(short)));

    internal static bool TryTrimAlignmentWave(MemoryStream wave, TimeSpan sourceStart, SrtAlignmentAudioWindow window,
        out TimeSpan start)
    {
        const int ticksPerSample = (int)TimeSpan.TicksPerSecond / SampleRate;
        long maxTicks = (wave.Length - WavHeaderSize) / sizeof(short) * ticksPerSample;
        long startTicks = Math.Clamp((window.Start - sourceStart).Ticks, 0, maxTicks);
        long endTicks = Math.Clamp((window.End - sourceStart).Ticks, 0, maxTicks);
        // The WAV starts with the first complete sample in the requested interval.
        int firstSample = (int)((startTicks + ticksPerSample - 1) / ticksPerSample);
        int sampleCount = (int)(endTicks / ticksPerSample) - firstSample;
        start = sourceStart + TimeSpan.FromTicks((long)firstSample * ticksPerSample);
        if (sampleCount <= 0)
            return false;

        byte[] buffer = wave.GetBuffer();
        buffer.AsSpan(WavHeaderSize + firstSample * sizeof(short), sampleCount * sizeof(short))
            .CopyTo(buffer.AsSpan(WavHeaderSize));
        wave.SetLength(WavHeaderSize + sampleCount * sizeof(short));
        return true;
    }

    /// <summary>
    /// Extract audio files in WAV format and run Whisper
    /// </summary>
    /// <param name="curTime">Current playback timestamp, from which whisper is run</param>
    /// <param name="addSub">Action to process one result</param>
    /// <param name="cancellationToken"></param>
    /// <returns></returns>
    /// <exception cref="OperationCanceledException"></exception>
    public void ReadAll(TimeSpan curTime, Action<SubtitleASRData> addSub, CancellationToken cancellationToken, PauseToken pauseToken = default)
    {
        if (_demuxer == null || _decoder == null || _stream == null)
            throw new InvalidOperationException("Open() is not called");

        Demuxer demuxer = _demuxer.Demuxer;

        // Assume a network stream and parallelize the reading of packets and the execution of whisper.
        // For network video, increase capacity as downloads may take longer.
        // (concern that memory usage will increase by three times the chunk size)
        int capacity = _isFile ? 1 : 2;
        BoundedChannelOptions channelOptions = new(capacity)
        {
            SingleReader = true,
            SingleWriter = true,
        };
        Channel<AudioChunk> channel = Channel.CreateBounded<AudioChunk>(channelOptions);

        // own cancellation for producer/consumer
        // HC-19: this linked CTS registers a callback on the parent token; dispose it in the finally below,
        // AFTER the OnlyOnFaulted continuations that call cts.Cancel() have reached a terminal state, so a
        // Cancel() can never race the Dispose().
        var cts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        CancellationToken token = cts.Token;

        ConcurrentStack<MemoryStream> memoryStreamPool = new();

        // Consumer: Run whisper
        Task consumerTask = Task.Run(DoConsumer, token);

        // Producer: Extract WAV and pass to consumer
        Task producerTask = Task.Run(DoProducer, token);

        // complete channel
        producerTask.ContinueWith(t =>
            channel.Writer.Complete(), token);

        // When an exception occurs in both consumer and producer, the other is canceled.
        Task faultCancelConsumer = consumerTask.ContinueWith(t =>
            cts.Cancel(), TaskContinuationOptions.OnlyOnFaulted);
        Task faultCancelProducer = producerTask.ContinueWith(t =>
            cts.Cancel(), TaskContinuationOptions.OnlyOnFaulted);

        try
        {
            Task.WhenAll(consumerTask, producerTask).Wait();
        }
        catch (AggregateException exception)
        {
            var drainFailure = exception.Flatten().InnerExceptions.OfType<EngineProcessDrainException>().FirstOrDefault();
            if (drainFailure is not null)
                System.Runtime.ExceptionServices.ExceptionDispatchInfo.Throw(drainFailure);

            if (cancellationToken.IsCancellationRequested)
            {
                // canceled by caller
                if (CanDebug) Log.Debug("Whisper canceled");
                return;
            }

            if (StrictAlignment && exception.Flatten().InnerExceptions is { Count: 1 } failures)
                System.Runtime.ExceptionServices.ExceptionDispatchInfo.Throw(failures[0]);

            // canceled because of exceptions
            throw;
        }
        finally
        {
            // Let the fault-cancel continuations settle (each either ran cts.Cancel() or was Canceled because its
            // task did not fault) before disposing, so no Cancel() runs against a disposed CTS.
            try { Task.WaitAll(faultCancelConsumer, faultCancelProducer); } catch { /* not-run => Canceled; ignore */ }
            cts.Dispose();
        }

        return;

        async Task DoConsumer()
        {
            using AsrPhantomAnalysis? phantom = !StrictAlignment && _isFile && _config.Subtitles.WordTimestamps &&
                _config.Subtitles.ASREngine == SubASREngineType.FasterWhisper && SeparatePhantomEvidence is { } separate
                ? new AsrPhantomAnalysis(separate, message => { if (CanWarn) Log.Warn(message); })
                : null;
            using AsrVadDetector? targetedOmissionVad = _targetedAsrOmissions && !StrictAlignment &&
                _config.Subtitles.ASREngine == SubASREngineType.FasterWhisper ? AsrVadDetector.TryCreate() : null;
            await using IASRService asrService = _config.Subtitles.ASREngine switch
            {
                SubASREngineType.WhisperCpp => new WhisperCppASRService(_config),
                SubASREngineType.FasterWhisper => new FasterWhisperASRService(_config, _preferCpu, _confirmProcessExit)
                {
                    StrictAlignment = StrictAlignment,
                    CollectOmissionEvidence = _detectAsrOmissions && !StrictAlignment,
                    TargetedOmissions = _targetedAsrOmissions,
                    TargetedOmissionVad = targetedOmissionVad,
                    CollectPhantomCandidates = phantom is not null
                },
                _ => throw new InvalidOperationException()
            };

            // F-19 slice 2: one VAD detector per ASR run (interactive path only; enableVadSnapping). TryCreate
            // returns null when the model is missing or ONNX Runtime cannot load, so snapping is simply skipped
            // (timing falls back to slice-1 behaviour). Disposed with the consumer via the using declaration.
            using AsrVadDetector? vad = _enableVadSnapping ? AsrVadDetector.TryCreate() : null;

            // Track the previous emitted segment to drop consecutive duplicate segments produced by
            // whisper repetition loops (see the dedup check below).
            string? lastText = null;
            TimeSpan lastEnd = TimeSpan.MinValue;
            AsrOmissionChunk? previousOmissionChunk = null;
            List<AsrOmissionCandidate> candidates = [];
            bool analyzed = false, incomplete = false;
            (int Pass, int Number, TimeSpan Start, int Samples, TimeSpan FrameEnd, short[] Tail)? previousPcm = null;

            while (await channel.Reader.WaitToReadAsync(token))
            {
                // F-04 pause boundary: a chunk is transcribed atomically, so pause takes effect BETWEEN chunks.
                // If paused, suspend here until resumed or cancelled, keeping already-produced subtitles; the
                // producer back-pressures on the bounded channel meanwhile. A default PauseToken (batch) no-ops.
                await pauseToken.WaitWhilePausedAsync(token);

                // Use TryPeek() to reduce the channel capacity by one.
                if (!channel.Reader.TryPeek(out AudioChunk chunk))
                    throw new InvalidOperationException("can not peek AudioChunk from channel");

                bool removedFromChannel = false;
                try
                {
                    if (CanDebug) Log.Debug(
                            $"Reading chunk from channel (chunkNo: {chunk.ChunkNumber}, start: {chunk.Start}, end: {chunk.End})");

                    //// Output wav file for debugging
                    //await using (FileStream fs = new($"subtitlewhisper-{chunk.ChunkNumber}.wav", FileMode.Create, FileAccess.Write))
                    //{
                    //    chunk.Stream.WriteTo(fs);
                    //    chunk.Stream.Position = 0;
                    //}

                    // F-19 slice 2: detect speech segments once per chunk (VAD over the same S16 PCM the engine
                    // transcribes; non-destructive read) and shift them into absolute media time. Attached to every
                    // cue from this chunk so re-segmentation can snap boundaries onto pauses. Fail-soft: no detector
                    // or an empty result leaves speechAbs null → no snapping (byte-identical to slice 1).
                    IReadOnlyList<SpeechSegment>? speechAbs = null;
                    if (vad is not null)
                    {
                        IReadOnlyList<SpeechSegment> local = vad.Detect(chunk.Stream);
                        if (local.Count > 0)
                        {
                            List<SpeechSegment> abs = new(local.Count);
                            foreach (SpeechSegment s in local)
                                abs.Add(new SpeechSegment(chunk.Start.Add(s.Start), chunk.Start.Add(s.End)));
                            speechAbs = abs;
                        }
                    }

                    List<(int Ordinal, SubtitleASRData Cue)>? buffered = phantom is null ? null : [];
                    int ordinal = -1;
                    if (asrService is FasterWhisperASRService { TargetedOmissions: true, CollectOmissionEvidence: true } targeted)
                    {
                        targeted.TargetedOmissionClockTrusted = _isFile &&
                            HasTrustedOmissionClock(chunk.TrustedClock, chunk.DecodeError, chunk.Discontinuities);
                        if (!targeted.TargetedOmissionClockTrusted && CanWarn)
                            Log.Warn($"Skipping the targeted ASR retry for chunk {chunk.ChunkNumber} because its audio clock is unreliable.");
                    }
                    await foreach (var data in asrService.Do(chunk.Stream, token))
                    {
                        ordinal++;
                        TimeSpan start = chunk.Start.Add(data.start);
                        TimeSpan end = chunk.Start.Add(data.end);

                        // Drop a hallucinated tail whose start is already at/after the chunk boundary
                        // (whisper sometimes emits trailing segments timestamped outside the audio).
                        if (start >= chunk.End)
                        {
                            continue;
                        }

                        if (end > chunk.End)
                        {
                            // Shorten by 20 ms to prevent the next subtitle from being covered
                            end = chunk.End.Subtract(TimeSpan.FromMilliseconds(20));
                        }

                        // Guarantee a positive duration so the subtitle remains searchable/visible
                        // (the clamp above could otherwise push end before start).
                        if (end <= start)
                        {
                            end = start.Add(TimeSpan.FromMilliseconds(1));
                        }

                        // Prevent adjacent segments from the same chunk from overlapping: whisper can emit
                        // a start earlier than the previous emitted segment's end. Clamp start up to the
                        // previous end. This runs before the duplicate check below (so a same-text overlap
                        // is still caught as a duplicate) and never drops a segment.
                        if (lastText != null && start < lastEnd)
                        {
                            start = lastEnd;
                            if (end <= start)
                            {
                                end = start.Add(TimeSpan.FromMilliseconds(1));
                            }
                        }

                        // Drop consecutive duplicate segments that overlap or are immediately adjacent:
                        // these are whisper repetition-loop artifacts, not genuine repeated lines (a
                        // real repeat is separated in time, so it is preserved).
                        if (lastText == data.text && start <= lastEnd.Add(TimeSpan.FromMilliseconds(200)))
                        {
                            if (CanDebug) Log.Debug($"Skipping duplicate ASR segment: {data.text}");
                            continue;
                        }

                        lastText = data.text;
                        lastEnd = end;

                        // F-19: shift per-word timestamps into the same absolute frame as start/end (they arrive
                        // chunk-relative like data.start/end). Re-segmentation clamps them into the final cue span.
                        IReadOnlyList<WordTiming>? wordsAbs = null;
                        if (StrictAlignment)
                        {
                            // AudioReader produces 16 kHz mono PCM16 with a 44-byte WAV header. Its
                            // byte length includes the final frame, while chunk.End denotes that frame's PTS.
                            wordsAbs = SrtAlignmentAudioSource.ToMediaWords(data.words!, chunk.Start, PcmDuration(chunk.Stream));
                        }
                        else if (data.words is { Count: > 0 })
                        {
                            List<WordTiming> abs = new(data.words.Count);
                            foreach (WordTiming w in data.words)
                                abs.Add(new WordTiming(w.Word, chunk.Start.Add(w.Start), chunk.Start.Add(w.End)));
                            wordsAbs = abs;
                        }

                        SubtitleASRData subData = new()
                        {
                            Text = data.text,
                            Language = data.language,
                            StartTime = start,
                            EndTime = end,
                            Words = wordsAbs,
                            Speech = speechAbs,
#if DEBUG
                            ChunkNo = chunk.ChunkNumber,
                            StartTimeChunk = chunk.Start,
                            EndTimeChunk = chunk.End
#endif
                        };

                        if (CanDebug) Log.Debug(string.Format("{0}->{1} ({2}->{3}): {4}",
                            start, end,
                            chunk.Start, chunk.End,
                            data.text));

                        if (buffered is null)
                            addSub(subData);
                        else
                            buffered.Add((ordinal, subData));
                    }

                    bool suppressed = false;
                    if (phantom is not null && buffered is not null && asrService is FasterWhisperASRService service)
                    {
                        IReadOnlyList<AsrPhantomDecision>? decisions = null;
                        IReadOnlyList<AsrPhantomCandidate>? native = service.LastPhantomCandidates;
                        // Native cue identity is on the exact submitted PCM clock. A PTS gap elsewhere in that
                        // WAV precludes borrowed context, but does not invalidate its fully covered interior.
                        if (native is { Count: > 0 } && native.Count == ordinal + 1 && !chunk.DecodeError &&
                            chunk.Samples is > 0 and <= SpeechSeparation.HtDemucsSpeechSeparator.MaxAsrEvidenceSamples)
                        {
                            ReadOnlyMemory<short> prefix = chunk.TrustedClock && previousPcm is { } left && left.Pass == chunk.DecodePass &&
                                left.Number == chunk.ChunkNumber - 1 && CanBorrowPhantomContext(left.Start, left.Samples, left.FrameEnd, chunk.Start)
                                ? left.Tail : ReadOnlyMemory<short>.Empty;
                            ReadOnlyMemory<short> suffix = ReadOnlyMemory<short>.Empty;
                            bool knownLeft = chunk.TrustedClock && curTime == TimeSpan.Zero && chunk.ChunkNumber == 1 && chunk.Start == TimeSpan.Zero;
                            bool knownRight = chunk.TrustedClock && chunk.FileEnd;
                            if (chunk.TrustedClock && !knownRight && native.Any(c =>
                                c.EndSample > chunk.Samples - AsrPhantomFilter.PaddingSamples ||
                                !knownLeft && !prefix.IsEmpty && c.StartSample < AsrPhantomFilter.PaddingSamples))
                            {
                                // Free the bounded queue slot without recycling its buffer. The producer can now
                                // finish the next PCM chunk, which is still consumed normally on the next iteration.
                                if (!channel.Reader.TryRead(out _))
                                    throw new InvalidOperationException("Cannot release ASR chunk for boundary context.");
                                removedFromChannel = true;
                                if (await channel.Reader.WaitToReadAsync(token) && channel.Reader.TryPeek(out AudioChunk right) &&
                                    right.TrustedClock && right.DecodePass == chunk.DecodePass &&
                                    right.ChunkNumber == chunk.ChunkNumber + 1 &&
                                    CanBorrowPhantomContext(chunk.Start, chunk.Samples, chunk.InputFrameEnd, right.Start))
                                    suffix = Pcm(right)[..Math.Min(AsrPhantomAnalysis.HaloSamples, right.Samples)].ToArray();
                            }

                            decisions = await phantom.AnalyzeAsync(Pcm(chunk).ToArray(),
                                native.Select(c => HasContinuousPhantomWindow(c, chunk.Discontinuities)
                                    ? (AsrPhantomCandidate?)c : null).ToArray(), prefix, suffix, knownLeft, knownRight, token);
                            if (decisions.Count != native.Count)
                                decisions = null;
                        }

                        previousPcm = chunk.TrustedClock && chunk.Samples > 0
                            ? (chunk.DecodePass, chunk.ChunkNumber, chunk.Start, chunk.Samples, chunk.InputFrameEnd,
                                Pcm(chunk)[Math.Max(0, chunk.Samples - AsrPhantomAnalysis.HaloSamples)..].ToArray())
                            : null;
                        int dropped = 0;
                        foreach (var (index, cue) in buffered)
                        {
                            if (decisions?[index].Action == AsrPhantomAction.Drop)
                            {
                                dropped++;
                                ObserveSuppressedLanguage?.Invoke(cue.Language);
                            }
                            else
                                addSub(cue);
                        }
                        suppressed = dropped > 0;
                        if (suppressed && CanInfo)
                            Log.Info($"Suppressed {dropped} unsupported Faster-Whisper cue(s) in chunk {chunk.ChunkNumber}.");
                    }

                    if (_detectAsrOmissions && asrService is FasterWhisperASRService fasterWhisper)
                    {
                        token.ThrowIfCancellationRequested();
                        AsrOmissionEvidence? evidence = fasterWhisper.LastOmissionEvidence;
                        long offset = (long)Math.Round(chunk.Start.TotalMilliseconds);
                        if (_targetedAsrOmissions)
                        {
                            if (evidence?.TargetedCandidates is { } targetedCandidates)
                            {
                                analyzed = true;
                                if (!suppressed)
                                    candidates.AddRange(targetedCandidates.Select(candidate => candidate with
                                    {
                                        StartMs = candidate.StartMs + offset,
                                        EndMs = candidate.EndMs + offset,
                                        ChunkOffsetMs = candidate.ChunkOffsetMs + offset
                                    }));
                            }
                            incomplete |= suppressed || evidence?.Status != AsrOmissionStatus.Analyzed;
                            continue;
                        }
                        AsrOmissionChunk? current = evidence?.Chunk is { } localEvidence
                            ? localEvidence with { OffsetMs = offset }
                            : null;
                        // Suggestions must not refer to A text which no longer exists in the document.
                        if (!suppressed && evidence is not null && current is not null && AsrOmissionDetector.ValidBaseline(current))
                        {
                            try
                            {
                                var detected = AsrOmissionDetector.Scan(previousOmissionChunk is { } previous
                                    ? [previous, current] : [current], token);
                                candidates.AddRange(detected.Where(candidate => candidate.ChunkOffsetMs == current.OffsetMs));
                                // Only A/B are needed as context for the next adjacent seam.
                                previousOmissionChunk = current with { Confirmations = null, VadIntervals = null };
                                analyzed = true;
                                incomplete |= evidence.Status == AsrOmissionStatus.Partial;
                            }
                            catch (Exception e) when (e is ArgumentException or InvalidOperationException or OverflowException)
                            {
                                // Malformed optional evidence cannot fail baseline recognition or anchor a seam.
                                previousOmissionChunk = null;
                                incomplete = true;
                            }
                        }
                        else
                        {
                            // Some A/B evidence exists, but its anchors are not all present in the result.
                            analyzed |= suppressed && current is not null;
                            previousOmissionChunk = null;
                            incomplete = true;
                        }
                    }
                }
                finally
                {
                    chunk.Stream.SetLength(0);
                    memoryStreamPool.Push(chunk.Stream);

                    if (!removedFromChannel && !channel.Reader.TryRead(out _))
                        throw new InvalidOperationException("can not discard AudioChunk from channel");
                }
            }
            if (_detectAsrOmissions && analyzed)
                OmissionReport = new(true, incomplete ? AsrOmissionStatus.Partial : AsrOmissionStatus.Analyzed,
                    candidates.AsReadOnly());
        }

        unsafe void DoProducer()
        {
            _packet = av_packet_alloc();
            _frame = av_frame_alloc();

            // When passing the audio file to Whisper, it must be converted to a 16000 sample rate WAV file.
            // For this purpose, the ffmpeg API is used to perform the conversion.
            // Audio files are divided by a certain size, stored in memory, and passed by memory stream.
            int targetSampleRate = SampleRate;
            int targetChannel = 1;

            // Stream processing is performed by dividing the audio by a certain size and passing it to whisper.
            long chunkSize = _config.Subtitles.ASRChunkSize;
            // Streaming ASR uses wall clock to avoid delaying live output. Offline alignment
            // instead caps decoded audio length, regardless of how fast FFmpeg can read it.
            TimeSpan chunkElapsed = TimeSpan.FromSeconds(StrictAlignment
                ? Math.Clamp(_config.Subtitles.ASRChunkSeconds, 1, 28)
                : _config.Subtitles.ASRChunkSeconds);

            // T-09: prefer to cut a chunk at a silent frame instead of strictly at the cap (read tunables once).
            bool splitOnSilence = _config.Subtitles.ASRSplitOnSilence;
            double silenceSoftFraction = _config.Subtitles.ASRSilenceSoftFraction;
            double silenceRmsThreshold = _config.Subtitles.ASRSilenceRmsThreshold;

            // F-02: opt-in denoise (managed high-pass + optional native afftdn). Read once; off by default → the
            // ResampleTo write stays byte-identical.
            _denoiseEnabled = _config.Subtitles.ASRDenoise;
            _highPass = _denoiseEnabled ? new AsrHighPassFilter(targetSampleRate) : null;

            // Producer state shared across passes (mutated inside RunPass).
            MemoryStream waveStream = new(); // MemoryStream does not need to be disposed for releasing memory
            TimeSpan waveDuration = TimeSpan.Zero; // for logging
            Stopwatch chunkSw = new();
            int chunkCnt = 0;
            int passNumber = 0;
            TimeSpan? chunkStart = null;
            TimeSpan? nextFrameTime = null;
            long framePts = NoTs;
            int demuxErrors = 0;
            int decodeErrors = 0;

            if (AlignmentWindow is { } window)
            {
                // Backward seek can land on an earlier keyframe. Decode the preroll but only
                // retain a second of context for the resampler and denoising before the retry.
                TimeSpan decodeFloor = TimeSpan.FromTicks(Math.Max(0, window.Start.Ticks - TimeSpan.TicksPerSecond));
                if (decodeFloor > TimeSpan.Zero && demuxer.Seek(demuxer.StartTime + decodeFloor.Ticks) < 0)
                {
                    token.ThrowIfCancellationRequested();
                    throw new InvalidDataException("Could not seek to the alignment retry window.");
                }

                RunPass(null, window, decodeFloor);
                return;
            }

            // T-08 fold-back: when ASR starts mid-video, transcribe the skipped earlier span FIRST (so cues are still
            // emitted in increasing-time order, keeping the append-only subtitle store sorted), then the forward span.
            // When fold-back is off this is a single forward pass from curTime, byte-identical to before.
            (bool foldBack, TimeSpan floor) = AsrFoldback.Plan(curTime, _config.Subtitles.ASRFoldBack, TimeSpan.FromSeconds(30));

            bool backfilled = false;

            if (curTime > TimeSpan.FromSeconds(30))
            {
                // copy from DecoderContext.CalcSeekTimestamp()
                long startTime = demuxer.hlsCtx == null ? demuxer.StartTime : demuxer.hlsCtx->first_timestamp * 10;

                if (foldBack)
                {
                    // Backfill [floor .. curTime): seek to the stream start, transcribe until we reach curTime.
                    if (demuxer.Seek(startTime + floor.Ticks, true) >= 0)
                    {
                        RunPass(curTime);
                        backfilled = true;
                    }
                    else if (CanWarn)
                    {
                        Log.Warn("ASR fold-back: seek to start failed, skipping backfill pass");
                    }
                }

                if (!backfilled)
                {
                    // Seek to the current playback position (the original mid-video start behavior).
                    long ticks = curTime.Ticks + startTime;

                    bool forward = false;

                    if (demuxer.Type == MediaType.Audio) ticks -= _config.Audio.Delay;

                    if (ticks < startTime)
                    {
                        ticks = startTime;
                        forward = true;
                    }
                    else if (ticks > startTime + demuxer.Duration - (50 * 10000))
                    {
                        ticks = Math.Max(startTime, startTime + demuxer.Duration - (50 * 10000));
                        forward = false;
                    }

                    _ = demuxer.Seek(ticks, forward);
                }

                // When the backfill pass ran, the demuxer is already positioned right after curTime, so the forward
                // pass continues CONTIGUOUSLY from there with NO re-seek: it never re-transcribes [keyframe..curTime)
                // (no duplicate cues at the seam) and every forward cue starts after the last backfill cue, so the
                // append-only subtitle store stays sorted by construction rather than relying on the consumer clamp.
            }

            // Forward pass: from curTime to EOF, or — after a backfill pass — contiguously from where it stopped.
            RunPass(null);

            return;

            // Transcribe from the demuxer's current position until EOF, or — for a backfill pass — until the frame
            // time reaches stopAt. Resets chunk state at entry so it is safe to invoke twice over the one channel.
            unsafe void RunPass(TimeSpan? stopAt, SrtAlignmentAudioWindow? retry = null, TimeSpan decodeFloor = default)
            {
                int decodePass = ++passNumber;
                bool trustedClock = true, reachedFileEnd = false, decodeError = false;
                bool trackEvidenceClock = _isFile && !StrictAlignment && _config.Subtitles.WordTimestamps &&
                    (SeparatePhantomEvidence is not null ||
                        (_targetedAsrOmissions && _config.Subtitles.ASREngine == SubASREngineType.FasterWhisper));
                TimeSpan? previousFrameEnd = null;
                (int Format, int Rate, ulong Layout)? previousFrameFormat = null;
                List<int>? discontinuities = null;
                long frameClockTolerance = (long)Math.Ceiling(_stream.Timebase) + 1;
                // Start each pass with a fresh, header-only WAV buffer (never the one just handed to the consumer).
                if (memoryStreamPool.TryPop(out var pooled))
                    waveStream = pooled;
                else
                    waveStream = new MemoryStream();
                waveStream.SetLength(0);
                WriteWavHeader(waveStream, targetSampleRate, targetChannel);

                // F-02: reset the denoise filter state so one pass cannot bleed into the next (T-08 runs two passes).
                _highPass?.Reset();
                DenoiseResetForPass();

                waveDuration = TimeSpan.Zero;
                chunkStart = null;
                framePts = NoTs;
                demuxErrors = 0;
                decodeErrors = 0;
                chunkSw.Restart();
                long retryInputSamples = 0;
                (int Rate, int Format, ulong Layout)? retryFormat = null;

                bool stop = false;

                while (!stop && !token.IsCancellationRequested)
                {
                    demuxer.Interrupter.ReadRequest();
                    int ret = av_read_frame(demuxer.fmtCtx, _packet);

                    if (ret != 0)
                    {
                        av_packet_unref(_packet);

                        if (demuxer.Interrupter.Timedout)
                        {
                            if (token.IsCancellationRequested)
                                break;

                            ret.ThrowExceptionIfError("av_read_frame (timed out)");
                        }

                        if (ret == AVERROR_EOF || token.IsCancellationRequested)
                        {
                            reachedFileEnd = ret == AVERROR_EOF;
                            break;
                        }

                        // demux error
                        trustedClock = false;
                        decodeError = true;
                        if (CanWarn) Log.Warn($"av_read_frame: {FFmpegEngine.ErrorCodeToMsg(ret)} ({ret})");

                        if (++demuxErrors == _config.Demuxer.MaxErrors)
                        {
                            ret.ThrowExceptionIfError("av_read_frame");
                        }
                        continue;
                    }

                    // Discard all but the selected audio stream.
                    if (_packet->stream_index != _stream.StreamIndex)
                    {
                        av_packet_unref(_packet);
                        continue;
                    }

                    ret = avcodec_send_packet(_decoder.CodecCtx, _packet);
                    av_packet_unref(_packet);

                    if (ret != 0)
                    {
                        if (ret == AVERROR(EAGAIN))
                        {
                            // Receive_frame and send_packet both returned EAGAIN, which is an API violation.
                            ret.ThrowExceptionIfError("avcodec_send_packet (EAGAIN)");
                        }

                        // decoder error
                        trustedClock = false;
                        decodeError = true;
                        if (CanWarn) Log.Warn($"avcodec_send_packet: {FFmpegEngine.ErrorCodeToMsg(ret)} ({ret})");

                        if (++decodeErrors == _config.Decoder.MaxErrors)
                        {
                            ret.ThrowExceptionIfError("avcodec_send_packet");
                        }

                        continue;
                    }

                    while (ret >= 0)
                    {
                        ret = avcodec_receive_frame(_decoder.CodecCtx, _frame);
                        if (ret == AVERROR(EAGAIN) || ret == AVERROR_EOF)
                        {
                            break;
                        }
                        ret.ThrowExceptionIfError("avcodec_receive_frame");

                        if (StrictAlignment && (_frame->sample_rate <= 0 ||
                            (_frame->best_effort_timestamp == NoTs && _frame->pts == NoTs)))
                            throw new InvalidDataException("Alignment requires timestamped audio frames.");

                        if (_frame->sample_rate <= 0 || (_frame->best_effort_timestamp == NoTs && _frame->pts == NoTs))
                            trustedClock = false;

                        if (_frame->best_effort_timestamp != NoTs)
                        {
                            framePts = _frame->best_effort_timestamp;
                        }
                        else if (_frame->pts != NoTs)
                        {
                            framePts = _frame->pts;
                        }
                        else
                        {
                            // Certain encoders sometimes cannot get pts (APE, Musepack)
                            framePts += _frame->duration;
                        }

                        waveDuration = waveDuration.Add(new TimeSpan((long)(_frame->duration * _stream.Timebase)));

                        TimeSpan frameTime = new((long)(framePts * _stream.Timebase) - demuxer.StartTime);
                        if (trackEvidenceClock)
                        {
                            var format = (_frame->format, _frame->sample_rate, _frame->ch_layout.u.mask);
                            bool cut = _frame->best_effort_timestamp == NoTs && _frame->pts == NoTs;
                            if (previousFrameFormat is { } oldFormat && oldFormat != format)
                            {
                                // A new resampler cannot lend context to a chunk on the preceding sample clock.
                                decodePass = ++passNumber;
                                cut |= chunkStart.HasValue;
                            }
                            previousFrameFormat = format;
                            if (previousFrameEnd is { } expectedEnd && Math.Abs((frameTime - expectedEnd).Ticks) > frameClockTolerance)
                                cut = true;
                            if (_frame->nb_samples <= 0 || _frame->sample_rate <= 0)
                            {
                                decodeError = true;
                                trustedClock = false;
                            }
                            else
                                previousFrameEnd = frameTime + TimeSpan.FromSeconds(_frame->nb_samples / (double)_frame->sample_rate);
                            if (cut || frameTime < TimeSpan.Zero)
                            {
                                trustedClock = false;
                                (discontinuities ??= []).Add(PcmSampleCount(waveStream));
                            }
                        }
                        if (retry.HasValue && frameTime < decodeFloor)
                            continue;
                        if (StrictAlignment)
                        {
                            // The sample clock is continuous within a WAV chunk. A discontinuity in the
                            // source clock would otherwise shift every word after it in that chunk.
                            if (nextFrameTime is { } expected && (frameTime - expected).Duration() > AlignmentClockTolerance)
                                throw new InvalidDataException("The audio stream contains a timestamp discontinuity.");
                            nextFrameTime = frameTime + TimeSpan.FromSeconds(_frame->nb_samples / (double)_frame->sample_rate);
                        }
                        if (retry.HasValue)
                        {
                            var format = (Rate: _frame->sample_rate, Format: _frame->format, Layout: _frame->ch_layout.u.mask);
                            if (retryFormat is { } previousFormat && format != previousFormat)
                                throw new InvalidDataException("The audio format changed inside the alignment retry window.");
                            retryFormat = format;

                            // Comparing with the cumulative sample clock catches smaller PTS jumps
                            // that would individually pass the adjacent-frame continuity check.
                            TimeSpan elapsedSamples = TimeSpan.FromSeconds(retryInputSamples / (double)format.Rate);
                            if (chunkStart is { } origin && (frameTime - origin - elapsedSamples).Duration() > AlignmentClockTolerance)
                                throw new InvalidDataException("The audio sample clock drifts within the alignment retry window.");
                            retryInputSamples += _frame->nb_samples;
                        }

                        if (chunkStart == null)
                        {
                            chunkStart = frameTime;
                            if (chunkStart.Value.Ticks < 0)
                            {
                                // Correct to 0 if negative
                                chunkStart = new TimeSpan(0);
                            }
                        }

                        int resampledDataSize = ResampleTo(waveStream, _frame, targetSampleRate, targetChannel);
                        if (retry is { } range)
                        {
                            // Do not cut at the ordinary size/time/silence boundaries. The
                            // first frame at end supplies resampling context, then gets clipped.
                            if (frameTime >= range.End)
                            {
                                stop = true;
                                break;
                            }
                            if (PcmDuration(waveStream) > SrtAlignmentAudioWindow.MaxDuration + TimeSpan.FromSeconds(2))
                                throw new InvalidDataException("Audio timestamps did not reach the end of the alignment retry window.");
                            continue;
                        }

                        // Cut a chunk when: (a) a hard size/time cap is hit (original behavior, always the ceiling);
                        // (b) T-09 — past the soft fraction of the budget AND this frame is silent (cleaner phrase
                        // boundary); or (c) T-08 — a backfill pass reached its stop time. The hard cap guarantees a
                        // cut always fires, so back-pressure / EOF-tail semantics are unchanged.
                        bool reachedStop = AsrFoldback.ReachedStop(frameTime, stopAt);
                        TimeSpan elapsed = StrictAlignment ? PcmDuration(waveStream) : chunkSw.Elapsed;
                        bool hardCap = waveStream.Length >= chunkSize || elapsed >= chunkElapsed;
                        bool softCut = splitOnSilence
                            && resampledDataSize > 0
                            && AsrSilence.IsSoftReady(waveStream.Length, chunkSize, elapsed, chunkElapsed, silenceSoftFraction)
                            && AsrSilence.IsSilent(_resampler.Buffer, resampledDataSize, silenceRmsThreshold);

                        if (hardCap || softCut || reachedStop)
                        {
                            // F-02 + T-08: on the pass-ENDING (reachedStop) cut, flush afftdn's buffered lookahead tail
                            // INTO this chunk before it is emitted. Otherwise framePts is reset below and the end-of-pass
                            // flush's bytes get discarded by the tail-chunk guard (framePts != NoTs), dropping audio at
                            // the backfill->forward seam. Mid-pass cuts (hardCap/softCut) must NOT flush (that would reset
                            // afftdn state and break continuity at every chunk boundary).
                            if (reachedStop)
                                DenoiseFlush(waveStream);

                            TimeSpan chunkEnd = new TimeSpan((long)(framePts * _stream.Timebase) - demuxer.StartTime);
                            chunkCnt++;

                            if (CanInfo) Log.Info(
                                $"Process chunk (chunkNo: {chunkCnt}, sizeMB: {waveStream.Length / 1024 / 1024}, duration: {waveDuration}, elapsed: {chunkSw.Elapsed})");

                            UpdateWavHeader(waveStream);

                            AudioChunk chunk = new(waveStream, chunkCnt, chunkStart.Value, chunkEnd, decodePass, trustedClock,
                                InputFrameEnd: previousFrameEnd.GetValueOrDefault(), DecodeError: decodeError,
                                Discontinuities: discontinuities);

                            if (CanDebug) Log.Debug($"Writing chunk to channel ({chunkCnt})");
                            // if channel capacity reached, it will be waited
                            channel.Writer.WriteAsync(chunk, token).AsTask().Wait(token);
                            if (CanDebug) Log.Debug($"Done writing chunk to channel ({chunkCnt})");

                            if (memoryStreamPool.TryPop(out var stream))
                                waveStream = stream;
                            else
                                waveStream = new MemoryStream();

                            WriteWavHeader(waveStream, targetSampleRate, targetChannel);
                            waveDuration = TimeSpan.Zero;
                            trustedClock = true;
                            decodeError = false;
                            previousFrameEnd = null;
                            discontinuities = null;

                            chunkStart = null;
                            chunkSw.Restart();
                            framePts = NoTs;

                            // T-08: a backfill pass has covered up to its stop point — end this pass.
                            if (reachedStop)
                            {
                                stop = true;
                                break;
                            }
                        }
                    }
                }

                token.ThrowIfCancellationRequested();

                if (retry is { } bounded)
                {
                    if (chunkStart is not { } origin)
                        return;
                    int size;
                    while ((size = _resampler.DrainMono(SampleRate)) > 0)
                    {
                        token.ThrowIfCancellationRequested();
                        WriteResampledTo(waveStream, size);
                    }
                    DenoiseFlush(waveStream);
                    if (TryTrimAlignmentWave(waveStream, origin, bounded, out TimeSpan start))
                    {
                        UpdateWavHeader(waveStream);
                        channel.Writer.WriteAsync(new(waveStream, 1, start, start + PcmDuration(waveStream)), token)
                            .AsTask().Wait(token);
                    }
                    return;
                }

                // F-02: flush the afftdn lookahead tail into the current chunk so the pass loses no audio.
                DenoiseFlush(waveStream);

                // Process remaining (this pass's tail chunk).
                if (waveStream.Length > WavHeaderSize && framePts != NoTs)
                {
                    TimeSpan chunkEnd = new TimeSpan((long)(framePts * _stream.Timebase) - demuxer.StartTime);

                    chunkCnt++;

                    if (CanInfo) Log.Info(
                        $"Process last chunk (chunkNo: {chunkCnt}, sizeMB: {waveStream.Length / 1024 / 1024}, duration: {waveDuration}, elapsed: {chunkSw.Elapsed})");

                    UpdateWavHeader(waveStream);

                    AudioChunk chunk = new(waveStream, chunkCnt, chunkStart!.Value, chunkEnd, decodePass, trustedClock,
                        reachedFileEnd, previousFrameEnd.GetValueOrDefault(), decodeError, discontinuities);

                    if (CanDebug) Log.Debug($"Writing last chunk to channel ({chunkCnt})");
                    channel.Writer.WriteAsync(chunk, token).AsTask().Wait(token);
                    if (CanDebug) Log.Debug($"Done writing last chunk to channel ({chunkCnt})");
                }
            }
        }
    }

    private static void WriteWavHeader(Stream stream, int sampleRate, int channels)
    {
        using BinaryWriter writer = new(stream, Encoding.UTF8, true);
        writer.Write(['R', 'I', 'F', 'F']);
        writer.Write(0); // placeholder for file size
        writer.Write(['W', 'A', 'V', 'E']);
        writer.Write(['f', 'm', 't', ' ']);
        writer.Write(16); // PCM header size
        writer.Write((short)1); // PCM format
        writer.Write((short)channels);
        writer.Write(sampleRate);
        writer.Write(sampleRate * channels * 2); // Byte rate
        writer.Write((short)(channels * 2)); // Block align
        writer.Write((short)16); // Bits per sample
        writer.Write(['d', 'a', 't', 'a']);
        writer.Write(0); // placeholder for data size
    }

    private static void UpdateWavHeader(Stream stream)
    {
        long fileSize = stream.Length;
        stream.Seek(4, SeekOrigin.Begin);
        stream.Write(BitConverter.GetBytes((int)(fileSize - 8)), 0, 4);
        stream.Seek(40, SeekOrigin.Begin);
        stream.Write(BitConverter.GetBytes((int)(fileSize - 44)), 0, 4);
        stream.Position = 0;
    }

    // F-02 opt-in ASR denoise: managed high-pass over the resampled S16 mono 16k PCM (the testable core), applied in
    // ResampleTo before the WAV write. _denoiseEnabled mirrors Config.Subtitles.ASRDenoise (read once). The optional
    // native afftdn stage lives in the _denoiseGraph* fields below.
    private bool _denoiseEnabled;
    private AsrHighPassFilter? _highPass;

    // F-02 optional native FFmpeg afftdn stage (built lazily per ASR pass, drained/freed at pass end). Fixed format
    // s16/mono/16k in and out, so no codec-change reinit is needed. Degrades to managed-high-pass-only on failure.
    private unsafe AVFilterGraph*   _denoiseGraph   = null;
    private unsafe AVFilterContext* _denoiseSrcCtx  = null;
    private unsafe AVFilterContext* _denoiseSinkCtx = null;
    private unsafe AVFrame*         _denoiseInFrame = null;
    private unsafe AVFrame*         _denoiseOutFrame= null;
    private bool                    _denoiseAfftdnFailed;

    /// <summary>Resamples one decoded frame to S16 mono <paramref name="targetSampleRate"/> Hz via the shared
    /// <see cref="S16MonoResampler"/>, appends it to <paramref name="toStream"/>, and returns the number of PCM bytes
    /// written (also left in <c>_resampler.Buffer</c> for silence detection, T-09).</summary>
    private unsafe int ResampleTo(Stream toStream, AVFrame* frame, int targetSampleRate, int targetChannel)
    {
        int resampledDataSize = _resampler.Resample(frame, targetSampleRate, targetChannel);
        WriteResampledTo(toStream, resampledDataSize);
        return resampledDataSize;
    }

    private unsafe void WriteResampledTo(Stream toStream, int resampledDataSize)
    {
        byte[] sampledBuf = _resampler.Buffer;

        // F-02: managed high-pass in place over the resampled S16 mono PCM (size-preserving, so the T-09 silence
        // contract and resampledDataSize are unchanged). T-09 then reads the high-passed buffer.
        if (_denoiseEnabled && resampledDataSize > 0)
            _highPass?.ProcessInPlace(sampledBuf, resampledDataSize);

        // The optional native afftdn stage (when available) writes its own output to toStream and returns; otherwise
        // (off, or afftdn unavailable) the high-passed/raw PCM is written here.
        if (!DenoiseAfftdnWrite(toStream, resampledDataSize))
            toStream.Write(sampledBuf, 0, resampledDataSize);
    }

    // --- F-02 optional native afftdn denoise stage (mirrors AudioDecoder.Filters.cs avfilter pattern) ---

    /// <summary>Pushes the high-passed S16/mono/16k PCM through the afftdn graph and writes its output to
    /// <paramref name="toStream"/>. Returns true when the afftdn stage handled the write; false when the caller should
    /// write the high-passed/raw bytes itself (denoise off, afftdn unavailable, or a failure → managed-only fallback).</summary>
    private unsafe bool DenoiseAfftdnWrite(Stream toStream, int resampledDataSize)
    {
        if (!_denoiseEnabled || _denoiseAfftdnFailed)
            return false;

        if (resampledDataSize <= 0)
            return true; // nothing to push (empty resample / afftdn warm-up): write nothing, same as before

        if (_denoiseGraph == null)
        {
            SetupDenoiseGraph();
            if (_denoiseAfftdnFailed)
                return false; // afftdn not available → fall back to managed high-pass only
        }

        try
        {
            av_frame_unref(_denoiseInFrame);
            _denoiseInFrame->format      = (int)AVSampleFormat.S16;
            _denoiseInFrame->sample_rate = 16000;
            av_channel_layout_default(&_denoiseInFrame->ch_layout, 1);
            _denoiseInFrame->nb_samples  = resampledDataSize / 2;
            av_frame_get_buffer(_denoiseInFrame, 0).ThrowExceptionIfError("denoise frame buffer");

            _resampler.Buffer.AsSpan(0, resampledDataSize).CopyTo(new Span<byte>((void*)_denoiseInFrame->data[0], resampledDataSize));

            av_buffersrc_add_frame_flags(_denoiseSrcCtx, _denoiseInFrame, AVBuffersrcFlag.KeepRef)
                .ThrowExceptionIfError("denoise buffersrc");

            DrainDenoise(toStream);
            return true;
        }
        catch (Exception e)
        {
            if (CanWarn) Log.Warn($"ASR denoise (afftdn) failed mid-stream, falling back to high-pass only: {e.Message}");
            _denoiseAfftdnFailed = true;
            DisposeDenoise();
            return false;
        }
    }

    private unsafe void DrainDenoise(Stream toStream)
    {
        while (av_buffersink_get_frame_flags(_denoiseSinkCtx, _denoiseOutFrame, 0) >= 0)
        {
            int outBytes = _denoiseOutFrame->nb_samples * 2; // s16 mono
            if (outBytes > 0)
                toStream.Write(new ReadOnlySpan<byte>((void*)_denoiseOutFrame->data[0], outBytes));
            av_frame_unref(_denoiseOutFrame);
        }
    }

    /// <summary>Frees any graph from a previous pass so each ASR pass starts clean (T-08 runs two passes over one
    /// channel); the graph is rebuilt lazily on the next denoised frame.</summary>
    private unsafe void DenoiseResetForPass() => DisposeDenoise();

    /// <summary>End-of-pass flush: drains afftdn's buffered lookahead tail into the current chunk so no audio is lost,
    /// then frees the graph (it EOFs after a flush; the next pass rebuilds).</summary>
    private unsafe void DenoiseFlush(Stream toStream)
    {
        if (_denoiseGraph == null || _denoiseSrcCtx == null)
            return;

        try
        {
            av_buffersrc_add_frame(_denoiseSrcCtx, null); // signal EOF
            DrainDenoise(toStream);
        }
        catch (Exception e)
        {
            if (CanWarn) Log.Warn($"ASR denoise flush failed: {e.Message}");
        }
        finally
        {
            DisposeDenoise();
        }
    }

    private unsafe void SetupDenoiseGraph()
    {
        try
        {
            AVFilter* abuffer     = avfilter_get_by_name("abuffer");
            AVFilter* afftdn      = avfilter_get_by_name("afftdn");
            AVFilter* abuffersink = avfilter_get_by_name("abuffersink");
            if (abuffer == null || afftdn == null || abuffersink == null)
                throw new Exception("required FFmpeg filter (abuffer/afftdn/abuffersink) not available");

            _denoiseGraph = avfilter_graph_alloc();
            if (_denoiseGraph == null)
                throw new Exception("avfilter_graph_alloc failed");

            AVFilterContext* srcCtx;
            avfilter_graph_create_filter(&srcCtx, abuffer, "in",
                "channel_layout=mono:sample_fmt=s16:sample_rate=16000:time_base=1/16000", null, _denoiseGraph)
                .ThrowExceptionIfError("abuffer");
            _denoiseSrcCtx = srcCtx;

            AVFilterContext* afftdnCtx;
            avfilter_graph_create_filter(&afftdnCtx, afftdn, "afftdn", AsrDenoise.BuildAfftdnArgs(), null, _denoiseGraph)
                .ThrowExceptionIfError("afftdn");
            avfilter_link(srcCtx, 0, afftdnCtx, 0).ThrowExceptionIfError("link src->afftdn");

            AVFilterContext* sinkCtx;
            if (Engine.FFmpeg.Ver8OrGreater)
            {
                sinkCtx = avfilter_graph_alloc_filter(_denoiseGraph, abuffersink, "out");
                if (sinkCtx == null)
                    throw new Exception("abuffersink alloc failed");
                SetDenoiseSinkOpt(sinkCtx, "sample_formats",  [AVSampleFormat.S16],        AVOptionType.SampleFmt);
                SetDenoiseSinkOpt(sinkCtx, "samplerates",     [16000],                     AVOptionType.Int);
                SetDenoiseSinkOpt(sinkCtx, "channel_layouts", [AV_CHANNEL_LAYOUT_MONO],    AVOptionType.Chlayout);
                avfilter_init_dict(sinkCtx, null).ThrowExceptionIfError("abuffersink init");
            }
            else
            {
                avfilter_graph_create_filter(&sinkCtx, abuffersink, "out", null, null, _denoiseGraph)
                    .ThrowExceptionIfError("abuffersink");
                int sr = 16000;
                AVSampleFormat fmt = AVSampleFormat.S16;
                av_opt_set_bin(sinkCtx, "sample_fmts",  (byte*)&fmt, sizeof(AVSampleFormat), OptSearchFlags.Children);
                av_opt_set_bin(sinkCtx, "sample_rates", (byte*)&sr,  sizeof(int),             OptSearchFlags.Children);
                av_opt_set_int(sinkCtx, "all_channel_counts", 0,                              OptSearchFlags.Children);
                av_opt_set(sinkCtx,     "ch_layouts", "mono",                                 OptSearchFlags.Children);
            }
            _denoiseSinkCtx = sinkCtx;

            avfilter_link(afftdnCtx, 0, sinkCtx, 0).ThrowExceptionIfError("link afftdn->sink");
            avfilter_graph_config(_denoiseGraph, null).ThrowExceptionIfError("graph config");

            _denoiseInFrame  = av_frame_alloc();
            _denoiseOutFrame = av_frame_alloc();
            if (_denoiseInFrame == null || _denoiseOutFrame == null)
                throw new Exception("av_frame_alloc failed");

            if (CanInfo) Log.Info("ASR denoise: afftdn graph ready");
        }
        catch (Exception e)
        {
            if (CanWarn) Log.Warn($"ASR denoise: afftdn unavailable, using high-pass only ({e.Message})");
            _denoiseAfftdnFailed = true;
            DisposeDenoise();
        }
    }

    private unsafe int SetDenoiseSinkOpt<T>(AVFilterContext* ctx, string name, T[] value, AVOptionType type) where T : unmanaged
    {
        fixed (T* ptr = value)
            return av_opt_set_array(ctx, name, OptSearchFlags.Children, 0, (uint)value.Length, type, ptr);
    }

    private unsafe void DisposeDenoise()
    {
        if (_denoiseGraph != null)
        {
            fixed (AVFilterGraph** ptr = &_denoiseGraph)
                avfilter_graph_free(ptr);
            _denoiseGraph = null;
        }

        // src/sink contexts are owned by the graph and freed with it.
        _denoiseSrcCtx  = null;
        _denoiseSinkCtx = null;

        if (_denoiseInFrame != null)
        {
            fixed (AVFrame** ptr = &_denoiseInFrame)
                av_frame_free(ptr);
            _denoiseInFrame = null;
        }

        if (_denoiseOutFrame != null)
        {
            fixed (AVFrame** ptr = &_denoiseOutFrame)
                av_frame_free(ptr);
            _denoiseOutFrame = null;
        }
    }

    private bool _isDisposed;

    public unsafe void Dispose()
    {
        if (_isDisposed)
            return;

        // av_frame_alloc
        if (_frame != null)
        {
            fixed (AVFrame** ptr = &_frame)
            {
                av_frame_free(ptr);
            }
        }

        // av_packet_alloc
        if (_packet != null)
        {
            fixed (AVPacket** ptr = &_packet)
            {
                av_packet_free(ptr);
            }
        }

        _resampler.Dispose();

        DisposeDenoise();

        _decoder?.Dispose();
        OfflineDemuxer.DisposeIsolated(_demuxer);

        _isDisposed = true;
    }
}

public interface IASRService : IAsyncDisposable
{
    // words (F-19): per-segment word timestamps for word-boundary re-segmentation, or null when the engine does
    // not provide them (whisper.cpp) or the feature is off. Times are chunk-relative, like start/end.
    public IAsyncEnumerable<(string text, TimeSpan start, TimeSpan end, string language, IReadOnlyList<WordTiming>? words)> Do(MemoryStream waveStream, CancellationToken token);
}

// https://github.com/sandrohanea/whisper.net
// https://github.com/ggerganov/whisper.cpp
public class WhisperCppASRService : IASRService
{
    public static readonly Lock RuntimeSelectionLock = new();

    private readonly Config _config;

    private readonly LogHandler Log;
    private readonly IDisposable _logger;
    private readonly WhisperFactory _factory;
    private readonly WhisperProcessor _processor;

    private readonly bool _isLanguageDetect;
    private string? _detectedLanguage;

    public WhisperCppASRService(Config config)
    {
        _config = config;
        Log = new LogHandler(("[#1]").PadRight(8, ' ') + " [WhisperCpp    ] ");

        lock (RuntimeSelectionLock)
        {
            if (_config.Subtitles.WhisperCppConfig.RuntimeLibraries.Count >= 1)
            {
                RuntimeOptions.RuntimeLibraryOrder = [.. _config.Subtitles.WhisperCppConfig.RuntimeLibraries];
            }
            else
            {
                RuntimeOptions.RuntimeLibraryOrder = [RuntimeLibrary.Cpu, RuntimeLibrary.CpuNoAvx]; // fallback to default
            }

            _logger = CanDebug
                ? LogProvider.AddLogger((level, s) => Log.Debug($"[Whisper.net] [{level.ToString()}] {s}"))
                : Disposable.Empty;

            if (CanDebug) Log.Debug($"Selecting whisper runtime libraries from ({string.Join(",", RuntimeOptions.RuntimeLibraryOrder)})");

#if WINDOWS
            _factory = WhisperFactory.FromPath(_config.Subtitles.WhisperCppConfig.GetModelFilePath(), _config.Subtitles.WhisperCppConfig.GetFactoryOptions());
#else
            try
            {
                _factory = WhisperFactory.FromPath(_config.Subtitles.WhisperCppConfig.GetModelFilePath(), _config.Subtitles.WhisperCppConfig.GetFactoryOptions());
            }
            catch (Exception e) when (e is DllNotFoundException or BadImageFormatException ||
                                      e is FileNotFoundException missing && string.IsNullOrEmpty(missing.FileName))
            {
                _logger.Dispose();
                bool isWindows = OperatingSystem.IsWindows();
                string platform = isWindows ? "Windows" : "Linux";
                string runtime = isWindows ? "win-x64" : "linux-x64";
                string prerequisites = isWindows
                    ? "install the Microsoft Visual C++ x64 runtime (MSVCP140.dll, VCRUNTIME140.dll and VCRUNTIME140_1.dll)."
                    : "verify libgomp.so.1, glibc >= 2.34 and libstdc++ (GLIBCXX >= 3.4.29) are available.";
                throw new InvalidOperationException(
                    $"Could not load the {platform} CPU Whisper native libraries in '{Path.Combine(AppContext.BaseDirectory, "runtimes", runtime)}'. " +
                    $"This package supplies CPU only; selected runtimes: {string.Join(", ", RuntimeOptions.RuntimeLibraryOrder)}. " +
                    $"Restore the complete {platform} package and {prerequisites}", e);
            }
#endif

            if (CanDebug) Log.Debug($"Selected whisper runtime library '{RuntimeOptions.LoadedLibrary}'");

            WhisperProcessorBuilder whisperBuilder = _factory.CreateBuilder();
            _processor = _config.Subtitles.WhisperCppConfig.ConfigureBuilder(_config.Subtitles.WhisperConfig, whisperBuilder).Build();
        }

        if (_config.Subtitles.WhisperCppConfig.IsEnglishModel)
        {
            _isLanguageDetect = false;
            _detectedLanguage = "en";
        }
        else
        {
            _isLanguageDetect = _config.Subtitles.WhisperConfig.LanguageDetection;
        }
    }

    public async ValueTask DisposeAsync()
    {
        await _processor.DisposeAsync();
        _factory.Dispose();
        _logger.Dispose();
    }

    public async IAsyncEnumerable<(string text, TimeSpan start, TimeSpan end, string language, IReadOnlyList<WordTiming>? words)> Do(MemoryStream waveStream, [EnumeratorCancellation] CancellationToken token)
    {
        // If language detection is on, pin the already-detected language onto this chunk (F-17 anti-drift), so a
        // later uncertain segment cannot drift to a foreign language. With per-segment detection on (T-10), the
        // language is NOT pinned: each segment auto-detects its own, transcribing mixed-language audio correctly.
        if (AsrLanguagePolicy.ShouldPinLanguage(_config.Subtitles.ASRPerSegmentLanguage, _isLanguageDetect, _detectedLanguage))
        {
            _processor.ChangeLanguage(_detectedLanguage);
        }

        await foreach (var result in _processor.ProcessAsync(waveStream, token).ConfigureAwait(false))
        {
            token.ThrowIfCancellationRequested();

            string text = result.Text.Trim(); // remove leading whitespace

            // Skip empty/blank segments (silence or hallucinated blanks) so they are not emitted as
            // empty subtitles.
            if (string.IsNullOrWhiteSpace(text))
            {
                continue;
            }

            // Remember the detected language only from a segment that actually produced text, so a silent
            // or music-only first chunk cannot lock the whole file to a wrongly-detected language (F-17).
            // Per-segment detection (T-10) never pins, so this capture is skipped when that toggle is on.
            if (!_config.Subtitles.ASRPerSegmentLanguage && _detectedLanguage is null && !string.IsNullOrEmpty(result.Language))
            {
                _detectedLanguage = result.Language;
            }

            // whisper.cpp path does not surface per-word timestamps here (F-19 targets faster-whisper); null words.
            yield return (text, result.Start, result.End, result.Language, null);
        }
    }
}

// https://github.com/Purfview/whisper-standalone-win
// Purfview's Stand-alone Faster-Whisper-XXL & Faster-Whisper
// Do not support official OpenAI Whisper version
public partial class FasterWhisperASRService : IASRService
{
    internal bool StrictAlignment { get; init; }
    internal bool CollectOmissionEvidence { get; init; }
    internal bool TargetedOmissions { get; init; }
    internal AsrVadDetector? TargetedOmissionVad { get; init; }
    internal bool TargetedOmissionClockTrusted { get; set; }
    internal bool CollectPhantomCandidates { get; init; }
    internal AsrOmissionEvidence? LastOmissionEvidence { get; private set; }
    internal IReadOnlyList<AsrPhantomCandidate>? LastPhantomCandidates { get; private set; }
    private readonly Config _config;
#if !WINDOWS
    private readonly bool _confirmProcessExit;
#endif
    private readonly ProcessPriorityClass _processPriority;

    public FasterWhisperASRService(Config config, Func<bool>? preferCpu = null, bool confirmProcessExit = false)
    {
        _config = config;
        _preferCpu = preferCpu;
#if !WINDOWS
        _confirmProcessExit = confirmProcessExit;
#endif
        _processPriority = config.Subtitles.FasterWhisperConfig.ProcessPriority;

        bool wordTimestamps = _config.Subtitles.WordTimestamps;
        _cmdBase = BuildCommand(_config.Subtitles.FasterWhisperConfig, _config.Subtitles.WhisperConfig, wordTimestamps: wordTimestamps);
        // CPU variant for the per-chunk background fallback (batch only). Built once; selected per chunk in Do.
        _cmdBaseCpu = preferCpu == null
            ? _cmdBase
            : BuildCommand(_config.Subtitles.FasterWhisperConfig, _config.Subtitles.WhisperConfig, forceCpu: true, wordTimestamps: wordTimestamps);

        if (_config.Subtitles.FasterWhisperConfig.IsEnglishModel)
        {
            // force English and disable auto-detection
            _isLanguageDetect = false;
            _manualLanguage = "en";
        }
        else
        {
            _isLanguageDetect = _config.Subtitles.WhisperConfig.LanguageDetection;
            _manualLanguage = _config.Subtitles.WhisperConfig.Language;
        }

        if (!_config.Subtitles.FasterWhisperConfig.UseManualModel)
        {
            WhisperConfig.EnsureModelsDirectory();
        }
    }

    private readonly Command _cmdBase;
    private readonly Command _cmdBaseCpu;
    private readonly Func<bool>? _preferCpu;
    private readonly bool _isLanguageDetect;
    private readonly string _manualLanguage;
    private string? _detectedLanguage;

    [GeneratedRegex("^Detected language '(.+)' with probability")]
    private static partial Regex LanguageReg { get; }

    [GeneratedRegex(@"^\[\d{2}:\d{2}\.\d{3} --> \d{2}:\d{2}\.\d{3}\] ")]
    private static partial Regex SubShortReg { get; } // [08:15.050 --> 08:16.450] Text

    [GeneratedRegex(@"^\[\d{2}:\d{2}:\d{2}\.\d{3} --> \d{2}:\d{2}:\d{2}\.\d{3}\] ")]
    private static partial Regex SubLongReg { get; } // [02:08:15.050 --> 02:08:16.450] Text

    [GeneratedRegex("^Operation finished in:")]
    private static partial Regex EndReg { get; }

    internal static bool IsSuccessfulAlignmentExit(int? exitCode, string? lastLine)
        => exitCode == 0 && lastLine != null && EndReg.Match(lastLine).Success;

    public ValueTask DisposeAsync()
    {
        return ValueTask.CompletedTask;
    }

    public static Command BuildCommand(FasterWhisperConfig config, WhisperConfig commonConfig, bool forceCpu = false, bool wordTimestamps = false)
    {
        string tempFolder = Path.GetTempPath();
        string enginePath = config.UseManualEngine ? config.ManualEnginePath! : FasterWhisperConfig.DefaultEnginePath;

        ArgumentsBuilder args = new();
        args.Add("--output_dir").Add(tempFolder);
        if (wordTimestamps)
        {
            // F-19: additionally emit a per-word-timestamp JSON side file (read after the run) so
            // re-segmentation can place cue boundaries on real word times. Only the JSON output +
            // --word_timestamps are added; the stdout SRT we parse is left untouched (Purfview r194.2:
            // --sentence does not affect JSON), and a missing/mismatched JSON degrades to character-proportion
            // timing (fail-soft). --word_timestamps alone does not enable SRT word-highlighting, so the stdout
            // cue lines the SubShortReg/SubLongReg parsers read are unchanged.
            args.Add("--output_format").Add("srt").Add("json");
            args.Add("--word_timestamps").Add("True");
        }
        else
        {
            args.Add("--output_format").Add("srt");
        }
        args.Add("--verbose").Add("True");
        args.Add("--beep_off");
        args.Add("--model").Add(config.Model);
        args.Add("--model_dir")
            .Add(config.UseManualModel ? config.ManualModelDir! : WhisperConfig.ModelsDirectory);

        if (config.IsEnglishModel)
        {
            args.Add("--language").Add("en");
        }
        else
        {
            if (commonConfig.Translate)
                args.Add("--task").Add("translate");

            if (!commonConfig.LanguageDetection)
                args.Add("--language").Add(commonConfig.Language);
        }

        // F-17/F-18: pass the user's initial prompt (--initial_prompt) to bias the language/script and casing at
        // the source. De-duplicated against ExtraArguments so an explicit --initial_prompt there wins; the
        // ArgumentsBuilder quotes the value, so a prompt with spaces is passed as one argument.
        if (!string.IsNullOrWhiteSpace(config.Prompt) &&
            !ContainsFlag(config.ExtraArguments ?? string.Empty, "--initial_prompt"))
        {
            args.Add("--initial_prompt").Add(config.Prompt);
        }

        string arguments = args.Build();

        // Append anti-hallucination decoding defaults (condition_on_previous_text off + more permissive
        // speech/VAD thresholds) BEFORE ExtraArguments so an explicit user value still wins, and de-duplicated
        // so no flag is ever passed twice (a duplicate/unknown flag would fail the whole faster-whisper run).
        if (config.AntiHallucination)
        {
            string anti = AntiHallucinationArgsFor(config.ExtraArguments);
            if (!string.IsNullOrWhiteSpace(anti))
            {
                arguments += $" {anti}";
            }
        }

        if (!string.IsNullOrWhiteSpace(config.ExtraArguments))
        {
            arguments += $" {config.ExtraArguments}";
        }

        if (forceCpu)
        {
            arguments = ForceCpuDevice(arguments);
        }

        Command cmd = Cli.Wrap(enginePath)
            .WithArguments(arguments)
            .WithValidation(CommandResultValidation.None);

        if (config.ProcessPriority != ProcessPriorityClass.Normal)
        {
            cmd = cmd.WithResourcePolicy(builder =>
                builder.SetPriority(config.ProcessPriority));
        }

        return cmd;
    }

    // Anti-hallucination / don't-drop-speech-under-music decoding defaults for faster-whisper-xxl. Deliberately
    // limited to widely-supported, standard flags so a default-on append cannot break the run on a user's build:
    //  - condition_on_previous_text False: the main repetition-loop driver (mirrors whisper.cpp NoContext, flip 1.5).
    //  - no_speech_threshold 0.4 (down from 0.6): stop discarding audible speech that co-occurs with music as silence.
    //  - vad_threshold 0.35 (down from ~0.45): more permissive VAD so music-masked speech is kept.
    internal static readonly (string Flag, string Value)[] AntiHallucinationFlags =
    [
        ("--condition_on_previous_text", "False"),
        ("--no_speech_threshold", "0.4"),
        ("--vad_threshold", "0.35"),
    ];

    /// <summary>
    /// Returns the anti-hallucination flags NOT already present (by flag name) in <paramref name="extraArguments"/>,
    /// as a single argument string (empty when the user already set them all). Matching is case-insensitive and
    /// handles both "--flag value" and "--flag=value" forms, so a default flag is never duplicated.
    /// </summary>
    public static string AntiHallucinationArgsFor(string? extraArguments)
    {
        string extra = extraArguments ?? string.Empty;
        List<string> parts = new();
        foreach ((string flag, string value) in AntiHallucinationFlags)
        {
            if (ContainsFlag(extra, flag))
            {
                continue;
            }
            parts.Add($"{flag} {value}");
        }
        return string.Join(' ', parts);
    }

    private static bool ContainsFlag(string arguments, string flag)
    {
        // A flag token is bounded by start/whitespace on the left and whitespace, '=' or end on the right.
        return Regex.IsMatch(arguments, $@"(^|\s){Regex.Escape(flag)}($|[\s=])", RegexOptions.IgnoreCase);
    }

    // Rewrites the faster-whisper args to run on CPU for the background fallback, keeping the rest of the
    // user's flags. Swaps the device to cpu and fixes GPU-only compute types (float16 / int8_float16 are not
    // valid on CPU in CTranslate2; map them to float32 / int8). Handles both the space and '=' arg forms
    // (--device cuda / --device=cuda). Rewrites only the parts OUTSIDE double-quoted segments, so a quoted
    // value such as --initial_prompt "..." is never touched. The two compute_type rules are independent
    // (each is anchored to --compute_type, so the float16 rule cannot match an int8_float16 token).
    private static string ForceCpuDevice(string arguments)
    {
        string[] segments = arguments.Split('"');
        bool anyDevice = false;

        // Even indices are outside double quotes; odd indices are inside a quoted value (leave untouched).
        for (int i = 0; i < segments.Length; i += 2)
        {
            string seg = segments[i];

            if (Regex.IsMatch(seg, @"--device[\s=]+\S+", RegexOptions.IgnoreCase))
            {
                anyDevice = true;
                seg = Regex.Replace(seg, @"--device[\s=]+\S+", "--device cpu", RegexOptions.IgnoreCase);
            }

            seg = Regex.Replace(seg, @"--compute_type[\s=]+int8_float16", "--compute_type int8", RegexOptions.IgnoreCase);
            seg = Regex.Replace(seg, @"--compute_type[\s=]+float16", "--compute_type float32", RegexOptions.IgnoreCase);

            segments[i] = seg;
        }

        string result = string.Join('"', segments);

        if (!anyDevice)
        {
            result = $"{result} --device cpu";
        }

        return result.Trim();
    }

    private static TimeSpan ParseTime(ReadOnlySpan<char> time, bool isLong)
    {
        if (isLong)
        {
            // 01:28:02.130
            // hh:mm:ss.fff
            int hours = int.Parse(time[..2]);
            int minutes = int.Parse(time[3..5]);
            int seconds = int.Parse(time[6..8]);
            int milliseconds = int.Parse(time[9..12]);
            return new TimeSpan(0, hours, minutes, seconds, milliseconds);
        }
        else
        {
            // 28:02.130
            // mm:ss.fff
            int minutes = int.Parse(time[..2]);
            int seconds = int.Parse(time[3..5]);
            int milliseconds = int.Parse(time[6..9]);
            return new TimeSpan(0, 0, minutes, seconds, milliseconds);
        }
    }

    public async IAsyncEnumerable<(string text, TimeSpan start, TimeSpan end, string language, IReadOnlyList<WordTiming>? words)> Do(MemoryStream waveStream, [EnumeratorCancellation] CancellationToken token)
    {
        LastOmissionEvidence = null;
        LastPhantomCandidates = null;
        FasterWhisperOmissionCapture.RunOutput? omissionOutput = CollectOmissionEvidence && _config.Subtitles.WordTimestamps
            ? new() : null;
        string tempFilePath = Path.GetTempFileName();
        // because no output option
        string outputFilePath = Path.ChangeExtension(tempFilePath, "srt");
        // F-19: faster-whisper also writes a per-word JSON here when --word_timestamps is on (see BuildCommand).
        string outputJsonPath = Path.ChangeExtension(tempFilePath, "json");

        // When word timing is on, buffer this chunk's cues (text/time still parsed from stdout exactly as before)
        // and attach words read from the JSON after the process exits — the JSON only exists once the run
        // completes. Cues then emit per chunk, which is invisible during playback because ASR runs ahead of the
        // play position. When off, the loop streams cues as before (byte-identical, null words).
        List<(string text, TimeSpan start, TimeSpan end, string language)>? buffered =
            _config.Subtitles.WordTimestamps ? new() : null;

        // HC-19: dispose the per-chunk force-kill CTS and its token registration. Do() runs once PER audio chunk,
        // and `token` lives for the whole ASR run, so a leaked registration + CTS per chunk accumulated into
        // hundreds of live objects on a multi-hour file. 'using' declarations dispose both when this async
        // iterator is disposed (i.e. when the consumer's await-foreach over Do() finishes this chunk).
        using CancellationTokenSource forceCts = new();
        using CancellationTokenRegistration forceReg = token.Register(() =>
        {
            // force kill if not exited when sending interrupt
            forceCts.CancelAfter(5000);
        });

        FlyleafLib.Plugins.OnlineVideoProcess? engine = null;
        try
        {
            // The file and any partial output belong to this chunk even if writing the input fails.
            await using (FileStream fileStream = new(tempFilePath, FileMode.Create, FileAccess.Write))
            {
                waveStream.WriteTo(fileStream);
            }

            string? lastLine = null;
            StringBuilder output = new(); // for error output
            Lock outputLock = new();
            bool oneSuccess = false;
            int? exitCode = null;

            // Per-segment detection (T-10): re-detect the language for every chunk instead of pinning the first
            // chunk's. Clearing the remembered language makes the stderr detection below capture this chunk's own
            // language, and the pin below is skipped so faster-whisper auto-detects per chunk.
            if (AsrLanguagePolicy.ShouldResetPerChunk(_config.Subtitles.ASRPerSegmentLanguage, _isLanguageDetect))
            {
                _detectedLanguage = null;
            }

            ArgumentsBuilder args = new();
            // Pin the already-detected language onto this chunk (F-17 anti-drift) unless per-segment detection is on.
            // ShouldPinLanguage is true only when _detectedLanguage is non-empty, so the null-forgiving cast is safe.
            if (AsrLanguagePolicy.ShouldPinLanguage(_config.Subtitles.ASRPerSegmentLanguage, _isLanguageDetect, _detectedLanguage))
            {
                args.Add("--language").Add(_detectedLanguage!);
            }
            args.Add(tempFilePath);
            string addedArgs = args.Build();

            // Per-chunk device selection: when the app reports the user is active, this chunk runs on CPU so
            // the GPU stays free. The chunk in flight always finishes on its chosen device — switching only
            // affects the next chunk, so nothing already computed is lost.
            Command baseCmd = _preferCpu?.Invoke() == true ? _cmdBaseCpu : _cmdBase;
            Command cmd = baseCmd.WithArguments($"{baseCmd.Arguments} {addedArgs}");

            IAsyncEnumerable<CommandEvent> events;
            if (StrictAlignment
#if !WINDOWS
                || _confirmProcessExit
#endif
                )
            {
                token.ThrowIfCancellationRequested();
                var processInfo = new ProcessStartInfo
                {
                    FileName = Path.GetFullPath(cmd.TargetFilePath),
                    Arguments = cmd.Arguments,
                    UseShellExecute = false,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    CreateNoWindow = true
                };
                if (StrictAlignment)
                {
                    processInfo.Environment["HF_HUB_OFFLINE"] = "1";
                    processInfo.Environment["TRANSFORMERS_OFFLINE"] = "1";
                }
                engine = FlyleafLib.Plugins.OnlineVideoProcess.StartEngine(processInfo, _processPriority);
                events = engine.ReadEngineEventsAsync(token);
            }
            else
                events = cmd.ListenAsync(Encoding.Default, Encoding.Default, forceCts.Token, token);

            await foreach (var cmdEvent in events)
            {
                token.ThrowIfCancellationRequested();
                if (cmdEvent is ExitedCommandEvent exited)
                    exitCode = exited.ExitCode;

                if (cmdEvent is StandardErrorCommandEvent stdErr)
                {
                    lock (outputLock)
                    {
                        output.AppendLine(stdErr.Text);
                    }

                    continue;
                }

                if (cmdEvent is not StandardOutputCommandEvent stdOut)
                {
                    continue;
                }

                string line = stdOut.Text;
                omissionOutput?.Observe(line);

                // process stdout
                if (!oneSuccess)
                {
                    lock (outputLock)
                    {
                        output.AppendLine(line);
                    }

                }
                if (string.IsNullOrEmpty(line))
                {
                    continue;
                }

                lastLine = line;

                if (_isLanguageDetect && _detectedLanguage == null)
                {
                    var match = LanguageReg.Match(line);
                    if (match.Success)
                    {
                        // HC-20: an unknown detected language name must not crash the run (the indexer threw
                        // KeyNotFoundException) — fall back to the manual/config language.
                        string languageName = match.Groups[1].Value;
                        _detectedLanguage = WhisperLanguage.LanguageToCode.TryGetValue(languageName, out var code)
                            ? code
                            : _manualLanguage;
                        continue;
                    }

                    // HC-20: only the detection line is consumed above. Previously EVERY line was swallowed until a
                    // detection line appeared — so with LanguageDetection=true AND --language pinned via
                    // ExtraArguments (faster-whisper then prints no "Detected language" line) all cues were dropped and
                    // the run "succeeded" empty. Fall through to parse subtitle lines; the yield below uses
                    // _manualLanguage while _detectedLanguage is still null.
                }

                bool isLong = false;

                Match subtitleMatch = SubShortReg.Match(line);
                if (!subtitleMatch.Success)
                {
                    subtitleMatch = SubLongReg.Match(line);
                    if (!subtitleMatch.Success)
                    {
                        continue;
                    }

                    isLong = true;
                }

                ReadOnlySpan<char> lineSpan = line.AsSpan();

                Range startRange = 1..10;
                Range endRange = 15..24;
                Range textRange = 26..;

                if (isLong)
                {
                    startRange = 1..13;
                    endRange = 18..30;
                    textRange = 32..;
                }

                TimeSpan start = ParseTime(lineSpan[startRange], isLong);
                TimeSpan end = ParseTime(lineSpan[endRange], isLong);
                // because some languages have leading spaces
                string text = lineSpan[textRange].Trim().ToString();
                if (string.IsNullOrWhiteSpace(text))
                {
                    continue;
                }

                // HC-20: fall back to _manualLanguage when detection produced nothing (null) so a cue never carries a null language.
                string cueLanguage = _isLanguageDetect ? (_detectedLanguage ?? _manualLanguage) : _manualLanguage;
                if (buffered != null)
                    buffered.Add((text, start, end, cueLanguage)); // F-19: words attached after the run (below)
                else
                    yield return (text, start, end, cueLanguage, null);

                if (!oneSuccess)
                {
                    oneSuccess = true;
                }
            }

            if (StrictAlignment && !IsSuccessfulAlignmentExit(exitCode, lastLine))
                throw new InvalidDataException($"Faster Whisper did not complete alignment transcription (exit code {exitCode?.ToString() ?? "unknown"}).")
                {
                    Data =
                    {
                        ["whisper_command"] = cmd.CommandToText(),
                        ["whisper_output"] = output.ToString()
                    }
                };

            // Keep regular recognition streaming semantics. Its buffered cues are emitted before
            // the sentinel check, and unavailable words fall back to proportional timings.
            if (buffered != null)
            {
                if (CollectPhantomCandidates && IsSuccessfulAlignmentExit(exitCode, lastLine))
                    LastPhantomCandidates = FasterWhisperPhantomCandidates.Read(outputJsonPath, buffered,
                        AudioReader.PcmSampleCount(waveStream));
                IReadOnlyList<IReadOnlyList<WordTiming>>? segmentWords = StrictAlignment
                    ? SrtAlignmentAudioSource.ReadWordEvidence(outputJsonPath, buffered)
                    : TryReadWordTimings(outputJsonPath, buffered.Count);
                for (int i = 0; i < buffered.Count; i++)
                {
                    (string text, TimeSpan start, TimeSpan end, string language) cue = buffered[i];
                    yield return (cue.text, cue.start, cue.end, cue.language, segmentWords?[i]);
                }
            }

            // validate if success
#if !WINDOWS
            if (exitCode.GetValueOrDefault() != 0 || lastLine == null || !EndReg.Match(lastLine).Success)
            {
                throw new InvalidOperationException($"Failed to execute faster-whisper (exit code {exitCode}).")
#else
            if (lastLine == null || !EndReg.Match(lastLine).Success)
            {
                throw new InvalidOperationException("Failed to execute faster-whisper")
#endif
                {
                    Data =
                    {
                        ["whisper_command"] = cmd.CommandToText(),
                        ["whisper_output"] = output.ToString()
                    }
                };

            }

            // A has already been delivered exactly as before. Diagnostics reuse the selected chunk command,
            // language and PCM, leaving the first pass and normal subtitle pipeline independent.
            if (omissionOutput is not null && (!TargetedOmissions || TargetedOmissionClockTrusted) &&
                IsSuccessfulAlignmentExit(exitCode, lastLine))
                LastOmissionEvidence = await FasterWhisperOmissionCapture.CaptureAsync(baselineCommand: baseCmd,
                    baselineWave: waveStream, nativeBaselinePath: outputJsonPath, baselineOutput: omissionOutput,
                    language: _isLanguageDetect ? _detectedLanguage : _manualLanguage, priority: _processPriority,
                    token: token, targeted: TargetedOmissions, targetedVad: TargetedOmissionVad).ConfigureAwait(false);
        }
        finally
        {
            if (engine is not null)
            {
                try { await engine.DisposeEngineAsync().ConfigureAwait(false); }
                catch (Exception stopFailure)
                {
                    throw new EngineProcessDrainException("Could not confirm that FasterWhisper stopped. Retry shutdown before starting another job.",
                        stopFailure, async () =>
                        {
                            await engine.DisposeEngineAsync().ConfigureAwait(false);
                            CleanupChunkFiles();
                        });
                }
            }
            CleanupChunkFiles();
        }

        void CleanupChunkFiles()
        {
            // delete tmp wave
            if (File.Exists(tempFilePath))
            {
                File.Delete(tempFilePath);
            }
            // delete output srt
            if (File.Exists(outputFilePath))
            {
                File.Delete(outputFilePath);
            }
            // F-19: delete the per-word JSON side file (written only when --word_timestamps was on)
            if (File.Exists(outputJsonPath))
            {
                File.Delete(outputJsonPath);
            }
        }
    }

    // F-19: read faster-whisper's per-word JSON (segments[].words[].{start,end,word}) into one word list per
    // segment, in file order. Returns null (→ character-proportion timing, fail-soft) if the file is missing,
    // unparseable, or its segment count does not match the cues parsed from stdout (so words are never
    // mis-attached). Word start/end are chunk-relative seconds, matching the stdout cue times.
    private static IReadOnlyList<IReadOnlyList<WordTiming>>? TryReadWordTimings(string jsonPath, int expectedSegments)
    {
        try
        {
            if (!File.Exists(jsonPath))
                return null;

            using System.Text.Json.JsonDocument doc = System.Text.Json.JsonDocument.Parse(File.ReadAllText(jsonPath));
            if (!doc.RootElement.TryGetProperty("segments", out System.Text.Json.JsonElement segments) ||
                segments.ValueKind != System.Text.Json.JsonValueKind.Array)
                return null;

            List<IReadOnlyList<WordTiming>> perSegment = new(segments.GetArrayLength());
            foreach (System.Text.Json.JsonElement seg in segments.EnumerateArray())
            {
                List<WordTiming> words = [];
                if (seg.TryGetProperty("words", out System.Text.Json.JsonElement wordsEl) &&
                    wordsEl.ValueKind == System.Text.Json.JsonValueKind.Array)
                {
                    foreach (System.Text.Json.JsonElement w in wordsEl.EnumerateArray())
                    {
                        if (!w.TryGetProperty("start", out System.Text.Json.JsonElement ws) ||
                            !w.TryGetProperty("end", out System.Text.Json.JsonElement we) ||
                            ws.ValueKind != System.Text.Json.JsonValueKind.Number ||
                            we.ValueKind != System.Text.Json.JsonValueKind.Number)
                            continue;

                        string wordText = w.TryGetProperty("word", out System.Text.Json.JsonElement wt) &&
                                          wt.ValueKind == System.Text.Json.JsonValueKind.String
                            ? wt.GetString() ?? string.Empty
                            : string.Empty;

                        words.Add(new WordTiming(
                            wordText,
                            TimeSpan.FromSeconds(ws.GetDouble()),
                            TimeSpan.FromSeconds(we.GetDouble())));
                    }
                }
                perSegment.Add(words);
            }

            // Only trust words when the JSON segmentation lines up 1:1 with the stdout cues (same run).
            return perSegment.Count == expectedSegments ? perSegment : null;
        }
        catch
        {
            return null; // fail-soft: any IO/parse error degrades to character-proportion timing
        }
    }
}

public class SubtitleASRData
{
    public required string Text { get; init; }
    public required TimeSpan StartTime { get; init; }
    public required TimeSpan EndTime { get; init; }

#if DEBUG
    public required int ChunkNo { get; init; }
    public required TimeSpan StartTimeChunk { get; init; }
    public required TimeSpan EndTimeChunk { get; init; }
#endif

    public TimeSpan Duration => EndTime - StartTime;

    // ISO6391
    // ref: https://github.com/openai/whisper/blob/main/whisper/tokenizer.py#L10
    public required string Language { get; init; }

    // F-19: per-word timestamps for this cue (faster-whisper), in absolute media time, or null when unavailable.
    // Consumed by re-segmentation to place cue boundaries on real word times instead of character proportion.
    public IReadOnlyList<WordTiming>? Words { get; init; }

    // F-19 slice 2: VAD speech segments for this cue's chunk (absolute media time), or null when VAD is off /
    // unavailable. Consumed by re-segmentation to snap cue boundaries onto pauses. Chunk-scoped (the whole chunk's
    // segments are attached to every cue from that chunk; re-segmentation only uses the ones inside a cue's span).
    public IReadOnlyList<SpeechSegment>? Speech { get; init; }
}
