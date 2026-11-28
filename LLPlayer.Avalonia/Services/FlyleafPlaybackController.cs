using FlyleafLib.MediaPlayer.Translation;
using System.ComponentModel;
using System.Runtime.CompilerServices;
using FlyleafLib;
using FlyleafLib.MediaFramework.MediaStream;
using FlyleafLib.MediaPlayer;
using FlyleafLib.MediaPlayer.Diarization;
using LLPlayer.Core.Services.Diarization;
using FlyleafLib.Plugins;
using LLPlayer.Core.Services;
using WpfKey = System.Windows.Input.Key;

namespace LLPlayer.Avalonia.Services;

/// <summary>
/// <see cref="IPlaybackController"/> over a real FlyleafLib <see cref="Player"/>. Engine property changes arrive on
/// arbitrary threads and are re-raised on the UI thread (through <see cref="IUIDispatcher"/>); cross-thread engine
/// collections are read through <see cref="CollectionSyncBridge"/>.
/// </summary>
public sealed partial class FlyleafPlaybackController : IPlaybackController, IRecognitionController, IDisposable, IAsyncDisposable
{
    sealed record NativeMediaOpen(long RequestId, int Epoch);
    readonly AsyncLocal<int> appMediaOpenEpoch = new();
    readonly object mediaOpenInterruption = new();
    int interruptibleAppEpoch;
    int cancelableAppEpoch;
    volatile NativeMediaOpen? latestNativeOpen;
    int mediaOpenEpoch;
    readonly Player player;
    readonly IUIDispatcher? ui;
    readonly CollectionSyncBridge bridge;
    readonly IDisposable?[] cueWatchers = new IDisposable?[2];
    readonly PropertyChangedEventHandler playerChanged, audioChanged, primaryDataChanged, secondaryDataChanged, primaryManagerChanged, secondaryManagerChanged, recognitionSlotChanged, subConfigChanged, primaryBitmapPositionChanged, secondaryBitmapPositionChanged;
    readonly HashSet<SubtitleData>[] observedCues = [[], []];
    readonly int[] cueNotificationPending = new int[2];
    readonly PropertyChangedEventHandler[] cueChanged = new PropertyChangedEventHandler[2];
    bool sentenceAvailable;
    bool disposed;
    public RecognitionActions Recognition { get; }
    public RecognitionSettingsStore? RecognitionStore { get; set; }
    public string? RecognitionWarning { get; set; }
    public RecognitionSettings RecognitionSettings => RecognitionSettings.FromConfig(player.Config.Subtitles);
    public string RecognitionStatus
    {
        get
        {
            string hostStatus = ControlRecognitionStatus;
            if (hostStatus.Length > 0) return hostStatus;
            return $"ASR: {(Recognition.IsWaitingForGpu ? "waiting for GPU" : player.IsASRRunning ? player.IsASRPaused ? "paused" : "running" : "idle")} · Primary: {(player.Subtitles[0].EnabledASR ? "ASR" : "subtitles")}, {(player.SubtitlesManager[0].IsLoading ? "loading" : "ready")}, {GetCues(0).Count} cues · Secondary: {(player.Subtitles[1].EnabledASR ? "ASR" : "subtitles")}, {(player.SubtitlesManager[1].IsLoading ? "loading" : "ready")}, {GetCues(1).Count} cues";
        }
    }
    public Task StartRecognitionAsync(int slot, bool detectAsrOmissions = true)
        => controlAsrPaths is { } paths
            ? StartControlRecognitionAsync(CaptureControlRecognitionInput(slot, detectAsrOmissions), paths)
            : StartNativeRecognitionWithOmissionSourceAsync(slot, detectAsrOmissions);
    public Task CancelRecognitionAsync(int slot)
    {
        if (slot is < 0 or > 1) throw new ArgumentOutOfRangeException(nameof(slot));
        Task<Guid?>? accepted;
        ControlRecognitionSlot? detached = null;
        ControlRecognitionSlot? stopping = null;
        lock (controlRecognitionGate)
        {
            ControlRecognitionSlot? attachment = controlRecognition[slot];
            ControlRecognitionSlot? other = controlRecognition[(slot + 1) % 2];
            if (attachment != null && other != null && ReferenceEquals(attachment.Run, other.Run)
                && !other.Observation.IsCancellationRequested)
            {
                detached = attachment;
                attachment.Observation.Cancel();
            }
            else if (attachment != null)
            {
                stopping = attachment;
                attachment.Run.StopRequested = true;
                if (!attachment.Run.Finished.Task.IsCompleted)
                    attachment.Run.Preparation.Cancel();
            }
            accepted = attachment?.Run.Job.Task ?? controlOcr[slot]?.Job.Task;
        }
        if (detached != null) return DetachSharedControlRecognitionAsync(detached);
        if (stopping != null && controlAsrPaths is { } recognitionPaths)
            return CancelControlRecognitionSlotAsync(stopping, recognitionPaths);
        return controlRecognitionPaths is { } paths && accepted != null
            ? CancelControlRecognitionAsync(accepted, paths) : Recognition.CancelAsync(slot);
    }
    public Task OcrRecognitionAsync(int slot)
        => controlRecognitionPaths is { } paths && CaptureControlOcrInput(slot) is { } input
            ? RunControlOcrAsync(input, paths) : Recognition.OcrAsync(slot);
    public Task ToggleRecognitionPauseAsync()
    {
        ControlRecognitionRun[] runs;
        lock (controlRecognitionGate) runs = controlRecognition.OfType<ControlRecognitionSlot>().Select(slot => slot.Run).Distinct().ToArray();
        return controlAsrPaths is { } paths && runs.Length > 0
            ? ToggleControlRecognitionPauseAsync(runs, paths) : Recognition.TogglePauseAsync();
    }
    public void BeginRecognitionShutdown() => Recognition.BeginShutdown();
    public Task DrainRecognitionAsync() => Recognition.DrainAsync();
    public void ResumeRecognitionAfterFailedShutdown() => Recognition.ResumeAfterFailedShutdown();
    public Task SaveRecognitionSettingsAsync(RecognitionSettings settings, RecognitionSettingsStore store)
    {
        RecognitionSettings detached = settings.Clone();
        return ApplyRecognitionSettingsAsync(_ => detached, store);
    }

    internal Task ApplyPersistedRecognitionSettingsAsync(Func<CancellationToken, RecognitionSettings> load)
        => ApplyRecognitionSettingsAsync(load, store: null);

    Task ApplyRecognitionSettingsAsync(Func<CancellationToken, RecognitionSettings> load, RecognitionSettingsStore? store)
    {
        // Fallback languages have one editor in Playback settings. A model draft cannot restore older values.
        return Recognition.MutateIfIdleAsync(token =>
        {
            RecognitionSettings detached = load(token);
            RecognitionSettings current = RecognitionSettings.FromConfig(player.Config.Subtitles);
            detached.OcrPrimaryLanguage = current.OcrPrimaryLanguage;
            detached.OcrSecondaryLanguage = current.OcrSecondaryLanguage;
            detached.OcrSecondarySame = current.OcrSecondarySame;
            store?.Save(detached);
            PublishLanguageConfiguration(() => detached.Apply(player.Config.Subtitles));
            Recognition.CancelPendingStarts();
        });
    }

    public FlyleafPlaybackController(Player player, IUIDispatcher? ui, CollectionSyncBridge bridge, GpuWorkCoordinator? gpuCoordinator = null)
        : this(player, ui, bridge, gpuCoordinator, ReadDiarizationSetup)
    {
    }

    internal FlyleafPlaybackController(Player player, IUIDispatcher? ui, CollectionSyncBridge bridge, GpuWorkCoordinator? gpuCoordinator,
        Func<(IDiarizationEngine Engine, bool UseGpu)> configureDiarization)
    {
        this.player = player;
        this.ui = ui;
        this.bridge = bridge;
        this.configureDiarization = configureDiarization;
        diarizationCoordinator = gpuCoordinator ?? new GpuWorkCoordinator();
        diarization = new DiarizationWorkflow(diarizationCoordinator);
        diarizationCoordinator.Changed += OnDiarizationCoordinatorChanged;
        Recognition = new RecognitionActions(new PlayerRecognitionBackend(player), LanguageResources.AcquireUse, gpuCoordinator);
        srtAlignment = new(gpuCoordinator, LanguageResources);
        Recognition.GpuWaitChanged += OnGpuWaitChanged;

        playerChanged = (_, e) => OnPlayerChanged(e.PropertyName);
        audioChanged = (_, e) =>
        {
            if (e.PropertyName is nameof(FlyleafLib.MediaPlayer.Audio.IsOpened) or nameof(FlyleafLib.MediaPlayer.Audio.StreamIndex))
            {
                Interlocked.Increment(ref controlAudioRevision);
                Recognition.CancelStaleStarts();
                QueueDiarizationValidation();
                QueueSrtAlignmentValidation();
                Raise(nameof(RecognitionStatus));
            }
            if (e.PropertyName is nameof(FlyleafLib.MediaPlayer.Audio.Volume) or nameof(FlyleafLib.MediaPlayer.Audio.Mute))
                Raise(e.PropertyName);
        };
        primaryDataChanged = (_, e) => OnSubsDataChanged(0, e.PropertyName);
        secondaryDataChanged = (_, e) => OnSubsDataChanged(1, e.PropertyName);
        primaryManagerChanged = (_, e) =>
        {
            if (e.PropertyName == nameof(SubManager.CurrentIndex))
                Raise(nameof(PrimaryCueIndex));
            if (e.PropertyName == nameof(SubManager.IsLoading))
            {
                Raise(nameof(RecognitionStatus));
                QueueDiarizationValidation();
                QueueSrtAlignmentValidation();
            }
            if (e.PropertyName == nameof(SubManager.Language)) Raise("SubtitleLanguage");
        };
        secondaryManagerChanged = (_, e) =>
        {
            if (e.PropertyName == nameof(SubManager.CurrentIndex))
                Raise(nameof(SecondaryCueIndex));
            if (e.PropertyName == nameof(SubManager.IsLoading))
            {
                Raise(nameof(RecognitionStatus));
                QueueDiarizationValidation();
                QueueSrtAlignmentValidation();
            }
            if (e.PropertyName == nameof(SubManager.Language)) Raise("SubtitleLanguage");
        };
        recognitionSlotChanged = (sender, e) =>
        {
            if (e.PropertyName == nameof(Subtitle.EnabledASR)) Raise(nameof(RecognitionStatus));
            // Subtitle.Enabled = IsOpened || EnabledASR; ASR subtitles also make a slot "loaded" for the dual anchor.
            if (e.PropertyName is nameof(Subtitle.IsOpened) or nameof(Subtitle.EnabledASR))
            {
                int slot = ReferenceEquals(sender, player.Subtitles[0]) ? 0 : 1;
                Interlocked.Increment(ref controlSubtitleRevision[slot]);
                Raise(slot == 0 ? nameof(PrimarySlotEnabled) : nameof(SecondarySlotEnabled));
                QueueDiarizationValidation();
                QueueSrtAlignmentValidation();
            }
        };
        subConfigChanged = (_, e) =>
        {
            if (e.PropertyName == nameof(Config.SubConfig.EnabledTranslated))
            {
                if (!sentenceAvailable)
                    for (int slot = 0; slot < 2; slot++) player.Config.Subtitles[slot].EnabledTranslated = false;
                Raise(nameof(PrimaryTranslationEnabled)); Raise(nameof(SecondaryTranslationEnabled));
                RefreshOverlay(0); RefreshOverlay(1);
            }
            if (e.PropertyName == nameof(Config.SubConfig.Visible))
                Raise(nameof(SubtitlesVisible));
            if (e.PropertyName == nameof(Config.SubConfig.Delay))
            {
                QueueDiarizationValidation();
                Raise(nameof(RecognitionStatus));
            }
        };
        primaryBitmapPositionChanged = (_, e) => OnBitmapPositionChanged(0, e.PropertyName);
        secondaryBitmapPositionChanged = (_, e) => OnBitmapPositionChanged(1, e.PropertyName);

        player.PropertyChanged += playerChanged;
        player.Audio.PropertyChanged += audioChanged;
        player.Config.Audio.PropertyChanged += OnDiarizationAudioConfigChanged;
        player.Subtitles[0].Data.PropertyChanged += primaryDataChanged;
        player.Subtitles[1].Data.PropertyChanged += secondaryDataChanged;
        player.SubtitlesManager[0].PropertyChanged += primaryManagerChanged;
        player.SubtitlesManager[1].PropertyChanged += secondaryManagerChanged;
        player.Subtitles[0].PropertyChanged += recognitionSlotChanged;
        player.Subtitles[1].PropertyChanged += recognitionSlotChanged;
        player.Config.Subtitles[0].PropertyChanged += subConfigChanged;
        player.Config.Subtitles[1].PropertyChanged += subConfigChanged;
        player.Subtitles[0].Data.BitmapPosition.PropertyChanged += primaryBitmapPositionChanged;
        player.Subtitles[1].Data.BitmapPosition.PropertyChanged += secondaryBitmapPositionChanged;
        player.OpenCompleted += OnOpenCompleted;
        player.Opening += OnOpening;
        player.KnownErrorOccurred += OnKnownError;
        player.UnknownErrorOccurred += OnUnknownError;
        InitializePlaybackChoices();
        InitializePlaylistChoices();
        InitializeAudioSettings();

        // Preserve loaded/default binding objects, chords and timing while routing the legacy toggle
        // through the persisted owner shared by menu/palette execution.
        foreach (KeyBinding binding in player.Config.Player.KeyBindings.Keys)
            if (binding.Action == KeyBindingAction.ToggleVideoAcceleration)
                binding.SetAction(ResolveEngineAction(binding.Action)!, binding.IsKeyUp);

        for (int i = 0; i < cueWatchers.Length; i++)
        {
            int slot = i;
            cueChanged[slot] = (_, e) =>
            {
                if (e.PropertyName is nameof(SubtitleData.DisplayText) or nameof(SubtitleData.UseTranslated) or nameof(SubtitleData.AssignedVoiceId)) QueueCueNotification(slot);
                if (e.PropertyName == nameof(SubtitleData.IsText)) QueueDiarizationValidation();
            };
            cueWatchers[i] = bridge.Watch(player.SubtitlesManager[slot].Subs, () =>
            {
                WatchCues(slot);
                QueueDiarizationValidation();
                QueueSrtAlignmentValidation();
                QueueCueNotification(slot);
                Raise(nameof(RecognitionStatus));
            });
            WatchCues(slot);
        }
    }

    public Player Player => player;

    public event PropertyChangedEventHandler? PropertyChanged;
    public event Action<int>? CuesChanged;
    public event Action<string?, bool, string?>? OpenCompleted;
    public event Action? ExternalMediaOpening;
    public event Action<string>? ErrorOccurred;
    public event Action<string, string?, string?>? RecognitionError;

    public bool IsOpened => player.CanPlay;
    public bool IsPlaying => player.Status == Status.Playing;
    public bool IsOpening => player.Status == Status.Opening;
    public bool CanCancelOpen
    {
        get { lock (mediaOpenInterruption) return cancelableAppEpoch != 0; }
    }
    public string? Title
    {
        get
        {
            string? title = player.Playlist?.Selected?.Title;
            if (!string.IsNullOrWhiteSpace(title))
                return title;
            string? url = Url;
            return url == null ? null : Path.GetFileName(url);
        }
    }
    public string? Url => player.Playlist?.Url;
    public long CurTime => player.CurTime;
    public long Duration => player.Duration;

    public double Speed
    {
        get => player.Speed;
        set => player.Speed = value;
    }

    public int VolumeMax => player.Config.Audio.VolumeMax;

    public int Volume
    {
        get => player.Audio.Volume;
        set => player.Audio.Volume = Math.Clamp(value, 0, VolumeMax);
    }

    public bool Mute
    {
        get => player.Audio.Mute;
        set => player.Audio.Mute = value;
    }

    // F-12 A-B repeat: the engine owns the points, the truth table and the reset-on-open; this adapter only exposes
    // them and re-raises the engine notifications (OnPlayerChanged) so the view model mirrors them.
    public long ABLoopA => player.ABLoopA;
    public long ABLoopB => player.ABLoopB;
    public bool HasABLoopA => player.HasABLoopA;
    public bool HasABLoopB => player.HasABLoopB;
    public bool ABLoopEnabled => player.ABLoopEnabled;
    public bool ABLoopActive => player.ABLoopActive;
    public void SetABLoopStart() => player.SetABLoopStart();
    public void SetABLoopEnd() => player.SetABLoopEnd();
    public void ClearABLoop() => player.ClearABLoop();
    public void ToggleABLoop() => player.ToggleABLoop();

    // Bitmap subtitle layout: the engine owns ConfScale/ConfPos and clamps them; the adapter mirrors them for the
    // settings draft. These are live session values (the engine resets them when media opens), not preferences.
    public double PrimaryBitmapScale
    {
        get => player.Subtitles[0].Data.BitmapPosition.ConfScale;
        set => player.Subtitles[0].Data.BitmapPosition.ConfScale = value;
    }

    public double SecondaryBitmapScale
    {
        get => player.Subtitles[1].Data.BitmapPosition.ConfScale;
        set => player.Subtitles[1].Data.BitmapPosition.ConfScale = value;
    }

    public double PrimaryBitmapPosition
    {
        get => player.Subtitles[0].Data.BitmapPosition.ConfPos;
        set => player.Subtitles[0].Data.BitmapPosition.ConfPos = value;
    }

    // WPF selects the dual block alignment from the loaded slots, not from the current cue text.
    public bool PrimarySlotEnabled => player.Subtitles[0].Enabled;
    public bool SecondarySlotEnabled => player.Subtitles[1].Enabled;

    // F-12 audio waveform: the engine owns the peaks and the decode switch; this adapter only mirrors them.
    public float[]? WaveformPeaks => player.WaveformPeaks;
    public bool WaveformActive => player.WaveformActive;
    public bool WaveformEnabled
    {
        get => player.WaveformEnabled;
        set => player.WaveformEnabled = value;
    }

    public bool PrimaryTranslationEnabled => player.Config.Subtitles[0].EnabledTranslated;
    public bool SecondaryTranslationEnabled => player.Config.Subtitles[1].EnabledTranslated;
    public Task ToggleTranslationAsync(int slot) => ChangeTranslationAsync(slot, null, CancellationToken.None);

    internal Task SetControlTranslationEnabledAsync(int slot, bool enabled, CancellationToken token)
        => ChangeTranslationAsync(slot, enabled, token);

    Task ChangeTranslationAsync(int slot, bool? enabled, CancellationToken token)
    {
        if (slot is < 0 or > 1) throw new ArgumentOutOfRangeException(nameof(slot));
        return Recognition.MutateAsync(() =>
        {
            token.ThrowIfCancellationRequested();
            bool previous = player.Config.Subtitles[slot].EnabledTranslated;
            bool next = enabled ?? !previous;
            if (next == previous) return;
            if (next && !sentenceAvailable) throw new InvalidOperationException("Choose a sentence provider in Translation settings before enabling subtitle translation.");
            var manager = player.SubtitlesManager[slot];
            manager.Translator.SuspendAsync().GetAwaiter().GetResult();
            player.Config.Subtitles[slot].EnabledTranslated = next;
            manager.Translator.Resume();
            RefreshOverlay(slot);
        });
    }

    public Task SaveTranslationAsync(Func<Task> save) => Recognition.MutateAsync(() => save().GetAwaiter().GetResult());

    internal Task SaveTranslationAsync(Func<CancellationToken, Task> save)
        => Recognition.MutateAsync(token => save(token).GetAwaiter().GetResult());

    public void ApplyTranslationSettings(TranslationSettings settings)
    {
        SuspendTranslations();
        PublishLanguageConfiguration(() =>
        {
            settings.Apply(player.Config.Subtitles);
            sentenceAvailable = settings.SentenceProvider != "Off";
            for (int slot = 0; slot < 2; slot++)
            {
                bool enabled = sentenceAvailable && player.Config.Subtitles[slot].EnabledTranslated;
                player.Config.Subtitles[slot].EnabledTranslated = false;
                player.Config.Subtitles[slot].EnabledTranslated = enabled;
            }
        });
        for (int slot = 0; slot < 2; slot++)
        {
            player.SubtitlesManager[slot].Translator.Resume();
            RefreshOverlay(slot);
        }
        Raise("SubtitleLanguage");
    }

    void SuspendTranslations()
        => Task.WhenAll(player.SubtitlesManager[0].Translator.SuspendAsync(), player.SubtitlesManager[1].Translator.SuspendAsync()).GetAwaiter().GetResult();

    Task MutateWithTranslationAsync(Action mutation, bool mediaChange = false)
        => MutateWithTranslationAsync(_ => mutation(), mediaChange);

    Task MutateWithTranslationAsync(Action<CancellationToken> mutation, bool mediaChange = false, bool requireIdle = false)
    {
        Action<CancellationToken> run = token =>
        {
            SuspendTranslations();
            try { mutation(token); }
            finally { for (int slot = 0; slot < 2; slot++) { player.SubtitlesManager[slot].Translator.Resume(); RefreshOverlay(slot); } }
        };
        return requireIdle ? Recognition.MutateIfIdleAsync(run) : Recognition.MutateAsync(run, mediaChange);
    }

    void WatchCues(int slot)
    {
        var current = bridge.Snapshot(player.SubtitlesManager[slot].Subs).ToHashSet();
        foreach (var cue in observedCues[slot].Except(current)) cue.PropertyChanged -= cueChanged[slot];
        foreach (var cue in current.Except(observedCues[slot])) cue.PropertyChanged += cueChanged[slot];
        observedCues[slot] = current;
    }

    void QueueCueNotification(int slot)
    {
        Interlocked.Increment(ref controlSubtitleRevision[slot]);
        if (Interlocked.Exchange(ref cueNotificationPending[slot], 1) != 0) return;
        void Notify()
        {
            Interlocked.Exchange(ref cueNotificationPending[slot], 0);
            if (disposed) return;
            CuesChanged?.Invoke(slot);
            RefreshOverlay(slot);
        }
        if (ui == null) Notify(); else ui.Post(Notify);
    }

    void RefreshOverlay(int slot)
    {
        Post(() =>
        {
            if (disposed) return;
            var cue = player.SubtitlesManager[slot].GetCurrent();
            if (cue == null) return;
            if (cue.IsText) player.SubtitleDisplay(cue.DisplayText ?? "", slot, cue.UseTranslated);
        });
    }

    public bool PrimaryTextTranslated => player.Subtitles[0].Data.IsTranslated;
    public bool SecondaryTextTranslated => player.Subtitles[1].Data.IsTranslated;
    public string PrimaryText => player.Subtitles[0].Data.Text ?? "";
    public string SecondaryText => player.Subtitles[1].Data.Text ?? "";
    public SubtitleImage? PrimaryImage => ToImage(0);
    public SubtitleImage? SecondaryImage => ToImage(1);
    public int PrimaryCueIndex => player.SubtitlesManager[0].CurrentIndex;
    public int SecondaryCueIndex => player.SubtitlesManager[1].CurrentIndex;

    public bool SubtitlesVisible
    {
        get => player.Config.Subtitles[0].Visible;
        set
        {
            player.Config.Subtitles[0].Visible = value;
            player.Config.Subtitles[1].Visible = value;
        }
    }

    public IReadOnlyList<CueInfo> GetCues(int slot)
    {
        if (slot is < 0 or > 1) return [];
        if (player.CanPlay && !player.Subtitles[slot].Enabled) return [];
        SubtitleCueSource? source = CaptureSubtitleCueSource(slot);
        SubManager manager = player.SubtitlesManager[slot];
        List<CueInfo> cues = manager.WithCueLock(subs =>
        {
            List<CueInfo> snapshot = new(subs.Count);
            foreach (SubtitleData s in subs)
                snapshot.Add(new CueInfo(s.Index, s.StartTime, s.EndTime, s.DisplayText ?? (s.IsBitmap ? "[image]" : ""), s.UseTranslated, manager.Language?.ISO6391 ?? "", player.Config.Subtitles.TranslateTargetLanguage.ToISO6391(), s.Text ?? "",
                    source == null ? null : new SubtitleCueIdentity(new SubtitleCueToken(source, s)), s.IsBitmap, s.AssignedVoiceId, s.SpeakerId)
                { HasStoredTranslation = s.IsTranslated });
            return snapshot;
        });
        if (source != null && !IsCurrentSubtitleCueSource(source)) return [];
        return cues;
    }

    public IReadOnlyList<SubtitleTrack> GetSubtitleTracks()
    {
        List<SubtitleTrack> tracks = [];

        if (player.Subtitles.Streams is { } embedded)
        {
            foreach (SubtitlesStream s in bridge.Snapshot(embedded))
            {
                string label = $"#{s.StreamIndex} {LanguageName(s.Language)}{(string.IsNullOrWhiteSpace(s.Title) ? "" : " · " + s.Title)}{(s.IsBitmap ? " (image)" : "")}";
                tracks.Add(new SubtitleTrack(label, false, s.GetSubEnabled(0), s.GetSubEnabled(1), s));
            }
        }

        if (player.Playlist?.Selected?.ExternalSubtitlesStreamsAll is { } external)
        {
            foreach (ExternalSubtitlesStream s in bridge.Snapshot(external))
            {
                string name = string.IsNullOrWhiteSpace(s.Title) ? Path.GetFileName(s.Url ?? "") : s.Title;
                string lang = s.Language == null || s.Language == Language.Unknown ? "" : $" ({LanguageName(s.Language)})";
                tracks.Add(new SubtitleTrack(name + lang, true, s.GetSubEnabled(0), s.GetSubEnabled(1), s));
            }
        }

        return tracks;
    }

    public void SelectSubtitleTrack(int slot, SubtitleTrack? track)
        => Observe(MutateWithTranslationAsync(token =>
        {
            string subIndex = slot.ToString(System.Globalization.CultureInfo.InvariantCulture);
            if (track == null) player.Commands.SubtitlesOffAction(subIndex);
            else PlayerRecognitionBackend.RunSubtitleCommand(player, track.Source, () => player.Commands.OpenSubtitlesAction(((object)subIndex, track.Source, (object)SelectSubMethod.Original)), token);
        }));

    public void Open(string url) => Open(url, _ => { });
    public void Open(string url, Action<string?> completed, bool onlineVideo = false)
        => Observe(OpenAndNotifyAsync(url, completed, onlineVideo));

    async Task OpenAndNotifyAsync(string url, Action<string?> completed, bool onlineVideo)
    {
        (int epoch, string? error) = await OpenMediaAsync(url, onlineVideo, CancellationToken.None).ConfigureAwait(false);
        Post(() => { if (!disposed && epoch == Volatile.Read(ref mediaOpenEpoch)) completed(error); });
    }

    internal async Task OpenControlMediaAsync(string url, bool onlineVideo, CancellationToken cancellationToken)
    {
        (_, string? error) = await OpenMediaAsync(url, onlineVideo, cancellationToken).ConfigureAwait(false);
        if (error != null) throw new InvalidOperationException(error);
    }

    async Task<(int Epoch, string? Error)> OpenMediaAsync(string url, bool onlineVideo, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        int epoch;
        lock (mediaOpenInterruption)
            cancelableAppEpoch = epoch = Interlocked.Increment(ref mediaOpenEpoch);
        Raise(nameof(CanCancelOpen));
        QueuePlaybackChoices();
        try
        {
            string? error = null;
            using CancellationTokenRegistration cancelOpen = cancellationToken.Register(() => CancelOpen(epoch));
            await MutateWithTranslationAsync(token =>
            {
                // A repeated URL can have several distinct native requests. Carry this attempt's identity
                // through the synchronous engine events as well as its public completion.
                int previous = appMediaOpenEpoch.Value;
                appMediaOpenEpoch.Value = epoch;
                try
                {
                    token.ThrowIfCancellationRequested();
                    using var cancellation = OnlineVideoRequest.ObserveCancellation(token, onlineVideo ? url : null);
                    lock (mediaOpenInterruption)
                    {
                        token.ThrowIfCancellationRequested();
                        if (epoch != Volatile.Read(ref mediaOpenEpoch)) throw new OperationCanceledException("The media opening was superseded.");
                        interruptibleAppEpoch = epoch;
                    }
                    using var interruption = token.Register(() =>
                    {
                        lock (mediaOpenInterruption)
                            if (interruptibleAppEpoch == epoch && !player.IsDisposed) player.decoder.Interrupt = true;
                    });
                    error = player.Open(url).Error;
                    token.ThrowIfCancellationRequested();
                }
                finally
                {
                    lock (mediaOpenInterruption)
                        if (interruptibleAppEpoch == epoch) interruptibleAppEpoch = 0;
                    appMediaOpenEpoch.Value = previous;
                }
            }, mediaChange: true).ConfigureAwait(false);
            cancellationToken.ThrowIfCancellationRequested();
            lock (mediaOpenInterruption)
            {
                if (epoch != Volatile.Read(ref mediaOpenEpoch)) throw new OperationCanceledException("The media opening was superseded.");
                if (cancelableAppEpoch == epoch) cancelableAppEpoch = 0;
            }
            return (epoch, error);
        }
        finally
        {
            lock (mediaOpenInterruption)
                if (cancelableAppEpoch == epoch) cancelableAppEpoch = 0;
            Raise(nameof(CanCancelOpen));
            QueuePlaybackChoices();
        }
    }

    public bool CancelOpen() => CancelOpen(null);

    bool CancelOpen(int? expectedEpoch)
    {
        lock (mediaOpenInterruption)
        {
            if (cancelableAppEpoch == 0 || (expectedEpoch.HasValue && cancelableAppEpoch != expectedEpoch)) return false;
            cancelableAppEpoch = 0;
            Interlocked.Increment(ref mediaOpenEpoch);
            Recognition.Invalidate();
        }
        Raise(nameof(CanCancelOpen));
        QueuePlaybackChoices();
        return true;
    }

    public Task SaveOnlineVideoSettingsAsync(OnlineVideoSettingsStore store, OnlineVideoSettings settings)
    {
        var detached = settings.Clone();
        return ApplyOnlineVideoSettingsAsync(_ => { store.Save(detached); return detached; });
    }

    internal Task ApplyPersistedOnlineVideoSettingsAsync(OnlineVideoSettings settings)
        => ApplyOnlineVideoSettingsAsync(_ => settings);

    internal Task ApplyOnlineVideoSettingsAsync(Func<CancellationToken, OnlineVideoSettings> load)
    {
        // A modal Save must never wait behind a stalled extraction while its owner holds the Cancel button.
        if (Recognition.IsBusy)
            throw new InvalidOperationException("Cancel the current opening, or wait for playback and recognition work to finish, before saving tool paths.");
        return Recognition.MutateAsync(token =>
        {
            OnlineVideoSettings detached = load(token).Clone();
            PublishLanguageConfiguration(() => detached.Apply(player.Config));
        });
    }
    public void OpenSubtitles(string path) => Observe(MutateWithTranslationAsync(() => player.Open(path, forceSubtitles: true)));
    async void Observe(Task work)
    {
        try { await work.ConfigureAwait(false); }
        catch (RecognitionActionCanceledException) { }
        catch (OperationCanceledException) { }
        catch (Exception e) { Post(() => { if (!disposed) ErrorOccurred?.Invoke(e.Message); }); }
    }
    public void Play() => player.Play();
    public void Pause() => player.Pause();
    public void TogglePlayPause() => player.TogglePlayPause();

    public void SeekTo(TimeSpan position)
    {
        long ms = Math.Max(0, (long)position.TotalMilliseconds);
        player.SeekAccurate((int)Math.Min(ms, int.MaxValue));
    }

    public void SeekToSubtitle(TimeSpan position, int slot)
    {
        if (slot is < 0 or > 1) throw new ArgumentOutOfRangeException(nameof(slot));
        player.SeekAccurate(position, slot);
    }

    public bool KeyDown(WpfKey key) => Player.KeyDown(player, key);
    public bool KeyUp(WpfKey key) => Player.KeyUp(player, key);

    public IReadOnlyList<EngineKeyBindingInfo> GetEngineKeyBindings()
        => [.. player.Config.Player.KeyBindings.Keys.Select(binding => new EngineKeyBindingInfo(
            binding.Action, binding.Key, binding.Ctrl, binding.Alt, binding.Shift, binding.IsKeyUp, binding.IsEnabled))];

    public void ApplyEngineKeyBindings(IReadOnlyList<EngineKeyBindingInfo> bindings)
    {
        KeysConfig keys = player.Config.Player.KeyBindings;
        List<KeyBinding> customBindings = [.. keys.Keys.Where(binding => binding.Action == KeyBindingAction.Custom)];
        keys.Keys.Clear();
        keys.Keys.AddRange(customBindings);
        foreach (EngineKeyBindingInfo info in bindings)
        {
            if (info.Action == KeyBindingAction.Custom || info.Key == WpfKey.None)
                continue;

            KeyBinding binding = new()
            {
                Action = info.Action,
                Key = info.Key,
                Ctrl = info.Ctrl,
                Alt = info.Alt,
                Shift = info.Shift,
                IsKeyUp = info.IsKeyUp,
                IsEnabled = info.IsEnabled,
            };
            binding.SetAction(ResolveEngineAction(info.Action)!, info.IsKeyUp);
            keys.Keys.Add(binding);
        }
    }

    public string? GetSubtitleLanguage(int slot)
    {
        Language? lang = player.SubtitlesManager[slot].Language;
        return lang == null || lang == Language.Unknown ? null : lang.ISO6391;
    }
    public string? GetSubtitleTargetLanguage() => player.Config.Subtitles.TranslateTargetLanguage.ToISO6391();

    public async ValueTask DisposeAsync()
    {
        Recognition.BeginShutdown();
        BeginDiarizationShutdown();
        BeginSrtAlignmentShutdown();
        await Task.WhenAll(DrainDiarizationAsync(), DrainSrtAlignmentAsync());
        await StopAudioRecoveryAsync();
        await Recognition.DisposeAsync();
        await Task.WhenAll(player.SubtitlesManager[0].Translator.DisposeAsync().AsTask(), player.SubtitlesManager[1].Translator.DisposeAsync().AsTask());
        Dispose();
    }

    public void Dispose()
    {
        if (disposed)
            return;
        CancelAudioRecovery();
        BeginDiarizationShutdown();
        BeginSrtAlignmentShutdown();
        disposed = true;
        diarizationCoordinator.Changed -= OnDiarizationCoordinatorChanged;
        DisposePlaylistChoices();
        DisposePlaybackChoices();
        Recognition.GpuWaitChanged -= OnGpuWaitChanged;
        Recognition.Dispose();

        foreach (IDisposable? w in cueWatchers)
            w?.Dispose();

        player.PropertyChanged -= playerChanged;
        player.Audio.PropertyChanged -= audioChanged;
        player.Config.Audio.PropertyChanged -= OnDiarizationAudioConfigChanged;
        player.Subtitles[0].Data.PropertyChanged -= primaryDataChanged;
        player.Subtitles[1].Data.PropertyChanged -= secondaryDataChanged;
        player.SubtitlesManager[0].PropertyChanged -= primaryManagerChanged;
        player.SubtitlesManager[1].PropertyChanged -= secondaryManagerChanged;
        player.Subtitles[0].PropertyChanged -= recognitionSlotChanged;
        player.Subtitles[1].PropertyChanged -= recognitionSlotChanged;
        player.Config.Subtitles[0].PropertyChanged -= subConfigChanged;
        player.Config.Subtitles[1].PropertyChanged -= subConfigChanged;
        player.Subtitles[0].Data.BitmapPosition.PropertyChanged -= primaryBitmapPositionChanged;
        player.Subtitles[1].Data.BitmapPosition.PropertyChanged -= secondaryBitmapPositionChanged;
        for (int slot = 0; slot < 2; slot++) foreach (var cue in observedCues[slot]) cue.PropertyChanged -= cueChanged[slot];
        player.OpenCompleted -= OnOpenCompleted;
        player.Opening -= OnOpening;
        player.KnownErrorOccurred -= OnKnownError;
        player.UnknownErrorOccurred -= OnUnknownError;
    }

    static string LanguageName(Language? lang)
        => lang == null || lang == Language.Unknown ? "Unknown" : lang.TopEnglishName ?? lang.ToString();

    SubtitleImage? ToImage(int slot)
    {
        SubsBitmap? bmp = player.Subtitles[slot].Data.Bitmap;
        if (bmp?.Source == null)
            return null;

        SubManager manager = player.SubtitlesManager[slot];
        // Apply the engine's bitmap position/scale values (the WPF Position / Size page edits the same live state)
        // in video coordinates; the host maps the resulting rectangle through the video destination rectangle.
        SubsBitmapPosition position = player.Subtitles[slot].Data.BitmapPosition;
        BitmapSubtitleGeometry geometry = BitmapSubtitleGeometry.Compute(
            bmp.X, bmp.Y, bmp.Width, bmp.Height, manager.Width, manager.Height, position.ConfScale, position.ConfPos);
        return new SubtitleImage(bmp.Source,
            (int)Math.Round(geometry.X), (int)Math.Round(geometry.Y),
            Math.Max(1, (int)Math.Round(geometry.Width)), Math.Max(1, (int)Math.Round(geometry.Height)),
            manager.Width, manager.Height);
    }

    void OnBitmapPositionChanged(int slot, string? name)
    {
        if (name is not (nameof(SubsBitmapPosition.ConfScale) or nameof(SubsBitmapPosition.ConfPos)))
            return;
        Raise(slot == 0 ? nameof(PrimaryImage) : nameof(SecondaryImage));
        if (slot == 0)
        {
            Raise(nameof(PrimaryBitmapScale));
            Raise(nameof(PrimaryBitmapPosition));
        }
        else
        {
            Raise(nameof(SecondaryBitmapScale));
        }
    }

    void OnPlayerChanged(string? name)
    {
        if (name is nameof(Player.CanPlay) or nameof(Player.Status)) Recognition.CancelStaleStarts();
        if (name is nameof(Player.CanPlay) or nameof(Player.Status) or nameof(Player.IsASRRunning)) QueueDiarizationValidation();
        if (name is nameof(Player.CanPlay) or nameof(Player.Status)) QueueSrtAlignmentValidation();
        if (name is nameof(Player.CanPlay) or nameof(Player.Status) or nameof(Player.Chapters)) QueuePlaybackChoices();
        if (name is nameof(Player.IsASRRunning) or nameof(Player.IsASRPaused)) Raise(nameof(RecognitionStatus));
        switch (name)
        {
            case nameof(Player.IsRecording):
                Raise(nameof(IsRecording));
                break;
            case nameof(Player.CanPlay):
                Raise(nameof(IsOpened));
                break;
            case nameof(Player.Status):
                Raise(nameof(IsPlaying));
                Raise(nameof(IsOpening));
                break;
            case nameof(Player.CurTime):
                Raise(nameof(CurTime));
                break;
            case nameof(Player.Duration):
                Raise(nameof(Duration));
                break;
            case nameof(Player.Speed):
                Raise(nameof(Speed));
                break;
            // F-12 A-B repeat: one notification per engine property; the view model groups them into SyncAbLoop().
            case nameof(Player.ABLoopA):
            case nameof(Player.ABLoopB):
            case nameof(Player.HasABLoopA):
            case nameof(Player.HasABLoopB):
            case nameof(Player.ABLoopEnabled):
            case nameof(Player.ABLoopActive):
                Raise(name);
                break;
            // F-12 waveform: peaks arrive once per file build; Active flips with them (the engine raises both).
            case nameof(Player.WaveformPeaks):
                Raise(nameof(WaveformPeaks));
                break;
            case nameof(Player.WaveformActive):
                Raise(nameof(WaveformActive));
                break;
        }
    }

    void OnGpuWaitChanged() => Raise(nameof(RecognitionStatus));

    void OnSubsDataChanged(int slot, string? name)
    {
        switch (name)
        {
            case nameof(SubsData.IsTranslated):
                Raise(slot == 0 ? nameof(PrimaryTextTranslated) : nameof(SecondaryTextTranslated));
                break;
            case nameof(SubsData.Text):
                Raise(slot == 0 ? nameof(PrimaryTextTranslated) : nameof(SecondaryTextTranslated));
                Raise(slot == 0 ? nameof(PrimaryText) : nameof(SecondaryText));
                break;
            case nameof(SubsData.Bitmap):
                Raise(slot == 0 ? nameof(PrimaryImage) : nameof(SecondaryImage));
                break;
        }
    }

    void OnOpening(object? sender, OpeningArgs e)
    {
        if (e.IsSubtitles) return;
        CancelActiveDiarization();
        // Native engine shortcuts open outside the app mutation queue. Invalidate immediately, before the UI
        // notification can run, so an already-posted app completion cannot attach its sidecars to the new media.
        if (appMediaOpenEpoch.Value == 0)
        {
            // Native shortcuts bypass the app queue. Revoke the old callback before the new native open resets
            // interruption; otherwise a delayed cancellation callback could interrupt the replacement instead.
            int epoch;
            lock (mediaOpenInterruption)
            {
                if (interruptibleAppEpoch != 0 && !player.IsDisposed) player.decoder.Interrupt = true;
                interruptibleAppEpoch = 0;
                cancelableAppEpoch = 0;
                epoch = Interlocked.Increment(ref mediaOpenEpoch);
                Recognition.Invalidate();
                latestNativeOpen = new(e.RequestId, epoch);
            }
            Raise(nameof(CanCancelOpen));
            Post(() =>
            {
                if (!disposed && epoch == Volatile.Read(ref mediaOpenEpoch)) ExternalMediaOpening?.Invoke();
            });
        }
        QueuePlaybackChoices();
    }

    void OnOpenCompleted(object? sender, OpenCompletedArgs? e)
    {
        if (e == null)
            return;

        QueuePlaybackChoices();
        QueueSrtAlignmentValidation();
        string? url = e.Url;
        bool isSubs = e.IsSubtitles;
        string? error = e.Error;
        int epoch = appMediaOpenEpoch.Value;
        if (!isSubs && epoch == 0)
        {
            // OpenAsync reuses one worker and coalesces queued inputs. Only the engine's per-input identity can
            // match its completion to Opening; a captured execution context or URL cannot establish ownership.
            NativeMediaOpen? native = latestNativeOpen;
            if (native == null || native.RequestId != e.RequestId) return;
            epoch = native.Epoch;
        }
        Post(() =>
        {
            if (disposed || (!isSubs && epoch != Volatile.Read(ref mediaOpenEpoch))) return;
            Raise(nameof(Title));
            Raise(nameof(Url));
            Raise(nameof(IsOpened));
            OpenCompleted?.Invoke(url, isSubs, error);
        });
    }

    void OnKnownError(object? sender, KnownErrorOccurredEventArgs e)
    {
        string message = e.Message;
        Post(() =>
        {
            if (disposed) return;
            if (e.SettingsTab is KnownErrorSettingsTab.SubtitlesASR or KnownErrorSettingsTab.SubtitlesOCR)
                RecognitionError?.Invoke(message, e.SettingsTab, e.ActionHint);
            else ErrorOccurred?.Invoke(message);
        });
    }

    void OnUnknownError(object? sender, UnknownErrorOccurredEventArgs e)
    {
        string message = e.Message;
        Post(() => ErrorOccurred?.Invoke(message));
    }

    void Post(Action action)
    {
        if (ui == null || ui.CheckAccess())
            action();
        else
            ui.Post(action);
    }

    void Raise([CallerMemberName] string? name = null)
        => Post(() =>
        {
            if (!disposed)
                PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(name));
        });
}
