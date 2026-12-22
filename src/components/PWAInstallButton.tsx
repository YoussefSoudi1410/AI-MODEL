import { useState } from "react";
import { Download, Monitor } from "lucide-react";
import { usePWAInstall } from "../hooks/usePWAInstall.ts";

interface PWAInstallButtonProps {
  variant?: "nav" | "panel";
}

export function PWAInstallButton({ variant = "nav" }: PWAInstallButtonProps) {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showGuide, setShowGuide] = useState(false);

  if (isInstalled) {
    if (variant === "panel") {
      return (
        <span className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-950/30 px-3 py-2 text-xs font-medium text-emerald-300">
          <Monitor className="h-3.5 w-3.5" />
          Installed as Desktop App
        </span>
      );
    }
    return null;
  }

  if (isInstallable) {
    return (
      <button
        type="button"
        onClick={() => void install()}
        className={
          variant === "panel"
            ? "inline-flex items-center gap-2 rounded-lg bg-[#2563EB] px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-[#3B82F6] cursor-pointer whitespace-nowrap"
            : "inline-flex items-center gap-1.5 rounded-lg border border-white/[0.14] bg-white/[0.04] px-3 py-2 text-xs font-medium text-slate-200 transition-colors hover:border-[#3B82F6]/60 hover:bg-[#2563EB]/15 hover:text-white cursor-pointer whitespace-nowrap shrink-0"
        }
      >
        <Download className="h-3.5 w-3.5" />
        {variant === "panel" ? "Install on Windows" : "Install App"}
      </button>
    );
  }

  if (isIOS) {
    return (
      <>
        <button
          type="button"
          onClick={() => setShowGuide(true)}
          className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.14] px-3 py-2 text-xs font-medium text-slate-200 transition-colors hover:bg-white/[0.06] cursor-pointer whitespace-nowrap shrink-0"
        >
          <Download className="h-3.5 w-3.5" />
          Install App
        </button>

        {showGuide && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-sm">
            <div className="w-full max-w-sm rounded-xl border border-white/[0.1] bg-[#13161C] p-6 shadow-xl">
              <h3 className="font-display text-lg font-semibold text-white">
                Add to Home Screen
              </h3>
              <p className="mt-2 text-sm leading-relaxed text-slate-300">
                1. Tap the <strong className="text-white">Share</strong> icon in Safari.
                <br />
                2. Scroll down and select{" "}
                <strong className="text-white">Add to Home Screen</strong>.
              </p>
              <button
                type="button"
                onClick={() => setShowGuide(false)}
                className="mt-5 w-full rounded-lg bg-[#2563EB] py-2 text-sm font-medium text-white transition-colors hover:bg-[#3B82F6] cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        )}
      </>
    );
  }

  if (variant === "panel") {
    return (
      <>
        <button
          type="button"
          onClick={() => setShowGuide(true)}
          className="inline-flex items-center gap-2 rounded-lg border border-white/[0.14] bg-white/[0.04] px-4 py-2 text-xs font-medium text-slate-200 transition-colors hover:bg-white/[0.08] cursor-pointer whitespace-nowrap"
        >
          <Monitor className="h-3.5 w-3.5" />
          How to Install on Windows
        </button>

        {showGuide && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-sm">
            <div className="w-full max-w-md rounded-xl border border-white/[0.1] bg-[#13161C] p-6 shadow-xl">
              <h3 className="font-display text-lg font-semibold text-white">
                Install Generative Art Studio on Windows
              </h3>
              <ol className="mt-3 list-decimal space-y-2 pl-5 text-sm leading-relaxed text-slate-300">
                <li>
                  Open this app in <strong className="text-white">Microsoft Edge</strong> or{" "}
                  <strong className="text-white">Google Chrome</strong>.
                </li>
                <li>
                  Click the <strong className="text-white">Install app</strong> icon on the right
                  side of the address bar (or menu → Apps → Install Generative Art Studio).
                </li>
                <li>
                  It launches in its own standalone window from the Start Menu and works offline.
                </li>
              </ol>
              <p className="mt-4 border-t border-white/[0.08] pt-3 text-xs leading-relaxed text-slate-400">
                Need a standalone <code className="font-mono text-slate-200">.exe</code> installer?
                See <code className="font-mono text-slate-200">WINDOWS_BUILD.md</code> in the
                project root to compile via Electron.
              </p>
              <button
                type="button"
                onClick={() => setShowGuide(false)}
                className="mt-5 w-full rounded-lg bg-[#2563EB] py-2 text-sm font-medium text-white transition-colors hover:bg-[#3B82F6] cursor-pointer"
              >
                Got it
              </button>
            </div>
          </div>
        )}
      </>
    );
  }

  return null;
}
