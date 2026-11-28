using System.Linq;
using System.Text.RegularExpressions;

#nullable enable

namespace FlyleafLib.MediaPlayer.AsrOmissions;

public static partial class AsrOmissionDetector
{
    private const int TargetedGapMs = 3000;
    private const int TargetedStretchMs = 1500;
    private const int TargetedSpeechMs = 800;
    private const int TargetedContextMs = 1000;
    private const int TargetedJoinMs = 400;
    private static readonly Regex TargetedLexemes = new(@"[\p{L}\p{N}]+(?:'[\p{L}\p{N}]+)*", RegexOptions.CultureInvariant);

    internal sealed record TargetedSignal(int CueIndex, AsrOmissionInterval Interval);
    internal sealed record TargetedWindow(long StartMs, long EndMs, IReadOnlyList<TargetedSignal> Signals);

    internal static IReadOnlyList<TargetedWindow> SelectTargetedWindows(IReadOnlyList<AsrOmissionCue> baseline,
        IReadOnlyList<AsrOmissionInterval> vad, long analyzedEnd, CancellationToken cancellationToken = default)
    {
        List<AsrOmissionInterval> speech = Merge(vad);
        List<TargetedSignal> signals = [];
        for (int cueIndex = 0; cueIndex < baseline.Count; cueIndex++)
        {
            cancellationToken.ThrowIfCancellationRequested();
            AsrOmissionCue cue = baseline[cueIndex];
            var wordTokens = cue.Words.Select(word => TargetedTokens(word.Text)).ToArray();
            if (!wordTokens.SelectMany(tokens => tokens).SequenceEqual(TargetedTokens(cue.Text)))
                continue;

            List<AsrOmissionInterval> lexicalWords = [];
            for (int i = 0; i < cue.Words.Count; i++)
            {
                AsrOmissionWord word = cue.Words[i];
                if (wordTokens[i].Length == 0 || word.EndMs <= word.StartMs)
                    continue;
                AsrOmissionInterval interval = new(word.StartMs, word.EndMs);
                lexicalWords.Add(interval);
                long duration = word.EndMs - word.StartMs;
                if (wordTokens[i].Length == 1 && duration >= TargetedStretchMs &&
                    cue.StartMs <= word.StartMs && word.EndMs <= Math.Min(cue.EndMs, analyzedEnd) &&
                    MeasureOverlap(speech, interval) >= Math.Max(TargetedSpeechMs, duration / 2d))
                    signals.Add(new(cueIndex, interval));
            }

            List<AsrOmissionInterval> mergedWords = Merge(lexicalWords);
            for (int i = 1; i < mergedWords.Count; i++)
            {
                long start = mergedWords[i - 1].EndMs, end = mergedWords[i].StartMs;
                long duration = end - start;
                if (start <= cue.StartMs || end >= cue.EndMs || end > analyzedEnd || duration <= TargetedGapMs)
                    continue;
                AsrOmissionInterval gap = new(start, end);
                if (MeasureOverlap(speech, gap) >= Math.Max(TargetedSpeechMs, duration / 3d))
                    signals.Add(new(cueIndex, gap));
            }
        }

        List<TargetedWindow> windows = [];
        List<TargetedSignal> group = [];
        long left = 0, right = 0;
        foreach (TargetedSignal signal in signals.OrderBy(signal => signal.Interval.StartMs).ThenBy(signal => signal.Interval.EndMs))
        {
            long start = Math.Max(0, signal.Interval.StartMs - TargetedContextMs);
            long end = Math.Min(analyzedEnd, signal.Interval.EndMs + TargetedContextMs);
            if (group.Count != 0 && start > right + TargetedJoinMs)
            {
                windows.Add(new(left, right, group.AsReadOnly()));
                group = [];
            }
            if (group.Count == 0)
            {
                left = start;
                right = end;
            }
            else
                right = Math.Max(right, end);
            group.Add(signal);
        }
        if (group.Count != 0)
            windows.Add(new(left, right, group.AsReadOnly()));
        return windows.AsReadOnly();
    }

    internal static IReadOnlyList<AsrOmissionCandidate> ScanTargetedWindow(IReadOnlyList<AsrOmissionCue> baseline,
        IReadOnlyList<AsrOmissionCue> donor, TargetedWindow window, CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        AsrOmissionChunk local = new(window.StartMs, window.EndMs - window.StartMs, donor, []);
        if (!ValidBaseline(local))
            return [];

        Word[] a = Flatten(baseline).Where(word => word.Start < window.EndMs && word.End > window.StartMs).ToArray();
        Word[] b = Flatten(donor);
        Edit[] edits = Align(a, b, legacyKeys: false, cancellationToken);
        Frame frame = new(local, a, b, edits);
        List<AsrOmissionCandidate> suggestions = [];
        for (int i = 1; i + 1 < edits.Length; i++)
        {
            Edit edit = edits[i];
            if (edit.Operation != Operation.Insert || edits[i - 1].Operation != Operation.Equal ||
                edits[i + 1].Operation != Operation.Equal || edit.BEnd - edit.BStart < MinimumWords ||
                !DonorRangeValid(frame, edit.BStart, edit.BEnd))
                continue;

            Word leading = a[edit.AStart - 1], trailing = a[edit.AStart];
            long start = window.StartMs + b[edit.BStart].Start, end = window.StartMs + b[edit.BEnd - 1].End;
            if (leading.Cue != trailing.Cue || leading.Key.Length == 0 || trailing.Key.Length == 0 ||
                start <= baseline[leading.Cue].StartMs || end >= baseline[leading.Cue].EndMs ||
                end - start < MinimumSpan)
                continue;
            var core = Merge(window.Signals.Where(signal => signal.CueIndex == leading.Cue).Select(signal => signal.Interval));
            if (MeasureOverlap(core, new(start, end)) < (end - start) / 2d)
                continue;

            Candidate candidate = new(AsrOmissionKind.Covered, edit.BStart, edit.BEnd, start, end);
            if (!DonorSupported(frame, candidate) || RepeatsBaseline(a, b[edit.BStart..edit.BEnd]))
                continue;

            string text = string.Concat(b[edit.BStart..edit.BEnd].Select(word => word.Text)).Trim();
            if (text.Length != 0)
                suggestions.Add(new(text, start, end, candidate.Kind, AsrOmissionReviewReason.BaselineCueAlreadyOnScreen,
                    ChunkOffsetMs: window.StartMs, DonorWordStartIndex: edit.BStart, DonorWordEndIndex: edit.BEnd));
        }
        return suggestions.AsReadOnly();
    }

    private static string[] TargetedTokens(string text) =>
        TargetedLexemes.Matches(Fold(text).Replace('’', '\'')).Select(match => match.Value).ToArray();

    private static long MeasureOverlap(IEnumerable<AsrOmissionInterval> intervals, AsrOmissionInterval span) =>
        intervals.Sum(interval => Math.Max(0, Math.Min(interval.EndMs, span.EndMs) - Math.Max(interval.StartMs, span.StartMs)));

    private static bool RepeatsBaseline(Word[] baseline, Word[] words) =>
        Enumerable.Range(0, Math.Max(0, baseline.Length - words.Length + 1))
            .Any(index => words.Select(word => word.Key).SequenceEqual(baseline.Skip(index).Take(words.Length).Select(word => word.Key)));
}
