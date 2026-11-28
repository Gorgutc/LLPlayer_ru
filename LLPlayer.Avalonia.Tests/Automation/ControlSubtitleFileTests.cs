using System.Buffers.Binary;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Avalonia.Headless.XUnit;
using FlyleafLib.MediaPlayer;
using LLPlayer.Avalonia.Services;
using LLPlayer.Avalonia.Services.Automation;
using LLPlayer.Avalonia.ViewModels;
using LLPlayer.Avalonia.Views;
using LLPlayer.ControlApi;
using LLPlayer.Core.Services;

namespace LLPlayer.Avalonia.Tests.Automation;

[Collection(FlyleafGlobalsCollection.Name)]
public sealed class ControlSubtitleFileTests
{
    [Fact]
    public void Subtitle_file_operations_are_gui_scoped_with_distinct_access()
    {
        var bitmap = Assert.Single(ControlGuiOperations.All, x => x.Operation.Id == "subtitles.bitmap.read");
        Assert.Equal(ControlOperationContext.Gui, bitmap.Operation.Context);
        Assert.False(bitmap.Operation.Mutates);
        var export = Assert.Single(ControlGuiOperations.All, x => x.Operation.Id == "subtitles.export");
        Assert.Equal(ControlOperationContext.Gui, export.Operation.Context);
        Assert.True(export.Operation.Mutates);
    }

    [AvaloniaFact]
    public async Task Bitmap_operation_returns_the_selected_native_cue_and_rejects_stale_or_text_cues()
    {
        await using Fixture fixture = new();
        await fixture.OpenAsync();
        const int slot = 1;
        var text = await fixture.ReadCueAsync(slot);
        Assert.Equal("not_bitmap_cue", (await fixture.InvokeAsync("subtitles.bitmap.read", new
        { slot, revision = text.Revision, cueId = text.Cue.Id })).Error?.Code);

        SubtitleData cue = Assert.Single(fixture.Player.SubtitlesManager[slot].SnapshotSubs());
        cue.Bitmap = AvStreamTestMedia.CreateNativeBitmap();
        cue.IsBitmap = true;
        // Keep OCR text to verify that the API reads the actual subtitle bitmap even after OCR.
        var bitmapCue = await fixture.ReadCueAsync(slot);
        Assert.Equal("stale_revision", (await fixture.InvokeAsync("subtitles.bitmap.read", new
        { slot, revision = text.Revision, cueId = text.Cue.Id })).Error?.Code);
        var reply = await fixture.InvokeAsync("subtitles.bitmap.read", new
        { slot, revision = bitmapCue.Revision, cueId = bitmapCue.Cue.Id });
        Assert.Null(reply.Error);
        JsonElement result = reply.Value!.Value;
        Assert.Equal("image/png", result.GetProperty("mediaType").GetString());
        Assert.Equal(slot, result.GetProperty("slot").GetInt32());
        Assert.Equal(bitmapCue.Revision, result.GetProperty("revision").GetGuid());
        Assert.Equal(bitmapCue.Cue.Id, result.GetProperty("cueId").GetGuid());
        Assert.Equal(2, result.GetProperty("width").GetInt32());
        Assert.Equal(2, result.GetProperty("height").GetInt32());
        byte[] png = result.GetProperty("pngBase64").GetBytesFromBase64();
        Assert.Equal(new byte[] { 137, 80, 78, 71, 13, 10, 26, 10 }, png[..8]);
        Assert.Equal(2, BinaryPrimitives.ReadInt32BigEndian(png.AsSpan(16, 4)));
        Assert.Equal(2, BinaryPrimitives.ReadInt32BigEndian(png.AsSpan(20, 4)));
    }

    [AvaloniaFact]
    public async Task Export_uses_the_exact_slot_revision_and_respects_the_destination_and_format()
    {
        await using Fixture fixture = new();
        await fixture.OpenAsync();
        const int slot = 1;
        var source = await fixture.ReadCueAsync(slot);
        string path = Path.Combine(fixture.Directory, "selected.vtt");
        Task<ControlResult> ExportAsync(Guid revision, string output, bool overwrite = false, string text = "original")
            => fixture.InvokeAsync("subtitles.export", new { slot, revision, path = output, format = "vtt", text, utf8Bom = true, overwrite });

        Assert.Equal("stale_revision", (await ExportAsync(Guid.NewGuid(), path)).Error?.Code);
        Assert.Equal("no_text_cues", (await ExportAsync(source.Revision, path, text: "translatedOnly")).Error?.Code);
        Assert.Equal("invalid_arguments", (await ExportAsync(source.Revision, Path.ChangeExtension(path, ".srt"))).Error?.Code);
        Assert.False(File.Exists(path));
        var reply = await ExportAsync(source.Revision, path);
        Assert.Null(reply.Error);
        byte[] published = await File.ReadAllBytesAsync(path, fixture.Token);
        string expected = "WEBVTT\r\n\r\n00:00:00.100 --> 00:00:01.500\r\n<i>secondary cue</i>\r\n";
        Assert.Equal(Encoding.UTF8.Preamble.ToArray().Concat(Encoding.UTF8.GetBytes(expected)), published);
        Assert.Equal(path, reply.Value!.Value.GetProperty("path").GetString());
        Assert.Equal(source.Revision, reply.Value.Value.GetProperty("revision").GetGuid());
        Assert.Equal(Convert.ToHexString(SHA256.HashData(published)), reply.Value.Value.GetProperty("sha256").GetString());

        await File.WriteAllTextAsync(path, "other output", fixture.Token);
        Assert.Equal("output_exists", (await ExportAsync(source.Revision, path)).Error?.Code);
        Assert.Equal("other output", await File.ReadAllTextAsync(path, fixture.Token));
        Assert.Null((await ExportAsync(source.Revision, path, overwrite: true)).Error);
        Assert.Equal(published, await File.ReadAllBytesAsync(path, fixture.Token));
    }

    [AvaloniaFact]
    public async Task Export_revision_includes_hidden_translation_availability()
    {
        await using Fixture fixture = new();
        await fixture.OpenAsync();
        const int slot = 1;
        SubtitleData cue = Assert.Single(fixture.Player.SubtitlesManager[slot].SnapshotSubs());
        cue.EnabledTranslated = false;
        cue.TranslatedText = "hidden translation";
        var before = await fixture.ReadCueAsync(slot);
        Assert.False(before.Cue.Translated);
        string path = Path.Combine(fixture.Directory, "translated.srt");
        Task<ControlResult> ExportAsync(Guid revision, string destination) => fixture.InvokeAsync("subtitles.export", new
        { slot, revision, path = destination, format = "srt", text = "translatedOnly" });

        Assert.Null((await ExportAsync(before.Revision, path)).Error);
        Assert.Contains("secondary cue", await File.ReadAllTextAsync(path, fixture.Token));

        cue.TranslatedText = null;
        string stalePath = Path.Combine(fixture.Directory, "stale.srt");
        Assert.Equal("stale_revision", (await ExportAsync(before.Revision, stalePath)).Error?.Code);
        Assert.False(File.Exists(stalePath));
        var after = await fixture.ReadCueAsync(slot);
        Assert.Equal(before.Cue, after.Cue);
        Assert.Equal("no_text_cues", (await ExportAsync(after.Revision, stalePath)).Error?.Code);
    }

    private sealed class Fixture : IAsyncDisposable
    {
        private readonly TempDir state = new();
        private readonly CancellationTokenSource deadline = CancellationTokenSource.CreateLinkedTokenSource(TestContext.Current.CancellationToken);
        private readonly FlyleafPlaybackController controller;
        private readonly FlyleafWordTranslator translator;
        private readonly MainWindowViewModel model;
        private readonly ControlGuiExecutor executor;

        public Player Player { get; }
        public CancellationToken Token => deadline.Token;
        public string Directory => state.Path;

        public Fixture()
        {
            deadline.CancelAfter(TimeSpan.FromSeconds(20));
            Player = PlaybackControlOpenTests.CreatePlayer(state, out AvaloniaUIDispatcher dispatcher, out CollectionSyncBridge bridge);
            controller = new(Player, dispatcher, bridge);
            var window = new MainWindow(new KeyMapper(), new AvaloniaHostServices(() => null));
            translator = new(Player, new TranslationSettings());
            model = new(controller, new AppPrefs(), _ => { }, translator, window)
            { SubtitleExportSource = new FlyleafSubtitleExportSource(Player) };
            executor = new(controller, model, window);
        }

        public async Task OpenAsync()
        {
            string? media = Environment.GetEnvironmentVariable("LLPLAYER_TEST_MEDIA");
            Assert.SkipWhen(string.IsNullOrWhiteSpace(media), "Requires the canonical local video fixture.");
            await controller.OpenControlMediaAsync(media!, false, Token);
            for (int slot = 0; slot < 2; slot++)
            {
                string text = slot == 0 ? "primary cue" : "secondary cue";
                string path = Path.Combine(Directory, $"slot{slot}.srt");
                await File.WriteAllTextAsync(path, $"1\r\n00:00:00,100 --> 00:00:01,500\r\n<i>{text}</i>\r\n", Token);
                await controller.OpenControlSubtitleAsync(path, slot, Token);
                while (controller.GetCues(slot).Count != 1 || Player.SubtitlesManager[slot].IsLoading)
                    await Task.Delay(20, Token);
            }
        }

        public async Task<(Guid Revision, ControlGuiCue Cue)> ReadCueAsync(int slot)
        {
            var reply = await InvokeAsync("subtitles.read", new { slot });
            Assert.Null(reply.Error);
            var page = reply.Value!.Value.Deserialize<ControlGuiSubtitlePage>(ControlProtocol.Json)!;
            return (page.Revision, Assert.Single(page.Cues));
        }

        public Task<ControlResult> InvokeAsync<T>(string id, T args) => executor.ExecuteAsync(
            new(Guid.NewGuid(), id, new(ControlProtocol.DefaultProfileId, Guid.NewGuid()), null, ControlProtocol.Encode(args)), Token);

        public async ValueTask DisposeAsync()
        {
            model.Dispose();
            await translator.DisposeAsync();
            await controller.DisposeAsync();
            Player.Dispose();
            deadline.Dispose();
            state.Dispose();
        }
    }
}
