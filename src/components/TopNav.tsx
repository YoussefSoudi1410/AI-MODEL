import type { StudioPage } from "../types/studio.ts";
import { PWAInstallButton } from "./PWAInstallButton.tsx";

interface TopNavProps {
  activePage: StudioPage;
  onNavigate: (page: StudioPage) => void;
  onNewProject: () => void;
}

const NAV_ITEMS: Array<{ id: StudioPage; label: string }> = [
  { id: "home", label: "Home" },
  { id: "workspace", label: "Workspace" },
  { id: "models", label: "Engine" },
  { id: "training", label: "Training" },
  { id: "settings", label: "Settings" },
];

export function TopNav({ activePage, onNavigate, onNewProject }: TopNavProps) {
  return (
    <header className="sticky top-0 z-40 h-16 border-b border-white/[0.08] bg-[#0C0E12]/90 backdrop-blur-md">
      <div className="mx-auto flex h-full max-w-[1440px] items-center justify-between gap-8 px-6">
        {/* Zone 1: Single-line brand wordmark */}
        <button
          type="button"
          onClick={() => onNavigate("home")}
          className="font-display text-lg font-semibold tracking-tight text-white transition-opacity hover:opacity-85 whitespace-nowrap shrink-0 cursor-pointer"
        >
          Generative Art Studio
        </button>

        {/* Zone 2: Clean typographic nav links */}
        <nav aria-label="Primary navigation" className="hidden md:flex items-center gap-7 text-sm">
          {NAV_ITEMS.map((item) => {
            const isActive = activePage === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onNavigate(item.id)}
                className={`relative py-1 font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  isActive ? "text-white" : "text-slate-400 hover:text-slate-200"
                }`}
              >
                {item.label}
                {isActive && (
                  <span
                    aria-hidden="true"
                    className="absolute inset-x-0 -bottom-[21px] h-[2px] bg-[#2563EB]"
                  />
                )}
              </button>
            );
          })}
        </nav>

        {/* Zone 3: Optional install button + single primary action */}
        <div className="flex items-center gap-2.5 shrink-0">
          <PWAInstallButton variant="nav" />
          <button
            type="button"
            onClick={onNewProject}
            className="rounded-lg bg-[#2563EB] px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-[#3B82F6] whitespace-nowrap shrink-0 cursor-pointer"
          >
            New Project
          </button>
        </div>
      </div>

      {/* Compact mobile navigation row */}
      <nav
        aria-label="Mobile navigation"
        className="flex md:hidden items-center justify-between gap-2 overflow-x-auto border-b border-white/[0.08] bg-[#0C0E12] px-4 py-2 text-xs"
      >
        {NAV_ITEMS.map((item) => {
          const isActive = activePage === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onNavigate(item.id)}
              className={`px-2 py-1 font-medium whitespace-nowrap shrink-0 cursor-pointer ${
                isActive ? "text-white border-b-2 border-[#2563EB]" : "text-slate-400"
              }`}
            >
              {item.label}
            </button>
          );
        })}
      </nav>
    </header>
  );
}
