using Avalonia.Media.Imaging;
using FlyleafLib.MediaPlayer;
using LLPlayer.Avalonia.Controls;
using LLPlayer.ControlApi;
using LLPlayer.Core.Automation;

namespace LLPlayer.Avalonia.Services.Automation;

internal sealed partial class ControlGuiExecutor
{
    // Completion is POSTed back to the host. Leave room for base64 and the JSON envelope under its 2 MiB limit.
    private const int MaximumCuePngBytes = 1024 * 1024;

    private async Task<ControlGuiSubtitleBitmap> ReadSubtitleBitmapAsync(ControlSubtitleCueRequest request, CancellationToken token)
    {
        var (cue, _) = cues.Resolve(request);
        if (!cue.IsBitmap)
            throw new ControlException(new("not_bitmap_cue", "The selected cue is text, with no subtitle bitmap."));

        BgraBitmap? bitmap = await player.ReadControlCueBitmapAsync(cue, request.Slot, token);
        token.ThrowIfCancellationRequested();
        _ = cues.Resolve(request);
        using WriteableBitmap? image = bitmap == null ? null : SubtitleImageView.CopyBitmap(bitmap);
        if (image == null)
            throw new ControlException(new("bitmap_unavailable", "The selected cue has no cached bitmap within the size limit."));

        using var png = new MemoryStream();
        image.Save(png, PngBitmapEncoderOptions.Default);
        if (png.Length > MaximumCuePngBytes)
            throw new ControlException(new("bitmap_too_large", "The subtitle PNG exceeds the 1 MiB response limit."));
        token.ThrowIfCancellationRequested();
        _ = cues.Resolve(request);
        return new(request.Slot, request.Revision, request.CueId, "image/png", image.PixelSize.Width, image.PixelSize.Height, png.ToArray());
    }

    private async Task<ControlGuiSubtitleExportResult> ExportSubtitleSlotAsync(ControlGuiSubtitleExport request, CancellationToken token)
    {
        RequireMedia();
        RequireSubtitleRevision(request);
        SubtitleExportFormat format = request.Format switch
        {
            ControlGuiSubtitleFormat.Srt => SubtitleExportFormat.Srt,
            ControlGuiSubtitleFormat.Vtt => SubtitleExportFormat.Vtt,
            ControlGuiSubtitleFormat.Txt => SubtitleExportFormat.Txt,
            _ => throw Invalid("The subtitle export format is invalid."),
        };
        SubtitleExportText text = request.Text switch
        {
            ControlGuiSubtitleText.Original => SubtitleExportText.Original,
            ControlGuiSubtitleText.TranslatedOnly => SubtitleExportText.TranslatedOnly,
            ControlGuiSubtitleText.TranslatedWithFallback => SubtitleExportText.TranslatedWithFallback,
            _ => throw Invalid("The subtitle export text mode is invalid."),
        };
        if (request.SpeakerLabels && format != SubtitleExportFormat.Srt)
            throw Invalid("Speaker labels are available only for SRT exports.");
        string path = ValidateLocalPath(request.Path);
        if (Path.GetPathRoot(path) is not { } root || root.StartsWith("\\\\", StringComparison.Ordinal)
            || !Path.GetExtension(path).Equals(SubtitleExporter.Extension(format), StringComparison.OrdinalIgnoreCase)
            || Directory.Exists(path) || !ControlPaths.IsPhysicalPath(path, allowMissingLeaf: true))
            throw Invalid("Use a physical local file path with the extension of the selected format.");

        var source = model.SubtitleExportSource ?? throw Unavailable("The subtitle export source is unavailable.");
        SubtitleExportSnapshot snapshot = source.Capture(request.Slot, text);
        RequireSubtitleRevision(request);
        if (snapshot.IsLoading)
            throw new ControlException(new("subtitle_loading", "Wait for the slot to finish loading before exporting.", Retryable: true));
        if (snapshot.Lines.Count == 0)
            throw new ControlException(new("no_text_cues", "There are no matching subtitle cues to export."));

        bool bom = request.Utf8Bom ?? model.SubtitleExportBom?.Invoke() ?? true;
        var output = new ControlPreparedTextExport(SubtitleExporter.Build(snapshot.Lines, format, request.SpeakerLabels), bom);
        string sha256 = output.ComputeSha256();
        try { await output.WriteAsync(path, request.Overwrite, token); }
        catch (ControlCueException error) { throw new ControlException(new(error.Code, error.Message)); }
        catch (UnauthorizedAccessException) { throw new ControlException(new("file_io_failed", "Access to the output path was denied.")); }
        return new(request.Slot, request.Revision, path, request.Format, snapshot.Lines.Count, sha256);
    }

    private void RequireSubtitleRevision(ControlGuiSubtitleExport request)
    {
        if (cues.Describe(request.Slot).Revision != request.Revision)
            throw new ControlException(new("stale_revision", "Read the current subtitle document before exporting a slot."));
    }
}
