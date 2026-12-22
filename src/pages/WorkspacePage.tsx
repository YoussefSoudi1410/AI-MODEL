import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  BookmarkCheck,
  Check,
  Copy,
  Dices,
  Download,
  FileCode2,
  ImagePlus,
  Loader2,
  Maximize2,
  RotateCcw,
  ScanLine,
  Upload,
} from "lucide-react";
import type {
  AsciiSubMode,
  AspectRatioOption,
  ColorModeId,
  EdgeMapMode,
  EngineModeId,
  GenerationParams,
  MaskBuffer,
  OutputResolution,
  PixelBgMode,
  PixelDitherMode,
  PixelPaletteId,
  PresetId,
  SourceImageMeta,
  StudioSettings,
  VisionEngineSource,
} from "../types/studio.ts";
import {
  COLOR_MODES,
  DEFAULT_ASCII_RAMP,
  ENGINE_MODES,
  PIXEL_PALETTES,
  SHOWCASE_IMAGES,
  STUDIO_PRESETS,
  generateRandomSeed,
  getEngineModeById,
  getPresetById,
} from "../lib/presets.ts";
import { GenerativeWorkerClient } from "../lib/workerClient.ts";
import { analyzeVisionMasks, disposeVisionModels } from "../lib/visionAi.ts";
import {
  copyImageToClipboard,
  exportImageDataUrl,
  formatBytes,
  loadImageUrlAsDataUrl,
  readImageFile,
  triggerTextDownload,
} from "../lib/imageUtils.ts";
import { PresetGlyph } from "../components/PresetGlyph.tsx";
import { BeforeAfterCompare } from "../components/BeforeAfterCompare.tsx";
import { LightboxModal } from "../components/LightboxModal.tsx";

interface WorkspacePageProps {
  params: GenerationParams;
  onParamsChange: (next: GenerationParams) => void;
  sourceDataUrl: string | null;
  sourceMeta: SourceImageMeta | null;
  generatedDataUrl: string | null;
  edgeMapDataUrl: string | null;
  lastElapsedMs: number | null;
  lastPrimitivesCount: number | null;
  settings: StudioSettings;
  onSourceLoaded: (dataUrl: string, meta: SourceImageMeta) => void;
  onEdgeMapUpdated: (dataUrl: string | null) => void;
  onGenerated: (result: {
    generatedDataUrl: string;
    elapsedMs: number;
    edgeMapDataUrl: string | null;
    primitivesCount: number;
  }) => void;
  onSaveProjectManually: () => Promise<void>;
  onResetWorkspace: () => void;
}

type CanvasViewMode = "split" | "generated" | "original" | "edge";

const ASPECT_OPTIONS: Array<{ value: AspectRatioOption; label: string }> = [
  { value: "auto", label: "Auto" },
  { value: "1:1", label: "1:1" },
  { value: "4:3", label: "4:3" },
  { value: "3:4", label: "3:4" },
  { value: "3:2", label: "3:2" },
  { value: "2:3", label: "2:3" },
  { value: "16:9", label: "16:9" },
  { value: "9:16", label: "9:16" },
];

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error("Could not encode image blob."));
    };
    reader.onerror = () => reject(new Error("Failed reading image blob."));
    reader.readAsDataURL(blob);
  });
}

export function WorkspacePage({
  params,
  onParamsChange,
  sourceDataUrl,
  sourceMeta,
  generatedDataUrl,
  edgeMapDataUrl,
  lastElapsedMs,
  lastPrimitivesCount,
  settings,
  onSourceLoaded,
  onEdgeMapUpdated,
  onGenerated,
  onSaveProjectManually,
  onResetWorkspace,
}: WorkspacePageProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const workerRef = useRef<GenerativeWorkerClient | null>(null);
  const edgeObjectUrlRef = useRef<string | null>(null);
  const cachedMasksRef = useRef<{
    sourceKey: string;
    personMask?: MaskBuffer;
    faceBoostMask?: MaskBuffer;
  } | null>(null);
  const noticeTimerRef = useRef<number | null>(null);

  const [workerActive, setWorkerActive] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [leftPreviewMode, setLeftPreviewMode] = useState<"original" | "edge">("original");
  const [viewMode, setViewMode] = useState<CanvasViewMode>(generatedDataUrl ? "split" : "original");
  const [edgeCoverage, setEdgeCoverage] = useState<number | null>(null);
  const [isExtractingEdge, setIsExtractingEdge] = useState(false);
  const [isGenerating, setIsGenerating] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [stageLabel, setStageLabel] = useState("Ready");
  const [progressPct, setProgressPct] = useState(0);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [feedbackMsg, setFeedbackMsg] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<{ src: string; title: string; subtitle?: string } | null>(null);
  const [savedFlag, setSavedFlag] = useState(false);
  const [copiedFlag, setCopiedFlag] = useState(false);

  // Vision AI live status
  const [visionStatus, setVisionStatus] = useState<VisionEngineSource>("idle");
  const [visionNotice, setVisionNotice] = useState<string | null>(null);
  const [personSource, setPersonSource] = useState<"mediapipe" | "heuristic" | null>(null);
  const [faceSource, setFaceSource] = useState<"mediapipe" | "heuristic" | null>(null);

  // Initialize Web Worker and clean up EVERY resource (Worker, ObjectURLs, MediaPipe WASM) on unmount
  useEffect(() => {
    const client = new GenerativeWorkerClient();
    workerRef.current = client;
    setWorkerActive(client.isWorkerActive);

    return () => {
      client.destroy();
      workerRef.current = null;
      if (edgeObjectUrlRef.current) {
        URL.revokeObjectURL(edgeObjectUrlRef.current);
        edgeObjectUrlRef.current = null;
      }
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current);
      }
      disposeVisionModels();
    };
  }, []);

  // Clear cached masks whenever source image changes
  useEffect(() => {
    cachedMasksRef.current = null;
    setPersonSource(null);
    setFaceSource(null);
    setVisionNotice(null);
    if (!params.isolateBackground && !params.boostFaceFeatures) {
      setVisionStatus("idle");
    }
  }, [sourceDataUrl]);

  // Free MediaPipe WASM memory promptly if user switches both AI toggles off
  useEffect(() => {
    if (!params.isolateBackground && !params.boostFaceFeatures) {
      disposeVisionModels();
      setVisionStatus("idle");
      setPersonSource(null);
      setFaceSource(null);
      setVisionNotice(null);
    }
  }, [params.isolateBackground, params.boostFaceFeatures]);

  const showNotice = useCallback((text: string) => {
    setFeedbackMsg(text);
    if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = window.setTimeout(() => {
      setFeedbackMsg((cur) => (cur === text ? null : cur));
    }, 2800);
  }, []);

  // Debounced Web Worker structure map extraction (Bilateral + CLAHE + Edges/Grayscale/Depth)
  useEffect(() => {
    if (!sourceDataUrl) {
      onEdgeMapUpdated(null);
      setEdgeCoverage(null);
      return;
    }

    let cancelled = false;
    const handle = window.setTimeout(async () => {
      const client = workerRef.current;
      if (!client) return;
      setIsExtractingEdge(true);
      try {
        const res = await client.computeEdgeMap(sourceDataUrl, {
          structuralPreservation: params.structuralPreservation,
          mapMode: params.edgeMapMode,
          useBilateralFilter: params.useBilateralFilter,
          useClahe: params.useClahe,
        });
        if (cancelled) return;

        // Swap ObjectURL safely with revocation to eliminate RAM leaks
        const nextObjUrl = URL.createObjectURL(res.blob);
        if (edgeObjectUrlRef.current) {
          URL.revokeObjectURL(edgeObjectUrlRef.current);
        }
        edgeObjectUrlRef.current = nextObjUrl;
        onEdgeMapUpdated(nextObjUrl);
        setEdgeCoverage(res.edgeCoveragePct);
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") return;
        if (!cancelled) {
          setEdgeCoverage(null);
        }
      } finally {
        if (!cancelled) setIsExtractingEdge(false);
      }
    }, 160);

    return () => {
      cancelled = true;
      window.clearTimeout(handle);
      workerRef.current?.cancelChannel("edge");
    };
  }, [
    sourceDataUrl,
    params.structuralPreservation,
    params.edgeMapMode,
    params.useBilateralFilter,
    params.useClahe,
    onEdgeMapUpdated,
  ]);

  useEffect(() => {
    if (generatedDataUrl && viewMode === "original") {
      setViewMode("split");
    }
  }, [generatedDataUrl]);

  const ensureVisionMasks = useCallback(async (): Promise<{
    personMask?: MaskBuffer;
    faceBoostMask?: MaskBuffer;
  }> => {
    if (!sourceDataUrl || (!params.isolateBackground && !params.boostFaceFeatures)) {
      return {};
    }

    const cacheKey = `${sourceDataUrl.slice(0, 64)}_${sourceDataUrl.length}`;
    const cached = cachedMasksRef.current;
    const needPerson = params.isolateBackground && !cached?.personMask;
    const needFace = params.boostFaceFeatures && !cached?.faceBoostMask;

    if (cached && cached.sourceKey === cacheKey && !needPerson && !needFace) {
      return {
        personMask: params.isolateBackground ? cached.personMask : undefined,
        faceBoostMask: params.boostFaceFeatures ? cached.faceBoostMask : undefined,
      };
    }

    setVisionStatus("loading");
    setStageLabel("Running lightweight local AI vision...");
    try {
      const visionRes = await analyzeVisionMasks(sourceDataUrl, {
        isolateBackground: needPerson || (params.isolateBackground && cached?.sourceKey !== cacheKey),
        boostFaceFeatures: needFace || (params.boostFaceFeatures && cached?.sourceKey !== cacheKey),
      });

      const merged = {
        sourceKey: cacheKey,
        personMask:
          visionRes.personMask ??
          (cached?.sourceKey === cacheKey ? cached.personMask : undefined),
        faceBoostMask:
          visionRes.faceBoostMask ??
          (cached?.sourceKey === cacheKey ? cached.faceBoostMask : undefined),
      };
      cachedMasksRef.current = merged;

      if (visionRes.personSource) setPersonSource(visionRes.personSource);
      if (visionRes.faceSource) setFaceSource(visionRes.faceSource);
      setVisionNotice(visionRes.notice ?? null);
      setVisionStatus(
        visionRes.personSource === "mediapipe" || visionRes.faceSource === "mediapipe"
          ? "mediapipe"
          : "heuristic"
      );

      return {
        personMask: params.isolateBackground ? merged.personMask : undefined,
        faceBoostMask: params.boostFaceFeatures ? merged.faceBoostMask : undefined,
      };
    } catch {
      setVisionStatus("error");
      return {};
    }
  }, [sourceDataUrl, params.isolateBackground, params.boostFaceFeatures]);

  const handleFile = async (file: File) => {
    setErrorMsg(null);
    try {
      const { dataUrl, meta } = await readImageFile(file);
      onSourceLoaded(dataUrl, meta);
      setViewMode("original");
      showNotice(`Loaded ${meta.name}`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Unable to load selected file.");
    }
  };

  const handleLoadSample = async () => {
    setErrorMsg(null);
    try {
      const { dataUrl, meta } = await loadImageUrlAsDataUrl(
        SHOWCASE_IMAGES.sampleFlower,
        "calla_lily_study.jpg"
      );
      onSourceLoaded(dataUrl, meta);
      setViewMode("original");
      showNotice("Loaded sample botanical study");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed loading sample image.");
    }
  };

  const handleApplyPreset = (presetId: PresetId) => {
    const preset = getPresetById(presetId);
    onParamsChange({
      ...params,
      presetId,
      strength: preset.defaults.strength,
      detailLevel: preset.defaults.detailLevel,
      lineDensity: preset.defaults.lineDensity,
      structuralPreservation: preset.defaults.structuralPreservation,
      colorMode: preset.defaults.colorMode,
    });
  };

  const handleCancelGeneration = () => {
    workerRef.current?.cancelChannel("render");
    setIsGenerating(false);
    setProgressPct(0);
    setStageLabel("Cancelled");
    showNotice("Generation cancelled");
  };

  // Preview render (fast <= 1024px inside Web Worker)
  const handleGenerate = async () => {
    if (!sourceDataUrl || !sourceMeta || !workerRef.current) {
      setErrorMsg("Upload an image (or load the sample study) before generating.");
      return;
    }

    setErrorMsg(null);
    setIsGenerating(true);
    setProgressPct(4);
    setStageLabel("Preparing Web Worker...");
    setSavedFlag(false);

    try {
      const masks = await ensureVisionMasks();
      const res = await workerRef.current.renderArtwork(sourceDataUrl, params, {
        isPreview: true,
        requestSvg: false,
        personMask: masks.personMask,
        faceBoostMask: masks.faceBoostMask,
        onProgress: (info) => {
          setStageLabel(info.stageLabel);
          setProgressPct(Math.round(info.progress * 100));
        },
      });

      const dataUrl = await blobToDataUrl(res.blob);
      onGenerated({
        generatedDataUrl: dataUrl,
        elapsedMs: res.elapsedMs,
        edgeMapDataUrl,
        primitivesCount: res.primitivesCount,
      });
      setViewMode("split");
      showNotice(
        `Preview rendered (${res.width}×${res.height} · ${res.primitivesCount.toLocaleString()} primitives)`
      );
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      setErrorMsg(err instanceof Error ? err.message : "Local rendering failed.");
    } finally {
      setIsGenerating(false);
      setProgressPct(0);
    }
  };

  // Full-resolution export render (PNG / JPEG / 2x) inside Web Worker
  const handleFullResExport = async (
    target: "generated" | "original",
    format: "png" | "jpeg",
    scale = 1
  ) => {
    const baseName = (sourceMeta?.name.replace(/\.[^.]+$/, "") || "artwork").slice(0, 48);
    if (target === "original") {
      if (!sourceDataUrl) return;
      try {
        await exportImageDataUrl(sourceDataUrl, `${baseName}_original`, format, settings.jpegQuality, 1);
        showNotice(`Exported original ${format.toUpperCase()}`);
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : "Failed exporting original image.");
      }
      return;
    }

    if (!sourceDataUrl || !workerRef.current) return;
    setErrorMsg(null);
    setIsExporting(true);
    setStageLabel(`Rendering full ${params.outputResolution} ${format.toUpperCase()}...`);
    setProgressPct(6);

    try {
      const masks = await ensureVisionMasks();
      const res = await workerRef.current.renderArtwork(sourceDataUrl, params, {
        isPreview: false,
        requestSvg: false,
        personMask: masks.personMask,
        faceBoostMask: masks.faceBoostMask,
        onProgress: (info) => {
          setStageLabel(info.stageLabel);
          setProgressPct(Math.round(info.progress * 100));
        },
      });
      const fullDataUrl = await blobToDataUrl(res.blob);
      await exportImageDataUrl(
        fullDataUrl,
        `${baseName}_${params.presetId}_${params.outputResolution}_${params.seed}`,
        format,
        settings.jpegQuality,
        scale,
        params.presetId === "pixel-art"
      );
      showNotice(`Exported ${Math.round(res.width * scale)}×${Math.round(res.height * scale)} ${format.toUpperCase()}`);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      setErrorMsg(err instanceof Error ? err.message : "Failed full-resolution export.");
    } finally {
      setIsExporting(false);
      setProgressPct(0);
    }
  };

  // Vector SVG export (printable Illustrator / Inkscape output)
  const handleExportSvg = async () => {
    if (!sourceDataUrl || !workerRef.current) return;
    setErrorMsg(null);
    setIsExporting(true);
    setStageLabel("Building clean vector SVG...");
    setProgressPct(8);

    try {
      const masks = await ensureVisionMasks();
      const res = await workerRef.current.renderArtwork(sourceDataUrl, params, {
        isPreview: false,
        requestSvg: true,
        personMask: masks.personMask,
        faceBoostMask: masks.faceBoostMask,
        onProgress: (info) => {
          setStageLabel(info.stageLabel);
          setProgressPct(Math.round(info.progress * 100));
        },
      });

      if (!res.svgContent) {
        throw new Error("Vector SVG output was empty for this render.");
      }

      const baseName = (sourceMeta?.name.replace(/\.[^.]+$/, "") || "artwork").slice(0, 48);
      triggerTextDownload(
        `${baseName}_${params.presetId}_${params.seed}.svg`,
        res.svgContent,
        "image/svg+xml;charset=utf-8"
      );
      showNotice(`Exported SVG (${res.primitivesCount.toLocaleString()} vectors)`);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      setErrorMsg(err instanceof Error ? err.message : "SVG export failed.");
    } finally {
      setIsExporting(false);
      setProgressPct(0);
    }
  };

  const handleCopy = async () => {
    if (!generatedDataUrl) return;
    try {
      await copyImageToClipboard(generatedDataUrl);
      setCopiedFlag(true);
      showNotice("Copied artwork to clipboard");
      window.setTimeout(() => setCopiedFlag(false), 1800);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Clipboard copy unavailable.");
    }
  };

  const handleSaveProject = async () => {
    try {
      await onSaveProjectManually();
      setSavedFlag(true);
      showNotice("Saved to Recent Projects");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed saving project.");
    }
  };

  const activePreset = getPresetById(params.presetId);
  const activeEngine = getEngineModeById(params.engineMode);
  const busy = isGenerating || isExporting;

  return (
    <div className="mx-auto flex h-[calc(100vh-4rem)] min-h-[720px] max-w-[1600px] flex-col">
      {/* Compact Workspace Sub-toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-white/[0.08] bg-[#0F1218] px-5 py-2.5">
        <div className="flex flex-wrap items-center gap-3 text-xs text-slate-400">
          <span className="max-w-[200px] truncate font-medium text-slate-200">
            {sourceMeta ? sourceMeta.name : "Untitled Canvas"}
          </span>
          <span aria-hidden="true">·</span>
          <span>{activePreset.name}</span>
          <span aria-hidden="true">·</span>
          <span>{workerActive ? "Web Worker (Offscreen)" : "Canvas 2D Fallback"}</span>
          {lastElapsedMs !== null && generatedDataUrl && (
            <>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">
                {(lastElapsedMs / 1000).toFixed(2)}s
                {lastPrimitivesCount ? ` · ${lastPrimitivesCount.toLocaleString()} elements` : ""}
              </span>
            </>
          )}
        </div>

        <div className="flex items-center gap-2">
          {busy && (
            <span className="inline-flex items-center gap-1.5 font-mono text-xs tabular-nums text-[#60A5FA] whitespace-nowrap">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              {progressPct}%
            </span>
          )}
          {!busy && feedbackMsg && (
            <span className="mr-2 text-xs text-emerald-400 whitespace-nowrap">{feedbackMsg}</span>
          )}
          <button
            type="button"
            onClick={onResetWorkspace}
            className="inline-flex items-center gap-1.5 rounded-md border border-white/[0.1] px-2.5 py-1.5 text-xs font-medium text-slate-300 transition-colors hover:bg-white/[0.05] cursor-pointer whitespace-nowrap"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            Clear
          </button>
        </div>
      </div>

      {/* Main 3-Panel Studio Grid */}
      <div className="grid min-h-0 flex-1 grid-cols-1 overflow-y-auto lg:grid-cols-[276px_minmax(0,1fr)_340px] lg:overflow-hidden">
        {/* LEFT PANEL: Upload, Pre-processing & Edge Map Options */}
        <aside className="studio-scroll flex flex-col gap-5 border-b border-white/[0.08] bg-[#11141A] p-4 lg:overflow-y-auto lg:border-b-0 lg:border-r">
          <div>
            <h2 className="text-xs font-semibold tracking-wide text-slate-300">Source Image</h2>

            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragActive(true);
              }}
              onDragLeave={() => setDragActive(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragActive(false);
                const file = e.dataTransfer.files?.[0];
                if (file) void handleFile(file);
              }}
              className={`mt-2.5 flex flex-col items-center justify-center rounded-lg border border-dashed p-5 text-center transition-colors ${
                dragActive
                  ? "border-[#3B82F6] bg-[#2563EB]/10"
                  : "border-white/[0.16] bg-[#0C0E12] hover:border-white/[0.3]"
              }`}
            >
              <Upload className="h-5 w-5 text-slate-400" />
              <p className="mt-2 text-xs font-medium text-slate-200">Drop PNG, JPEG, or WebP</p>
              <p className="mt-0.5 text-[11px] text-slate-500">Preview scaled ≤1024px for speed</p>
              <div className="mt-3 flex flex-wrap justify-center gap-2">
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="rounded-md bg-white/[0.09] px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-white/[0.15] cursor-pointer whitespace-nowrap"
                >
                  Browse File
                </button>
                <button
                  type="button"
                  onClick={() => void handleLoadSample()}
                  className="rounded-md border border-white/[0.12] px-2.5 py-1.5 text-xs font-medium text-slate-300 transition-colors hover:bg-white/[0.05] cursor-pointer whitespace-nowrap"
                >
                  Try Sample
                </button>
              </div>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void handleFile(file);
                  e.target.value = "";
                }}
              />
            </div>
          </div>

          {sourceDataUrl && (
            <div className="flex flex-col gap-3">
              <div className="flex items-center gap-1 rounded-md bg-[#0C0E12] p-1">
                <button
                  type="button"
                  onClick={() => setLeftPreviewMode("original")}
                  className={`flex-1 rounded px-2 py-1 text-[11px] font-medium transition-colors cursor-pointer ${
                    leftPreviewMode === "original"
                      ? "bg-[#1C212B] text-white"
                      : "text-slate-400 hover:text-slate-200"
                  }`}
                >
                  Original
                </button>
                <button
                  type="button"
                  onClick={() => setLeftPreviewMode("edge")}
                  className={`flex-1 rounded px-2 py-1 text-[11px] font-medium transition-colors cursor-pointer ${
                    leftPreviewMode === "edge"
                      ? "bg-[#1C212B] text-white"
                      : "text-slate-400 hover:text-slate-200"
                  }`}
                >
                  Analysis Map
                </button>
              </div>

              <div className="relative aspect-[4/3] overflow-hidden rounded-lg border border-white/[0.08] bg-[#090B0E]">
                {leftPreviewMode === "original" ? (
                  <img
                    src={sourceDataUrl}
                    alt="Uploaded source preview"
                    referrerPolicy="no-referrer"
                    className="h-full w-full object-contain"
                  />
                ) : edgeMapDataUrl ? (
                  <img
                    src={edgeMapDataUrl}
                    alt="Computed preprocessing analysis map"
                    referrerPolicy="no-referrer"
                    className="h-full w-full object-contain"
                  />
                ) : (
                  <div className="flex h-full items-center justify-center text-xs text-slate-500">
                    Computing map...
                  </div>
                )}
                {isExtractingEdge && leftPreviewMode === "edge" && (
                  <div className="absolute inset-0 flex items-center justify-center bg-black/50">
                    <Loader2 className="h-4 w-4 animate-spin text-slate-200" />
                  </div>
                )}
              </div>

              {/* Preprocessing Map Controls */}
              <div className="space-y-2.5 border-t border-white/[0.08] pt-3">
                <h3 className="text-[11px] font-semibold tracking-wide text-slate-300">
                  Pre-processing & Map
                </h3>

                <div>
                  <label htmlFor="edge-mode" className="block text-[11px] text-slate-400">
                    Map type
                  </label>
                  <select
                    id="edge-mode"
                    value={params.edgeMapMode}
                    onChange={(e) => {
                      onParamsChange({ ...params, edgeMapMode: e.target.value as EdgeMapMode });
                      setLeftPreviewMode("edge");
                    }}
                    className="mt-1 w-full rounded-md border border-white/[0.12] bg-[#0C0E12] px-2.5 py-1.5 text-xs text-white"
                  >
                    <option value="edges">Edges (Sobel + NMS)</option>
                    <option value="grayscale-contrast">Grayscale Contrast (CLAHE)</option>
                    <option value="inverted-depth">Inverted Depth-like Map</option>
                  </select>
                </div>

                <label className="flex cursor-pointer items-start gap-2.5 text-xs text-slate-300">
                  <input
                    type="checkbox"
                    checked={params.useBilateralFilter}
                    onChange={(e) =>
                      onParamsChange({ ...params, useBilateralFilter: e.target.checked })
                    }
                    className="mt-0.5 h-3.5 w-3.5 accent-[#2563EB]"
                  />
                  <span>
                    <strong className="font-medium text-white">Bilateral filter</strong>
                    <span className="block text-[11px] text-slate-400">
                      Smooths skin noise while keeping edges crisp.
                    </span>
                  </span>
                </label>

                <label className="flex cursor-pointer items-start gap-2.5 text-xs text-slate-300">
                  <input
                    type="checkbox"
                    checked={params.useClahe}
                    onChange={(e) => onParamsChange({ ...params, useClahe: e.target.checked })}
                    className="mt-0.5 h-3.5 w-3.5 accent-[#2563EB]"
                  />
                  <span>
                    <strong className="font-medium text-white">CLAHE local contrast</strong>
                    <span className="block text-[11px] text-slate-400">
                      Enhances eyes, nose, and lips in portraits.
                    </span>
                  </span>
                </label>

                <label className="flex cursor-pointer items-start gap-2.5 text-xs text-slate-300">
                  <input
                    type="checkbox"
                    checked={params.useEdgeConditioning}
                    onChange={(e) =>
                      onParamsChange({ ...params, useEdgeConditioning: e.target.checked })
                    }
                    className="mt-0.5 h-3.5 w-3.5 accent-[#2563EB]"
                  />
                  <span>
                    <strong className="font-medium text-white">Contour ink overlay</strong>
                    <span className="block text-[11px] text-slate-400">
                      Draws sharp contour accents on final art.
                    </span>
                  </span>
                </label>
              </div>

              {sourceMeta && (
                <dl className="divide-y divide-white/[0.06] border-t border-white/[0.06] text-xs">
                  <div className="flex justify-between py-1.5">
                    <dt className="text-slate-400">Original</dt>
                    <dd className="font-mono tabular-nums text-slate-200">
                      {sourceMeta.width} × {sourceMeta.height}
                    </dd>
                  </div>
                  <div className="flex justify-between py-1.5">
                    <dt className="text-slate-400">Size · Ratio</dt>
                    <dd className="font-mono tabular-nums text-slate-200">
                      {formatBytes(sourceMeta.fileSizeBytes)} · {sourceMeta.aspectLabel}
                    </dd>
                  </div>
                  {edgeCoverage !== null && (
                    <div className="flex justify-between py-1.5">
                      <dt className="text-slate-400">Detail density</dt>
                      <dd className="font-mono tabular-nums text-slate-200">{edgeCoverage}%</dd>
                    </div>
                  )}
                </dl>
              )}
            </div>
          )}
        </aside>

        {/* CENTER PANEL: Canvas, Before/After Compare, Full-Res & SVG Export Bar */}
        <main className="flex min-h-[460px] flex-col bg-[#090B0E]">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.08] bg-[#0C0E12] px-4 py-2.5">
            <div className="flex items-center gap-1 rounded-lg bg-[#141821] p-1">
              {(
                [
                  { id: "split", label: "Before / After", disabled: !sourceDataUrl || !generatedDataUrl },
                  { id: "generated", label: "Generated", disabled: !generatedDataUrl },
                  { id: "original", label: "Original", disabled: !sourceDataUrl },
                  { id: "edge", label: "Analysis Map", disabled: !edgeMapDataUrl },
                ] as Array<{ id: CanvasViewMode; label: string; disabled: boolean }>
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  disabled={tab.disabled}
                  onClick={() => setViewMode(tab.id)}
                  className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:cursor-not-allowed disabled:opacity-40 ${
                    viewMode === tab.id
                      ? "bg-[#2563EB] text-white"
                      : "text-slate-300 hover:text-white"
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            {(generatedDataUrl || sourceDataUrl) && (
              <button
                type="button"
                onClick={() => {
                  const src =
                    viewMode === "original"
                      ? sourceDataUrl
                      : viewMode === "edge"
                        ? edgeMapDataUrl
                        : generatedDataUrl || sourceDataUrl;
                  if (src) {
                    setLightbox({
                      src,
                      title:
                        viewMode === "original"
                          ? sourceMeta?.name || "Original Image"
                          : viewMode === "edge"
                            ? `Analysis Map — ${params.edgeMapMode}`
                            : `${activePreset.name} — Generated Artwork`,
                      subtitle:
                        viewMode === "generated" || viewMode === "split"
                          ? `Seed ${params.seed} · ${params.outputResolution} · ${activeEngine.name}`
                          : undefined,
                    });
                  }
                }}
                className="inline-flex items-center gap-1.5 rounded-md border border-white/[0.1] px-2.5 py-1.5 text-xs font-medium text-slate-300 transition-colors hover:bg-white/[0.06] cursor-pointer whitespace-nowrap"
              >
                <Maximize2 className="h-3.5 w-3.5" />
                Inspect
              </button>
            )}
          </div>

          <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden p-4">
            {!sourceDataUrl ? (
              <div className="flex max-w-md flex-col items-center rounded-xl border border-dashed border-white/[0.14] bg-[#0F1218] px-8 py-12 text-center">
                <div className="flex h-12 w-12 items-center justify-center rounded-xl border border-white/[0.1] bg-[#161B24] text-slate-300">
                  <ImagePlus className="h-6 w-6" />
                </div>
                <h3 className="mt-4 font-display text-lg font-semibold text-white">
                  Upload a source image to begin
                </h3>
                <p className="mt-2 text-sm leading-relaxed text-slate-400">
                  Heavy processing runs inside a Web Worker with preview downscaling so the
                  interface stays smooth even on dual-core CPUs.
                </p>
                <div className="mt-6 flex flex-wrap justify-center gap-3">
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="rounded-lg bg-[#2563EB] px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-[#3B82F6] cursor-pointer whitespace-nowrap"
                  >
                    Upload Image
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleLoadSample()}
                    className="rounded-lg border border-white/[0.14] px-4 py-2 text-sm font-medium text-slate-200 transition-colors hover:bg-white/[0.06] cursor-pointer whitespace-nowrap"
                  >
                    Load Sample Flower
                  </button>
                </div>
              </div>
            ) : viewMode === "split" && generatedDataUrl ? (
              <div className="h-full w-full overflow-hidden rounded-lg border border-white/[0.08]">
                <BeforeAfterCompare
                  beforeSrc={sourceDataUrl}
                  afterSrc={generatedDataUrl}
                  beforeLabel="Original"
                  afterLabel={activePreset.name}
                />
              </div>
            ) : (
              <div
                className="flex h-full w-full items-center justify-center overflow-hidden rounded-lg border border-white/[0.08] bg-[#0B0D11]"
                style={
                  params.presetId === "pixel-art" &&
                  params.isolateBackground &&
                  params.pixelBgMode === "transparent" &&
                  viewMode === "generated"
                    ? {
                        backgroundImage:
                          "linear-gradient(45deg, #161B24 25%, transparent 25%), linear-gradient(-45deg, #161B24 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #161B24 75%), linear-gradient(-45deg, transparent 75%, #161B24 75%)",
                        backgroundSize: "18px 18px",
                        backgroundPosition: "0 0, 0 9px, 9px -9px, -9px 0",
                      }
                    : undefined
                }
              >
                <img
                  src={
                    viewMode === "generated" && generatedDataUrl
                      ? generatedDataUrl
                      : viewMode === "edge" && edgeMapDataUrl
                        ? edgeMapDataUrl
                        : sourceDataUrl
                  }
                  alt={
                    viewMode === "generated"
                      ? "Generated algorithmic artwork"
                      : viewMode === "edge"
                        ? "Preprocessed analysis map"
                        : "Original uploaded source image"
                  }
                  referrerPolicy="no-referrer"
                  className="max-h-full max-w-full object-contain"
                  style={
                    viewMode === "generated" && params.presetId === "pixel-art"
                      ? { imageRendering: "pixelated" }
                      : undefined
                  }
                />
              </div>
            )}

            {/* Live Web Worker Progress Overlay */}
            {busy && (
              <div className="absolute inset-4 flex flex-col items-center justify-center rounded-lg bg-[#090B0E]/82 p-6 text-center backdrop-blur-sm">
                <Loader2 className="h-7 w-7 animate-spin text-[#3B82F6]" />
                <p className="mt-4 font-display text-base font-semibold text-white">{stageLabel}</p>
                <p className="mt-1 font-mono text-xs tabular-nums text-slate-400">
                  {activePreset.name} · {progressPct}% · {workerActive ? "Web Worker" : "Local Canvas"}
                </p>
                <div className="mt-4 h-1.5 w-full max-w-xs overflow-hidden rounded-full bg-white/[0.1]">
                  <div
                    className="h-full rounded-full bg-[#2563EB] transition-all duration-150"
                    style={{ width: `${Math.max(4, progressPct)}%` }}
                  />
                </div>
                {isGenerating && (
                  <button
                    type="button"
                    onClick={handleCancelGeneration}
                    className="mt-5 rounded-lg border border-white/15 px-4 py-1.5 text-xs font-medium text-slate-300 transition-colors hover:bg-white/[0.08] cursor-pointer"
                  >
                    Cancel
                  </button>
                )}
              </div>
            )}
          </div>

          {errorMsg && (
            <div
              role="alert"
              className="mx-4 mb-3 flex items-start justify-between gap-3 rounded-lg border border-red-500/35 bg-red-950/40 px-4 py-3 text-xs text-red-200"
            >
              <div className="flex items-start gap-2.5">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
                <p className="leading-relaxed">{errorMsg}</p>
              </div>
              <button
                type="button"
                onClick={() => setErrorMsg(null)}
                className="shrink-0 text-red-300 underline hover:text-white cursor-pointer"
              >
                Dismiss
              </button>
            </div>
          )}

          {/* Export action bar (Full-Res PNG/JPEG + Vector SVG) */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.08] bg-[#0C0E12] px-4 py-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={!sourceDataUrl || busy}
                onClick={() => void handleFullResExport("generated", "png", 1)}
                className="inline-flex items-center gap-1.5 rounded-md bg-white/[0.09] px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-white/[0.15] cursor-pointer disabled:cursor-not-allowed disabled:opacity-40 whitespace-nowrap"
              >
                <Download className="h-3.5 w-3.5" />
                Export PNG ({params.outputResolution})
              </button>
              <button
                type="button"
                disabled={!sourceDataUrl || busy}
                onClick={() => void handleFullResExport("generated", "jpeg", 1)}
                className="rounded-md border border-white/[0.12] px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:bg-white/[0.06] cursor-pointer disabled:cursor-not-allowed disabled:opacity-40 whitespace-nowrap"
              >
                Export JPEG
              </button>
              <button
                type="button"
                disabled={!sourceDataUrl || busy}
                onClick={() => void handleExportSvg()}
                className="inline-flex items-center gap-1.5 rounded-md border border-[#2563EB]/60 bg-[#2563EB]/12 px-3 py-1.5 text-xs font-medium text-[#93C5FD] transition-colors hover:bg-[#2563EB]/22 cursor-pointer disabled:cursor-not-allowed disabled:opacity-40 whitespace-nowrap"
              >
                <FileCode2 className="h-3.5 w-3.5" />
                تصدير SVG
              </button>
              <button
                type="button"
                disabled={!sourceDataUrl || busy}
                onClick={() => void handleFullResExport("original", "png", 1)}
                className="rounded-md border border-white/[0.12] px-3 py-1.5 text-xs font-medium text-slate-300 transition-colors hover:bg-white/[0.06] cursor-pointer disabled:cursor-not-allowed disabled:opacity-40 whitespace-nowrap"
              >
                Save Original
              </button>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={!generatedDataUrl}
                onClick={() => void handleCopy()}
                className="inline-flex items-center gap-1.5 rounded-md border border-white/[0.12] px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:bg-white/[0.06] cursor-pointer disabled:cursor-not-allowed disabled:opacity-40 whitespace-nowrap"
              >
                {copiedFlag ? (
                  <Check className="h-3.5 w-3.5 text-emerald-400" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
                {copiedFlag ? "Copied" : "Copy"}
              </button>
              <button
                type="button"
                disabled={!generatedDataUrl}
                onClick={() => void handleSaveProject()}
                className="inline-flex items-center gap-1.5 rounded-md border border-white/[0.12] px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:bg-white/[0.06] cursor-pointer disabled:cursor-not-allowed disabled:opacity-40 whitespace-nowrap"
              >
                <BookmarkCheck className={`h-3.5 w-3.5 ${savedFlag ? "text-emerald-400" : ""}`} />
                {savedFlag ? "Saved" : "Save"}
              </button>
            </div>
          </div>
        </main>

        {/* RIGHT PANEL: Presets, Lightweight Browser AI, ASCII Options, Sliders */}
        <aside className="studio-scroll flex flex-col border-t border-white/[0.08] bg-[#11141A] lg:overflow-y-auto lg:border-l lg:border-t-0">
          <div className="flex-1 space-y-5 p-4">
            {/* Presets (now 8 including ASCII / Binary Art) */}
            <section>
              <h2 className="text-xs font-semibold tracking-wide text-slate-300">
                Algorithm Presets
              </h2>
              <div className="mt-2.5 grid grid-cols-1 gap-1.5">
                {STUDIO_PRESETS.map((preset) => {
                  const selected = params.presetId === preset.id;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() => handleApplyPreset(preset.id)}
                      className={`flex items-center gap-3 rounded-lg border px-2.5 py-2 text-left transition-colors cursor-pointer ${
                        selected
                          ? "border-[#2563EB] bg-[#2563EB]/12 text-white"
                          : "border-white/[0.06] bg-[#0C0E12] text-slate-300 hover:border-white/[0.18]"
                      }`}
                    >
                      <PresetGlyph presetId={preset.id} active={selected} />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-xs font-medium">{preset.name}</p>
                        <p className="truncate text-[11px] text-slate-400">{preset.shortLabel}</p>
                      </div>
                    </button>
                  );
                })}
              </div>
              <p className="mt-2 text-[11px] leading-relaxed text-slate-400">
                <strong className="font-medium text-slate-300">{activePreset.algorithmName}:</strong>{" "}
                {activePreset.description}
              </p>
            </section>

            {/* Lightweight Browser AI Portrait Controls */}
            <section className="space-y-3 border-t border-white/[0.08] pt-4">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-xs font-semibold tracking-wide text-slate-300">
                  Local Portrait AI (CPU)
                </h2>
                <span className="text-[11px] text-slate-400">
                  {visionStatus === "loading"
                    ? "Loading..."
                    : visionStatus === "mediapipe"
                      ? "MediaPipe CPU"
                      : visionStatus === "heuristic"
                        ? "Local Heuristic"
                        : "Off"}
                </span>
              </div>

              <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-white/[0.08] bg-[#0C0E12] p-2.5 text-xs text-slate-300">
                <input
                  type="checkbox"
                  checked={params.isolateBackground}
                  onChange={(e) =>
                    onParamsChange({ ...params, isolateBackground: e.target.checked })
                  }
                  className="mt-0.5 h-4 w-4 accent-[#2563EB]"
                />
                <span>
                  <strong className="font-medium text-white">عزل الخلفية تلقائياً</strong>
                  <span className="block text-[11px] text-slate-400">
                    Selfie Segmentation · fades strokes in background
                    {personSource ? ` (${personSource})` : ""}
                  </span>
                </span>
              </label>

              {params.isolateBackground && params.presetId !== "pixel-art" && (
                <SliderRow
                  id="slider-bg-opacity"
                  label="Background density"
                  value={params.backgroundOpacity}
                  min={0}
                  max={0.55}
                  step={0.02}
                  display={`${Math.round(params.backgroundOpacity * 100)}%`}
                  onChange={(v) => onParamsChange({ ...params, backgroundOpacity: v })}
                />
              )}

              <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-white/[0.08] bg-[#0C0E12] p-2.5 text-xs text-slate-300">
                <input
                  type="checkbox"
                  checked={params.boostFaceFeatures}
                  onChange={(e) =>
                    onParamsChange({ ...params, boostFaceFeatures: e.target.checked })
                  }
                  className="mt-0.5 h-4 w-4 accent-[#2563EB]"
                />
                <span>
                  <strong className="font-medium text-white">تعزيز ملامح الوجه</strong>
                  <span className="block text-[11px] text-slate-400">
                    FaceMesh boost around eyes, nose & lips
                    {faceSource ? ` (${faceSource})` : ""}
                  </span>
                </span>
              </label>

              {visionNotice && (
                <p className="text-[11px] leading-snug text-amber-300/90">{visionNotice}</p>
              )}
            </section>

            {/* Dedicated ASCII / Binary Controls */}
            {params.presetId === "ascii-binary" && (
              <section className="space-y-3 border-t border-white/[0.08] pt-4">
                <h2 className="text-xs font-semibold tracking-wide text-slate-300">
                  ASCII / Binary Settings
                </h2>

                <div className="flex items-center gap-1 rounded-md bg-[#0C0E12] p-1">
                  {(
                    [
                      { id: "binary", label: "Binary (0 / 1)" },
                      { id: "ascii", label: "ASCII Ramp" },
                    ] as Array<{ id: AsciiSubMode; label: string }>
                  ).map((mode) => (
                    <button
                      key={mode.id}
                      type="button"
                      onClick={() => onParamsChange({ ...params, asciiMode: mode.id })}
                      className={`flex-1 rounded px-2 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                        params.asciiMode === mode.id
                          ? "bg-[#2563EB] text-white"
                          : "text-slate-400 hover:text-slate-200"
                      }`}
                    >
                      {mode.label}
                    </button>
                  ))}
                </div>

                <SliderRow
                  id="slider-grid-size"
                  label="Grid cell size"
                  value={params.asciiGridSize}
                  min={6}
                  max={24}
                  step={1}
                  display={`${params.asciiGridSize}px`}
                  onChange={(v) => onParamsChange({ ...params, asciiGridSize: v })}
                />

                <SliderRow
                  id="slider-ascii-contrast"
                  label="Glyph contrast"
                  value={params.asciiContrast}
                  min={0.6}
                  max={2.4}
                  step={0.05}
                  display={`${params.asciiContrast.toFixed(2)}×`}
                  onChange={(v) => onParamsChange({ ...params, asciiContrast: v })}
                />

                {params.asciiMode === "ascii" && (
                  <div>
                    <label htmlFor="ascii-ramp" className="block text-[11px] text-slate-400">
                      Character ramp (dark → light)
                    </label>
                    <input
                      id="ascii-ramp"
                      type="text"
                      maxLength={24}
                      value={params.asciiChars}
                      onChange={(e) => onParamsChange({ ...params, asciiChars: e.target.value })}
                      placeholder={DEFAULT_ASCII_RAMP}
                      className="mt-1 w-full rounded-md border border-white/[0.12] bg-[#0C0E12] px-2.5 py-1.5 font-mono text-xs text-white"
                    />
                  </div>
                )}
              </section>
            )}

            {/* Dedicated Pixel Art / Retro Mosaic Controls */}
            {params.presetId === "pixel-art" && (
              <section className="space-y-3 border-t border-white/[0.08] pt-4">
                <h2 className="text-xs font-semibold tracking-wide text-slate-300">
                  Pixel Art Settings
                </h2>

                <SliderRow
                  id="slider-pixel-size"
                  label="Pixel size"
                  value={params.pixelSize}
                  min={4}
                  max={32}
                  step={1}
                  display={`${params.pixelSize}px`}
                  onChange={(v) => onParamsChange({ ...params, pixelSize: v })}
                />

                <div>
                  <label htmlFor="pixel-palette" className="block text-[11px] text-slate-400">
                    Color palette
                  </label>
                  <select
                    id="pixel-palette"
                    value={params.pixelPalette}
                    onChange={(e) =>
                      onParamsChange({
                        ...params,
                        pixelPalette: e.target.value as PixelPaletteId,
                      })
                    }
                    className="mt-1 w-full rounded-md border border-white/[0.12] bg-[#0C0E12] px-2.5 py-1.5 text-xs text-white"
                  >
                    {PIXEL_PALETTES.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                  <div className="mt-1.5 flex items-center gap-1" aria-hidden="true">
                    {(PIXEL_PALETTES.find((p) => p.id === params.pixelPalette)?.swatches ?? []).map(
                      (hex) => (
                        <span
                          key={hex}
                          className="h-3 flex-1 rounded-sm border border-white/15"
                          style={{ backgroundColor: hex }}
                        />
                      )
                    )}
                  </div>
                </div>

                {(params.pixelPalette === "custom" || params.pixelPalette === "grayscale") && (
                  <SliderRow
                    id="slider-pixel-colors"
                    label={
                      params.pixelPalette === "grayscale" ? "Grayscale shades" : "Custom color count"
                    }
                    value={
                      params.pixelPalette === "grayscale"
                        ? Math.min(16, params.pixelColorCount)
                        : params.pixelColorCount
                    }
                    min={2}
                    max={params.pixelPalette === "grayscale" ? 16 : 32}
                    step={1}
                    display={`${
                      params.pixelPalette === "grayscale"
                        ? Math.min(16, params.pixelColorCount)
                        : params.pixelColorCount
                    } colors`}
                    onChange={(v) => onParamsChange({ ...params, pixelColorCount: v })}
                  />
                )}

                <div>
                  <label className="block text-[11px] text-slate-400">Dithering</label>
                  <div className="mt-1 flex items-center gap-1 rounded-md bg-[#0C0E12] p-1">
                    {(
                      [
                        { id: "none", label: "Off" },
                        { id: "bayer", label: "Bayer 4×4" },
                        { id: "floyd-steinberg", label: "Floyd" },
                      ] as Array<{ id: PixelDitherMode; label: string }>
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => onParamsChange({ ...params, pixelDithering: opt.id })}
                        className={`flex-1 rounded px-2 py-1 text-[11px] font-medium transition-colors cursor-pointer ${
                          params.pixelDithering === opt.id
                            ? "bg-[#2563EB] text-white"
                            : "text-slate-400 hover:text-slate-200"
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                {params.isolateBackground && (
                  <div className="space-y-2 rounded-lg border border-white/[0.08] bg-[#0C0E12] p-2.5">
                    <label className="block text-[11px] text-slate-400">
                      Background fill (cutout mode)
                    </label>
                    <div className="flex items-center gap-1 rounded-md bg-[#141821] p-1">
                      {(
                        [
                          { id: "transparent", label: "Transparent" },
                          { id: "solid", label: "Solid Color" },
                        ] as Array<{ id: PixelBgMode; label: string }>
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => onParamsChange({ ...params, pixelBgMode: opt.id })}
                          className={`flex-1 rounded px-2 py-1 text-[11px] font-medium transition-colors cursor-pointer ${
                            params.pixelBgMode === opt.id
                              ? "bg-[#2563EB] text-white"
                              : "text-slate-400 hover:text-slate-200"
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                    {params.pixelBgMode === "solid" && (
                      <div className="flex items-center justify-between gap-2 pt-1 text-xs text-slate-300">
                        <label htmlFor="pixel-bg-color">Color</label>
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-[11px] text-slate-400">
                            {params.pixelBgColor}
                          </span>
                          <input
                            id="pixel-bg-color"
                            type="color"
                            value={params.pixelBgColor}
                            onChange={(e) =>
                              onParamsChange({ ...params, pixelBgColor: e.target.value })
                            }
                            className="h-6 w-9 cursor-pointer rounded border border-white/15 bg-transparent"
                          />
                        </div>
                      </div>
                    )}
                  </div>
                )}

                <label className="flex cursor-pointer items-center justify-between gap-2 rounded-lg border border-white/[0.08] bg-[#0C0E12] px-2.5 py-2 text-xs text-slate-300">
                  <span>
                    <strong className="font-medium text-white">Pixel grid lines</strong>
                    <span className="block text-[11px] text-slate-400">
                      Draw crisp border lines between blocks.
                    </span>
                  </span>
                  <input
                    type="checkbox"
                    checked={params.pixelGridLines}
                    onChange={(e) =>
                      onParamsChange({ ...params, pixelGridLines: e.target.checked })
                    }
                    className="h-4 w-4 accent-[#2563EB]"
                  />
                </label>

                {params.pixelGridLines && (
                  <div className="space-y-2.5 pl-1">
                    <SliderRow
                      id="slider-pixel-grid-width"
                      label="Grid thickness"
                      value={params.pixelGridWidth}
                      min={0.5}
                      max={3}
                      step={0.5}
                      display={`${params.pixelGridWidth.toFixed(1)}px`}
                      onChange={(v) => onParamsChange({ ...params, pixelGridWidth: v })}
                    />
                    <div className="flex items-center justify-between gap-2 text-xs text-slate-300">
                      <label htmlFor="pixel-grid-color">Grid color</label>
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-[11px] text-slate-400">
                          {params.pixelGridColor}
                        </span>
                        <input
                          id="pixel-grid-color"
                          type="color"
                          value={params.pixelGridColor}
                          onChange={(e) =>
                            onParamsChange({ ...params, pixelGridColor: e.target.value })
                          }
                          className="h-6 w-9 cursor-pointer rounded border border-white/15 bg-transparent"
                        />
                      </div>
                    </div>
                  </div>
                )}
              </section>
            )}

            {/* Engine Quality & Output */}
            <section className="space-y-3 border-t border-white/[0.08] pt-4">
              <h2 className="text-xs font-semibold tracking-wide text-slate-300">Engine & Output</h2>

              <div>
                <label htmlFor="engine-mode" className="block text-[11px] text-slate-400">
                  Processing profile
                </label>
                <select
                  id="engine-mode"
                  value={params.engineMode}
                  onChange={(e) =>
                    onParamsChange({ ...params, engineMode: e.target.value as EngineModeId })
                  }
                  className="mt-1 w-full rounded-md border border-white/[0.12] bg-[#0C0E12] px-3 py-2 text-xs text-white"
                >
                  {ENGINE_MODES.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name} ({m.tierLabel})
                    </option>
                  ))}
                </select>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="studio-res" className="block text-[11px] text-slate-400">
                    Export resolution
                  </label>
                  <select
                    id="studio-res"
                    value={params.outputResolution}
                    onChange={(e) =>
                      onParamsChange({
                        ...params,
                        outputResolution: e.target.value as OutputResolution,
                      })
                    }
                    className="mt-1 w-full rounded-md border border-white/[0.12] bg-[#0C0E12] px-2.5 py-2 font-mono text-xs text-white"
                  >
                    <option value="1K">1K (1200px)</option>
                    <option value="2K">2K (1920px)</option>
                    <option value="4K">4K (2800px)</option>
                  </select>
                </div>

                <div>
                  <label htmlFor="studio-aspect" className="block text-[11px] text-slate-400">
                    Aspect ratio
                  </label>
                  <select
                    id="studio-aspect"
                    value={params.aspectRatio}
                    onChange={(e) =>
                      onParamsChange({
                        ...params,
                        aspectRatio: e.target.value as AspectRatioOption,
                      })
                    }
                    className="mt-1 w-full rounded-md border border-white/[0.12] bg-[#0C0E12] px-2.5 py-2 font-mono text-xs text-white"
                  >
                    {ASPECT_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            </section>

            {/* Color Mode */}
            <section className="space-y-2 border-t border-white/[0.08] pt-4">
              <h2 className="text-xs font-semibold tracking-wide text-slate-300">Color Mode</h2>
              <div className="grid grid-cols-1 gap-1.5">
                {COLOR_MODES.map((mode) => {
                  const selected = params.colorMode === mode.id;
                  return (
                    <button
                      key={mode.id}
                      type="button"
                      onClick={() =>
                        onParamsChange({ ...params, colorMode: mode.id as ColorModeId })
                      }
                      className={`flex items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-left text-xs transition-colors cursor-pointer ${
                        selected
                          ? "border-[#2563EB] bg-[#2563EB]/12 text-white"
                          : "border-white/[0.06] bg-[#0C0E12] text-slate-300 hover:border-white/[0.18]"
                      }`}
                    >
                      <span>{mode.label}</span>
                      <span className="flex items-center gap-1" aria-hidden="true">
                        {mode.swatches.map((hex) => (
                          <span
                            key={hex}
                            className="h-3 w-3 rounded-sm border border-white/20"
                            style={{ backgroundColor: hex }}
                          />
                        ))}
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>

            {/* Mathematical Parameters */}
            <section className="space-y-4 border-t border-white/[0.08] pt-4">
              <h2 className="text-xs font-semibold tracking-wide text-slate-300">
                Processing Parameters
              </h2>

              <SliderRow
                id="slider-strength"
                label="Transformation Strength"
                value={params.strength}
                min={0.15}
                max={1}
                step={0.01}
                display={`${Math.round(params.strength * 100)}%`}
                onChange={(v) => onParamsChange({ ...params, strength: v })}
              />

              <SliderRow
                id="slider-detail"
                label="Detail Level"
                value={params.detailLevel}
                min={1}
                max={100}
                step={1}
                display={String(params.detailLevel)}
                onChange={(v) => onParamsChange({ ...params, detailLevel: v })}
              />

              <SliderRow
                id="slider-density"
                label="Line / Particle Density"
                value={params.lineDensity}
                min={1}
                max={100}
                step={1}
                display={String(params.lineDensity)}
                onChange={(v) => onParamsChange({ ...params, lineDensity: v })}
              />

              <SliderRow
                id="slider-structure"
                label="Structural Preservation"
                value={params.structuralPreservation}
                min={1}
                max={100}
                step={1}
                display={String(params.structuralPreservation)}
                onChange={(v) => onParamsChange({ ...params, structuralPreservation: v })}
              />

              <div>
                <label htmlFor="studio-seed" className="block text-[11px] text-slate-400">
                  Random Seed (Deterministic)
                </label>
                <div className="mt-1 flex items-center gap-2">
                  <input
                    id="studio-seed"
                    type="number"
                    min={1}
                    max={2147483647}
                    value={params.seed}
                    onChange={(e) => {
                      const next = Math.max(1, Math.min(2147483647, Number(e.target.value) || 1));
                      onParamsChange({ ...params, seed: next });
                    }}
                    className="w-full rounded-md border border-white/[0.12] bg-[#0C0E12] px-2.5 py-1.5 font-mono text-xs tabular-nums text-white"
                  />
                  <button
                    type="button"
                    onClick={() => onParamsChange({ ...params, seed: generateRandomSeed() })}
                    aria-label="Randomize seed"
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-white/[0.12] bg-[#0C0E12] text-slate-300 transition-colors hover:bg-white/[0.08] cursor-pointer"
                  >
                    <Dices className="h-4 w-4" />
                  </button>
                </div>
              </div>
            </section>
          </div>

          <div className="border-t border-white/[0.08] bg-[#0E1117] p-4">
            <button
              type="button"
              disabled={busy || !sourceDataUrl}
              onClick={() => void handleGenerate()}
              className="flex w-full items-center justify-center gap-2 rounded-lg bg-[#2563EB] px-4 py-3 text-sm font-semibold text-white transition-colors hover:bg-[#3B82F6] cursor-pointer disabled:cursor-not-allowed disabled:opacity-45"
            >
              {busy ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  {isExporting ? "Exporting..." : "Processing Preview..."}
                </>
              ) : (
                <>
                  <ScanLine className="h-4 w-4" />
                  Generate Preview
                </>
              )}
            </button>
          </div>
        </aside>
      </div>

      {lightbox && (
        <LightboxModal
          src={lightbox.src}
          title={lightbox.title}
          subtitle={lightbox.subtitle}
          onClose={() => setLightbox(null)}
        />
      )}
    </div>
  );
}

interface SliderRowProps {
  id: string;
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  display: string;
  onChange: (value: number) => void;
}

function SliderRow({ id, label, value, min, max, step, display, onChange }: SliderRowProps) {
  return (
    <div>
      <div className="mb-1.5 flex items-center justify-between text-xs">
        <label htmlFor={id} className="text-slate-300">
          {label}
        </label>
        <span className="font-mono tabular-nums text-slate-200">{display}</span>
      </div>
      <input
        id={id}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="studio-slider"
      />
    </div>
  );
}
