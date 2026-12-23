using System.Text.Json.Serialization;

namespace DesktopApp.Models;

public sealed class HairstylePresetItem
{
    [JsonPropertyName("id")]
    public string Id { get; set; } = "none";

    [JsonPropertyName("name")]
    public string Name { get; set; } = "Original Hair";

    [JsonPropertyName("path")]
    public string Path { get; set; } = string.Empty;
}

public sealed class HairstyleListResponse
{
    [JsonPropertyName("presets")]
    public List<HairstylePresetItem> Presets { get; set; } = new();

    [JsonPropertyName("ai_inpaint_available")]
    public bool AiInpaintAvailable { get; set; }
}

public sealed class PortraitAnalyzeResponse
{
    [JsonPropertyName("image_hash")]
    public string ImageHash { get; set; } = string.Empty;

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

    [JsonPropertyName("landmarks_detected")]
    public bool LandmarksDetected { get; set; }

    [JsonPropertyName("backends")]
    public Dictionary<string, string>? Backends { get; set; }

    [JsonPropertyName("original_preview_b64")]
    public string? OriginalPreviewB64 { get; set; }

    [JsonPropertyName("hair_mask_b64")]
    public string? HairMaskB64 { get; set; }

    [JsonPropertyName("skin_mask_b64")]
    public string? SkinMaskB64 { get; set; }

    [JsonPropertyName("eyes_mask_b64")]
    public string? EyesMaskB64 { get; set; }

    [JsonPropertyName("lips_mask_b64")]
    public string? LipsMaskB64 { get; set; }
}

public sealed class SpotHealPointDto
{
    [JsonPropertyName("x")]
    public double X { get; set; }

    [JsonPropertyName("y")]
    public double Y { get; set; }

    [JsonPropertyName("radius")]
    public double Radius { get; set; } = 0.015;
}

public sealed class PortraitRenderRequest
{
    [JsonPropertyName("image_hash")]
    public string? ImageHash { get; set; }

    // Hair Color & Style
    [JsonPropertyName("hair_color")]
    public string HairColor { get; set; } = "#2C2220";

    [JsonPropertyName("hair_ombre_enabled")]
    public bool HairOmbreEnabled { get; set; }

    [JsonPropertyName("hair_ombre_tip_color")]
    public string HairOmbreTipColor { get; set; } = "#8C52FF";

    [JsonPropertyName("hair_strength")]
    public double HairStrength { get; set; }

    [JsonPropertyName("hair_brightness")]
    public double HairBrightness { get; set; }

    [JsonPropertyName("hair_saturation")]
    public double HairSaturation { get; set; }

    [JsonPropertyName("hair_gloss")]
    public double HairGloss { get; set; }

    [JsonPropertyName("hair_feather")]
    public double HairFeather { get; set; } = 3.0;

    [JsonPropertyName("hairstyle_preset")]
    public string HairstylePreset { get; set; } = "none";

    [JsonPropertyName("hairstyle_custom_png")]
    public string HairstyleCustomPng { get; set; } = string.Empty;

    [JsonPropertyName("hairstyle_volume")]
    public double HairstyleVolume { get; set; } = 1.0;

    [JsonPropertyName("hairstyle_opacity")]
    public double HairstyleOpacity { get; set; } = 0.90;

    // Eyes
    [JsonPropertyName("eye_color")]
    public string EyeColor { get; set; } = "#2E86DE";

    [JsonPropertyName("eye_intensity")]
    public double EyeIntensity { get; set; }

    [JsonPropertyName("eye_iris_scale")]
    public double EyeIrisScale { get; set; } = 1.0;

    [JsonPropertyName("eye_limbal_ring")]
    public double EyeLimbalRing { get; set; }

    [JsonPropertyName("eye_sclera_whitening")]
    public double EyeScleraWhitening { get; set; }

    [JsonPropertyName("eye_catchlight_boost")]
    public double EyeCatchlightBoost { get; set; }

    // Skin Tone
    [JsonPropertyName("skin_lightness")]
    public double SkinLightness { get; set; }

    [JsonPropertyName("skin_warmth")]
    public double SkinWarmth { get; set; }

    [JsonPropertyName("skin_saturation")]
    public double SkinSaturation { get; set; }

    [JsonPropertyName("skin_redness_reduction")]
    public double SkinRednessReduction { get; set; }

    // Blemishes & Retouch
    [JsonPropertyName("auto_blemish_enabled")]
    public bool AutoBlemishEnabled { get; set; }

    [JsonPropertyName("blemish_sensitivity")]
    public double BlemishSensitivity { get; set; } = 0.55;

    [JsonPropertyName("preserve_moles")]
    public bool PreserveMoles { get; set; } = true;

    [JsonPropertyName("manual_spots")]
    public List<SpotHealPointDto> ManualSpots { get; set; } = new();

    [JsonPropertyName("skin_smoothing")]
    public double SkinSmoothing { get; set; }

    [JsonPropertyName("texture_preserve")]
    public double TexturePreserve { get; set; } = 0.65;

    [JsonPropertyName("oil_control")]
    public double OilControl { get; set; }

    [JsonPropertyName("under_eye_lift")]
    public double UnderEyeLift { get; set; }

    // Lips, Brows, Teeth
    [JsonPropertyName("lip_color")]
    public string LipColor { get; set; } = "#C2415C";

    [JsonPropertyName("lip_opacity")]
    public double LipOpacity { get; set; }

    [JsonPropertyName("lip_gloss")]
    public double LipGloss { get; set; }

    [JsonPropertyName("brow_color")]
    public string BrowColor { get; set; } = "#34261E";

    [JsonPropertyName("brow_strength")]
    public double BrowStrength { get; set; }

    [JsonPropertyName("teeth_whitening")]
    public double TeethWhitening { get; set; }

    // Export options
    [JsonPropertyName("export_format")]
    public string ExportFormat { get; set; } = "png";

    [JsonPropertyName("jpeg_quality")]
    public int JpegQuality { get; set; } = 92;
}

public sealed class PortraitRenderResponse
{
    [JsonPropertyName("image_b64")]
    public string ImageB64 { get; set; } = string.Empty;

    [JsonPropertyName("format")]
    public string Format { get; set; } = "png";

    [JsonPropertyName("width")]
    public int Width { get; set; }

    [JsonPropertyName("height")]
    public int Height { get; set; }

    [JsonPropertyName("elapsed_ms")]
    public int ElapsedMs { get; set; }

    [JsonPropertyName("ram_mb")]
    public double RamMb { get; set; }

    [JsonPropertyName("backends")]
    public Dictionary<string, string>? Backends { get; set; }
}
