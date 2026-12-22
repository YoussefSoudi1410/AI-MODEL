import { useEffect, useState } from "react";
import { Check, Cpu } from "lucide-react";
import type { EngineModeId } from "../types/studio.ts";
import { ENGINE_MODES, STUDIO_PRESETS } from "../lib/presets.ts";

interface ModelsPageProps {
  selectedDefaultEngine: EngineModeId;
  onSelectDefaultEngine: (mode: EngineModeId) => void;
}

interface ClientHardwareInfo {
  cpuThreads: number;
  deviceMemoryGb: number | null;
  gpuRenderer: string;
  platform: string;
}

function detectClientHardware(): ClientHardwareInfo {
  let gpuRenderer = "Standard WebGL renderer";
  try {
    const canvas = document.createElement("canvas");
    const gl =
      canvas.getContext("webgl2") ||
      canvas.getContext("webgl") ||
      canvas.getContext("experimental-webgl");
    if (gl && "getExtension" in gl) {
      const ext = gl.getExtension("WEBGL_debug_renderer_info");
      if (ext) {
        const value = gl.getParameter(ext.UNMASKED_RENDERER_WEBGL);
        if (typeof value === "string" && value.trim()) {
          gpuRenderer = value.trim();
        }
      }
    }
  } catch {
    gpuRenderer = "Unavailable in this browser";
  }

  const nav = navigator as Navigator & { deviceMemory?: number };
  return {
    cpuThreads: navigator.hardwareConcurrency || 0,
    deviceMemoryGb: typeof nav.deviceMemory === "number" ? nav.deviceMemory : null,
    gpuRenderer,
    platform: navigator.platform || "Unknown platform",
  };
}

const IMAGE_PROCESSING_STAGES = [
  {
    stage: "01. Pre-processing",
    concept: "Bilateral Filter + CLAHE Adaptive Histogram Equalization",
    role: "Suppresses skin noise while sharpening eyes, nose, lips, and fine portrait tonal structure.",
  },
  {
    stage: "02. Gradient & Depth Map",
    concept: "Sobel Derivatives · Non-Max Suppression · Inverted Depth Relief",
    role: "Generates clean contour edges, high-contrast tonal maps, or pseudo-depth shading maps.",
  },
  {
    stage: "03. Orientation Tensor",
    concept: "Smoothed Structure Tensor (Jxx, Jxy, Jyy) Eigenvectors",
    role: "Builds coherent Edge Tangent Flow (ETF) vectors so curves wrap smoothly along forms without sign cancellation.",
  },
  {
    stage: "04. Optional Browser AI",
    concept: "MediaPipe Selfie Segmentation + FaceLandmarker (CPU delegate)",
    role: "Lazy-loaded locally to isolate the person from background and boost detail around eyes, nose, and mouth.",
  },
  {
    stage: "05. Algorithmic & Vector Output",
    concept: "Web Worker (OffscreenCanvas) · 8 Styles incl. ASCII/Binary · SVG",
    role: "Keeps UI at 60fps with ≤1024px previews and full-resolution PNG/JPEG/SVG exports on demand.",
  },
];

export function ModelsPage({
  selectedDefaultEngine,
  onSelectDefaultEngine,
}: ModelsPageProps) {
  const [hardware, setHardware] = useState<ClientHardwareInfo | null>(null);

  useEffect(() => {
    setHardware(detectClientHardware());
  }, []);

  return (
    <div className="mx-auto max-w-[1200px] px-6 pb-20 pt-10">
      <div className="border-b border-white/[0.08] pb-6">
        <h1 className="font-display text-3xl font-semibold tracking-tight text-white">
          Local Processing Engine
        </h1>
        <p className="mt-2 max-w-2xl text-sm leading-relaxed text-slate-400">
          Every artwork transformation runs offline inside your browser using classical computer
          vision and procedural geometry—no API keys, external servers, or large model downloads required.
        </p>
      </div>

      {/* Status overview */}
      <section className="mt-8 grid grid-cols-1 gap-6 md:grid-cols-3">
        <div className="rounded-xl border border-white/[0.08] bg-[#13161C] p-5">
          <p className="text-xs text-slate-400">Execution Runtime</p>
          <p className="mt-2 font-display text-xl font-semibold text-emerald-400">
            100% Local Ready
          </p>
          <p className="mt-1.5 text-xs leading-relaxed text-slate-400">
            Zero cloud API requests; uploaded photographs never leave your device.
          </p>
        </div>

        <div className="rounded-xl border border-white/[0.08] bg-[#13161C] p-5">
          <p className="text-xs text-slate-400">Algorithm Suite</p>
          <p className="mt-2 font-display text-xl font-semibold text-white">
            {STUDIO_PRESETS.length} Pipelines
          </p>
          <p className="mt-1.5 text-xs leading-relaxed text-slate-400">
            Distinct mathematical drawing engines backed by Structure Tensors and Sobel gradients.
          </p>
        </div>

        <div className="rounded-xl border border-white/[0.08] bg-[#13161C] p-5">
          <p className="text-xs text-slate-400">Default Profile</p>
          <p className="mt-2 truncate font-mono text-sm font-medium text-white">
            {selectedDefaultEngine}
          </p>
          <p className="mt-2 text-xs leading-relaxed text-slate-400">
            Applied automatically whenever creating a new workspace project.
          </p>
        </div>
      </section>

      {/* Engine Quality Profiles */}
      <section className="mt-12">
        <h2 className="font-display text-xl font-semibold text-white">Engine Quality Profiles</h2>
        <p className="mt-1 text-sm text-slate-400">
          Choose the balance between interactive speed and multi-pass tensor precision.
        </p>

        <div className="mt-5 grid grid-cols-1 gap-5 md:grid-cols-3">
          {ENGINE_MODES.map((mode) => {
            const isSelected = selectedDefaultEngine === mode.id;
            return (
              <div
                key={mode.id}
                className={`flex flex-col justify-between rounded-xl border p-6 transition-colors ${
                  isSelected
                    ? "border-[#2563EB] bg-[#2563EB]/[0.07]"
                    : "border-white/[0.08] bg-[#13161C]"
                }`}
              >
                <div>
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <p className="text-xs text-slate-400">{mode.tierLabel}</p>
                      <h3 className="mt-1 font-display text-lg font-semibold text-white">
                        {mode.name}
                      </h3>
                    </div>
                    {isSelected && (
                      <span className="inline-flex items-center gap-1 text-xs font-medium text-[#60A5FA] whitespace-nowrap">
                        <Check className="h-3.5 w-3.5" />
                        Default
                      </span>
                    )}
                  </div>
                  <p className="mt-3 text-sm leading-relaxed text-slate-300">{mode.summary}</p>
                  <p className="mt-3 font-mono text-xs tabular-nums text-slate-400">
                    {mode.strokeMultiplier.toFixed(2)}× density · {mode.tensorPasses} tensor{" "}
                    {mode.tensorPasses === 1 ? "pass" : "passes"}
                  </p>
                </div>

                <div className="mt-6 flex items-center justify-between gap-3 border-t border-white/[0.08] pt-4">
                  <span className="text-xs text-slate-400">{mode.recommendedFor}</span>
                  <button
                    type="button"
                    onClick={() => onSelectDefaultEngine(mode.id)}
                    className={`rounded-lg px-3.5 py-1.5 text-xs font-medium transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                      isSelected
                        ? "bg-white/[0.08] text-slate-200"
                        : "bg-[#2563EB] text-white hover:bg-[#3B82F6]"
                    }`}
                  >
                    {isSelected ? "Active" : "Set Default"}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* Pipeline Stages Breakdown */}
      <section className="mt-12 border-t border-white/[0.08] pt-10">
        <h2 className="font-display text-xl font-semibold text-white">
          Image Processing Pipeline Concepts
        </h2>
        <p className="mt-1 text-sm text-slate-400">
          Every preset executes this multi-stage computer-vision sequence locally on HTML5 Canvas buffers.
        </p>

        <div className="mt-5 overflow-x-auto rounded-xl border border-white/[0.08] bg-[#13161C]">
          <table className="w-full min-w-[680px] text-left text-sm">
            <thead>
              <tr className="border-b border-white/[0.08] text-xs text-slate-400">
                <th className="px-5 py-3 font-medium">Stage</th>
                <th className="px-5 py-3 font-medium">Core Concept</th>
                <th className="px-5 py-3 font-medium">Purpose in Artwork</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.06] text-xs">
              {IMAGE_PROCESSING_STAGES.map((item) => (
                <tr key={item.stage} className="hover:bg-white/[0.02]">
                  <td className="px-5 py-3.5 font-medium text-white whitespace-nowrap">
                    {item.stage}
                  </td>
                  <td className="px-5 py-3.5 font-mono text-slate-200">{item.concept}</td>
                  <td className="px-5 py-3.5 text-slate-400">{item.role}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Local Browser Hardware Detection */}
      <section className="mt-12 border-t border-white/[0.08] pt-10">
        <div className="flex items-center gap-2.5">
          <Cpu className="h-5 w-5 text-slate-300" />
          <h2 className="font-display text-xl font-semibold text-white">
            Detected Workstation Profile
          </h2>
        </div>
        <p className="mt-1 text-sm text-slate-400">
          Reported directly by your browser runtime for planning high-resolution 2K/4K local renders.
        </p>

        {hardware && (
          <div className="mt-5 overflow-hidden rounded-xl border border-white/[0.08] bg-[#13161C]">
            <dl className="divide-y divide-white/[0.08] text-sm">
              <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-3.5">
                <dt className="text-slate-400">WebGL Graphics Renderer</dt>
                <dd className="font-mono text-xs text-slate-200">{hardware.gpuRenderer}</dd>
              </div>
              <div className="flex items-center justify-between gap-4 px-5 py-3.5">
                <dt className="text-slate-400">Logical CPU Threads</dt>
                <dd className="font-mono tabular-nums text-xs text-slate-200">
                  {hardware.cpuThreads || "Unavailable"}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-4 px-5 py-3.5">
                <dt className="text-slate-400">Approximate System Memory</dt>
                <dd className="font-mono tabular-nums text-xs text-slate-200">
                  {hardware.deviceMemoryGb ? `~${hardware.deviceMemoryGb} GB` : "Not reported by browser"}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-4 px-5 py-3.5">
                <dt className="text-slate-400">Platform</dt>
                <dd className="font-mono text-xs text-slate-200">{hardware.platform}</dd>
              </div>
            </dl>
          </div>
        )}
      </section>
    </div>
  );
}
