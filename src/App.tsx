import { useCallback, useEffect, useState } from "react";
import type {
  EngineModeId,
  GenerationParams,
  PresetId,
  SourceImageMeta,
  StudioPage,
  StudioProject,
  StudioSettings,
} from "./types/studio.ts";
import { createDefaultParams, getPresetById } from "./lib/presets.ts";
import {
  clearAllProjects,
  deleteProject,
  listProjects,
  loadSettings,
  saveProject,
  saveSettings,
} from "./lib/projectStore.ts";
import { TopNav } from "./components/TopNav.tsx";
import { HomePage } from "./pages/HomePage.tsx";
import { WorkspacePage } from "./pages/WorkspacePage.tsx";
import { ModelsPage } from "./pages/ModelsPage.tsx";
import { TrainingPage } from "./pages/TrainingPage.tsx";
import { SettingsPage } from "./pages/SettingsPage.tsx";
import { OfflineIndicator } from "./components/OfflineIndicator.tsx";

export default function App() {
  const [activePage, setActivePage] = useState<StudioPage>("home");
  const [settings, setSettings] = useState<StudioSettings>(() => loadSettings());
  const [recentProjects, setRecentProjects] = useState<StudioProject[]>([]);

  const [params, setParams] = useState<GenerationParams>(() => {
    const initialSettings = loadSettings();
    return {
      ...createDefaultParams(),
      engineMode: initialSettings.defaultEngineMode,
      outputResolution: initialSettings.defaultResolution,
      useEdgeConditioning: initialSettings.autoAttachEdgeMap,
    };
  });
  const [sourceDataUrl, setSourceDataUrl] = useState<string | null>(null);
  const [sourceMeta, setSourceMeta] = useState<SourceImageMeta | null>(null);
  const [generatedDataUrl, setGeneratedDataUrl] = useState<string | null>(null);
  const [edgeMapDataUrl, setEdgeMapDataUrl] = useState<string | null>(null);
  const [lastElapsedMs, setLastElapsedMs] = useState<number | null>(null);
  const [lastPrimitivesCount, setLastPrimitivesCount] = useState<number | null>(null);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);

  const refreshProjects = useCallback(async () => {
    const items = await listProjects();
    setRecentProjects(items);
  }, []);

  useEffect(() => {
    void refreshProjects();
  }, [refreshProjects]);

  const handleUpdateSettings = (next: StudioSettings) => {
    setSettings(next);
    saveSettings(next);
  };

  const handleSelectDefaultEngine = (mode: EngineModeId) => {
    const nextSettings: StudioSettings = {
      ...settings,
      defaultEngineMode: mode,
    };
    handleUpdateSettings(nextSettings);
    setParams((prev) => ({
      ...prev,
      engineMode: mode,
    }));
  };

  const resetWorkspace = (presetId?: PresetId) => {
    const base = createDefaultParams();
    const chosen = presetId ? getPresetById(presetId) : getPresetById(base.presetId);
    setParams({
      ...base,
      presetId: chosen.id,
      strength: chosen.defaults.strength,
      detailLevel: chosen.defaults.detailLevel,
      lineDensity: chosen.defaults.lineDensity,
      structuralPreservation: chosen.defaults.structuralPreservation,
      colorMode: chosen.defaults.colorMode,
      engineMode: settings.defaultEngineMode,
      outputResolution: settings.defaultResolution,
      useEdgeConditioning: settings.autoAttachEdgeMap,
    });
    setSourceDataUrl(null);
    setSourceMeta(null);
    setGeneratedDataUrl(null);
    setEdgeMapDataUrl(null);
    setLastElapsedMs(null);
    setLastPrimitivesCount(null);
    setActiveProjectId(null);
  };

  const handleStartWorkspace = (presetId?: PresetId) => {
    if (presetId) {
      const preset = getPresetById(presetId);
      setParams((prev) => ({
        ...prev,
        presetId: preset.id,
        strength: preset.defaults.strength,
        detailLevel: preset.defaults.detailLevel,
        lineDensity: preset.defaults.lineDensity,
        structuralPreservation: preset.defaults.structuralPreservation,
        colorMode: preset.defaults.colorMode,
      }));
    }
    setActivePage("workspace");
  };

  const handleNewProject = () => {
    resetWorkspace();
    setActivePage("workspace");
  };

  const persistProject = useCallback(
    async (payload: {
      src: string;
      meta: SourceImageMeta;
      gen: string;
      edge: string | null;
      elapsedMs: number;
      currentParams: GenerationParams;
      idOverride?: string | null;
    }) => {
      const preset = getPresetById(payload.currentParams.presetId);
      const id = payload.idOverride ?? `proj_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const baseTitle = payload.meta.name.replace(/\.[^.]+$/, "").slice(0, 32) || "Artwork";
      const entry: StudioProject = {
        id,
        title: `${baseTitle} — ${preset.shortLabel}`,
        createdAt: Date.now(),
        presetId: payload.currentParams.presetId,
        engineMode: payload.currentParams.engineMode,
        sourceDataUrl: payload.src,
        generatedDataUrl: payload.gen,
        edgeMapDataUrl:
          payload.edge && !payload.edge.startsWith("blob:") ? payload.edge : undefined,
        params: payload.currentParams,
        sourceMeta: payload.meta,
        elapsedMs: payload.elapsedMs,
      };
      await saveProject(entry);
      setActiveProjectId(id);
      await refreshProjects();
    },
    [refreshProjects]
  );

  const handleOpenProject = (project: StudioProject) => {
    setSourceDataUrl(project.sourceDataUrl);
    setSourceMeta(project.sourceMeta);
    setGeneratedDataUrl(project.generatedDataUrl);
    setEdgeMapDataUrl(
      project.edgeMapDataUrl && !project.edgeMapDataUrl.startsWith("blob:")
        ? project.edgeMapDataUrl
        : null
    );
    setParams({
      ...createDefaultParams(),
      ...project.params,
      engineMode: project.params.engineMode ?? settings.defaultEngineMode,
    });
    setLastElapsedMs(project.elapsedMs);
    setLastPrimitivesCount(null);
    setActiveProjectId(project.id);
    setActivePage("workspace");
  };

  const handleDeleteProject = async (id: string) => {
    await deleteProject(id);
    if (activeProjectId === id) setActiveProjectId(null);
    await refreshProjects();
  };

  const handleClearAllProjects = async () => {
    await clearAllProjects();
    setActiveProjectId(null);
    await refreshProjects();
  };

  const handleEdgeMapUpdated = useCallback((url: string | null) => {
    setEdgeMapDataUrl(url);
  }, []);

  return (
    <div className="min-h-screen bg-[#0C0E12] text-[#F1F5F9]">
      <TopNav
        activePage={activePage}
        onNavigate={setActivePage}
        onNewProject={handleNewProject}
      />

      {activePage === "home" && (
        <HomePage
          recentProjects={recentProjects}
          onStartWorkspace={handleStartWorkspace}
          onOpenProject={handleOpenProject}
          onDeleteProject={(id) => void handleDeleteProject(id)}
          onNavigate={setActivePage}
        />
      )}

      {activePage === "workspace" && (
        <WorkspacePage
          params={params}
          onParamsChange={setParams}
          sourceDataUrl={sourceDataUrl}
          sourceMeta={sourceMeta}
          generatedDataUrl={generatedDataUrl}
          edgeMapDataUrl={edgeMapDataUrl}
          lastElapsedMs={lastElapsedMs}
          lastPrimitivesCount={lastPrimitivesCount}
          settings={settings}
          onSourceLoaded={(dataUrl, meta) => {
            setSourceDataUrl(dataUrl);
            setSourceMeta(meta);
            setGeneratedDataUrl(null);
            setLastElapsedMs(null);
            setLastPrimitivesCount(null);
            setActiveProjectId(null);
          }}
          onEdgeMapUpdated={handleEdgeMapUpdated}
          onGenerated={({
            generatedDataUrl: nextGen,
            elapsedMs,
            edgeMapDataUrl: nextEdge,
            primitivesCount,
          }) => {
            setGeneratedDataUrl(nextGen);
            setLastElapsedMs(elapsedMs);
            setLastPrimitivesCount(primitivesCount);
            if (nextEdge) setEdgeMapDataUrl(nextEdge);
            if (settings.autoSaveProjects && sourceDataUrl && sourceMeta) {
              void persistProject({
                src: sourceDataUrl,
                meta: sourceMeta,
                gen: nextGen,
                edge: nextEdge,
                elapsedMs,
                currentParams: params,
                idOverride: null,
              });
            }
          }}
          onSaveProjectManually={async () => {
            if (!sourceDataUrl || !sourceMeta || !generatedDataUrl) return;
            await persistProject({
              src: sourceDataUrl,
              meta: sourceMeta,
              gen: generatedDataUrl,
              edge: edgeMapDataUrl,
              elapsedMs: lastElapsedMs ?? 0,
              currentParams: params,
              idOverride: activeProjectId,
            });
          }}
          onResetWorkspace={() => resetWorkspace(params.presetId)}
        />
      )}

      {activePage === "models" && (
        <ModelsPage
          selectedDefaultEngine={settings.defaultEngineMode}
          onSelectDefaultEngine={handleSelectDefaultEngine}
        />
      )}

      {activePage === "training" && <TrainingPage />}

      {activePage === "settings" && (
        <SettingsPage
          settings={settings}
          projectCount={recentProjects.length}
          onUpdateSettings={handleUpdateSettings}
          onClearAllProjects={handleClearAllProjects}
        />
      )}
      <OfflineIndicator />
    </div>
  );
}
