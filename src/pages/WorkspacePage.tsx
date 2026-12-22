import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  BookmarkCheck,
  Check,
  Copy,
  Dices,
  Download,
  ImagePlus,
  Loader2,
  Maximize2,
  RotateCcw,
  ScanLine,
  Upload,
} from "lucide-react";
import type {
  AspectRatioOption,
  ColorModeId,
  EngineModeId,
  GenerationParams,
  OutputResolution,
  PresetId,
  SourceImageMeta,
  StudioSettings,
} from "../types/studio.ts";
import {
  COLOR_MODES,
  ENGINE_MODES,
  SHOWCASE_IMAGES,
  STUDIO_PRESETS,
  generateRandomSeed,
  getEngineModeById,
  getPresetById,
} from "../lib/presets.ts";
import { extractStructuralEdgeMap } from "../lib/edgeDetection.ts";
import { runGenerativePipeline } from "../lib/generativeEngine.ts";
import {
  copyImageToClipboard,
  exportImageDataUrl,
  formatBytes,
  loadImageUrlAsDataUrl,
  readImageFile,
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
  const abortControllerRef = useRef<AbortController | null>(null);

  const [dragActive, setDragActive] = useState(false);
  const [leftPreviewMode, setLeftPreviewMode] = useState<"original" | "edge">("original");
  const [viewMode, setViewMode] = useState<CanvasViewMode>(generatedDataUrl ? "split" : "original");
  const [edgeCoverage, setEdgeCoverage] = useState<number | null>(null);
  const [isExtractingEdge, setIsExtractingEdge] = useState(false);
  const [isGenerating, setIsGenerating] = useState(false);
  const [stageLabel, setStageLabel] = useState("Preparing local engine...");
  const [progressPct, setProgressPct] = useState(0);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [feedbackMsg, setFeedbackMsg] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<{ src: string; title: string; subtitle?: string } | null>(null);
  const [savedFlag, setSavedFlag] = useState(false);
  const [copiedFlag, setCopiedFlag] = useState(false);

  const showNotice = useCallback((text: string) => {
    setFeedbackMsg(text);
    window.setTimeout(() => setFeedbackMsg((cur) => (cur === text ? null : cur)), 2800);
  }, []);

  // Live Sobel/Canny contour map extraction in browser whenever source or structuralPreservation updates
  useEffect(() => {
    if (!sourceDataUrl) {
      onEdgeMapUpdated(null);
      setEdgeCoverage(null);
      return;
    }

    let cancelled = false;
    const handle = window.setTimeout(async () => {
      setIsExtractingEdge(true);
      try {
        const res = await extractStructuralEdgeMap(sourceDataUrl, params.structuralPreservation);
        if (!cancelled) {
          onEdgeMapUpdated(res.dataUrl);
          setEdgeCoverage(res.edgeCoveragePct);
        }
      } catch {
        if (!cancelled) {
          onEdgeMapUpdated(null);
          setEdgeCoverage(null);
        }
      } finally {
        if (!cancelled) setIsExtractingEdge(false);
      }
    }, 150);

    return () => {
      cancelled = true;
      window.clearTimeout(handle);
    };
  }, [sourceDataUrl, params.structuralPreservation, onEdgeMapUpdated]);

  useEffect(() => {
    if (generatedDataUrl && viewMode === "original") {
      setViewMode("split");
    }
  }, [generatedDataUrl]);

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
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    setIsGenerating(false);
    setProgressPct(0);
    showNotice("Generation cancelled");
  };

  const handleGenerate = async () => {
    if (!sourceDataUrl || !sourceMeta) {
      setErrorMsg("Upload an image (or load the sample study) before generating.");
      return;
    }

    setErrorMsg(null);
    setIsGenerating(true);
    setProgressPct(4);
    setStageLabel("Decoding & normalizing luminance");
    setSavedFlag(false);

    const controller = new AbortController();
    abortControllerRef.current = controller;

    try {
      const result = await runGenerativePipeline(
        sourceDataUrl,
        params,
        (info) => {
          setStageLabel(info.stageLabel);
          setProgressPct(Math.round(info.progress * 100));
        },
        controller.signal
      );

      onGenerated({
        generatedDataUrl: result.dataUrl,
        elapsedMs: result.elapsedMs,
        edgeMapDataUrl,
        primitivesCount: result.primitivesCount,
      });
      setViewMode("split");
      showNotice(`Rendered ${result.primitivesCount.toLocaleString()} primitives locally`);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        return;
      }
      setErrorMsg(
        err instanceof Error ? err.message : "An unexpected error occurred during local rendering."
      );
    } finally {
      abortControllerRef.current = null;
      setIsGenerating(false);
      setProgressPct(0);
    }
  };

  const handleExport = async (target: "generated" | "original", format: "png" | "jpeg", scale = 1) => {
    const src = target === "generated" ? generatedDataUrl : sourceDataUrl;
    if (!src) return;
    const baseName = (sourceMeta?.name.replace(/\.[^.]+$/, "") || "artwork").slice(0, 48);
    const suffix = target === "generated" ? `${params.presetId}_${params.seed}` : "original";
    try {
      await exportImageDataUrl(src, `${baseName}_${suffix}`, format, settings.jpegQuality, scale);
      showNotice(`Exported ${format.toUpperCase()}`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed exporting image.");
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

  return (
    <div className="mx-auto flex h-[calc(100vh-4rem)] min-h-[700px] max-w-[1600px] flex-col">
      {/* Compact Workspace Sub-toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-white/[0.08] bg-[#0F1218] px-5 py-2.5">
        <div className="flex flex-wrap items-center gap-3 text-xs text-slate-400">
          <span className="max-w-[200px] truncate font-medium text-slate-200">
            {sourceMeta ? sourceMeta.name : "Untitled Canvas"}
          </span>
          <span aria-hidden="true">·</span>
          <span>{activePreset.name}</span>
          <span aria-hidden="true">·</span>
          <span>Local Processing</span>
          {lastElapsedMs !== null && generatedDataUrl && (
            <>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">
                {(lastElapsedMs / 1000).toFixed(2)}s
                {lastPrimitivesCount ? ` · ${lastPrimitivesCount.toLocaleString()} strokes` : ""}
              </span>
            </>
          )}
        </div>

        <div className="flex items-center gap-2">
          {feedbackMsg && (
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
      <div className="grid min-h-0 flex-1 grid-cols-1 overflow-y-auto lg:grid-cols-[270px_minmax(0,1fr)_330px] lg:overflow-hidden">
        {/* LEFT PANEL: Upload, Source Info, Structure Preview */}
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
              <p className="mt-2 text-xs font-medium text-slate-200">
                Drop PNG, JPEG, or WebP
              </p>
              <p className="mt-0.5 text-[11px] text-slate-500">Processed offline in browser</p>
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
            <div className="flex flex-col gap-2.5">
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
                  Edge Map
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
                    alt="Extracted Sobel edge structure map"
                    referrerPolicy="no-referrer"
                    className="h-full w-full object-contain"
                  />
                ) : (
                  <div className="flex h-full items-center justify-center text-xs text-slate-500">
                    Extracting edges...
                  </div>
                )}
                {isExtractingEdge && leftPreviewMode === "edge" && (
                  <div className="absolute inset-0 flex items-center justify-center bg-black/50">
                    <Loader2 className="h-4 w-4 animate-spin text-slate-200" />
                  </div>
                )}
              </div>

              {sourceMeta && (
                <dl className="divide-y divide-white/[0.06] border-t border-white/[0.06] text-xs">
                  <div className="flex justify-between py-2">
                    <dt className="text-slate-400">Dimensions</dt>
                    <dd className="font-mono tabular-nums text-slate-200">
                      {sourceMeta.width} × {sourceMeta.height}
                    </dd>
                  </div>
                  <div className="flex justify-between py-2">
                    <dt className="text-slate-400">Aspect ratio</dt>
                    <dd className="font-mono tabular-nums text-slate-200">
                      {sourceMeta.aspectLabel}
                    </dd>
                  </div>
                  <div className="flex justify-between py-2">
                    <dt className="text-slate-400">Format</dt>
                    <dd className="font-mono text-slate-200">
                      {sourceMeta.mimeType.replace("image/", "").toUpperCase()}
                    </dd>
                  </div>
                  <div className="flex justify-between py-2">
                    <dt className="text-slate-400">File size</dt>
                    <dd className="font-mono tabular-nums text-slate-200">
                      {formatBytes(sourceMeta.fileSizeBytes)}
                    </dd>
                  </div>
                  {edgeCoverage !== null && (
                    <div className="flex justify-between py-2">
                      <dt className="text-slate-400">Contour density</dt>
                      <dd className="font-mono tabular-nums text-slate-200">{edgeCoverage}%</dd>
                    </div>
                  )}
                </dl>
              )}

              <label className="mt-1 flex cursor-pointer items-start gap-2.5 rounded-lg border border-white/[0.08] bg-[#0C0E12] p-3">
                <input
                  type="checkbox"
                  checked={params.useEdgeConditioning}
                  onChange={(e) =>
                    onParamsChange({ ...params, useEdgeConditioning: e.target.checked })
                  }
                  className="mt-0.5 h-4 w-4 accent-[#2563EB]"
                />
                <span className="text-xs leading-relaxed text-slate-300">
                  <strong className="font-medium text-white">Contour ink pass</strong>
                  <span className="block text-[11px] text-slate-400">
                    Locks non-max-suppressed Sobel edges over generated curves.
                  </span>
                </span>
              </label>
            </div>
          )}
        </aside>

        {/* CENTER PANEL: Canvas, Before/After Compare, Export Bar */}
        <main className="flex min-h-[460px] flex-col bg-[#090B0E]">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.08] bg-[#0C0E12] px-4 py-2.5">
            <div className="flex items-center gap-1 rounded-lg bg-[#141821] p-1">
              {(
                [
                  { id: "split", label: "Before / After", disabled: !sourceDataUrl || !generatedDataUrl },
                  { id: "generated", label: "Generated", disabled: !generatedDataUrl },
                  { id: "original", label: "Original", disabled: !sourceDataUrl },
                  { id: "edge", label: "Edge Map", disabled: !edgeMapDataUrl },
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

            <div className="flex items-center gap-2">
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
                              ? "Sobel / Non-Max Suppression Edge Map"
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
                  Every transformation runs 100% locally in your browser using Gaussian filtering,
                  Structure Tensor flow fields, Delaunay triangulation, stippling, and Bézier plotting.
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
              <div className="flex h-full w-full items-center justify-center overflow-hidden rounded-lg border border-white/[0.08] bg-[#0B0D11]">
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
                        ? "Structural edge contour map"
                        : "Original uploaded source image"
                  }
                  referrerPolicy="no-referrer"
                  className="max-h-full max-w-full object-contain"
                />
              </div>
            )}

            {/* Live chunked local progress overlay */}
            {isGenerating && (
              <div className="absolute inset-4 flex flex-col items-center justify-center rounded-lg bg-[#090B0E]/85 p-6 text-center backdrop-blur-sm">
                <Loader2 className="h-8 w-8 animate-spin text-[#3B82F6]" />
                <p className="mt-4 font-display text-lg font-semibold text-white">{stageLabel}</p>
                <p className="mt-1 font-mono text-xs tabular-nums text-slate-400">
                  {activePreset.name} · {progressPct}% · {params.outputResolution}
                </p>
                <div className="mt-5 h-1.5 w-full max-w-xs overflow-hidden rounded-full bg-white/[0.1]">
                  <div
                    className="h-full rounded-full bg-[#2563EB] transition-all duration-150"
                    style={{ width: `${Math.max(4, progressPct)}%` }}
                  />
                </div>
                <button
                  type="button"
                  onClick={handleCancelGeneration}
                  className="mt-6 rounded-lg border border-white/15 px-4 py-1.5 text-xs font-medium text-slate-300 transition-colors hover:bg-white/[0.08] cursor-pointer"
                >
                  Cancel
                </button>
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

          {/* Export action bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.08] bg-[#0C0E12] px-4 py-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={!generatedDataUrl}
                onClick={() => void handleExport("generated", "png", 1)}
                className="inline-flex items-center gap-1.5 rounded-md bg-white/[0.09] px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-white/[0.15] cursor-pointer disabled:cursor-not-allowed disabled:opacity-40 whitespace-nowrap"
              >
                <Download className="h-3.5 w-3.5" />
                Export PNG
              </button>
              <button
                type="button"
                disabled={!generatedDataUrl}
                onClick={() => void handleExport("generated", "jpeg", 1)}
                className="rounded-md border border-white/[0.12] px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:bg-white/[0.06] cursor-pointer disabled:cursor-not-allowed disabled:opacity-40 whitespace-nowrap"
              >
                Export JPEG
              </button>
              <button
                type="button"
                disabled={!generatedDataUrl}
                onClick={() => void handleExport("generated", "png", 2)}
                className="rounded-md border border-white/[0.12] px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:bg-white/[0.06] cursor-pointer disabled:cursor-not-allowed disabled:opacity-40 whitespace-nowrap"
              >
                2× Print PNG
              </button>
              <button
                type="button"
                disabled={!sourceDataUrl}
                onClick={() => void handleExport("original", "png", 1)}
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
                {copiedFlag ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
                {copiedFlag ? "Copied" : "Copy"}
              </button>
              <button
                type="button"
                disabled={!generatedDataUrl}
                onClick={() => void handleSaveProject()}
                className="inline-flex items-center gap-1.5 rounded-md border border-white/[0.12] px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:bg-white/[0.06] cursor-pointer disabled:cursor-not-allowed disabled:opacity-40 whitespace-nowrap"
              >
                <BookmarkCheck className={`h-3.5 w-3.5 ${savedFlag ? "text-emerald-400" : ""}`} />
                {savedFlag ? "Saved" : "Save Project"}
              </button>
            </div>
          </div>
        </main>

        {/* RIGHT PANEL: Presets & Local Image-Processing Parameters */}
        <aside className="studio-scroll flex flex-col border-t border-white/[0.08] bg-[#11141A] lg:overflow-y-auto lg:border-l lg:border-t-0">
          <div className="flex-1 space-y-6 p-4">
            {/* Style Presets */}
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

            {/* Local Engine Quality & Output */}
            <section className="space-y-3 border-t border-white/[0.08] pt-5">
              <h2 className="text-xs font-semibold tracking-wide text-slate-300">
                Engine & Output
              </h2>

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
                    Output resolution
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
            <section className="space-y-2.5 border-t border-white/[0.08] pt-5">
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
            <section className="space-y-4 border-t border-white/[0.08] pt-5">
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
                label="Detail Level (Gaussian Radius)"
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
                label="Structural Preservation (Tensor)"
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
              disabled={isGenerating || !sourceDataUrl}
              onClick={() => void handleGenerate()}
              className="flex w-full items-center justify-center gap-2 rounded-lg bg-[#2563EB] px-4 py-3 text-sm font-semibold text-white transition-colors hover:bg-[#3B82F6] cursor-pointer disabled:cursor-not-allowed disabled:opacity-45"
            >
              {isGenerating ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Processing Locally...
                </>
              ) : (
                <>
                  <ScanLine className="h-4 w-4" />
                  Generate Artwork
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
