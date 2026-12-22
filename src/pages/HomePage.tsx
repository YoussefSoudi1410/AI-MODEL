import { ArrowRight, FolderOpen, Trash2 } from "lucide-react";
import type { PresetId, StudioPage, StudioProject } from "../types/studio.ts";
import { SHOWCASE_IMAGES, getPresetById } from "../lib/presets.ts";

interface HomePageProps {
  recentProjects: StudioProject[];
  onStartWorkspace: (presetId?: PresetId) => void;
  onOpenProject: (project: StudioProject) => void;
  onDeleteProject: (id: string) => void;
  onNavigate: (page: StudioPage) => void;
}

const SHOWCASE_WORKS: Array<{
  title: string;
  presetId: PresetId;
  subject: string;
  image: string;
  caption: string;
}> = [
  {
    title: "Organic Flow",
    presetId: "organic-flow",
    subject: "ETF Streamlines",
    image: SHOWCASE_IMAGES.organicFlow,
    caption: "Edge Tangent Flow splines from smoothed Structure Tensors and RK2 advection.",
  },
  {
    title: "Geometric Art",
    presetId: "geometric-art",
    subject: "Delaunay Mesh",
    image: SHOWCASE_IMAGES.geometricArch,
    caption: "Gradient-weighted vertices triangulated into parametric wireframe planes.",
  },
  {
    title: "Particle Structures",
    presetId: "particle-structures",
    subject: "Weighted Stipple",
    image: SHOWCASE_IMAGES.particleFauna,
    caption: "Luminance importance-sampled stipple dots accented with tangent arcs.",
  },
];

function formatDate(timestamp: number): string {
  return new Date(timestamp).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

export function HomePage({
  recentProjects,
  onStartWorkspace,
  onOpenProject,
  onDeleteProject,
  onNavigate,
}: HomePageProps) {
  return (
    <div className="mx-auto max-w-[1440px] px-6 pb-20 pt-10 md:pt-14">
      {/* Split Hero */}
      <section className="grid grid-cols-1 items-stretch gap-10 lg:grid-cols-12 lg:gap-12">
        <div className="flex flex-col justify-between lg:col-span-7 lg:py-6">
          <div>
            <p className="text-xs font-medium tracking-wide text-slate-400">
              100% Local Image Processing · Zero API Key Required
            </p>
            <h1 className="mt-4 max-w-xl font-display text-[clamp(2.5rem,4.5vw,3.9rem)] font-semibold leading-[1.06] tracking-tight text-white">
              Turn any photograph into mathematical line art
            </h1>
            <p className="mt-5 max-w-lg text-base leading-relaxed text-slate-300">
              Transform portraits, architecture, flowers, or objects directly inside your browser
              using Gaussian smoothing, Sobel gradients, Structure Tensor flow fields, Delaunay
              triangulation, stippling, and Bézier curve plotting—no cloud calls or API keys needed.
            </p>

            <div className="mt-8 flex flex-wrap items-center gap-4">
              <button
                type="button"
                onClick={() => onStartWorkspace("organic-flow")}
                className="inline-flex items-center gap-2 rounded-lg bg-[#2563EB] px-6 py-3 text-sm font-medium text-white transition-colors hover:bg-[#3B82F6] cursor-pointer whitespace-nowrap"
              >
                Open Workspace
                <ArrowRight className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={() => onNavigate("models")}
                className="rounded-lg border border-white/[0.14] px-5 py-3 text-sm font-medium text-slate-200 transition-colors hover:bg-white/[0.05] cursor-pointer whitespace-nowrap"
              >
                Engine & Algorithms
              </button>
            </div>
          </div>

          <div className="mt-12 border-t border-white/[0.08] pt-6">
            <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-xs text-slate-400">
              <span>
                Processing mode:{" "}
                <strong className="font-medium text-emerald-400">Local & Offline Ready</strong>
              </span>
              <span aria-hidden="true">·</span>
              <span>8 local algorithms incl. ASCII/Binary</span>
              <span aria-hidden="true">·</span>
              <span>4K PNG & SVG vector export</span>
              <span aria-hidden="true">·</span>
              <button
                type="button"
                onClick={() => onNavigate("training")}
                className="text-slate-300 underline decoration-white/25 underline-offset-4 transition-colors hover:text-white cursor-pointer"
              >
                LoRA scaffold
              </button>
            </div>
          </div>
        </div>

        {/* Hero Visual */}
        <div className="lg:col-span-5">
          <div className="relative h-full min-h-[380px] overflow-hidden rounded-xl border border-white/[0.08] bg-[#111317]">
            <img
              src={SHOWCASE_IMAGES.heroPortrait}
              alt="Generative line art portrait rendered with continuous mathematical curves"
              referrerPolicy="no-referrer"
              className="h-full w-full object-cover"
            />
            <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/80 via-black/35 to-transparent p-5">
              <p className="text-xs font-medium text-slate-200">
                Mathematical Curves · Charcoal & Ivory
              </p>
            </div>
          </div>
        </div>
      </section>

      {/* Style Direction Showcase Row */}
      <section className="mt-20 border-t border-white/[0.08] pt-12">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h2 className="font-display text-2xl font-semibold tracking-tight text-white">
              Signature Algorithmic Styles
            </h2>
            <p className="mt-1.5 text-sm text-slate-400">
              Select a study below to launch the workspace with its matching image-processing pipeline.
            </p>
          </div>
          <button
            type="button"
            onClick={() => onStartWorkspace()}
            className="text-sm font-medium text-slate-300 transition-colors hover:text-white cursor-pointer whitespace-nowrap"
          >
            Explore all 8 algorithms →
          </button>
        </div>

        <div className="mt-8 grid grid-cols-1 gap-6 md:grid-cols-3">
          {SHOWCASE_WORKS.map((work) => (
            <button
              key={work.presetId}
              type="button"
              onClick={() => onStartWorkspace(work.presetId)}
              className="group flex flex-col overflow-hidden rounded-xl border border-white/[0.08] bg-[#13161C] text-left transition-colors hover:border-white/[0.2] cursor-pointer"
            >
              <div className="aspect-[4/3] w-full overflow-hidden bg-[#0E1014]">
                <img
                  src={work.image}
                  alt={`${work.title} example generative artwork`}
                  referrerPolicy="no-referrer"
                  className="h-full w-full object-cover transition-transform duration-300 ease-out group-hover:scale-[1.03]"
                />
              </div>
              <div className="flex flex-1 flex-col justify-between p-5">
                <div>
                  <p className="text-xs text-slate-400">{work.subject} · Local Preset</p>
                  <h3 className="mt-1 font-display text-lg font-semibold text-white">
                    {work.title}
                  </h3>
                  <p className="mt-1.5 text-sm leading-relaxed text-slate-400">
                    {work.caption}
                  </p>
                </div>
                <span className="mt-4 inline-flex items-center gap-1.5 text-xs font-medium text-[#60A5FA] transition-transform group-hover:translate-x-0.5">
                  Try this algorithm
                  <ArrowRight className="h-3.5 w-3.5" />
                </span>
              </div>
            </button>
          ))}
        </div>
      </section>

      {/* Recent Projects */}
      <section className="mt-20 border-t border-white/[0.08] pt-12">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h2 className="font-display text-2xl font-semibold tracking-tight text-white">
              Recent Projects
            </h2>
            <p className="mt-1.5 text-sm text-slate-400">
              Stored privately in your browser&apos;s IndexedDB so you can reopen or re-export past renders.
            </p>
          </div>
          {recentProjects.length > 0 && (
            <span className="font-mono text-xs tabular-nums text-slate-400">
              {recentProjects.length} saved
            </span>
          )}
        </div>

        {recentProjects.length === 0 ? (
          <div className="mt-8 flex flex-col items-start justify-between gap-4 rounded-xl border border-white/[0.08] bg-[#13161C] p-8 sm:flex-row sm:items-center">
            <div className="flex items-start gap-4">
              <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg border border-white/[0.08] bg-[#0C0E12] text-slate-400">
                <FolderOpen className="h-5 w-5" />
              </div>
              <div>
                <h3 className="text-sm font-medium text-white">No saved projects yet</h3>
                <p className="mt-1 text-sm text-slate-400">
                  Generated artworks appear here automatically when auto-save is enabled in Settings.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => onStartWorkspace("organic-flow")}
              className="rounded-lg bg-white/[0.08] px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-white/[0.14] cursor-pointer whitespace-nowrap"
            >
              Create first artwork
            </button>
          </div>
        ) : (
          <div className="mt-8 grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-4">
            {recentProjects.map((project) => {
              const preset = getPresetById(project.presetId);
              return (
                <div
                  key={project.id}
                  className="group flex flex-col overflow-hidden rounded-xl border border-white/[0.08] bg-[#13161C] transition-colors hover:border-white/[0.2]"
                >
                  <button
                    type="button"
                    onClick={() => onOpenProject(project)}
                    className="aspect-[4/3] w-full overflow-hidden bg-[#0E1014] cursor-pointer"
                  >
                    <img
                      src={project.generatedDataUrl}
                      alt={project.title}
                      referrerPolicy="no-referrer"
                      className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
                    />
                  </button>
                  <div className="flex flex-1 flex-col justify-between p-4">
                    <div>
                      <p className="text-xs text-slate-400">
                        {preset.name} · {formatDate(project.createdAt)}
                      </p>
                      <button
                        type="button"
                        onClick={() => onOpenProject(project)}
                        className="mt-1 block max-w-full truncate text-left text-sm font-medium text-white hover:text-[#60A5FA] cursor-pointer"
                      >
                        {project.title}
                      </button>
                    </div>
                    <div className="mt-4 flex items-center justify-between text-xs">
                      <button
                        type="button"
                        onClick={() => onOpenProject(project)}
                        className="font-medium text-slate-300 hover:text-white cursor-pointer"
                      >
                        Reopen
                      </button>
                      <button
                        type="button"
                        onClick={() => onDeleteProject(project.id)}
                        aria-label={`Delete ${project.title}`}
                        className="text-slate-500 transition-colors hover:text-red-400 cursor-pointer"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
