import { useEffect } from "react";
import { X } from "lucide-react";

interface LightboxModalProps {
  src: string;
  title: string;
  subtitle?: string;
  onClose: () => void;
}

export function LightboxModal({ src, title, subtitle, onClose }: LightboxModalProps) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={onClose}
      className="fixed inset-0 z-50 flex flex-col bg-black/92 p-6 backdrop-blur-sm"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="mx-auto flex w-full max-w-[1400px] items-center justify-between pb-4"
      >
        <div className="min-w-0">
          <h3 className="truncate text-base font-semibold text-white">{title}</h3>
          {subtitle && <p className="text-xs text-slate-400">{subtitle}</p>}
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close fullscreen viewer"
          className="flex h-10 w-10 items-center justify-center rounded-lg border border-white/15 bg-white/5 text-white transition-colors hover:bg-white/15 cursor-pointer"
        >
          <X className="h-5 w-5" />
        </button>
      </div>
      <div
        onClick={(e) => e.stopPropagation()}
        className="mx-auto flex min-h-0 w-full max-w-[1400px] flex-1 items-center justify-center"
      >
        <img
          src={src}
          alt={title}
          referrerPolicy="no-referrer"
          className="max-h-full max-w-full rounded object-contain"
        />
      </div>
    </div>
  );
}
