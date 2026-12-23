using System.Text.Json.Serialization;

namespace DesktopApp.Models;

public sealed class PygameSampleResponse
{
    [JsonPropertyName("code")]
    public string Code { get; set; } = string.Empty;

    [JsonPropertyName("title")]
    public string Title { get; set; } = "Generative Bloom";
}

public sealed class PygameRenderRequest
{
    [JsonPropertyName("code")]
    public string Code { get; set; } = string.Empty;

    [JsonPropertyName("fps")]
    public int Fps { get; set; } = 30;

    [JsonPropertyName("duration_sec")]
    public double DurationSec { get; set; } = 10.0;

    [JsonPropertyName("resolution")]
    public string Resolution { get; set; } = "native";

    [JsonPropertyName("output_format")]
    public string OutputFormat { get; set; } = "mp4";

    [JsonPropertyName("deterministic")]
    public bool Deterministic { get; set; } = true;

    [JsonPropertyName("gif_scale_width")]
    public int GifScaleWidth { get; set; } = 480;

    [JsonPropertyName("gif_fps")]
    public int GifFps { get; set; } = 15;

    [JsonPropertyName("timeout_sec")]
    public int TimeoutSec { get; set; } = 240;
}

public sealed class PygameLogEntry
{
    [JsonPropertyName("stream")]
    public string Stream { get; set; } = "stdout";

    [JsonPropertyName("text")]
    public string Text { get; set; } = string.Empty;

    public bool IsError =>
        string.Equals(Stream, "stderr", StringComparison.OrdinalIgnoreCase) ||
        Text.StartsWith("ERROR", StringComparison.OrdinalIgnoreCase) ||
        Text.Contains("Traceback", StringComparison.OrdinalIgnoreCase);

    public string ForegroundHex => IsError ? "#F87171" : "#CBD5E1";
}

public sealed class PygameJobStatus
{
    [JsonPropertyName("job_id")]
    public string JobId { get; set; } = string.Empty;

    [JsonPropertyName("status")]
    public string Status { get; set; } = "queued";

    [JsonPropertyName("message")]
    public string Message { get; set; } = string.Empty;

    [JsonPropertyName("frame")]
    public int Frame { get; set; }

    [JsonPropertyName("total_frames")]
    public int TotalFrames { get; set; }

    [JsonPropertyName("progress_pct")]
    public double ProgressPct { get; set; }

    [JsonPropertyName("width")]
    public int Width { get; set; }

    [JsonPropertyName("height")]
    public int Height { get; set; }

    [JsonPropertyName("fps")]
    public int Fps { get; set; }

    [JsonPropertyName("duration_sec")]
    public double DurationSec { get; set; }

    [JsonPropertyName("elapsed_sec")]
    public double ElapsedSec { get; set; }

    [JsonPropertyName("eta_sec")]
    public double EtaSec { get; set; }

    [JsonPropertyName("encoder")]
    public string Encoder { get; set; } = string.Empty;

    [JsonPropertyName("output_format")]
    public string OutputFormat { get; set; } = "mp4";

    [JsonPropertyName("has_mp4")]
    public bool HasMp4 { get; set; }

    [JsonPropertyName("has_gif")]
    public bool HasGif { get; set; }

    [JsonPropertyName("mp4_url")]
    public string? Mp4Url { get; set; }

    [JsonPropertyName("gif_url")]
    public string? GifUrl { get; set; }

    [JsonPropertyName("error")]
    public string? Error { get; set; }

    [JsonPropertyName("ram_mb")]
    public double RamMb { get; set; }

    [JsonPropertyName("logs")]
    public List<PygameLogEntry> Logs { get; set; } = new();

    public bool IsFinished =>
        Status is "completed" or "failed" or "cancelled";
}
