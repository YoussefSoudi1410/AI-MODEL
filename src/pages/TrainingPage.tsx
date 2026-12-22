import { useRef, useState } from "react";
import { Download, Trash2, Upload } from "lucide-react";
import type { DatasetItem, LoraTrainingConfig } from "../types/studio.ts";
import { computeAspectLabel, readImageFile, triggerTextDownload } from "../lib/imageUtils.ts";
import {
  buildRequirementsTxt,
  buildTrainLoraPython,
  buildTrainingConfigJson,
  buildWindowsReadme,
} from "../lib/loraScaffolds.ts";

const INITIAL_CONFIG: LoraTrainingConfig = {
  projectName: "custom_line_art_lora",
  baseModel: "stabilityai/stable-diffusion-xl-base-1.0",
  triggerWord: "genlineart",
  resolution: 1024,
  loraRank: 16,
  loraAlpha: 16,
  epochs: 12,
  learningRate: 0.0001,
  batchSize: 1,
  gradientAccumulation: 4,
  checkpointEveryEpochs: 2,
  optimizer: "AdamW8bit",
  mixedPrecision: "fp16",
};

export function TrainingPage() {
  const inputRef = useRef<HTMLInputElement>(null);
  const [config, setConfig] = useState<LoraTrainingConfig>(INITIAL_CONFIG);
  const [dataset, setDataset] = useState<DatasetItem[]>([]);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [downloadedNote, setDownloadedNote] = useState<string | null>(null);

  const handleUploadFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setUploadError(null);
    const nextItems: DatasetItem[] = [];

    for (const file of Array.from(files)) {
      try {
        const { dataUrl, meta } = await readImageFile(file);
        const minSide = Math.min(meta.width, meta.height);
        const ratio = meta.width / Math.max(1, meta.height);
        let valid = true;
        let issue: string | undefined;

        if (minSide < config.resolution * 0.75) {
          valid = false;
          issue = `Low resolution (${meta.width}×${meta.height}). Recommend at least ${Math.round(config.resolution * 0.75)}px.`;
        } else if (ratio > 2.2 || ratio < 0.45) {
          valid = false;
          issue = `Extreme aspect ratio (${computeAspectLabel(meta.width, meta.height)}). Consider cropping closer to square.`;
        }

        nextItems.push({
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          name: meta.name,
          dataUrl,
          width: meta.width,
          height: meta.height,
          aspectRatio: meta.aspectLabel,
          caption: `${config.triggerWord}, procedural generative line art drawing, flowing mathematical curves`,
          valid,
          issue,
        });
      } catch (err) {
        setUploadError(err instanceof Error ? err.message : "Could not load one or more files.");
      }
    }

    setDataset((prev) => [...prev, ...nextItems]);
  };

  const notifyDownload = (file: string) => {
    setDownloadedNote(`Downloaded ${file}`);
    window.setTimeout(() => setDownloadedNote(null), 2600);
  };

  const handleApplyTriggerToAll = () => {
    setDataset((prev) =>
      prev.map((item) =>
        item.caption.includes(config.triggerWord)
          ? item
          : { ...item, caption: `${config.triggerWord}, ${item.caption}` }
      )
    );
  };

  const validCount = dataset.filter((d) => d.valid).length;

  return (
    <div className="mx-auto max-w-[1280px] px-6 pb-20 pt-10">
      <div className="border-b border-white/[0.08] pb-6">
        <p className="text-xs font-medium text-amber-400">
          Preparation & Export Studio · No local GPU training runs in the browser
        </p>
        <h1 className="mt-2 font-display text-3xl font-semibold tracking-tight text-white">
          LoRA Training Infrastructure
        </h1>
        <p className="mt-2 max-w-2xl text-sm leading-relaxed text-slate-400">
          Validate a custom dataset of generative artwork, author image captions, configure training
          hyperparameters, and export a ready-to-run PyTorch and Hugging Face Diffusers scaffold for
          your local CUDA workstation.
        </p>
      </div>

      <div className="mt-8 grid grid-cols-1 gap-8 lg:grid-cols-12">
        {/* Left column: Dataset validation & captions */}
        <section className="space-y-6 lg:col-span-7">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="font-display text-xl font-semibold text-white">Dataset & Captions</h2>
              <p className="mt-0.5 text-xs text-slate-400">
                {dataset.length === 0
                  ? "No images added yet"
                  : `${dataset.length} total · ${validCount} passing resolution checks`}
              </p>
            </div>
            <div className="flex items-center gap-2">
              {dataset.length > 0 && (
                <button
                  type="button"
                  onClick={handleApplyTriggerToAll}
                  className="rounded-lg border border-white/[0.12] px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:bg-white/[0.06] cursor-pointer whitespace-nowrap"
                >
                  Prefix trigger word
                </button>
              )}
              <button
                type="button"
                onClick={() => inputRef.current?.click()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#2563EB] px-3.5 py-2 text-xs font-medium text-white transition-colors hover:bg-[#3B82F6] cursor-pointer whitespace-nowrap"
              >
                <Upload className="h-3.5 w-3.5" />
                Add Dataset Images
              </button>
              <input
                ref={inputRef}
                type="file"
                multiple
                accept="image/png,image/jpeg,image/webp"
                className="hidden"
                onChange={(e) => {
                  void handleUploadFiles(e.target.files);
                  e.target.value = "";
                }}
              />
            </div>
          </div>

          {uploadError && (
            <p className="rounded-lg border border-red-500/35 bg-red-950/35 px-4 py-2.5 text-xs text-red-200">
              {uploadError}
            </p>
          )}

          {dataset.length === 0 ? (
            <div className="rounded-xl border border-dashed border-white/[0.14] bg-[#13161C] p-10 text-center">
              <p className="text-sm font-medium text-slate-200">
                Add 15–50 curated generative artworks to validate dimensions and build captions
              </p>
              <p className="mt-1.5 text-xs text-slate-400">
                Images stay strictly inside this browser session. Only the JSON config metadata is
                written when you download your scaffold.
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {dataset.map((item) => (
                <div
                  key={item.id}
                  className="flex flex-col gap-3 rounded-xl border border-white/[0.08] bg-[#13161C] p-3.5 sm:flex-row"
                >
                  <div className="h-24 w-24 shrink-0 overflow-hidden rounded-lg bg-[#090B0E]">
                    <img
                      src={item.dataUrl}
                      alt={item.name}
                      referrerPolicy="no-referrer"
                      className="h-full w-full object-cover"
                    />
                  </div>
                  <div className="min-w-0 flex-1 space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="truncate text-xs font-medium text-white">{item.name}</p>
                        <p className="text-[11px] font-mono tabular-nums text-slate-400">
                          {item.width} × {item.height} · {item.aspectRatio} ·{" "}
                          <span className={item.valid ? "text-emerald-400" : "text-amber-400"}>
                            {item.valid ? "Ready" : "Needs review"}
                          </span>
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => setDataset((prev) => prev.filter((d) => d.id !== item.id))}
                        aria-label={`Remove ${item.name}`}
                        className="text-slate-500 transition-colors hover:text-red-400 cursor-pointer"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                    {item.issue && <p className="text-[11px] text-amber-300">{item.issue}</p>}
                    <input
                      type="text"
                      value={item.caption}
                      onChange={(e) => {
                        const value = e.target.value;
                        setDataset((prev) =>
                          prev.map((d) => (d.id === item.id ? { ...d, caption: value } : d))
                        );
                      }}
                      aria-label={`Caption for ${item.name}`}
                      className="w-full rounded-md border border-white/[0.1] bg-[#0C0E12] px-2.5 py-1.5 text-xs text-slate-100"
                    />
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Right column: Hyperparameters & Scaffold Downloads */}
        <section className="space-y-6 lg:col-span-5">
          <div className="rounded-xl border border-white/[0.08] bg-[#13161C] p-5">
            <h2 className="font-display text-lg font-semibold text-white">Training Configuration</h2>

            <div className="mt-4 space-y-3.5 text-xs">
              <div>
                <label htmlFor="lora-name" className="block text-slate-400">
                  Run / adapter name
                </label>
                <input
                  id="lora-name"
                  type="text"
                  value={config.projectName}
                  onChange={(e) =>
                    setConfig({
                      ...config,
                      projectName: e.target.value.replace(/[^a-zA-Z0-9_-]/g, "_"),
                    })
                  }
                  className="mt-1 w-full rounded-md border border-white/[0.12] bg-[#0C0E12] px-3 py-2 font-mono text-white"
                />
              </div>

              <div>
                <label htmlFor="lora-base" className="block text-slate-400">
                  Base model checkpoint
                </label>
                <select
                  id="lora-base"
                  value={config.baseModel}
                  onChange={(e) =>
                    setConfig({
                      ...config,
                      baseModel: e.target.value as LoraTrainingConfig["baseModel"],
                    })
                  }
                  className="mt-1 w-full rounded-md border border-white/[0.12] bg-[#0C0E12] px-3 py-2 font-mono text-white"
                >
                  <option value="stabilityai/stable-diffusion-xl-base-1.0">
                    SDXL Base 1.0 (Recommended)
                  </option>
                  <option value="runwayml/stable-diffusion-v1-5">
                    Stable Diffusion 1.5 (Low VRAM)
                  </option>
                </select>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="lora-trigger" className="block text-slate-400">
                    Trigger word
                  </label>
                  <input
                    id="lora-trigger"
                    type="text"
                    value={config.triggerWord}
                    onChange={(e) => setConfig({ ...config, triggerWord: e.target.value.trim() })}
                    className="mt-1 w-full rounded-md border border-white/[0.12] bg-[#0C0E12] px-3 py-2 font-mono text-white"
                  />
                </div>
                <div>
                  <label htmlFor="lora-res" className="block text-slate-400">
                    Resolution
                  </label>
                  <select
                    id="lora-res"
                    value={config.resolution}
                    onChange={(e) =>
                      setConfig({
                        ...config,
                        resolution: Number(e.target.value) as LoraTrainingConfig["resolution"],
                      })
                    }
                    className="mt-1 w-full rounded-md border border-white/[0.12] bg-[#0C0E12] px-3 py-2 font-mono text-white"
                  >
                    <option value={512}>512 px</option>
                    <option value={768}>768 px</option>
                    <option value={1024}>1024 px</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="lora-epochs" className="block text-slate-400">
                    Epochs
                  </label>
                  <input
                    id="lora-epochs"
                    type="number"
                    min={1}
                    max={200}
                    value={config.epochs}
                    onChange={(e) =>
                      setConfig({ ...config, epochs: Math.max(1, Number(e.target.value) || 1) })
                    }
                    className="mt-1 w-full rounded-md border border-white/[0.12] bg-[#0C0E12] px-3 py-2 font-mono tabular-nums text-white"
                  />
                </div>
                <div>
                  <label htmlFor="lora-lr" className="block text-slate-400">
                    Learning rate
                  </label>
                  <input
                    id="lora-lr"
                    type="number"
                    step="0.00001"
                    min="0.000001"
                    max="0.01"
                    value={config.learningRate}
                    onChange={(e) =>
                      setConfig({
                        ...config,
                        learningRate: Math.max(1e-6, Number(e.target.value) || 1e-4),
                      })
                    }
                    className="mt-1 w-full rounded-md border border-white/[0.12] bg-[#0C0E12] px-3 py-2 font-mono tabular-nums text-white"
                  />
                </div>
              </div>

              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label htmlFor="lora-rank" className="block text-slate-400">
                    Rank (r)
                  </label>
                  <select
                    id="lora-rank"
                    value={config.loraRank}
                    onChange={(e) =>
                      setConfig({
                        ...config,
                        loraRank: Number(e.target.value) as LoraTrainingConfig["loraRank"],
                      })
                    }
                    className="mt-1 w-full rounded-md border border-white/[0.12] bg-[#0C0E12] px-2.5 py-2 font-mono text-white"
                  >
                    <option value={8}>8</option>
                    <option value={16}>16</option>
                    <option value={32}>32</option>
                    <option value={64}>64</option>
                  </select>
                </div>
                <div>
                  <label htmlFor="lora-batch" className="block text-slate-400">
                    Batch
                  </label>
                  <select
                    id="lora-batch"
                    value={config.batchSize}
                    onChange={(e) =>
                      setConfig({
                        ...config,
                        batchSize: Number(e.target.value) as LoraTrainingConfig["batchSize"],
                      })
                    }
                    className="mt-1 w-full rounded-md border border-white/[0.12] bg-[#0C0E12] px-2.5 py-2 font-mono text-white"
                  >
                    <option value={1}>1</option>
                    <option value={2}>2</option>
                    <option value={4}>4</option>
                  </select>
                </div>
                <div>
                  <label htmlFor="lora-ckpt" className="block text-slate-400">
                    Save every
                  </label>
                  <input
                    id="lora-ckpt"
                    type="number"
                    min={1}
                    max={50}
                    value={config.checkpointEveryEpochs}
                    onChange={(e) =>
                      setConfig({
                        ...config,
                        checkpointEveryEpochs: Math.max(1, Number(e.target.value) || 1),
                      })
                    }
                    className="mt-1 w-full rounded-md border border-white/[0.12] bg-[#0C0E12] px-2.5 py-2 font-mono tabular-nums text-white"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="lora-opt" className="block text-slate-400">
                    Optimizer
                  </label>
                  <select
                    id="lora-opt"
                    value={config.optimizer}
                    onChange={(e) =>
                      setConfig({
                        ...config,
                        optimizer: e.target.value as LoraTrainingConfig["optimizer"],
                      })
                    }
                    className="mt-1 w-full rounded-md border border-white/[0.12] bg-[#0C0E12] px-2.5 py-2 font-mono text-white"
                  >
                    <option value="AdamW8bit">AdamW8bit</option>
                    <option value="AdamW">AdamW</option>
                    <option value="Prodigy">Prodigy</option>
                  </select>
                </div>
                <div>
                  <label htmlFor="lora-prec" className="block text-slate-400">
                    Precision
                  </label>
                  <select
                    id="lora-prec"
                    value={config.mixedPrecision}
                    onChange={(e) =>
                      setConfig({
                        ...config,
                        mixedPrecision: e.target.value as LoraTrainingConfig["mixedPrecision"],
                      })
                    }
                    className="mt-1 w-full rounded-md border border-white/[0.12] bg-[#0C0E12] px-2.5 py-2 font-mono text-white"
                  >
                    <option value="fp16">fp16</option>
                    <option value="bf16">bf16</option>
                    <option value="no">fp32 (CPU)</option>
                  </select>
                </div>
              </div>
            </div>
          </div>

          {/* Export Files */}
          <div className="rounded-xl border border-white/[0.08] bg-[#13161C] p-5">
            <h3 className="font-display text-base font-semibold text-white">
              Export Training Scaffold
            </h3>
            <p className="mt-1 text-xs leading-relaxed text-slate-400">
              Download these files to your local Windows workstation to begin configuring PyTorch +
              Diffusers LoRA training.
            </p>

            <div className="mt-4 grid grid-cols-1 gap-2 sm:grid-cols-2">
              <button
                type="button"
                onClick={() => {
                  triggerTextDownload(
                    "training_config.json",
                    buildTrainingConfigJson(config, dataset),
                    "application/json"
                  );
                  notifyDownload("training_config.json");
                }}
                className="inline-flex items-center justify-center gap-2 rounded-lg bg-[#2563EB] px-3 py-2 text-xs font-medium text-white transition-colors hover:bg-[#3B82F6] cursor-pointer"
              >
                <Download className="h-3.5 w-3.5" />
                training_config.json
              </button>
              <button
                type="button"
                onClick={() => {
                  triggerTextDownload("train_lora.py", buildTrainLoraPython(config), "text/x-python");
                  notifyDownload("train_lora.py");
                }}
                className="inline-flex items-center justify-center gap-2 rounded-lg border border-white/[0.14] px-3 py-2 text-xs font-medium text-slate-200 transition-colors hover:bg-white/[0.06] cursor-pointer"
              >
                <Download className="h-3.5 w-3.5" />
                train_lora.py
              </button>
              <button
                type="button"
                onClick={() => {
                  triggerTextDownload("requirements.txt", buildRequirementsTxt(), "text/plain");
                  notifyDownload("requirements.txt");
                }}
                className="inline-flex items-center justify-center gap-2 rounded-lg border border-white/[0.14] px-3 py-2 text-xs font-medium text-slate-200 transition-colors hover:bg-white/[0.06] cursor-pointer"
              >
                <Download className="h-3.5 w-3.5" />
                requirements.txt
              </button>
              <button
                type="button"
                onClick={() => {
                  triggerTextDownload("README.md", buildWindowsReadme(config), "text/markdown");
                  notifyDownload("README.md");
                }}
                className="inline-flex items-center justify-center gap-2 rounded-lg border border-white/[0.14] px-3 py-2 text-xs font-medium text-slate-200 transition-colors hover:bg-white/[0.06] cursor-pointer"
              >
                <Download className="h-3.5 w-3.5" />
                README.md (Windows)
              </button>
            </div>

            {downloadedNote && (
              <p className="mt-3 text-xs text-emerald-400">{downloadedNote}</p>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
