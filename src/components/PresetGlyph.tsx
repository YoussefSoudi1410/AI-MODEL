import type { PresetId } from "../types/studio.ts";

interface PresetGlyphProps {
  presetId: PresetId;
  active?: boolean;
}

/**
 * Compact algorithmic vector motif identifying each generative art preset.
 */
export function PresetGlyph({ presetId, active = false }: PresetGlyphProps) {
  const stroke = active ? "#60A5FA" : "#94A3B8";
  const accent = active ? "#FFFFFF" : "#CBD5E1";

  switch (presetId) {
    case "organic-flow":
      return (
        <svg viewBox="0 0 36 28" className="h-7 w-9 shrink-0" fill="none" aria-hidden="true">
          <path d="M2 7C10 2 18 12 34 6" stroke={stroke} strokeWidth="1.2" />
          <path d="M2 12C12 6 20 17 34 11" stroke={accent} strokeWidth="1.2" />
          <path d="M2 17C14 11 22 22 34 16" stroke={stroke} strokeWidth="1.2" />
          <path d="M2 22C12 17 22 26 34 21" stroke={stroke} strokeWidth="1" opacity="0.7" />
        </svg>
      );
    case "mathematical-curves":
      return (
        <svg viewBox="0 0 36 28" className="h-7 w-9 shrink-0" fill="none" aria-hidden="true">
          <ellipse cx="18" cy="14" rx="14" ry="7" transform="rotate(-18 18 14)" stroke={stroke} strokeWidth="1.1" />
          <ellipse cx="18" cy="14" rx="14" ry="7" transform="rotate(18 18 14)" stroke={accent} strokeWidth="1.1" />
          <ellipse cx="18" cy="14" rx="6" ry="11" stroke={stroke} strokeWidth="1" opacity="0.75" />
        </svg>
      );
    case "generative-line-art":
      return (
        <svg viewBox="0 0 36 28" className="h-7 w-9 shrink-0" fill="none" aria-hidden="true">
          <path d="M4 5H32" stroke={stroke} strokeWidth="1" />
          <path d="M4 9H13C16 9 16 6 18 6C20 6 20 9 23 9H32" stroke={accent} strokeWidth="1.1" />
          <path d="M4 13H11C15 13 15 10 18 10C21 10 21 13 25 13H32" stroke={accent} strokeWidth="1.1" />
          <path d="M4 17H13C16 17 16 14 18 14C20 14 20 17 23 17H32" stroke={stroke} strokeWidth="1.1" />
          <path d="M4 21H32" stroke={stroke} strokeWidth="1" opacity="0.75" />
        </svg>
      );
    case "particle-structures":
      return (
        <svg viewBox="0 0 36 28" className="h-7 w-9 shrink-0" fill="none" aria-hidden="true">
          {[
            [6, 14, 0.9], [10, 9, 1.1], [10, 19, 1.0], [14, 6, 1.1],
            [14, 12, 1.6], [14, 17, 1.5], [18, 9, 1.7], [18, 14, 2.0],
            [18, 19, 1.6], [22, 12, 1.5], [22, 17, 1.4], [25, 8, 1.0],
            [26, 20, 0.9], [30, 13, 0.8], [21, 5, 0.8], [16, 23, 0.8],
          ].map(([cx, cy, r], i) => (
            <circle key={i} cx={cx} cy={cy} r={r} fill={i % 3 === 0 ? accent : stroke} />
          ))}
        </svg>
      );
    case "geometric-art":
      return (
        <svg viewBox="0 0 36 28" className="h-7 w-9 shrink-0" fill="none" aria-hidden="true">
          <polygon points="18,3 31,11 26,24 10,24 5,11" stroke={accent} strokeWidth="1.1" />
          <path d="M18 3L18 24M5 11L26 24M31 11L10 24M5 11L31 11" stroke={stroke} strokeWidth="0.9" opacity="0.85" />
        </svg>
      );
    case "botanical-generative":
      return (
        <svg viewBox="0 0 36 28" className="h-7 w-9 shrink-0" fill="none" aria-hidden="true">
          <path d="M18 25V6" stroke={accent} strokeWidth="1.1" />
          <path d="M18 19C12 19 9 14 9 11C13 11 16 14 18 19Z" stroke={stroke} strokeWidth="1.1" />
          <path d="M18 16C24 16 27 11 27 8C23 8 20 11 18 16Z" stroke={stroke} strokeWidth="1.1" />
          <circle cx="18" cy="6" r="2.2" stroke={accent} strokeWidth="1.1" />
        </svg>
      );
    case "abstract-procedural":
      return (
        <svg viewBox="0 0 36 28" className="h-7 w-9 shrink-0" fill="none" aria-hidden="true">
          <path d="M3 18C9 4 15 24 21 10C26 -1 30 22 34 8" stroke={accent} strokeWidth="1.2" />
          <path d="M3 22C9 9 16 27 22 14C27 3 30 24 34 14" stroke={stroke} strokeWidth="1" />
          <path d="M3 12C9 1 15 19 21 6C26 0 30 16 34 4" stroke={stroke} strokeWidth="0.9" opacity="0.65" />
        </svg>
      );
    case "ascii-binary":
      return (
        <svg viewBox="0 0 36 28" className="h-7 w-9 shrink-0" fill="none" aria-hidden="true">
          <text
            x="4"
            y="11"
            fill={accent}
            fontSize="8.5"
            fontFamily="JetBrains Mono, monospace"
            fontWeight="600"
          >
            0101
          </text>
          <text
            x="4"
            y="21"
            fill={stroke}
            fontSize="8.5"
            fontFamily="JetBrains Mono, monospace"
            fontWeight="500"
          >
            @#*+
          </text>
        </svg>
      );
    case "pixel-art":
      return (
        <svg viewBox="0 0 36 28" className="h-7 w-9 shrink-0" fill="none" aria-hidden="true">
          <rect x="6" y="4" width="6" height="6" fill={stroke} opacity="0.45" />
          <rect x="12" y="4" width="6" height="6" fill={stroke} opacity="0.85" />
          <rect x="18" y="4" width="6" height="6" fill={accent} />
          <rect x="24" y="4" width="6" height="6" fill={stroke} opacity="0.5" />
          <rect x="6" y="10" width="6" height="6" fill={stroke} opacity="0.75" />
          <rect x="12" y="10" width="6" height="6" fill={accent} />
          <rect x="18" y="10" width="6" height="6" fill={accent} />
          <rect x="24" y="10" width="6" height="6" fill={stroke} opacity="0.8" />
          <rect x="6" y="16" width="6" height="6" fill={stroke} opacity="0.35" />
          <rect x="12" y="16" width="6" height="6" fill={stroke} opacity="0.9" />
          <rect x="18" y="16" width="6" height="6" fill={stroke} opacity="0.65" />
          <rect x="24" y="16" width="6" height="6" fill={accent} opacity="0.7" />
        </svg>
      );
  }
}
