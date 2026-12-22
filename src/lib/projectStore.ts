import type { EngineModeId, StudioProject, StudioSettings } from "../types/studio.ts";

const DB_NAME = "generative_art_studio_db";
const DB_VERSION = 1;
const STORE_PROJECTS = "projects";
const SETTINGS_KEY = "generative_art_studio_local_settings_v1";

export const DEFAULT_SETTINGS: StudioSettings = {
  defaultEngineMode: "precision-local",
  defaultExportFormat: "png",
  jpegQuality: 0.94,
  defaultResolution: "1K",
  autoAttachEdgeMap: true,
  autoSaveProjects: true,
};

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_PROJECTS)) {
        const store = db.createObjectStore(STORE_PROJECTS, { keyPath: "id" });
        store.createIndex("createdAt", "createdAt", { unique: false });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Could not open local project database."));
  });
}

export async function listProjects(): Promise<StudioProject[]> {
  try {
    const db = await openDb();
    return await new Promise<StudioProject[]>((resolve, reject) => {
      const tx = db.transaction(STORE_PROJECTS, "readonly");
      const store = tx.objectStore(STORE_PROJECTS);
      const req = store.getAll();
      req.onsuccess = () => {
        const items = (req.result as StudioProject[]) ?? [];
        items.sort((a, b) => b.createdAt - a.createdAt);
        resolve(items);
      };
      req.onerror = () => reject(req.error ?? new Error("Failed reading projects."));
    });
  } catch {
    return [];
  }
}

export async function saveProject(project: StudioProject): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_PROJECTS, "readwrite");
    const store = tx.objectStore(STORE_PROJECTS);
    const req = store.put(project);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error ?? new Error("Failed saving project."));
  });
}

export async function deleteProject(id: string): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_PROJECTS, "readwrite");
    const store = tx.objectStore(STORE_PROJECTS);
    const req = store.delete(id);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error ?? new Error("Failed deleting project."));
  });
}

export async function clearAllProjects(): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_PROJECTS, "readwrite");
    const store = tx.objectStore(STORE_PROJECTS);
    const req = store.clear();
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error ?? new Error("Failed clearing projects."));
  });
}

function isEngineMode(val: unknown): val is EngineModeId {
  return val === "standard-local" || val === "precision-local" || val === "archival-local";
}

export function loadSettings(): StudioSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return DEFAULT_SETTINGS;
    const parsed = JSON.parse(raw) as Partial<StudioSettings>;
    return {
      defaultEngineMode: isEngineMode(parsed.defaultEngineMode)
        ? parsed.defaultEngineMode
        : "precision-local",
      defaultExportFormat: parsed.defaultExportFormat === "jpeg" ? "jpeg" : "png",
      jpegQuality:
        typeof parsed.jpegQuality === "number"
          ? Math.max(0.5, Math.min(1, parsed.jpegQuality))
          : 0.94,
      defaultResolution:
        parsed.defaultResolution === "2K" || parsed.defaultResolution === "4K"
          ? parsed.defaultResolution
          : "1K",
      autoAttachEdgeMap: parsed.autoAttachEdgeMap !== false,
      autoSaveProjects: parsed.autoSaveProjects !== false,
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function saveSettings(settings: StudioSettings): void {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
}
