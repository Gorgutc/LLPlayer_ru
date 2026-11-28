using System.Linq;
using FlyleafLib.MediaPlayer.SpeechSeparation;

namespace FlyleafLib.MediaPlayer.Batch;

#nullable enable

public sealed class BatchAsrTranscriber : IBatchAsrTranscriber
{
    private readonly Config _batchConfig;
    private readonly Func<bool>? _preferCpu;
    private readonly bool _preferRussianAudio;
    private readonly Func<string, int?>? _forcedStreamIndexResolver;
    private readonly bool _confirmProcessExit;
    private readonly bool _forRecognition;
    private readonly bool _strictExplicitStream;
    private readonly bool _detectAsrOmissions;
    private readonly bool _targetedAsrOmissions;
    private readonly HtDemucsSpeechSeparator? _speechSeparator;

    /// <param name="preferCpu">Optional per-chunk device policy for faster-whisper: when it returns true the
    /// NEXT audio chunk is transcribed on CPU instead of GPU (the chunk in flight finishes on its current
    /// device, so nothing computed is lost). Null = always use the configured device.</param>
    /// <param name="preferRussianAudio">When true, a file that has a Russian-tagged audio track has that track
    /// transcribed (so ASR yields Russian and translation is skipped) before falling back to the configured
    /// language order.</param>
    /// <param name="forcedStreamIndexResolver">Optional per-file manual audio-track override: given the media
    /// path, returns the audio stream index to force (or null for automatic selection).</param>
    /// <param name="confirmProcessExit">Verify the external engine's process lifetime for GPU-coordinated runs.</param>
    /// <param name="forRecognition">Preserve interactive ASR settings instead of applying batch defaults.</param>
    /// <param name="strictExplicitStream">Use only the requested audio stream and a finite local source.</param>
    /// <param name="speechSeparator">A configured separator supplied by a host that owns GPU admission.</param>
    public BatchAsrTranscriber(
        Config sourceConfig,
        Func<bool>? preferCpu = null,
        bool preferRussianAudio = false,
        Func<string, int?>? forcedStreamIndexResolver = null,
        bool confirmProcessExit = false,
        bool forRecognition = false,
        bool strictExplicitStream = false,
        HtDemucsSpeechSeparator? speechSeparator = null,
        bool detectAsrOmissions = false,
        bool targetedAsrOmissions = false)
    {
        _batchConfig = forRecognition
            ? BatchSubtitleConfigSnapshot.CreateForRecognition(sourceConfig)
            : BatchSubtitleConfigSnapshot.Create(sourceConfig);
        _preferCpu = preferCpu;
        _preferRussianAudio = preferRussianAudio;
        _forcedStreamIndexResolver = forcedStreamIndexResolver;
        _confirmProcessExit = confirmProcessExit;
        _forRecognition = forRecognition;
        _strictExplicitStream = strictExplicitStream;
        _detectAsrOmissions = detectAsrOmissions;
        _targetedAsrOmissions = targetedAsrOmissions;
        _speechSeparator = _batchConfig.Subtitles.ASRSpeechSeparation ? speechSeparator : null;
        ValidateAsrConfig(_batchConfig);
    }

    /// <summary>
    /// True when the configured ASR engine loads its native CRT in-process and therefore needs the VC++
    /// redistributable preflight: whisper.cpp (via Whisper.net). faster-whisper is a self-contained external
    /// exe and is intentionally NOT gated. Pure predicate so the host can preflight
    /// <see cref="VcRedistChecker.IsRuntimePresent"/> and surface a clean, actionable known-error BEFORE
    /// constructing the transcriber, instead of the constructor throwing into a generic "unknown error" popup.
    /// Mirrors the same engine gate the constructor's <see cref="ValidateAsrConfig"/> applies.
    /// </summary>
    public static bool RequiresVcRedistPreflight(Config config)
    {
        ArgumentNullException.ThrowIfNull(config);
#if WINDOWS
        return config.Subtitles.ASREngine == SubASREngineType.WhisperCpp;
#else
        return false;
#endif
    }

    public Task<BatchAsrResult> TranscribeAsync(
        string mediaPath,
        CancellationToken token,
        IProgress<BatchAsrProgress>? asrProgress = null)
        => Task.Run(() => Transcribe(mediaPath, token, asrProgress), token);

    /// <summary>Runs a detached local source with the exact selected stream and optional playhead.</summary>
    public Task<BatchAsrResult> TranscribeSelectedAsync(string mediaPath, int? streamIndex, TimeSpan startTime,
        int? slot, PauseToken pause, CancellationToken token, IProgress<BatchAsrProgress>? asrProgress = null,
        Language? sourceLanguage = null)
    {
        if (slot is < 0 or > 1) throw new ArgumentOutOfRangeException(nameof(slot));
        if (startTime < TimeSpan.Zero) throw new ArgumentOutOfRangeException(nameof(startTime));

        return Task.Run(() =>
        {
            Config localConfig = BatchSubtitleConfigSnapshot.CreateForSelectedSource(_batchConfig, _forRecognition, sourceLanguage);
            localConfig.Demuxer.FormatOpt["protocol_whitelist"] = "file";
            MediaAudioProbeResult audio = new MediaAudioProbe(localConfig).Probe(mediaPath, token, streamIndex, strictSource: true);
            if (sourceLanguage != null)
                audio = audio with { Language = sourceLanguage, LanguageTagged = true };
            return TranscribeInternal(localConfig, audio, token, asrProgress, startTime, slot, pause);
        }, token);
    }

    private BatchAsrResult Transcribe(string mediaPath, CancellationToken token, IProgress<BatchAsrProgress>? asrProgress)
    {
        int? forced = _forcedStreamIndexResolver?.Invoke(mediaPath);
        MediaAudioProbeResult audio = new MediaAudioProbe(_batchConfig)
            .Probe(mediaPath, token, forced, _preferRussianAudio, strictSource: _strictExplicitStream);

        return TranscribeInternal(_batchConfig, audio, token, asrProgress);
    }

    private BatchAsrResult TranscribeInternal(
        Config batchConfig,
        MediaAudioProbeResult audio,
        CancellationToken token,
        IProgress<BatchAsrProgress>? asrProgress,
        TimeSpan startTime = default,
        int? slot = null,
        PauseToken pause = default)
    {
        List<SubtitleData> subtitles = [];
        Language sourceLanguage = ResolveInitialSourceLanguage(batchConfig, audio);
        Language selectedAudioLanguage = GetKnownLanguage(audio.Language?.ISO6391);

        using var separated = _speechSeparator is not null && _preferCpu?.Invoke() != true
            ? _speechSeparator.TrySeparateAsync(audio.MediaPath, audio.StreamIndex, audio.Duration, token)
                .GetAwaiter().GetResult()
            : null;
        token.ThrowIfCancellationRequested();

        bool interactive = slot.HasValue;
        using AudioReader reader = new(batchConfig, slot.GetValueOrDefault(), _preferCpu,
            enableVadSnapping: interactive && batchConfig.Subtitles.VadCueSnapping, confirmProcessExit: _confirmProcessExit,
            detectAsrOmissions: _detectAsrOmissions, targetedAsrOmissions: _targetedAsrOmissions)
        {
            // An already separated Whisper input has no independent original view at this sample clock.
            SeparatePhantomEvidence = separated is null && _speechSeparator is { } evidenceSeparator
                ? (pcm, cancellation) => _preferCpu?.Invoke() == true
                    ? Task.FromResult<short[]?>(null)
                    : evidenceSeparator.TrySeparateAsrEvidenceAsync(pcm, cancellation)
                : null,
            ObserveSuppressedLanguage = language => sourceLanguage = ResolveReportedSourceLanguage(sourceLanguage,
                selectedAudioLanguage, GetKnownLanguage(language))
        };
        if (separated is null)
            reader.Open(audio.MediaPath, audio.StreamIndex, audio.MediaType, token);
        else
            reader.Open(separated.WavePath, 0, MediaType.Audio, token);
        token.ThrowIfCancellationRequested();

        reader.ReadAll(startTime, data =>
        {
            if (token.IsCancellationRequested)
                return;

            int firstNewCue = subtitles.Count;
            Language asrLanguage = GetKnownLanguage(data.Language);
            sourceLanguage = ResolveReportedSourceLanguage(sourceLanguage, selectedAudioLanguage, asrLanguage);

            if (interactive)
            {
                string text = batchConfig.Subtitles.FixAllCaps ? SubtitleCaseFixer.FixAllCaps(data.Text) : data.Text;
                var segments = batchConfig.Subtitles.ResegmentSubtitles
                    ? SubtitleSegmenter.Resegment(text, data.StartTime, data.EndTime,
                        batchConfig.Subtitles.SubtitleSegmentOptions, data.Words, data.Speech)
                    : [(text, data.StartTime, data.EndTime)];
                foreach (var (textSegment, start, end) in segments)
                    AddCue(textSegment, start, end);
            }
            else
            {
                AddCue(data.Text, data.StartTime, data.EndTime);
            }

            // Stream per-segment progress so the UI shows live feedback during the (otherwise opaque) ASR.
            asrProgress?.Report(new BatchAsrProgress(
                audio.MediaPath,
                subtitles.Count,
                data.Text,
                data.EndTime,
                audio.Duration,
                interactive ? subtitles.GetRange(firstNewCue, subtitles.Count - firstNewCue) : null,
                interactive ? sourceLanguage : null));

            void AddCue(string text, TimeSpan start, TimeSpan end)
            {
                subtitles.Add(new SubtitleData
                {
                    Index = subtitles.Count,
                    Text = text,
                    StartTime = start,
                    EndTime = end,
                    Language = asrLanguage,
#if DEBUG
                    ChunkNo = data.ChunkNo,
                    StartTimeChunk = data.StartTimeChunk,
                    EndTimeChunk = data.EndTimeChunk,
#endif
                });
            }
        }, token, pause);
        token.ThrowIfCancellationRequested();

        subtitles = subtitles.OrderBy(s => s.StartTime).ToList();

        // F-18: normalize ALL-CAPS ASR artifacts to sentence-case (gated). Engine-agnostic, applied before
        // re-segmentation so the split cues carry the corrected casing.
        if (!interactive && batchConfig.Subtitles.FixAllCaps)
        {
            foreach (SubtitleData s in subtitles)
            {
                if (!string.IsNullOrEmpty(s.Text))
                    s.Text = SubtitleCaseFixer.FixAllCaps(s.Text);
            }
        }

        // Re-segment over-long Whisper cues into short, capped-line cues (proportional timings) so a single
        // subtitle does not fill the frame. Engine-agnostic, gated by the config toggle. Cues that already fit
        // pass through unchanged.
        if (!interactive && batchConfig.Subtitles.ResegmentSubtitles)
        {
            SubtitleSegmentOptions segOpt = batchConfig.Subtitles.SubtitleSegmentOptions;
            subtitles = subtitles
                .SelectMany(s => SubtitleSegmenter
                    .Resegment(s.Text ?? string.Empty, s.StartTime, s.EndTime, segOpt)
                    .Select(c => new SubtitleData
                    {
                        Text = c.Text,
                        StartTime = c.Start,
                        EndTime = c.End,
                        // Split cues inherit the parent cue's per-cue metadata (T-10 ASR language + F-03 speaker +
                        // F-16 per-line dub voice); otherwise re-segmentation silently drops it. Inert today (the
                        // dub voice is assigned later in the sidebar, on already-segmented cues).
                        Language = s.Language,
                        SpeakerId = s.SpeakerId,
                        AssignedVoiceId = s.AssignedVoiceId,
#if DEBUG
                        ChunkNo = s.ChunkNo,
                        StartTimeChunk = s.StartTimeChunk,
                        EndTimeChunk = s.EndTimeChunk,
#endif
                    }))
                .ToList();
        }

        for (int i = 0; i < subtitles.Count; i++)
        {
            subtitles[i].Index = i;
        }

        return new BatchAsrResult(subtitles, sourceLanguage) { OmissionReport = reader.OmissionReport };
    }

    internal static Language ResolveInitialSourceLanguage(Config batchConfig, MediaAudioProbeResult audio)
    {
        if (UsesEnglishOnlyModel(batchConfig))
            return Language.English;

        Language audioLanguage = GetKnownLanguage(audio.Language?.ISO6391);
        if (audioLanguage != Language.Unknown)
            return audioLanguage;

        return GetInitialSourceLanguage(batchConfig);
    }

    internal static Language ResolveReportedSourceLanguage(
        Language current,
        Language selectedAudioLanguage,
        Language asrReportedLanguage)
    {
        if (selectedAudioLanguage != Language.Unknown)
        {
            if (current != Language.Unknown && current != selectedAudioLanguage)
                return current;

            return selectedAudioLanguage;
        }

        return asrReportedLanguage != Language.Unknown ? asrReportedLanguage : current;
    }

    private static Language GetInitialSourceLanguage(Config batchConfig)
    {
        if (UsesEnglishOnlyModel(batchConfig))
            return Language.English;

        if (!batchConfig.Subtitles.WhisperConfig.LanguageDetection)
            return GetKnownLanguage(batchConfig.Subtitles.WhisperConfig.Language);

        return Language.Unknown;
    }

    private static bool UsesEnglishOnlyModel(Config batchConfig)
    {
        return (batchConfig.Subtitles.ASREngine == SubASREngineType.WhisperCpp &&
                batchConfig.Subtitles.WhisperCppConfig.IsEnglishModel)
               || (batchConfig.Subtitles.ASREngine == SubASREngineType.FasterWhisper &&
                   batchConfig.Subtitles.FasterWhisperConfig.IsEnglishModel);
    }

    private static Language GetKnownLanguage(string? language)
    {
        if (string.IsNullOrWhiteSpace(language))
            return Language.Unknown;

        Language resolved = Language.Get(language);

        return resolved == Language.Unknown ? Language.Unknown : resolved;
    }

    private static void ValidateAsrConfig(Config config)
    {
        if (config.Subtitles.ASREngine == SubASREngineType.WhisperCpp)
        {
            // Same VC++ preflight as the interactive path (SubtitlesASR.CanExecute): whisper.cpp loads its
            // native runtime in-process, so without the redistributable the load aborts the whole process.
            // Defense in depth — the batch dialog VM already preflights this via RequiresVcRedistPreflight and
            // surfaces a clean known-error before constructing the transcriber, so this throw is only a backstop
            // for any other caller. faster-whisper (external exe) is not checked.
#if WINDOWS
            if (!VcRedistChecker.IsRuntimePresent(out _))
                throw new InvalidOperationException(VcRedistChecker.BuildMissingMessage("Speech-to-text (whisper.cpp)"));
#endif

            if (config.Subtitles.WhisperCppConfig.Model == null)
                throw new InvalidOperationException("whisper.cpp model is not set. Please download it from the settings.");

            if (!File.Exists(config.Subtitles.WhisperCppConfig.GetModelFilePath()))
            {
                throw new InvalidOperationException(
#if WINDOWS
                    $"whisper.cpp model file '{config.Subtitles.WhisperCppConfig.Model.ModelFileName}' does not exist in the folder. Please download it from the settings.");
#else
                    $"whisper.cpp model file does not exist: '{config.Subtitles.WhisperCppConfig.GetModelFilePath()}'. Place the selected ggml model at this path.");
#endif
            }

            return;
        }

        if (config.Subtitles.ASREngine == SubASREngineType.FasterWhisper)
        {
#if WINDOWS
            if (config.Subtitles.FasterWhisperConfig.UseManualEngine)
            {
                if (!File.Exists(config.Subtitles.FasterWhisperConfig.ManualEnginePath))
                    throw new InvalidOperationException("faster-whisper engine does not exist in the manual path.");
            }
            else if (!File.Exists(FasterWhisperConfig.DefaultEnginePath))
            {
                throw new InvalidOperationException("faster-whisper engine is not downloaded. Please download it from the settings.");
            }
#else
            if (!config.Subtitles.FasterWhisperConfig.ValidateEngine(out string error))
                throw new InvalidOperationException(error);
#endif

            if (config.Subtitles.FasterWhisperConfig.UseManualModel &&
                !Directory.Exists(config.Subtitles.FasterWhisperConfig.ManualModelDir))
            {
                throw new InvalidOperationException("faster-whisper manual model directory does not exist.");
            }
        }
    }
}
