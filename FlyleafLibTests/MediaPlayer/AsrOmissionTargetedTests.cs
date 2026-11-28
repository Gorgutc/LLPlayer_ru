using System.Buffers.Binary;
using System.Diagnostics;
using System.Text.Json;
using FlyleafLib.MediaPlayer;
using FlyleafLib.MediaPlayer.AsrOmissions;

namespace FlyleafLibTests.MediaPlayer;

public sealed class AsrOmissionTargetedTests
{
    [Theory]
    [InlineData(true, false, false, true)]
    [InlineData(false, false, false, false)]
    [InlineData(true, true, false, false)]
    [InlineData(true, false, true, false)]
    public void Targeted_retries_require_a_continuous_source_clock(bool trustedClock, bool decodeError,
        bool discontinuity, bool expected)
    {
        Assert.Equal(expected, AudioReader.HasTrustedOmissionClock(trustedClock, decodeError,
            discontinuity ? [3200] : null));
    }

    [Theory]
    [InlineData(false, true)]
    [InlineData(true, false)]
    public void Only_full_pass_duplicates_a_baseline_with_no_initial_prompt(bool targeted, bool expected)
    {
        Assert.Equal(expected, FasterWhisperOmissionCapture.IsDuplicateFullPass(["--initial_prompt=nOnE"], targeted));
    }

    [Fact]
    public void Selects_speech_inside_a_word_gap_without_crossing_a_cue_boundary()
    {
        AsrOmissionCue[] baseline =
        [
            new("we are done", 1000, 8000,
                [new("we", 1200, 1600), new(" are", 5000, 5200), new(" done", 5500, 5900)]),
            new("more", 13000, 14000, [new("more", 13200, 13500)])
        ];

        var window = Assert.Single(AsrOmissionDetector.SelectTargetedWindows(
            baseline, [new(1900, 3500), new(8100, 12800)], 15000, TestContext.Current.CancellationToken));

        Assert.Equal(600, window.StartMs);
        Assert.Equal(6000, window.EndMs);
        Assert.Equal(new AsrOmissionInterval(1600, 5000), Assert.Single(window.Signals).Interval);
    }

    [Fact]
    public void Stretched_words_require_minimum_speech_and_merge_nearby_padded_windows()
    {
        AsrOmissionCue[] baseline =
        [
            new("first second third", 0, 9500,
                [new("first", 500, 2000), new(" second", 4300, 6000), new(" third", 7200, 9000)])
        ];

        var window = Assert.Single(AsrOmissionDetector.SelectTargetedWindows(
            baseline, [new(500, 1300), new(4550, 5550), new(7200, 7999)], 9500,
            TestContext.Current.CancellationToken));

        Assert.Equal(0, window.StartMs);
        Assert.Equal(7000, window.EndMs);
        Assert.Equal(2, window.Signals.Count);
    }

    [Fact]
    public void Rejects_incomplete_native_word_rows_and_exactly_three_second_gaps()
    {
        AsrOmissionCue[] baseline =
        [
            new("a b", 0, 5200, [new("a", 100, 500), new(" b", 3500, 4000)]),
            new("bad word data", 5300, 10000, [new("bad", 5400, 7500), new(" data", 8000, 8300)])
        ];

        Assert.Empty(AsrOmissionDetector.SelectTargetedWindows(baseline, [new(0, 10000)], 10000,
            TestContext.Current.CancellationToken));
    }

    [Fact]
    public void Presents_only_the_bounded_addition_as_review_only_on_the_chunk_clock()
    {
        AsrOmissionCue[] baseline =
        [
            new("before after", 1100, 6900, [new("before", 1200, 1500), new(" after", 5200, 6500)])
        ];
        AsrOmissionCue[] donor =
        [
            new("before this was missed by whisper after", 200, 5600,
                [new("before", 200, 500), new(" this", 1000, 1300), new(" was", 1500, 1900),
                 new(" missed", 2000, 2300), new(" by", 2400, 2800), new(" whisper", 2900, 3700),
                 new(" after", 4300, 5600)])
        ];
        var token = TestContext.Current.CancellationToken;
        var window = Assert.Single(AsrOmissionDetector.SelectTargetedWindows(baseline, [new(2000, 4800)], 7000, token));

        var suggestion = Assert.Single(AsrOmissionDetector.ScanTargetedWindow(baseline, donor, window, token));

        Assert.Equal("this was missed by whisper", suggestion.Text);
        Assert.Equal(window.StartMs + 1000, suggestion.StartMs);
        Assert.Equal(window.StartMs + 3700, suggestion.EndMs);
        Assert.True(suggestion.IsReviewOnly);
        Assert.Null(suggestion.FollowingBaselineCueIndex);
        Assert.Equal("before after", baseline[0].Text);
    }

    [Fact]
    public void Does_not_present_unanchored_transcripts_as_targeted_suggestions()
    {
        AsrOmissionCue[] baseline =
        [
            new("before after", 1100, 6900, [new("before", 1200, 1500), new(" after", 5200, 6500)])
        ];
        AsrOmissionCue[] donor =
        [
            new("this was missed by whisper after", 1000, 5500,
                [new("this", 1000, 1300), new(" was", 1500, 1900), new(" missed", 2000, 2300),
                 new(" by", 2400, 2800), new(" whisper", 2900, 3700), new(" after", 4300, 5500)])
        ];
        var token = TestContext.Current.CancellationToken;
        var window = Assert.Single(AsrOmissionDetector.SelectTargetedWindows(baseline, [new(2000, 4800)], 7000, token));

        Assert.Empty(AsrOmissionDetector.ScanTargetedWindow(baseline, donor, window, token));
    }

    [Fact]
    public async Task Targeted_capture_runs_one_batch_with_only_exact_cropped_pcm_and_keeps_source()
    {
        var token = TestContext.Current.CancellationToken;
        AsrOmissionCue[] baseline =
        [
            new("before after", 1100, 6900, [new("before", 1200, 1500), new(" after", 5200, 6500)])
        ];
        var windows = AsrOmissionDetector.SelectTargetedWindows(baseline, [new(2000, 4800)], 7000, token);
        Assert.Single(windows);
        const int headerSize = 44;
        const int bytesPerMs = 32;
        byte[] source = new byte[headerSize + 7000 * bytesPerMs];
        new Random(607).NextBytes(source.AsSpan(headerSize));
        BinaryPrimitives.WriteInt32LittleEndian(source.AsSpan(4), source.Length - 8);
        BinaryPrimitives.WriteInt32LittleEndian(source.AsSpan(40), source.Length - headerSize);
        byte[] original = (byte[])source.Clone();
        using var folder = new TempFolder();
        int calls = 0;

        var result = await FasterWhisperOmissionCapture.CaptureTargetedAsync("faster-whisper", [], source,
            folder.Path, "cpu", "en", ProcessPriorityClass.Normal, baseline, windows, token, async arguments =>
            {
                calls++;
                string[] args = arguments.ToArray();
                string output = args[Array.IndexOf(args, "--output_dir") + 1];
                Assert.Equal("b", System.IO.Path.GetFileName(output));
                Assert.DoesNotContain("input.wav", Directory.EnumerateFiles(folder.Path).Select(System.IO.Path.GetFileName));
                string tile = Assert.Single(Directory.EnumerateFiles(args[^1]));
                byte[] cropped = await File.ReadAllBytesAsync(tile, token);
                const int cropLength = 5700 * bytesPerMs; // 500 ms through 6200 ms.
                Assert.Equal(cropLength + headerSize - 8, BinaryPrimitives.ReadInt32LittleEndian(cropped.AsSpan(4)));
                Assert.Equal(cropLength, BinaryPrimitives.ReadInt32LittleEndian(cropped.AsSpan(40)));
                Assert.True(cropped.AsSpan(headerSize).SequenceEqual(
                    original.AsSpan(headerSize + 500 * bytesPerMs, cropLength)));

                await File.WriteAllTextAsync(System.IO.Path.Combine(output, "tile-00000.json"), """
                    {"language":"en","segments":[{"text":"before this was missed by whisper after","start":0.2,"end":5.6,
                    "words":[{"word":"before","start":0.2,"end":0.5},{"word":" this","start":1.0,"end":1.3},
                    {"word":" was","start":1.5,"end":1.9},{"word":" missed","start":2.0,"end":2.3},
                    {"word":" by","start":2.4,"end":2.8},{"word":" whisper","start":2.9,"end":3.7},
                    {"word":" after","start":4.3,"end":5.6}]}]}
                    """, token);
                FasterWhisperOmissionCapture.RunOutput run = new();
                run.Observe("Standalone Faster-Whisper running on: CPU");
                run.Observe("[00:00.200 --> 00:05.600] before this was missed by whisper after");
                return run;
            });

        Assert.Equal(1, calls);
        Assert.Equal(original, source);
        Assert.Equal(AsrOmissionStatus.Analyzed, result.Status);
        Assert.Null(result.Chunk);
        var suggestion = Assert.Single(result.TargetedCandidates!);
        Assert.Equal("this was missed by whisper", suggestion.Text);
        Assert.True(suggestion.IsReviewOnly);
        Assert.Equal("before after", baseline[0].Text);
    }

    private sealed class TempFolder : IDisposable
    {
        public string Path { get; } = Directory.CreateTempSubdirectory("llplayer-targeted-test-").FullName;
        public void Dispose() => Directory.Delete(Path, recursive: true);
    }
}
