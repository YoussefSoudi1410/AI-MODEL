export type StudioPage = "home" | "workspace" | "models" | "training" | "settings";

export type EngineModeId = "standard-local" | "precision-local" | "archival-local";

export type PresetId =
  | "organic-flow"
  | "mathematical-curves"
  | "generative-line-art"
  | "particle-structures"
  | "geometric-art"
  | "botanical-generative"
  | "abstract-procedural";

export type ColorModeId =
  | "monochrome-ink"
  | "charcoal-ivory"
  | "cobalt-accent"
  | "warm-sepia"
  | "full-spectral";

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
  customNote: string;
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
