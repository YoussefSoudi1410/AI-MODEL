import type {
  ColorModeId,
  EngineModeSpec,
  GenerationParams,
  PixelPaletteId,
  StudioPreset,
} from "../types/studio.ts";

export const SHOWCASE_IMAGES = {
  heroPortrait: "/src/assets/images/hero_generative_portrait_1797972782008.jpg",
  organicFlow: "/src/assets/images/preset_organic_flow_1797972782803.jpg",
  geometricArch: "/src/assets/images/preset_geometric_arch_1797972782992.jpg",
  particleFauna: "/src/assets/images/preset_particle_fauna_1797972780917.jpg",
  sampleFlower: "/src/assets/images/sample_source_flower_1797972780747.jpg",
} as const;

export const DEFAULT_ASCII_RAMP = "@#%*+=-:. ";

export const PIXEL_PALETTES: Array<{
  id: PixelPaletteId;
  label: string;
  swatches: string[];
  colors: string[] | null;
}> = [
  {
    id: "original",
    label: "Original Full Color",
    swatches: ["#3B82F6", "#10B981", "#F59E0B", "#EF4444"],
    colors: null,
  },
  {
    id: "gameboy",
    label: "GameBoy 4-Color",
    swatches: ["#0F380F", "#306230", "#8BAC0F", "#9BBC0F"],
    colors: ["#0F380F", "#306230", "#8BAC0F", "#9BBC0F"],
  },
  {
    id: "grayscale",
    label: "Grayscale",
    swatches: ["#111317", "#525866", "#A3AAB8", "#F1F3F5"],
    colors: null,
  },
  {
    id: "pico8",
    label: "Pico-8 (16-Color)",
    swatches: ["#000000", "#FF004D", "#00E436", "#29ADFF"],
    colors: [
      "#000000", "#1D2B53", "#7E2553", "#008751",
      "#AB5236", "#5F574F", "#C2C3C7", "#FFF1E8",
      "#FF004D", "#FFA300", "#FFEC27", "#00E436",
      "#29ADFF", "#83769C", "#FF77A8", "#FFCCAA",
    ],
  },
  {
    id: "cyber-neon",
    label: "Cyber Neon",
    swatches: ["#090A14", "#A855F7", "#EC4899", "#22D3EE"],
    colors: [
      "#090A14", "#1A103C", "#4C1D95", "#A855F7",
      "#EC4899", "#F43F5E", "#06B6D4", "#22D3EE",
      "#FDE047", "#F8FAFC",
    ],
  },
  {
    id: "custom",
    label: "Custom Color Count",
    swatches: ["#1E293B", "#60A5FA", "#E2E8F0", "#F97316"],
    colors: null,
  },
];

export const ENGINE_MODES: EngineModeSpec[] = [
  {
    id: "standard-local",
    name: "Standard Local",
    tierLabel: "Fast (i7-7500U)",
    summary:
      "Balanced Bilateral/Gaussian smoothing, single structure-tensor pass, and snappy curve advection designed for dual-core laptops.",
    strokeMultiplier: 0.95,
    tensorPasses: 1,
    recommendedFor: "Quick slider exploration & low-RAM devices",
  },
  {
    id: "precision-local",
    name: "Precision Tensor",
    tierLabel: "Refined Contours",
    summary:
      "Multi-pass edge-tangent smoothing with higher streamline/particle sampling density and crisp sub-pixel contour ink locking.",
    strokeMultiplier: 1.4,
    tensorPasses: 2,
    recommendedFor: "Portraits, botanicals & detailed studies",
  },
  {
    id: "archival-local",
    name: "Archival Plotter",
    tierLabel: "Ultra Fine",
    summary:
      "Maximum curve fidelity, refined multi-pass orientation tensors, and dense fine-line plotting built for 2K/4K PNG & SVG prints.",
    strokeMultiplier: 1.85,
    tensorPasses: 3,
    recommendedFor: "Final gallery prints & SVG exports",
  },
];

export const COLOR_MODES: Array<{
  id: ColorModeId;
  label: string;
  swatches: [string, string, string];
  background: string;
  inkPrimary: string;
  inkSecondary: string;
  inkAccent: string;
  isDarkCanvas: boolean;
  description: string;
}> = [
  {
    id: "charcoal-ivory",
    label: "Charcoal & Ivory",
    swatches: ["#111317", "#64748B", "#F4F4F0"],
    background: "#101216",
    inkPrimary: "#F4F4F0",
    inkSecondary: "#8FA1B8",
    inkAccent: "#DCE6F2",
    isDarkCanvas: true,
    description: "Warm ivory plotting lines on deep matte charcoal paper.",
  },
  {
    id: "monochrome-ink",
    label: "Monochrome Ink",
    swatches: ["#F5F5F2", "#52525B", "#0E0F12"],
    background: "#F4F3EF",
    inkPrimary: "#111317",
    inkSecondary: "#4B525E",
    inkAccent: "#0A0B0E",
    isDarkCanvas: false,
    description: "Obsidian archival ink plotted onto alabaster museum stock.",
  },
  {
    id: "cobalt-accent",
    label: "Cobalt Accent",
    swatches: ["#F4F5F7", "#181C24", "#2563EB"],
    background: "#F4F5F7",
    inkPrimary: "#1A1F29",
    inkSecondary: "#5A6577",
    inkAccent: "#2563EB",
    isDarkCanvas: false,
    description: "Crisp drafting charcoal paired with measured cobalt contour vectors.",
  },
  {
    id: "warm-sepia",
    label: "Warm Sepia",
    swatches: ["#F3EEE5", "#6B5642", "#261E18"],
    background: "#F2ECE1",
    inkPrimary: "#2B2118",
    inkSecondary: "#6E5844",
    inkAccent: "#8B5E3C",
    isDarkCanvas: false,
    description: "Fine iron-gall and umber inks over lightly textured rag paper.",
  },
  {
    id: "terminal-green",
    label: "Terminal Matrix",
    swatches: ["#090D0B", "#10B981", "#A7F3D0"],
    background: "#090D0B",
    inkPrimary: "#34D399",
    inkSecondary: "#059669",
    inkAccent: "#A7F3D0",
    isDarkCanvas: true,
    description: "Classic phosphor green matrix glyphs and lines on deep obsidian ground.",
  },
  {
    id: "full-spectral",
    label: "Full Spectral",
    swatches: ["#141720", "#4A7298", "#C88A5A"],
    background: "#11141B",
    inkPrimary: "#EAEFF5",
    inkSecondary: "#7A8FA6",
    inkAccent: "#60A5FA",
    isDarkCanvas: true,
    description: "True colors sampled directly from your photograph on dark matte slate.",
  },
];

export const STUDIO_PRESETS: StudioPreset[] = [
  {
    id: "organic-flow",
    name: "Organic Flow",
    shortLabel: "ETF Streamlines",
    algorithmName: "Structure-Tensor Edge Tangent Flow + RK2 Splines",
    description:
      "Computes a smoothed edge-tangent vector field from the image gradient tensor and advects thousands of continuous Bézier streamlines along contours.",
    bestFor: "Portraits, petals, water, draped fabric",
    defaults: {
      strength: 0.88,
      detailLevel: 76,
      lineDensity: 72,
      structuralPreservation: 78,
      colorMode: "charcoal-ivory",
    },
    sampleImage: SHOWCASE_IMAGES.organicFlow,
  },
  {
    id: "mathematical-curves",
    name: "Mathematical Curves",
    shortLabel: "Harmonic Bézier",
    algorithmName: "Gradient-Warped Harmonic Contours + Ruled Envelopes",
    description:
      "Wraps parametric harmonic curves and concentric Bézier trajectories around luminance peaks and edge tangents with controlled phase modulation.",
    bestFor: "Vehicles, industrial products, portraits",
    defaults: {
      strength: 0.88,
      detailLevel: 80,
      lineDensity: 70,
      structuralPreservation: 82,
      colorMode: "charcoal-ivory",
    },
    sampleImage: SHOWCASE_IMAGES.heroPortrait,
  },
  {
    id: "generative-line-art",
    name: "Generative Line Art",
    shortLabel: "Plotter Engraving",
    algorithmName: "Luminance-Modulated Scan Ribbons + Cross-Hatching",
    description:
      "Converts pixel tone into variable-amplitude pen-plotter scan waves paired with diagonal contour cross-hatching and crisp Canny edges.",
    bestFor: "Portraits, statues, landscapes, objects",
    defaults: {
      strength: 0.84,
      detailLevel: 78,
      lineDensity: 84,
      structuralPreservation: 86,
      colorMode: "monochrome-ink",
    },
  },
  {
    id: "particle-structures",
    name: "Particle Structures",
    shortLabel: "Weighted Stipple",
    algorithmName: "Luminance Importance Stippling + Micro-Orbit Arcs",
    description:
      "Distributes thousands of tonal micro-particles via importance sampling with local separation and delicate connecting tangent arcs.",
    bestFor: "Animals, silhouettes, faces, clouds",
    defaults: {
      strength: 0.92,
      detailLevel: 74,
      lineDensity: 78,
      structuralPreservation: 74,
      colorMode: "charcoal-ivory",
    },
    sampleImage: SHOWCASE_IMAGES.particleFauna,
  },
  {
    id: "geometric-art",
    name: "Geometric Art",
    shortLabel: "Delaunay Mesh",
    algorithmName: "Gradient-Weighted Bowyer-Watson Delaunay Triangulation",
    description:
      "Samples dense vertices along edges and corners, computes exact Delaunay triangles, and plots architectural wireframes with selective accent planes.",
    bestFor: "Architecture, cars, interiors, rigid forms",
    defaults: {
      strength: 0.84,
      detailLevel: 86,
      lineDensity: 66,
      structuralPreservation: 88,
      colorMode: "cobalt-accent",
    },
    sampleImage: SHOWCASE_IMAGES.geometricArch,
  },
  {
    id: "botanical-generative",
    name: "Botanical Generative Art",
    shortLabel: "Phyllotaxis Veins",
    algorithmName: "Golden-Angle Spiral Seeding + Recursive Tangent Veins",
    description:
      "Combines Fibonacci golden-angle sampling (137.5°) with branching gradient-guided vein splines and fine stippled botanical buds.",
    bestFor: "Flowers, foliage, macro organic studies",
    defaults: {
      strength: 0.86,
      detailLevel: 80,
      lineDensity: 70,
      structuralPreservation: 80,
      colorMode: "warm-sepia",
    },
  },
  {
    id: "abstract-procedural",
    name: "Abstract Procedural Art",
    shortLabel: "Curl Noise",
    algorithmName: "Divergence-Free 2D Curl Noise + Edge-Guided Ribbons",
    description:
      "Blends a seeded multi-octave curl-noise vector field with your photo's structural tangents for sweeping interference ribbons and rhythmic abstraction.",
    bestFor: "Editorial posters, landscapes, moody scenes",
    defaults: {
      strength: 0.92,
      detailLevel: 68,
      lineDensity: 66,
      structuralPreservation: 58,
      colorMode: "full-spectral",
    },
  },
  {
    id: "ascii-binary",
    name: "ASCII / Binary Art",
    shortLabel: "0/1 & Glyphs",
    algorithmName: "Adaptive Glyph Luminance Mapping (ASCII / Binary Matrix)",
    description:
      "Translates CLAHE-enhanced tonal density into crisp Binary (0/1) or customizable ASCII character matrices with full SVG vector text export.",
    bestFor: "Portraits, silhouettes, editorial posters",
    defaults: {
      strength: 0.96,
      detailLevel: 82,
      lineDensity: 78,
      structuralPreservation: 84,
      colorMode: "terminal-green",
    },
  },
  {
    id: "pixel-art",
    name: "Pixel Art / Retro Mosaic",
    shortLabel: "8-Bit & Dither",
    algorithmName: "Box-Averaged Pixelation + Palette Quantization & Dithering",
    description:
      "Downsamples photographs into crisp nearest-neighbor pixel mosaics with classic retro palettes (GameBoy, Pico-8, Cyber Neon, Median-Cut Custom), Bayer/Floyd-Steinberg dithering, transparent cutout support, and run-length merged SVG export.",
    bestFor: "Portraits, game avatars, stickers, retro posters",
    defaults: {
      strength: 1,
      detailLevel: 72,
      lineDensity: 75,
      structuralPreservation: 80,
      colorMode: "full-spectral",
    },
  },
];

export function getPresetById(id: StudioPreset["id"]): StudioPreset {
  return STUDIO_PRESETS.find((preset) => preset.id === id) ?? STUDIO_PRESETS[0];
}

export function getColorModeById(id: ColorModeId) {
  return COLOR_MODES.find((c) => c.id === id) ?? COLOR_MODES[0];
}

export function getEngineModeById(id: EngineModeSpec["id"]): EngineModeSpec {
  return ENGINE_MODES.find((m) => m.id === id) ?? ENGINE_MODES[0];
}

export function createDefaultParams(): GenerationParams {
  const initial = STUDIO_PRESETS[0];
  return {
    engineMode: "standard-local",
    presetId: initial.id,
    strength: initial.defaults.strength,
    detailLevel: initial.defaults.detailLevel,
    lineDensity: initial.defaults.lineDensity,
    structuralPreservation: initial.defaults.structuralPreservation,
    colorMode: initial.defaults.colorMode,
    outputResolution: "1K",
    aspectRatio: "auto",
    seed: 42108,
    useEdgeConditioning: true,
    edgeMapMode: "edges",
    useBilateralFilter: true,
    useClahe: true,
    isolateBackground: false,
    backgroundOpacity: 0.14,
    boostFaceFeatures: false,
    asciiMode: "binary",
    asciiGridSize: 10,
    asciiChars: DEFAULT_ASCII_RAMP,
    asciiContrast: 1.25,
    pixelSize: 10,
    pixelPalette: "pico8",
    pixelColorCount: 12,
    pixelDithering: "bayer",
    pixelGridLines: false,
    pixelGridWidth: 1,
    pixelGridColor: "#0C0E12",
    pixelBgMode: "transparent",
    pixelBgColor: "#0C0E12",
    customNote: "",
  };
}

export function generateRandomSeed(): number {
  return Math.floor(Math.random() * 999999) + 1;
}
