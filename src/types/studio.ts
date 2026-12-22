export type StudioPage = "home" | "workspace" | "models" | "training" | "settings";

export type EngineModeId = "standard-local" | "precision-local" | "archival-local";

export type PresetId =
  | "organic-flow"
  | "mathematical-curves"
  | "generative-line-art"
  | "particle-structures"
  | "geometric-art"
  | "botanical-generative"
  | "abstract-procedural"
  | "ascii-binary"
  | "pixel-art";

export type ColorModeId =
  | "monochrome-ink"
  | "charcoal-ivory"
  | "cobalt-accent"
  | "warm-sepia"
  | "terminal-green"
  | "full-spectral";

export type EdgeMapMode = "edges" | "grayscale-contrast" | "inverted-depth";

export type AsciiSubMode = "ascii" | "binary";

export type PixelPaletteId =
  | "original"
  | "gameboy"
  | "grayscale"
  | "pico8"
  | "cyber-neon"
  | "custom";

export type PixelDitherMode = "none" | "bayer" | "floyd-steinberg";

export type PixelBgMode = "transparent" | "solid";

export type OutputResolution = "1K" | "2K" | "4K";

export type AspectRatioOption = "auto" | "1:1" | "4:3" | "3:4" | "16:9" | "9:16" | "3:2" | "2:3";

export interface GenerationParams {
  engineMode: EngineModeId;
  presetId: PresetId;
  strength: number; // 0.15 to 1.0
  detailLevel: number; // 1 to 100
  lineDensity: number; // 1 to 100
  structuralPreservation: number; // 1 to 100
  colorMode: ColorModeId;
  outputResolution: OutputResolution;
  aspectRatio: AspectRatioOption;
  seed: number;
  useEdgeConditioning: boolean;
  // Preprocessing upgrades
  edgeMapMode: EdgeMapMode;
  useBilateralFilter: boolean;
  useClahe: boolean;
  // Lightweight Browser AI options
  isolateBackground: boolean;
  backgroundOpacity: number; // 0 to 0.6 (how much artwork remains in background)
  boostFaceFeatures: boolean;
  // ASCII / Binary preset options
  asciiMode: AsciiSubMode;
  asciiGridSize: number; // 6 to 24 px cell width
  asciiChars: string;
  asciiContrast: number; // 0.6 to 2.4
  // Pixel Art / Retro Mosaic options
  pixelSize: number; // 4 to 32
  pixelPalette: PixelPaletteId;
  pixelColorCount: number; // 2 to 32 (used for custom / grayscale)
  pixelDithering: PixelDitherMode;
  pixelGridLines: boolean;
  pixelGridWidth: number; // 0.5 to 3 px
  pixelGridColor: string;
  pixelBgMode: PixelBgMode;
  pixelBgColor: string;
  customNote: string;
}

export interface MaskBuffer {
  width: number;
  height: number;
  data: Uint8Array;
}

export type VisionEngineSource = "mediapipe" | "heuristic" | "idle" | "loading" | "error";

export interface VisionAnalysisResult {
  personMask?: MaskBuffer;
  personSource?: "mediapipe" | "heuristic";
  faceBoostMask?: MaskBuffer;
  faceSource?: "mediapipe" | "heuristic";
  faceLandmarksCount?: number;
  notice?: string;
}

export interface StudioPreset {
  id: PresetId;
  name: string;
  shortLabel: string;
  algorithmName: string;
  description: string;
  bestFor: string;
  defaults: {
    strength: number;
    detailLevel: number;
    lineDensity: number;
    structuralPreservation: number;
    colorMode: ColorModeId;
  };
  sampleImage?: string;
}

export interface SourceImageMeta {
  name: string;
  mimeType: string;
  width: number;
  height: number;
  fileSizeBytes: number;
  aspectLabel: string;
}

export interface StudioProject {
  id: string;
  title: string;
  createdAt: number;
  presetId: PresetId;
  engineMode: EngineModeId;
  sourceDataUrl: string;
  generatedDataUrl: string;
  edgeMapDataUrl?: string;
  params: GenerationParams;
  sourceMeta: SourceImageMeta;
  elapsedMs: number;
}

export interface StudioSettings {
  defaultEngineMode: EngineModeId;
  defaultExportFormat: "png" | "jpeg";
  jpegQuality: number;
  defaultResolution: OutputResolution;
  autoAttachEdgeMap: boolean;
  autoSaveProjects: boolean;
}

export interface EngineModeSpec {
  id: EngineModeId;
  name: string;
  tierLabel: string;
  summary: string;
  strokeMultiplier: number;
  tensorPasses: number;
  recommendedFor: string;
}

export interface DatasetItem {
  id: string;
  name: string;
  dataUrl: string;
  width: number;
  height: number;
  aspectRatio: string;
  caption: string;
  valid: boolean;
  issue?: string;
}

export interface LoraTrainingConfig {
  projectName: string;
  baseModel: "stabilityai/stable-diffusion-xl-base-1.0" | "runwayml/stable-diffusion-v1-5";
  triggerWord: string;
  resolution: 512 | 768 | 1024;
  loraRank: 8 | 16 | 32 | 64;
  loraAlpha: 8 | 16 | 32 | 64;
  epochs: number;
  learningRate: number;
  batchSize: 1 | 2 | 4;
  gradientAccumulation: 1 | 2 | 4 | 8;
  checkpointEveryEpochs: number;
  optimizer: "AdamW8bit" | "AdamW" | "Prodigy";
  mixedPrecision: "fp16" | "bf16" | "no";
}
