import { useState } from "react";
import { Monitor, Trash2 } from "lucide-react";
import type { EngineModeId, OutputResolution, StudioSettings } from "../types/studio.ts";
import { ENGINE_MODES } from "../lib/presets.ts";
import { ConfirmModal } from "../components/ConfirmModal.tsx";
import { PWAInstallButton } from "../components/PWAInstallButton.tsx";

interface SettingsPageProps {
  settings: StudioSettings;
  projectCount: number;
  onUpdateSettings: (next: StudioSettings) => void;
  onClearAllProjects: () => Promise<void>;
}

export function SettingsPage({
  settings,
  projectCount,
  onUpdateSettings,
  onClearAllProjects,
}: SettingsPageProps) {
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const flash = (msg: string) => {
    setNotice(msg);
    window.setTimeout(() => setNotice(null), 2400);
  };

  return (
    <div className="mx-auto max-w-[820px] px-6 pb-20 pt-10">
      <div className="border-b border-white/[0.08] pb-6">
        <h1 className="font-display text-3xl font-semibold tracking-tight text-white">Settings</h1>
        <p className="mt-2 text-sm text-slate-400">
          Configure local processing and export defaults saved inside your browser.
        </p>
      </div>

      <div className="mt-8 space-y-6">
        {/* Processing defaults */}
        <section className="rounded-xl border border-white/[0.08] bg-[#13161C] p-6">
          <h2 className="font-display text-lg font-semibold text-white">Processing Defaults</h2>

          <div className="mt-5 space-y-5 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div>
                <p className="font-medium text-slate-200">Default engine profile</p>
                <p className="text-xs text-slate-400">
                  Controls Structure Tensor smoothing passes and stroke sampling density.
                </p>
              </div>
              <select
                value={settings.defaultEngineMode}
                onChange={(e) => {
                  onUpdateSettings({
                    ...settings,
                    defaultEngineMode: e.target.value as EngineModeId,
                  });
                  flash("Saved default engine profile");
                }}
                className="rounded-md border border-white/[0.12] bg-[#0C0E12] px-3 py-2 text-xs text-white"
              >
                {ENGINE_MODES.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name} ({m.tierLabel})
                  </option>
                ))}
              </select>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-4 border-t border-white/[0.06] pt-5">
              <div>
                <p className="font-medium text-slate-200">Default output resolution</p>
                <p className="text-xs text-slate-400">
                  Higher resolution increases crispness and local rendering time.
                </p>
              </div>
              <select
                value={settings.defaultResolution}
                onChange={(e) => {
                  onUpdateSettings({
                    ...settings,
                    defaultResolution: e.target.value as OutputResolution,
                  });
                  flash("Saved default resolution");
                }}
                className="rounded-md border border-white/[0.12] bg-[#0C0E12] px-3 py-2 font-mono text-xs text-white"
              >
                <option value="1K">1K (1200px)</option>
                <option value="2K">2K (1920px)</option>
                <option value="4K">4K (2800px)</option>
              </select>
            </div>

            <label className="flex cursor-pointer items-center justify-between gap-4 border-t border-white/[0.06] pt-5">
              <div>
                <p className="font-medium text-slate-200">Contour ink overlay by default</p>
                <p className="text-xs text-slate-400">
                  Blends non-maximum-suppressed Sobel edge lines over generated curves.
                </p>
              </div>
              <input
                type="checkbox"
                checked={settings.autoAttachEdgeMap}
                onChange={(e) => {
                  onUpdateSettings({ ...settings, autoAttachEdgeMap: e.target.checked });
                  flash("Updated preference");
                }}
                className="h-4 w-4 accent-[#2563EB]"
              />
            </label>

            <label className="flex cursor-pointer items-center justify-between gap-4 border-t border-white/[0.06] pt-5">
              <div>
                <p className="font-medium text-slate-200">Auto-save generated artworks</p>
                <p className="text-xs text-slate-400">
                  Stores completed renders in your browser&apos;s Recent Projects database.
                </p>
              </div>
              <input
                type="checkbox"
                checked={settings.autoSaveProjects}
                onChange={(e) => {
                  onUpdateSettings({ ...settings, autoSaveProjects: e.target.checked });
                  flash("Updated preference");
                }}
                className="h-4 w-4 accent-[#2563EB]"
              />
            </label>
          </div>
        </section>

        {/* Export defaults */}
        <section className="rounded-xl border border-white/[0.08] bg-[#13161C] p-6">
          <h2 className="font-display text-lg font-semibold text-white">Export Preferences</h2>

          <div className="mt-5 space-y-5 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div>
                <p className="font-medium text-slate-200">JPEG compression quality</p>
                <p className="text-xs text-slate-400">
                  Applies whenever exporting JPEG files from the Workspace.
                </p>
              </div>
              <div className="flex w-44 items-center gap-3">
                <input
                  type="range"
                  min={0.6}
                  max={1}
                  step={0.02}
                  value={settings.jpegQuality}
                  onChange={(e) =>
                    onUpdateSettings({ ...settings, jpegQuality: Number(e.target.value) })
                  }
                  className="studio-slider"
                />
                <span className="w-10 text-right font-mono text-xs tabular-nums text-slate-200">
                  {Math.round(settings.jpegQuality * 100)}%
                </span>
              </div>
            </div>
          </div>
        </section>

        {/* Windows Desktop App */}
        <section className="rounded-xl border border-white/[0.08] bg-[#13161C] p-6">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="flex items-start gap-3">
              <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-white/[0.08] bg-[#0C0E12] text-[#60A5FA]">
                <Monitor className="h-4 w-4" />
              </div>
              <div>
                <h2 className="font-display text-lg font-semibold text-white">
                  Windows Desktop App
                </h2>
                <p className="mt-1 max-w-md text-xs leading-relaxed text-slate-400">
                  Install as a standalone Windows desktop app (offline ready, Start Menu icon) or
                  package a native <code className="font-mono text-slate-200">.exe</code> installer
                  with the included Electron setup.
                </p>
              </div>
            </div>
            <PWAInstallButton variant="panel" />
          </div>

          <div className="mt-5 rounded-lg border border-white/[0.06] bg-[#0C0E12] p-4 font-mono text-[11px] leading-relaxed text-slate-300">
            <p className="mb-1.5 font-sans text-xs font-medium text-slate-400">
              Build native Windows installer (.exe + Portable):
            </p>
            <p>npm install</p>
            <p>npm install -D electron electron-builder</p>
            <p className="text-[#60A5FA]">npm run desktop:build:win</p>
          </div>
        </section>

        {/* Local Storage management */}
        <section className="rounded-xl border border-white/[0.08] bg-[#13161C] p-6">
          <h2 className="font-display text-lg font-semibold text-white">Local Project Storage</h2>
          <div className="mt-4 flex flex-wrap items-center justify-between gap-4">
            <p className="text-sm text-slate-400">
              <span className="font-mono tabular-nums text-slate-200">{projectCount}</span> saved{" "}
              {projectCount === 1 ? "project" : "projects"} stored in IndexedDB on this device.
            </p>
            <button
              type="button"
              disabled={projectCount === 0}
              onClick={() => setConfirmOpen(true)}
              className="inline-flex items-center gap-2 rounded-lg border border-red-500/35 px-3.5 py-2 text-xs font-medium text-red-300 transition-colors hover:bg-red-950/40 cursor-pointer disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Trash2 className="h-3.5 w-3.5" />
              Clear Project History
            </button>
          </div>
        </section>

        {notice && <p className="text-xs text-emerald-400">{notice}</p>}
      </div>

      {confirmOpen && (
        <ConfirmModal
          title="Clear all saved projects?"
          description="This permanently deletes every generated artwork saved in your browser's local project history. Export any images you want to keep first."
          confirmLabel="Delete All Projects"
          destructive
          onCancel={() => setConfirmOpen(false)}
          onConfirm={() => {
            setConfirmOpen(false);
            void onClearAllProjects().then(() => flash("Cleared local project history"));
          }}
        />
      )}
    </div>
  );
}
