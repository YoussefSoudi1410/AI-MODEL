using System.Text.Json.Serialization;

namespace DesktopApp.Models;

public sealed class HealthResponse
{
    [JsonPropertyName("status")]
    public string Status { get; set; } = "";

    [JsonPropertyName("ram_mb")]
    public double RamMb { get; set; }

    [JsonPropertyName("cached_image_hash")]
    public string? CachedImageHash { get; set; }

    [JsonPropertyName("cached_size")]
    public int[]? CachedSize { get; set; }

    [JsonPropertyName("backends")]
    public Dictionary<string, string>? Backends { get; set; }
}

public sealed class AnalyzeResponse
{
    [JsonPropertyName("image_hash")]
    public string ImageHash { get; set; } = "";

    [JsonPropertyName("width")]
    public int Width { get; set; }

    [JsonPropertyName("height")]
    public int Height { get; set; }

    [JsonPropertyName("cache_hit")]
    public bool CacheHit { get; set; }

    [JsonPropertyName("elapsed_ms")]
    public int ElapsedMs { get; set; }

    [JsonPropertyName("ram_mb")]
    public double RamMb { get; set; }

    [JsonPropertyName("backends")]
    public Dictionary<string, string>? Backends { get; set; }

    [JsonPropertyName("mask_preview_b64")]
    public string? MaskPreviewB64 { get; set; }

    [JsonPropertyName("depth_preview_b64")]
    public string? DepthPreviewB64 { get; set; }

    [JsonPropertyName("edge_preview_b64")]
    public string? EdgePreviewB64 { get; set; }
}

public sealed class StaticRenderRequest
{
    [JsonPropertyName("image_hash")]
    public string? ImageHash { get; set; }

    [JsonPropertyName("style")]
    public string Style { get; set; } = "flow_field";

    [JsonPropertyName("full_resolution")]
    public bool FullResolution { get; set; }

    [JsonPropertyName("include_svg")]
    public bool IncludeSvg { get; set; } = true;

    [JsonPropertyName("color_theme")]
    public string ColorTheme { get; set; } = "charcoal_ivory";

    [JsonPropertyName("density")]
    public double Density { get; set; } = 70.0;

    [JsonPropertyName("detail")]
    public double Detail { get; set; } = 75.0;

    [JsonPropertyName("depth_warp")]
    public double DepthWarp { get; set; } = 0.45;

    [JsonPropertyName("use_mask")]
    public bool UseMask { get; set; } = true;

    [JsonPropertyName("use_depth")]
    public bool UseDepth { get; set; } = true;

    [JsonPropertyName("edge_overlay")]
    public bool EdgeOverlay { get; set; } = true;

    [JsonPropertyName("bg_opacity")]
    public double BgOpacity { get; set; } = 0.12;

    [JsonPropertyName("seed")]
    public int Seed { get; set; } = 42108;

    [JsonPropertyName("stipple_method")]
    public string StippleMethod { get; set; } = "voronoi";

    [JsonPropertyName("ascii_mode")]
    public string AsciiMode { get; set; } = "binary";

    [JsonPropertyName("ascii_grid_size")]
    public int AsciiGridSize { get; set; } = 10;

    [JsonPropertyName("ascii_contrast")]
    public double AsciiContrast { get; set; } = 1.25;

    [JsonPropertyName("ascii_chars")]
    public string AsciiChars { get; set; } = "@#%*+=-:. ";

    [JsonPropertyName("code_tokens")]
    public string CodeTokens { get; set; } = "def return self async await yield class";

    [JsonPropertyName("pixel_size")]
    public int PixelSize { get; set; } = 10;

    [JsonPropertyName("pixel_palette")]
    public string PixelPalette { get; set; } = "pico8";

    [JsonPropertyName("pixel_color_count")]
    public int PixelColorCount { get; set; } = 12;

    [JsonPropertyName("pixel_dithering")]
    public string PixelDithering { get; set; } = "bayer";

    [JsonPropertyName("pixel_grid_lines")]
    public bool PixelGridLines { get; set; }

    [JsonPropertyName("pixel_grid_width")]
    public double PixelGridWidth { get; set; } = 1.0;

    [JsonPropertyName("pixel_grid_color")]
    public string PixelGridColor { get; set; } = "#0C0E12";

    [JsonPropertyName("pixel_bg_mode")]
    public string PixelBgMode { get; set; } = "transparent";

    [JsonPropertyName("pixel_bg_color")]
    public string PixelBgColor { get; set; } = "#0C0E12";
}

public sealed class StaticRenderResponse
{
    [JsonPropertyName("image_b64")]
    public string ImageB64 { get; set; } = "";

    [JsonPropertyName("svg_content")]
    public string? SvgContent { get; set; }

    [JsonPropertyName("width")]
    public int Width { get; set; }

    [JsonPropertyName("height")]
    public int Height { get; set; }

    [JsonPropertyName("elapsed_ms")]
    public int ElapsedMs { get; set; }

    [JsonPropertyName("primitives_count")]
    public int PrimitivesCount { get; set; }

    [JsonPropertyName("ram_mb")]
    public double RamMb { get; set; }

    [JsonPropertyName("backends")]
    public Dictionary<string, string>? Backends { get; set; }
}

public sealed class AnimatedRenderRequest
{
    [JsonPropertyName("image_hash")]
    public string? ImageHash { get; set; }

    [JsonPropertyName("format")]
    public string Format { get; set; } = "mp4";

    [JsonPropertyName("shader")]
    public string Shader { get; set; } = "particles";

    [JsonPropertyName("width")]
    public int Width { get; set; } = 640;

    [JsonPropertyName("height")]
    public int Height { get; set; } = 640;

    [JsonPropertyName("fps")]
    public int Fps { get; set; } = 24;

    [JsonPropertyName("duration_sec")]
    public double DurationSec { get; set; } = 4.5;

    [JsonPropertyName("max_points")]
    public int MaxPoints { get; set; } = 11000;

    [JsonPropertyName("depth_strength")]
    public double DepthStrength { get; set; } = 1.0;

    [JsonPropertyName("rotation_deg")]
    public double RotationDeg { get; set; } = 18.0;

    [JsonPropertyName("add_butterfly")]
    public bool AddButterfly { get; set; } = true;

    [JsonPropertyName("add_dust_trail")]
    public bool AddDustTrail { get; set; } = true;

    [JsonPropertyName("use_mask")]
    public bool UseMask { get; set; } = true;

    [JsonPropertyName("use_depth")]
    public bool UseDepth { get; set; } = true;

    [JsonPropertyName("code_tokens")]
    public string CodeTokens { get; set; } = "0 1 @ # * + AI 3D";

    [JsonPropertyName("seed")]
    public int Seed { get; set; } = 42108;
}

public sealed class AnimatedRenderResponse
{
    [JsonPropertyName("file_path")]
    public string FilePath { get; set; } = "";

    [JsonPropertyName("file_name")]
    public string FileName { get; set; } = "";

    [JsonPropertyName("format")]
    public string Format { get; set; } = "mp4";

    [JsonPropertyName("width")]
    public int Width { get; set; }

    [JsonPropertyName("height")]
    public int Height { get; set; }

    [JsonPropertyName("fps")]
    public int Fps { get; set; }

    [JsonPropertyName("frames")]
    public int Frames { get; set; }

    [JsonPropertyName("points_count")]
    public int PointsCount { get; set; }

    [JsonPropertyName("elapsed_ms")]
    public int ElapsedMs { get; set; }

    [JsonPropertyName("encoder")]
    public string Encoder { get; set; } = "";

    [JsonPropertyName("download_url")]
    public string DownloadUrl { get; set; } = "";

    [JsonPropertyName("ram_mb")]
    public double RamMb { get; set; }
}
