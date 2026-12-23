using System.IO;
using System.Text.Json.Serialization;
using System.Windows.Media.Imaging;

namespace DesktopApp.Models;

public sealed class HistoryItem
{
    public long Id { get; set; }
    public string Title { get; set; } = string.Empty;
    public string CreatedAt { get; set; } = string.Empty;
    public string Mode { get; set; } = "Static & Vector";
    public string StyleName { get; set; } = "flow_field";
    public string ColorTheme { get; set; } = "charcoal_ivory";
    public string SourceImagePath { get; set; } = string.Empty;
    public string? OutputPath { get; set; }
    public string ThumbnailPath { get; set; } = string.Empty;
    public string ParametersJson { get; set; } = "{}";
    public int RenderTimeMs { get; set; }
    public bool IsFavorite { get; set; }

    public string StyleDisplayName => StyleName switch
    {
        "flow_field" => "Flow Field",
        "voronoi_stipple" => "Voronoi Stipple",
        "ascii_art" => "ASCII / Code",
        "pixel_art" => "Pixel Art",
        "particles" => "3D Particles",
        "code_tokens" => "3D Code Shader",
        "pygame_animation" => "Pygame Video",
        "portrait_retouch" => "Portrait Retouch",
        _ => StyleName
    };

    public string StyleBadgeColor => StyleName switch
    {
        "flow_field" => "#2563EB",
        "voronoi_stipple" => "#7C3AED",
        "ascii_art" => "#059669",
        "pixel_art" => "#D97706",
        "particles" => "#0891B2",
        "code_tokens" => "#DB2777",
        "pygame_animation" => "#16A34A",
        "portrait_retouch" => "#E11D48",
        _ => "#475569"
    };

    public string ModeShortLabel => Mode switch
    {
        var m when m.StartsWith("3D", StringComparison.OrdinalIgnoreCase) => "3D",
        var m when m.StartsWith("Pygame", StringComparison.OrdinalIgnoreCase) => "PYGAME",
        var m when m.StartsWith("Portrait", StringComparison.OrdinalIgnoreCase) => "PORTRAIT",
        _ => "STATIC"
    };

    public string RenderTimeLabel =>
        RenderTimeMs >= 1000
            ? $"{RenderTimeMs / 1000.0:0.0} s"
            : $"{Math.Max(0, RenderTimeMs)} ms";

    public string RelativeTime
    {
        get
        {
            if (!DateTimeOffset.TryParse(CreatedAt, out var dto))
                return CreatedAt;

            var delta = DateTimeOffset.UtcNow - dto.ToUniversalTime();
            if (delta.TotalSeconds < 60) return "Just now";
            if (delta.TotalMinutes < 60) return $"{(int)delta.TotalMinutes}m ago";
            if (delta.TotalHours < 24) return $"{(int)delta.TotalHours}h ago";
            if (delta.TotalDays < 7) return $"{(int)delta.TotalDays}d ago";
            return dto.ToLocalTime().ToString("MMM d, HH:mm");
        }
    }

    public string FavoriteGlyph => IsFavorite ? "★" : "☆";
    public string FavoriteBrushHex => IsFavorite ? "#F59E0B" : "#64748B";
    public bool HasOutputFile => !string.IsNullOrWhiteSpace(OutputPath) && File.Exists(OutputPath);
    public bool HasThumbnailFile => !string.IsNullOrWhiteSpace(ThumbnailPath) && File.Exists(ThumbnailPath);
    public bool SourceExists => !string.IsNullOrWhiteSpace(SourceImagePath) && File.Exists(SourceImagePath);

    private BitmapImage? _thumbnailCache;
    private bool _thumbnailLoaded;

    public BitmapImage? ThumbnailImage
    {
        get
        {
            if (_thumbnailLoaded) return _thumbnailCache;
            _thumbnailLoaded = true;

            if (string.IsNullOrWhiteSpace(ThumbnailPath) || !File.Exists(ThumbnailPath))
                return null;

            try
            {
                var bytes = File.ReadAllBytes(ThumbnailPath);
                using var ms = new MemoryStream(bytes);
                var bmp = new BitmapImage();
                bmp.BeginInit();
                bmp.CacheOption = BitmapCacheOption.OnLoad;
                bmp.StreamSource = ms;
                bmp.EndInit();
                bmp.Freeze();
                _thumbnailCache = bmp;
            }
            catch
            {
                _thumbnailCache = null;
            }

            return _thumbnailCache;
        }
    }
}

public sealed class StudioParametersSnapshot
{
    [JsonPropertyName("mode")]
    public string Mode { get; set; } = "static";

    // Vision options
    [JsonPropertyName("remove_background")]
    public bool RemoveBackground { get; set; } = true;

    [JsonPropertyName("use_depth")]
    public bool UseDepth { get; set; } = true;

    [JsonPropertyName("use_edges")]
    public bool UseEdges { get; set; } = true;

    // Static parameters
    [JsonPropertyName("style")]
    public string Style { get; set; } = "flow_field";

    [JsonPropertyName("color_theme")]
    public string ColorTheme { get; set; } = "charcoal_ivory";

    [JsonPropertyName("density")]
    public double Density { get; set; } = 70.0;

    [JsonPropertyName("detail")]
    public double Detail { get; set; } = 75.0;

    [JsonPropertyName("depth_warp")]
    public double DepthWarp { get; set; } = 0.45;

    [JsonPropertyName("ascii_mode")]
    public string AsciiMode { get; set; } = "binary";

    [JsonPropertyName("ascii_grid_size")]
    public double AsciiGridSize { get; set; } = 10.0;

    [JsonPropertyName("ascii_tokens")]
    public string AsciiTokens { get; set; } = "def return self async await yield";

    [JsonPropertyName("stipple_method")]
    public string StippleMethod { get; set; } = "voronoi";

    [JsonPropertyName("pixel_size")]
    public double PixelSize { get; set; } = 10.0;

    [JsonPropertyName("pixel_palette")]
    public string PixelPalette { get; set; } = "pico8";

    [JsonPropertyName("pixel_dither")]
    public string PixelDither { get; set; } = "bayer";

    [JsonPropertyName("pixel_grid_lines")]
    public bool PixelGridLines { get; set; }

    [JsonPropertyName("pixel_transparent")]
    public bool PixelTransparent { get; set; } = true;

    // 3D animated reveal parameters
    [JsonPropertyName("shader_3d")]
    public string Shader3D { get; set; } = "particles";

    [JsonPropertyName("add_butterfly")]
    public bool AddButterfly { get; set; } = true;

    [JsonPropertyName("add_dust_trail")]
    public bool AddDustTrail { get; set; } = true;

    [JsonPropertyName("duration_sec")]
    public double DurationSec { get; set; } = 4.5;

    [JsonPropertyName("fps")]
    public double Fps { get; set; } = 24.0;

    [JsonPropertyName("rotation_deg")]
    public double RotationDeg { get; set; } = 18.0;

    [JsonPropertyName("tokens_3d")]
    public string Tokens3D { get; set; } = "0 1 @ # * + AI 3D";

    [JsonPropertyName("video_format")]
    public string VideoFormat { get; set; } = "mp4";
}

public sealed class HistoryFilterOptions
{
    public string SearchQuery { get; set; } = string.Empty;
    public string Category { get; set; } = "all"; // "all" | "favorites" | "static" | "3d"
    public string StyleFilter { get; set; } = "all"; // "all" or specific style_name
}
