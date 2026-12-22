/**
 * 100% Local Image-Processing, Lightweight-AI-Guided & Vector-SVG Generative Art Engine.
 * Runs identically inside a Web Worker (OffscreenCanvas) OR main-thread Canvas 2D fallback.
 *
 * Concepts implemented:
 *  - CIE-601 luminance + percentile contrast normalization
 *  - Optional Bilateral Filter (skin noise suppression preserving edges)
 *  - Optional CLAHE adaptive histogram equalization (eye/nose/mouth clarity)
 *  - Separable Gaussian blur + Sobel gradients + Structure Tensor ETF eigenvectors
 *  - Optional MediaPipe Person Segmentation mask & Face Landmark density boost heatmap
 *  - Seeded Mulberry32 PRNG + multi-octave Curl Noise
 *  - RK2 streamline advection, Bowyer-Watson Delaunay triangulation, stippling, phyllotaxis
 *  - ASCII / Binary Matrix renderer (`0`/`1` or custom glyph ramp)
 *  - Clean printable Illustrator-ready SVG Vector exporter
 */

import type { AspectRatioOption, GenerationParams, MaskBuffer } from "../types/studio.ts";
import { DEFAULT_ASCII_RAMP, PIXEL_PALETTES, getColorModeById, getEngineModeById } from "./presets.ts";
import { applyBilateralFilterGray, applyClaheGray } from "./edgeDetection.ts";

export interface GenerativeProgress {
  stageIndex: number;
  stageLabel: string;
  progress: number; // 0 to 1
}

export interface GenerativeRenderOptions {
  isPreview?: boolean;
  requestSvg?: boolean;
  personMask?: MaskBuffer | null;
  faceBoostMask?: MaskBuffer | null;
  shouldAbort?: () => boolean;
}

export interface GenerativeOutput {
  blob: Blob;
  width: number;
  height: number;
  elapsedMs: number;
  primitivesCount: number;
  svgContent?: string;
}

interface ImageField {
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
  luma: Float32Array<ArrayBufferLike>;
  smooth: Float32Array<ArrayBufferLike>;
  gradMag: Float32Array<ArrayBufferLike>;
  gx: Float32Array<ArrayBufferLike>;
  gy: Float32Array<ArrayBufferLike>;
  tx: Float32Array<ArrayBufferLike>;
  ty: Float32Array<ArrayBufferLike>;
  edges: Float32Array<ArrayBufferLike>;
}

const ASPECT_RATIO_VALUES: Record<Exclude<AspectRatioOption, "auto">, number> = {
  "1:1": 1,
  "4:3": 4 / 3,
  "3:4": 3 / 4,
  "3:2": 3 / 2,
  "2:3": 2 / 3,
  "16:9": 16 / 9,
  "9:16": 9 / 16,
};

function createRng(seed: number): () => number {
  let state = (seed >>> 0) || 1;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace("#", "");
  const n = parseInt(clean, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function rgbToHex(r: number, g: number, b: number): string {
  const toH = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0");
  return `#${toH(r)}${toH(g)}${toH(b)}`;
}

function rgbaStr(r: number, g: number, b: number, a: number): string {
  return `rgba(${r | 0},${g | 0},${b | 0},${a.toFixed(3)})`;
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function fmt(n: number): string {
  return n.toFixed(1);
}

function yieldTask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function createCanvas(width: number, height: number): {
  canvas: OffscreenCanvas | HTMLCanvasElement;
  ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;
} {
  if (typeof OffscreenCanvas !== "undefined") {
    const c = new OffscreenCanvas(width, height);
    const ctx = c.getContext("2d", { willReadFrequently: true });
    if (ctx) return { canvas: c, ctx };
  }
  if (typeof document !== "undefined") {
    const c = document.createElement("canvas");
    c.width = width;
    c.height = height;
    const ctx = c.getContext("2d", { willReadFrequently: true });
    if (ctx) return { canvas: c, ctx };
  }
  throw new Error("No 2D canvas context available in this environment.");
}

async function canvasToBlob(
  canvas: OffscreenCanvas | HTMLCanvasElement,
  mimeType = "image/png"
): Promise<Blob> {
  if ("convertToBlob" in canvas && typeof canvas.convertToBlob === "function") {
    return canvas.convertToBlob({ type: mimeType });
  }
  return new Promise<Blob>((resolve, reject) => {
    (canvas as HTMLCanvasElement).toBlob((b) => {
      if (b) resolve(b);
      else reject(new Error("Failed encoding output canvas blob."));
    }, mimeType);
  });
}

function resolveAspectRatio(
  srcW: number,
  srcH: number,
  preferred: AspectRatioOption
): Exclude<AspectRatioOption, "auto"> {
  if (preferred !== "auto") return preferred;
  const ratio = srcW / Math.max(1, srcH);
  let best: Exclude<AspectRatioOption, "auto"> = "1:1";
  let minDiff = Infinity;
  for (const [label, val] of Object.entries(ASPECT_RATIO_VALUES) as Array<
    [Exclude<AspectRatioOption, "auto">, number]
  >) {
    const diff = Math.abs(ratio - val);
    if (diff < minDiff) {
      minDiff = diff;
      best = label;
    }
  }
  return best;
}

function computeTargetDimensions(
  srcW: number,
  srcH: number,
  resolution: GenerationParams["outputResolution"],
  aspectOption: AspectRatioOption,
  isPreview: boolean
): { width: number; height: number } {
  // Fast RAM-friendly preview ceiling (1024px) for Intel i7-7500U / 8GB RAM
  const fullEdge = resolution === "4K" ? 2800 : resolution === "2K" ? 1920 : 1200;
  const maxEdge = isPreview ? Math.min(1024, fullEdge) : fullEdge;

  if (aspectOption === "auto") {
    const scale = maxEdge / Math.max(srcW, srcH);
    return {
      width: Math.max(256, Math.round(srcW * scale)),
      height: Math.max(256, Math.round(srcH * scale)),
    };
  }
  const chosen = resolveAspectRatio(srcW, srcH, aspectOption);
  const ratio = ASPECT_RATIO_VALUES[chosen];
  if (ratio >= 1) {
    return { width: maxEdge, height: Math.max(256, Math.round(maxEdge / ratio)) };
  }
  return { width: Math.max(256, Math.round(maxEdge * ratio)), height: maxEdge };
}

function gaussianBlur(
  src: Float32Array<ArrayBufferLike>,
  width: number,
  height: number,
  radius: number
): Float32Array<ArrayBufferLike> {
  if (radius <= 0) return src.slice();
  const sigma = Math.max(0.6, radius * 0.55);
  const kernelSize = radius * 2 + 1;
  const kernel = new Float32Array(kernelSize);
  let kSum = 0;
  for (let i = -radius; i <= radius; i++) {
    const val = Math.exp(-(i * i) / (2 * sigma * sigma));
    kernel[i + radius] = val;
    kSum += val;
  }
  for (let i = 0; i < kernelSize; i++) kernel[i] /= kSum;

  const temp = new Float32Array(width * height);
  const out = new Float32Array(width * height);

  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      let acc = 0;
      for (let k = -radius; k <= radius; k++) {
        const sx = x + k < 0 ? 0 : x + k >= width ? width - 1 : x + k;
        acc += src[row + sx] * kernel[k + radius];
      }
      temp[row + x] = acc;
    }
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let acc = 0;
      for (let k = -radius; k <= radius; k++) {
        const sy = y + k < 0 ? 0 : y + k >= height ? height - 1 : y + k;
        acc += temp[sy * width + x] * kernel[k + radius];
      }
      out[y * width + x] = acc;
    }
  }
  return out;
}

function normalizeContrast(luma: Float32Array<ArrayBufferLike>): Float32Array<ArrayBufferLike> {
  const hist = new Uint32Array(256);
  const n = luma.length;
  for (let i = 0; i < n; i++) {
    hist[Math.min(255, Math.max(0, Math.round(luma[i] * 255)))]++;
  }
  const lowCut = Math.floor(n * 0.02);
  const highCut = Math.floor(n * 0.985);
  let acc = 0;
  let minBin = 0;
  let maxBin = 255;
  for (let i = 0; i < 256; i++) {
    acc += hist[i];
    if (acc >= lowCut) {
      minBin = i;
      break;
    }
  }
  acc = 0;
  for (let i = 0; i < 256; i++) {
    acc += hist[i];
    if (acc >= highCut) {
      maxBin = i;
      break;
    }
  }
  const lo = minBin / 255;
  const hi = Math.max(lo + 0.12, maxBin / 255);
  const invSpan = 1 / (hi - lo);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = clamp01((luma[i] - lo) * invSpan);
  return out;
}

function computeCoverCrop(srcW: number, srcH: number, dstW: number, dstH: number) {
  const srcRatio = srcW / Math.max(1, srcH);
  const dstRatio = dstW / Math.max(1, dstH);
  let sx = 0;
  let sy = 0;
  let sw = srcW;
  let sh = srcH;
  if (srcRatio > dstRatio) {
    sw = srcH * dstRatio;
    sx = (srcW - sw) * 0.5;
  } else {
    sh = srcW / dstRatio;
    sy = (srcH - sh) * 0.5;
  }
  return { sx, sy, sw, sh };
}

function analyzeImageField(
  source: ImageBitmap | HTMLImageElement,
  srcW: number,
  srcH: number,
  analysisMaxEdge: number,
  aspectOption: AspectRatioOption,
  params: GenerationParams,
  tensorPasses: number
): ImageField {
  const target = computeTargetDimensions(srcW, srcH, "1K", aspectOption, true);
  const scale = Math.min(1, analysisMaxEdge / Math.max(target.width, target.height));
  const width = Math.max(160, Math.round(target.width * scale));
  const height = Math.max(160, Math.round(target.height * scale));

  const { ctx } = createCanvas(width, height);
  const crop = computeCoverCrop(srcW, srcH, width, height);
  ctx.drawImage(source, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, width, height);

  const rgba = ctx.getImageData(0, 0, width, height).data;
  const size = width * height;
  let gray255: Float32Array<ArrayBufferLike> = new Float32Array(size);
  for (let i = 0; i < size; i++) {
    const o = i * 4;
    gray255[i] = 0.299 * rgba[o] + 0.587 * rgba[o + 1] + 0.114 * rgba[o + 2];
  }

  // Optional edge-preserving Bilateral filter & CLAHE local contrast enhancement
  if (params.useBilateralFilter) {
    gray255 = applyBilateralFilterGray(gray255, width, height, 1.8, 22.0);
  }
  if (params.useClahe) {
    gray255 = applyClaheGray(gray255, width, height, 8, 8, 2.0);
  }

  const rawLuma = new Float32Array(size);
  for (let i = 0; i < size; i++) rawLuma[i] = clamp01(gray255[i] / 255);

  const luma = normalizeContrast(rawLuma);
  const blurRadius = Math.max(1, Math.round(3.6 - (params.detailLevel / 100) * 2.4));
  const smooth = gaussianBlur(luma, width, height, blurRadius);

  const gx = new Float32Array(size);
  const gy = new Float32Array(size);
  const mag = new Float32Array(size);
  let maxMag = 1e-5;

  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const i = row + x;
      const dx =
        -smooth[i - width - 1] +
        smooth[i - width + 1] -
        2 * smooth[i - 1] +
        2 * smooth[i + 1] -
        smooth[i + width - 1] +
        smooth[i + width + 1];
      const dy =
        -smooth[i - width - 1] -
        2 * smooth[i - width] -
        smooth[i - width + 1] +
        smooth[i + width - 1] +
        2 * smooth[i + width] +
        smooth[i + width + 1];
      gx[i] = dx;
      gy[i] = dy;
      const m = Math.hypot(dx, dy);
      mag[i] = m;
      if (m > maxMag) maxMag = m;
    }
  }

  const gradMag = new Float32Array(size);
  const invMax = 1 / maxMag;
  for (let i = 0; i < size; i++) gradMag[i] = Math.pow(mag[i] * invMax, 0.85);

  let jxx: Float32Array<ArrayBufferLike> = new Float32Array(size);
  let jxy: Float32Array<ArrayBufferLike> = new Float32Array(size);
  let jyy: Float32Array<ArrayBufferLike> = new Float32Array(size);
  for (let i = 0; i < size; i++) {
    jxx[i] = gx[i] * gx[i];
    jxy[i] = gx[i] * gy[i];
    jyy[i] = gy[i] * gy[i];
  }

  const tensorRadius = Math.max(2, Math.round(5 - (params.structuralPreservation / 100) * 2));
  for (let p = 0; p < tensorPasses; p++) {
    jxx = gaussianBlur(jxx, width, height, tensorRadius);
    jxy = gaussianBlur(jxy, width, height, tensorRadius);
    jyy = gaussianBlur(jyy, width, height, tensorRadius);
  }

  const tx = new Float32Array(size);
  const ty = new Float32Array(size);
  for (let i = 0; i < size; i++) {
    const a = jxx[i];
    const b = jxy[i];
    const c = jyy[i];
    const trace = a + c;
    const diff = a - c;
    const disc = Math.sqrt(diff * diff + 4 * b * b);
    const lambda1 = 0.5 * (trace + disc);
    let vx = b;
    let vy = lambda1 - a;
    if (Math.hypot(vx, vy) < 1e-6) {
      vx = 1;
      vy = 0;
    }
    const len = Math.hypot(vx, vy);
    tx[i] = -vy / len;
    ty[i] = vx / len;
  }

  const edges = new Float32Array(size);
  const thresh = Math.max(0.06, 0.34 - (params.structuralPreservation / 100) * 0.24);
  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const i = row + x;
      const m = gradMag[i];
      if (m < thresh) continue;
      const ang = ((Math.atan2(gy[i], gx[i]) * 180) / Math.PI + 180) % 180;
      let q = 0;
      let r = 0;
      if (ang < 22.5 || ang >= 157.5) {
        q = gradMag[i + 1];
        r = gradMag[i - 1];
      } else if (ang < 67.5) {
        q = gradMag[i + width - 1];
        r = gradMag[i - width + 1];
      } else if (ang < 112.5) {
        q = gradMag[i + width];
        r = gradMag[i - width];
      } else {
        q = gradMag[i + width + 1];
        r = gradMag[i - width - 1];
      }
      if (m >= q && m >= r) {
        edges[i] = clamp01((m - thresh) / Math.max(0.1, 1 - thresh));
      }
    }
  }

  return { width, height, rgba, luma, smooth, gradMag, gx, gy, tx, ty, edges };
}

function sampleField(field: ImageField, nx: number, ny: number) {
  const x = Math.max(0, Math.min(field.width - 1, Math.round(nx * (field.width - 1))));
  const y = Math.max(0, Math.min(field.height - 1, Math.round(ny * (field.height - 1))));
  const idx = y * field.width + x;
  const o = idx * 4;
  return {
    idx,
    luma: field.luma[idx],
    smooth: field.smooth[idx],
    grad: field.gradMag[idx],
    tx: field.tx[idx],
    ty: field.ty[idx],
    edge: field.edges[idx],
    r: field.rgba[o],
    g: field.rgba[o + 1],
    b: field.rgba[o + 2],
  };
}

function sampleMask(mask: MaskBuffer | null | undefined, nx: number, ny: number): number {
  if (!mask) return 1;
  const x = Math.max(0, Math.min(mask.width - 1, Math.round(nx * (mask.width - 1))));
  const y = Math.max(0, Math.min(mask.height - 1, Math.round(ny * (mask.height - 1))));
  return mask.data[y * mask.width + x] / 255;
}

function toneWeight(luma: number, isDarkCanvas: boolean): number {
  return isDarkCanvas ? clamp01(luma) : clamp01(1 - luma);
}

function createValueNoise(seed: number) {
  const hash = (ix: number, iy: number): number => {
    let n = Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(seed, 1442695041);
    n = (n ^ (n >>> 13)) >>> 0;
    n = Math.imul(n, 1274126177) >>> 0;
    return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
  };
  const smoothstep = (t: number) => t * t * (3 - 2 * t);
  const sample = (x: number, y: number): number => {
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    const fx = smoothstep(x - ix);
    const fy = smoothstep(y - iy);
    const v00 = hash(ix, iy);
    const v10 = hash(ix + 1, iy);
    const v01 = hash(ix, iy + 1);
    const v11 = hash(ix + 1, iy + 1);
    return (v00 * (1 - fx) + v10 * fx) * (1 - fy) + (v01 * (1 - fx) + v11 * fx) * fy;
  };
  const fbm = (x: number, y: number): number =>
    0.58 * sample(x, y) +
    0.28 * sample(x * 2.03 + 11.7, y * 2.03 - 5.1) +
    0.14 * sample(x * 4.11 - 3.2, y * 4.11 + 8.9);

  const curl = (x: number, y: number): [number, number] => {
    const eps = 0.015;
    const dx = (fbm(x + eps, y) - fbm(x - eps, y)) / (2 * eps);
    const dy = (fbm(x, y + eps) - fbm(x, y - eps)) / (2 * eps);
    const len = Math.hypot(dy, -dx) || 1;
    return [dy / len, -dx / len];
  };

  return { fbm, curl };
}

/**
 * Lightweight Vector SVG Collector for Illustrator/Inkscape export.
 */
class SvgCollector {
  private elements: string[] = [];
  private readonly maxElements = 36000;
  readonly width: number;
  readonly height: number;
  readonly bgHex: string | null;
  readonly crispEdges: boolean;

  constructor(width: number, height: number, bgHex: string | null, crispEdges = false) {
    this.width = width;
    this.height = height;
    this.bgHex = bgHex;
    this.crispEdges = crispEdges;
  }

  addPath(d: string, strokeHex: string, strokeWidth: number, opacity: number) {
    if (this.elements.length >= this.maxElements || !d) return;
    this.elements.push(
      `<path d="${d}" fill="none" stroke="${strokeHex}" stroke-width="${fmt(strokeWidth)}" stroke-opacity="${opacity.toFixed(2)}" stroke-linecap="round" stroke-linejoin="round"/>`
    );
  }

  addRect(x: number, y: number, w: number, h: number, fillHex: string, opacity = 1) {
    if (this.elements.length >= this.maxElements) return;
    const opAttr = opacity < 0.999 ? ` fill-opacity="${opacity.toFixed(2)}"` : "";
    this.elements.push(
      `<rect x="${fmt(x)}" y="${fmt(y)}" width="${fmt(w)}" height="${fmt(h)}" fill="${fillHex}"${opAttr}/>`
    );
  }

  addCircle(cx: number, cy: number, r: number, fillHex: string, opacity: number) {
    if (this.elements.length >= this.maxElements) return;
    this.elements.push(
      `<circle cx="${fmt(cx)}" cy="${fmt(cy)}" r="${fmt(r)}" fill="${fillHex}" fill-opacity="${opacity.toFixed(2)}"/>`
    );
  }

  addPolygon(points: string, fillHex: string, fillOpacity: number, strokeHex: string, strokeWidth: number, strokeOpacity: number) {
    if (this.elements.length >= this.maxElements) return;
    this.elements.push(
      `<polygon points="${points}" fill="${fillHex}" fill-opacity="${fillOpacity.toFixed(2)}" stroke="${strokeHex}" stroke-width="${fmt(strokeWidth)}" stroke-opacity="${strokeOpacity.toFixed(2)}" stroke-linejoin="round"/>`
    );
  }

  addText(x: number, y: number, text: string, fillHex: string, fontSize: number, opacity: number) {
    if (this.elements.length >= this.maxElements) return;
    this.elements.push(
      `<text x="${fmt(x)}" y="${fmt(y)}" fill="${fillHex}" fill-opacity="${opacity.toFixed(2)}" font-size="${fmt(fontSize)}" font-family="JetBrains Mono, ui-monospace, monospace" xml:space="preserve">${escapeXml(text)}</text>`
    );
  }

  build(): string {
    const crispAttr = this.crispEdges ? ` shape-rendering="crispEdges"` : "";
    const bgLine = this.bgHex
      ? `<rect width="${this.width}" height="${this.height}" fill="${this.bgHex}"/>`
      : null;
    return [
      `<?xml version="1.0" encoding="UTF-8"?>`,
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${this.width} ${this.height}" width="${this.width}" height="${this.height}"${crispAttr}>`,
      ...(bgLine ? [bgLine] : []),
      ...this.elements,
      `</svg>`,
    ].join("\n");
  }
}

function paintPaperBackground(
  ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D,
  width: number,
  height: number,
  bgHex: string,
  isDark: boolean,
  rng: () => number
) {
  ctx.fillStyle = bgHex;
  ctx.fillRect(0, 0, width, height);

  const grad = ctx.createRadialGradient(
    width * 0.5,
    height * 0.5,
    Math.min(width, height) * 0.2,
    width * 0.5,
    height * 0.5,
    Math.max(width, height) * 0.72
  );
  grad.addColorStop(0, isDark ? "rgba(255,255,255,0.024)" : "rgba(255,255,255,0.16)");
  grad.addColorStop(1, isDark ? "rgba(0,0,0,0.2)" : "rgba(20,18,14,0.05)");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, width, height);

  const speckCount = Math.min(2000, Math.round((width * height) / 900));
  ctx.fillStyle = isDark ? "rgba(255,255,255,0.025)" : "rgba(30,25,20,0.028)";
  for (let i = 0; i < speckCount; i++) {
    ctx.fillRect(rng() * width, rng() * height, 0.9 + rng() * 1.1, 0.9 + rng() * 1.1);
  }
}

function resolveColorHex(
  palette: ReturnType<typeof getColorModeById>,
  colorMode: GenerationParams["colorMode"],
  sampled: { r: number; g: number; b: number },
  useAccent: boolean
): string {
  if (colorMode === "full-spectral") {
    const lift = palette.isDarkCanvas ? 28 : -16;
    return rgbToHex(sampled.r + lift, sampled.g + lift, sampled.b + lift);
  }
  return useAccent ? palette.inkAccent : palette.inkPrimary;
}

function resolveStrokeColor(
  palette: ReturnType<typeof getColorModeById>,
  colorMode: GenerationParams["colorMode"],
  sampled: { r: number; g: number; b: number; grad: number },
  useAccent: boolean,
  alpha: number
): { rgba: string; hex: string } {
  const hex = resolveColorHex(palette, colorMode, sampled, useAccent);
  const [r, g, b] = hexToRgb(hex);
  return { rgba: rgbaStr(r, g, b, alpha), hex };
}

/**
 * Evaluates combined person mask visibility and facial landmark density boost at (nx, ny).
 */
function evaluateSpatialWeights(
  nx: number,
  ny: number,
  params: GenerationParams,
  personMask: MaskBuffer | null | undefined,
  faceBoostMask: MaskBuffer | null | undefined
): { visibility: number; boost: number } {
  let visibility = 1;
  if (params.isolateBackground && personMask) {
    const m = sampleMask(personMask, nx, ny);
    const bgFloor = Math.max(0, Math.min(0.6, params.backgroundOpacity));
    visibility = bgFloor + (1 - bgFloor) * m;
  }

  let boost = 1;
  if (params.boostFaceFeatures && faceBoostMask) {
    const f = sampleMask(faceBoostMask, nx, ny);
    boost = 1 + f * 1.15; // up to 2.15x emphasis on eyes/brows/nose/lips
  }
  return { visibility, boost };
}

// Bowyer-Watson Delaunay Triangulation
interface Point2D {
  x: number;
  y: number;
  r: number;
  g: number;
  b: number;
  luma: number;
  grad: number;
}

interface Triangle {
  a: number;
  b: number;
  c: number;
}

function circumcircleContains(pts: Point2D[], tri: Triangle, px: number, py: number): boolean {
  const A = pts[tri.a];
  const B = pts[tri.b];
  const C = pts[tri.c];
  const ax = A.x - px;
  const ay = A.y - py;
  const bx = B.x - px;
  const by = B.y - py;
  const cx = C.x - px;
  const cy = C.y - py;
  const det =
    (ax * ax + ay * ay) * (bx * cy - cx * by) -
    (bx * bx + by * by) * (ax * cy - cx * ay) +
    (cx * cx + cy * cy) * (ax * by - bx * ay);
  const orient = (B.x - A.x) * (C.y - A.y) - (B.y - A.y) * (C.x - A.x);
  return orient > 0 ? det > 0 : det < 0;
}

function delaunayTriangulate(inputPts: Point2D[], width: number, height: number): Triangle[] {
  const pts = inputPts.slice();
  const M = Math.max(width, height) * 10;
  const s0 = pts.length;
  pts.push(
    { x: -M, y: -M, r: 0, g: 0, b: 0, luma: 0, grad: 0 },
    { x: 3 * M, y: -M, r: 0, g: 0, b: 0, luma: 0, grad: 0 },
    { x: width * 0.5, y: 3 * M, r: 0, g: 0, b: 0, luma: 0, grad: 0 }
  );

  let triangles: Triangle[] = [{ a: s0, b: s0 + 1, c: s0 + 2 }];

  for (let pi = 0; pi < s0; pi++) {
    const p = pts[pi];
    const bad: Triangle[] = [];
    const good: Triangle[] = [];
    for (let t = 0; t < triangles.length; t++) {
      if (circumcircleContains(pts, triangles[t], p.x, p.y)) bad.push(triangles[t]);
      else good.push(triangles[t]);
    }

    const edgeCount = new Map<string, [number, number, number]>();
    const addEdge = (u: number, v: number) => {
      const k = u < v ? `${u}_${v}` : `${v}_${u}`;
      const existing = edgeCount.get(k);
      if (existing) existing[2]++;
      else edgeCount.set(k, [u, v, 1]);
    };

    for (const tri of bad) {
      addEdge(tri.a, tri.b);
      addEdge(tri.b, tri.c);
      addEdge(tri.c, tri.a);
    }
    for (const [, [u, v, count]] of edgeCount) {
      if (count === 1) good.push({ a: u, b: v, c: pi });
    }
    triangles = good;
  }

  return triangles.filter((t) => t.a < s0 && t.b < s0 && t.c < s0);
}

function drawEdgeContourOverlay(
  ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D,
  field: ImageField,
  outW: number,
  outH: number,
  palette: ReturnType<typeof getColorModeById>,
  params: GenerationParams,
  personMask: MaskBuffer | null | undefined,
  faceBoostMask: MaskBuffer | null | undefined
) {
  const strengthFactor = params.structuralPreservation / 100;
  if (strengthFactor <= 0.05) return;
  const accentRgb = hexToRgb(params.colorMode === "cobalt-accent" ? palette.inkAccent : palette.inkPrimary);
  const stepX = outW / field.width;
  const stepY = outH / field.height;
  const strokeSize = Math.max(1, Math.min(outW, outH) / 680);

  for (let y = 1; y < field.height - 1; y++) {
    const ny = y / field.height;
    const row = y * field.width;
    for (let x = 1; x < field.width - 1; x++) {
      const e = field.edges[row + x];
      if (e < 0.14) continue;
      const nx = x / field.width;
      const { visibility, boost } = evaluateSpatialWeights(nx, ny, params, personMask, faceBoostMask);
      if (visibility < 0.06) continue;
      const alpha = clamp01(e * 0.48 * strengthFactor * visibility * Math.min(1.4, boost));
      if (params.colorMode === "full-spectral") {
        const o = (row + x) * 4;
        ctx.fillStyle = rgbaStr(
          Math.min(255, field.rgba[o] + 30),
          Math.min(255, field.rgba[o + 1] + 30),
          Math.min(255, field.rgba[o + 2] + 30),
          alpha
        );
      } else {
        ctx.fillStyle = rgbaStr(accentRgb[0], accentRgb[1], accentRgb[2], alpha);
      }
      ctx.fillRect(x * stepX, y * stepY, strokeSize * 1.12, strokeSize * 1.12);
    }
  }
}

// ---------------------------------------------------------
// PIXEL ART / RETRO MOSAIC ENGINE (Fast 4-step CPU pipeline)
// ---------------------------------------------------------
const BAYER_4X4 = [
  0, 8, 2, 10,
  12, 4, 14, 6,
  3, 11, 1, 9,
  15, 7, 13, 5,
];

function findNearestPaletteColor(
  r: number,
  g: number,
  b: number,
  palette: Array<[number, number, number]>
): [number, number, number] {
  let best = palette[0];
  let bestDist = Infinity;
  for (let i = 0; i < palette.length; i++) {
    const p = palette[i];
    // Perceptual redmean-weighted squared distance for faithful skin & retro hues
    const rMean = (r + p[0]) * 0.5;
    const dr = r - p[0];
    const dg = g - p[1];
    const db = b - p[2];
    const dist =
      (2 + rMean / 256) * dr * dr +
      4 * dg * dg +
      (2 + (255 - rMean) / 256) * db * db;
    if (dist < bestDist) {
      bestDist = dist;
      best = p;
    }
  }
  return best;
}

/**
 * Compact Median-Cut color quantizer building a faithful custom palette
 * directly from the downscaled pixel mosaic (runs in < 2ms on CPU).
 */
function buildMedianCutPalette(
  samples: Array<[number, number, number]>,
  targetCount: number
): Array<[number, number, number]> {
  const k = Math.max(2, Math.min(32, Math.round(targetCount)));
  if (samples.length === 0) return [[0, 0, 0], [255, 255, 255]];

  // Cap sample set for ultra-fast worst-case runtime
  const stride = Math.max(1, Math.floor(samples.length / 4096));
  const initial: Array<[number, number, number]> = [];
  for (let i = 0; i < samples.length; i += stride) initial.push(samples[i]);

  let boxes: Array<Array<[number, number, number]>> = [initial];

  while (boxes.length < k) {
    let splitIdx = -1;
    let bestRange = -1;
    let splitChannel = 0;

    for (let bi = 0; bi < boxes.length; bi++) {
      const box = boxes[bi];
      if (box.length < 2) continue;
      let rMin = 255, rMax = 0, gMin = 255, gMax = 0, bMin = 255, bMax = 0;
      for (let i = 0; i < box.length; i++) {
        const px = box[i];
        if (px[0] < rMin) rMin = px[0];
        if (px[0] > rMax) rMax = px[0];
        if (px[1] < gMin) gMin = px[1];
        if (px[1] > gMax) gMax = px[1];
        if (px[2] < bMin) bMin = px[2];
        if (px[2] > bMax) bMax = px[2];
      }
      const rRange = rMax - rMin;
      const gRange = gMax - gMin;
      const bRange = bMax - bMin;
      const maxRange = Math.max(rRange, gRange, bRange);
      if (maxRange > bestRange) {
        bestRange = maxRange;
        splitIdx = bi;
        splitChannel = rRange >= gRange && rRange >= bRange ? 0 : gRange >= bRange ? 1 : 2;
      }
    }

    if (splitIdx === -1 || bestRange <= 1) break;
    const chosen = boxes.splice(splitIdx, 1)[0];
    chosen.sort((a, b) => a[splitChannel] - b[splitChannel]);
    const mid = chosen.length >> 1;
    boxes.push(chosen.slice(0, mid), chosen.slice(mid));
  }

  return boxes.map((box) => {
    let sr = 0, sg = 0, sb = 0;
    for (let i = 0; i < box.length; i++) {
      sr += box[i][0];
      sg += box[i][1];
      sb += box[i][2];
    }
    const inv = 1 / Math.max(1, box.length);
    return [Math.round(sr * inv), Math.round(sg * inv), Math.round(sb * inv)];
  });
}

function buildGrayscalePalette(levels: number): Array<[number, number, number]> {
  const n = Math.max(2, Math.min(16, Math.round(levels)));
  const out: Array<[number, number, number]> = [];
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    const v = Math.round(14 + t * 232);
    out.push([v, v, v]);
  }
  return out;
}

async function renderPixelArt(
  source: ImageBitmap | HTMLImageElement,
  srcW: number,
  srcH: number,
  outW: number,
  outH: number,
  params: GenerationParams,
  options: GenerativeRenderOptions,
  startedAt: number,
  onProgress?: (info: GenerativeProgress) => void
): Promise<GenerativeOutput> {
  const checkAbort = () => {
    if (options.shouldAbort?.()) {
      throw new DOMException("Generation cancelled.", "AbortError");
    }
  };

  const pixelSize = Math.max(4, Math.min(32, Math.round(params.pixelSize || 10)));
  // Keep physical pixel block proportions identical between preview & full-res export
  const refScale = Math.max(1, Math.max(outW, outH) / 1024);
  const blockPx = Math.max(4, pixelSize * (options.isPreview ? 1 : refScale));
  const cols = Math.max(12, Math.round(outW / blockPx));
  const rows = Math.max(12, Math.round(outH / blockPx));

  // Step 1: Fast area-averaged downscaling (box average across sub-blocks)
  onProgress?.({ stageIndex: 0, stageLabel: "Downscaling into pixel mosaic", progress: 0.18 });
  await yieldTask();
  checkAbort();

  const sampleMult = Math.max(1, Math.min(4, Math.floor(Math.min(outW / cols, outH / rows))));
  const sW = cols * sampleMult;
  const sH = rows * sampleMult;
  const { ctx: sCtx } = createCanvas(sW, sH);
  sCtx.imageSmoothingEnabled = true;
  const crop = computeCoverCrop(srcW, srcH, outW, outH);
  sCtx.drawImage(source, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, sW, sH);
  const sData = sCtx.getImageData(0, 0, sW, sH).data;

  const cellCount = cols * rows;
  const rgbBuf = new Float32Array(cellCount * 3);
  const maskBuf = new Uint8Array(cellCount);
  const pMask = options.personMask;
  const isolate = Boolean(params.isolateBackground && pMask);
  const sampleArea = sampleMult * sampleMult;

  const opaqueSamples: Array<[number, number, number]> = [];
  for (let y = 0; y < rows; y++) {
    const ny = (y + 0.5) / rows;
    for (let x = 0; x < cols; x++) {
      const idx = y * cols + x;
      const nx = (x + 0.5) / cols;
      const isForeground = !isolate || sampleMask(pMask, nx, ny) >= 0.45;
      maskBuf[idx] = isForeground ? 1 : 0;

      let sr = 0, sg = 0, sb = 0;
      const baseX = x * sampleMult;
      const baseY = y * sampleMult;
      for (let sy = 0; sy < sampleMult; sy++) {
        const rowOff = (baseY + sy) * sW;
        for (let sx = 0; sx < sampleMult; sx++) {
          const o = (rowOff + baseX + sx) * 4;
          sr += sData[o];
          sg += sData[o + 1];
          sb += sData[o + 2];
        }
      }
      const r = sr / sampleArea;
      const g = sg / sampleArea;
      const b = sb / sampleArea;
      const bo = idx * 3;
      rgbBuf[bo] = r;
      rgbBuf[bo + 1] = g;
      rgbBuf[bo + 2] = b;

      if (isForeground) opaqueSamples.push([r, g, b]);
    }
  }

  // Optional mild contrast boost for GameBoy/Grayscale clarity on portraits
  const contrastBoost = params.useClahe ? 1.08 : 1.0;
  if (contrastBoost !== 1.0) {
    for (let i = 0; i < rgbBuf.length; i++) {
      rgbBuf[i] = Math.max(0, Math.min(255, (rgbBuf[i] - 128) * contrastBoost + 128));
    }
  }

  // Step 2: Color quantization, palette mapping & optional dithering
  onProgress?.({ stageIndex: 2, stageLabel: "Applying palette & dithering", progress: 0.48 });
  await yieldTask();
  checkAbort();

  const paletteMeta = PIXEL_PALETTES.find((p) => p.id === params.pixelPalette);
  let activePalette: Array<[number, number, number]> | null = null;

  if (params.pixelPalette === "grayscale") {
    activePalette = buildGrayscalePalette(Math.min(16, params.pixelColorCount || 8));
  } else if (params.pixelPalette === "custom") {
    activePalette = buildMedianCutPalette(opaqueSamples, params.pixelColorCount || 12);
  } else if (paletteMeta?.colors) {
    activePalette = paletteMeta.colors.map(hexToRgb);
  }

  // Step 3: Resolve pixel RGBA grid with Person Mask integration
  const useTransparentBg = isolate && params.pixelBgMode === "transparent";
  const solidBgRgb = hexToRgb(params.pixelBgColor || "#0C0E12");
  const ditherMode = params.pixelDithering || "none";
  const ditherStrength = activePalette
    ? activePalette.length <= 4
      ? 54
      : activePalette.length <= 10
        ? 38
        : 28
    : 18;

  const outPixels = new Uint8ClampedArray(cellCount * 4);
  const workRgb = new Float32Array(rgbBuf);

  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const idx = y * cols + x;
      const po = idx * 4;
      const bo = idx * 3;

      if (maskBuf[idx] === 0) {
        if (useTransparentBg) {
          outPixels[po] = 0;
          outPixels[po + 1] = 0;
          outPixels[po + 2] = 0;
          outPixels[po + 3] = 0;
        } else {
          outPixels[po] = solidBgRgb[0];
          outPixels[po + 1] = solidBgRgb[1];
          outPixels[po + 2] = solidBgRgb[2];
          outPixels[po + 3] = 255;
        }
        continue;
      }

      let r = workRgb[bo];
      let g = workRgb[bo + 1];
      let b = workRgb[bo + 2];

      if (ditherMode === "bayer") {
        const threshold = (BAYER_4X4[(y & 3) * 4 + (x & 3)] / 16 - 0.5) * ditherStrength;
        r += threshold;
        g += threshold;
        b += threshold;
      }

      r = Math.max(0, Math.min(255, r));
      g = Math.max(0, Math.min(255, g));
      b = Math.max(0, Math.min(255, b));

      let nr = Math.round(r);
      let ng = Math.round(g);
      let nb = Math.round(b);

      if (params.pixelPalette === "grayscale") {
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        const matched = findNearestPaletteColor(lum, lum, lum, activePalette!);
        nr = matched[0];
        ng = matched[1];
        nb = matched[2];
      } else if (activePalette) {
        const matched = findNearestPaletteColor(r, g, b, activePalette);
        nr = matched[0];
        ng = matched[1];
        nb = matched[2];
      } else if (ditherMode === "bayer") {
        // Gentle 6-bit retro snap for Original Full Color + Bayer
        nr = Math.min(255, Math.round(nr / 8) * 8);
        ng = Math.min(255, Math.round(ng / 8) * 8);
        nb = Math.min(255, Math.round(nb / 8) * 8);
      }

      outPixels[po] = nr;
      outPixels[po + 1] = ng;
      outPixels[po + 2] = nb;
      outPixels[po + 3] = 255;

      // Floyd-Steinberg error diffusion to neighboring foreground pixels
      if (ditherMode === "floyd-steinberg" && activePalette) {
        const errR = r - nr;
        const errG = g - ng;
        const errB = b - nb;
        const spread = (nx: number, ny: number, weight: number) => {
          if (nx < 0 || nx >= cols || ny < 0 || ny >= rows) return;
          const nIdx = ny * cols + nx;
          if (maskBuf[nIdx] === 0) return;
          const nbo = nIdx * 3;
          workRgb[nbo] += errR * weight;
          workRgb[nbo + 1] += errG * weight;
          workRgb[nbo + 2] += errB * weight;
        };
        spread(x + 1, y, 7 / 16);
        spread(x - 1, y + 1, 3 / 16);
        spread(x, y + 1, 5 / 16);
        spread(x + 1, y + 1, 1 / 16);
      }
    }
  }

  // Step 4: Crisp nearest-neighbor upscaling + optional grid lines & RLE SVG export
  onProgress?.({ stageIndex: 3, stageLabel: "Upscaling crisp pixel blocks", progress: 0.82 });
  await yieldTask();
  checkAbort();

  const { canvas: smallCanvas, ctx: smallCtx } = createCanvas(cols, rows);
  const imgData = new ImageData(outPixels, cols, rows);
  smallCtx.putImageData(imgData, 0, 0);

  const { canvas: outCanvas, ctx: outCtx } = createCanvas(outW, outH);
  outCtx.clearRect(0, 0, outW, outH);
  outCtx.imageSmoothingEnabled = false;
  outCtx.drawImage(smallCanvas, 0, 0, cols, rows, 0, 0, outW, outH);

  const cellW = outW / cols;
  const cellH = outH / rows;
  let primitivesCount = 0;

  let svg: SvgCollector | null = null;
  if (options.requestSvg) {
    const svgBg = useTransparentBg ? null : isolate ? params.pixelBgColor || "#0C0E12" : null;
    svg = new SvgCollector(outW, outH, svgBg, true);

    // Horizontal run-length merge dramatically shrinks SVG file size
    for (let y = 0; y < rows; y++) {
      let x = 0;
      while (x < cols) {
        const po = (y * cols + x) * 4;
        if (outPixels[po + 3] === 0) {
          x++;
          continue;
        }
        const hex = rgbToHex(outPixels[po], outPixels[po + 1], outPixels[po + 2]);
        let runEnd = x + 1;
        while (runEnd < cols) {
          const npo = (y * cols + runEnd) * 4;
          if (
            outPixels[npo + 3] === 0 ||
            outPixels[npo] !== outPixels[po] ||
            outPixels[npo + 1] !== outPixels[po + 1] ||
            outPixels[npo + 2] !== outPixels[po + 2]
          ) {
            break;
          }
          runEnd++;
        }
        svg.addRect(x * cellW, y * cellH, (runEnd - x) * cellW, cellH, hex, 1);
        primitivesCount++;
        x = runEnd;
      }
    }
  } else {
    for (let i = 0; i < cellCount; i++) {
      if (outPixels[i * 4 + 3] > 0) primitivesCount++;
    }
  }

  // Optional Pixel Grid Overlay
  if (params.pixelGridLines) {
    const lw = Math.max(0.5, Math.min(3, params.pixelGridWidth || 1)) * (options.isPreview ? 1 : refScale * 0.75);
    const gridHex = params.pixelGridColor || "#0C0E12";
    const [gr, gg, gb] = hexToRgb(gridHex);
    outCtx.strokeStyle = rgbaStr(gr, gg, gb, 0.72);
    outCtx.lineWidth = lw;
    outCtx.beginPath();
    let gridD = "";
    for (let x = 1; x < cols; x++) {
      const gx = x * cellW;
      outCtx.moveTo(gx, 0);
      outCtx.lineTo(gx, outH);
      if (svg) gridD += `M${fmt(gx)} 0V${fmt(outH)}`;
    }
    for (let y = 1; y < rows; y++) {
      const gy = y * cellH;
      outCtx.moveTo(0, gy);
      outCtx.lineTo(outW, gy);
      if (svg) gridD += `M0 ${fmt(gy)}H${fmt(outW)}`;
    }
    outCtx.stroke();
    if (svg && gridD) {
      svg.addPath(gridD, gridHex, lw, 0.72);
    }
  }

  onProgress?.({ stageIndex: 4, stageLabel: "Encoding crisp pixel artwork", progress: 0.98 });
  await yieldTask();

  const blob = await canvasToBlob(outCanvas, "image/png");
  return {
    blob,
    width: outW,
    height: outH,
    elapsedMs: Math.round(performance.now() - startedAt),
    primitivesCount,
    svgContent: svg ? svg.build() : undefined,
  };
}

/**
 * Primary worker-safe rendering entry point.
 */
export async function renderGenerativeArtwork(
  source: ImageBitmap | HTMLImageElement,
  srcW: number,
  srcH: number,
  params: GenerationParams,
  options: GenerativeRenderOptions = {},
  onProgress?: (info: GenerativeProgress) => void
): Promise<GenerativeOutput> {
  const startedAt = performance.now();
  const checkAbort = () => {
    if (options.shouldAbort?.()) {
      throw new DOMException("Generation cancelled.", "AbortError");
    }
  };

  const isPreview = Boolean(options.isPreview);
  const requestSvg = Boolean(options.requestSvg);
  const outDims = computeTargetDimensions(srcW, srcH, params.outputResolution, params.aspectRatio, isPreview);
  const { width: outW, height: outH } = outDims;

  // Fast-path: Pixel Art skips Sobel/Structure-Tensor analysis entirely
  if (params.presetId === "pixel-art") {
    return renderPixelArt(source, srcW, srcH, outW, outH, params, options, startedAt, onProgress);
  }

  const engineMode = getEngineModeById(params.engineMode);
  const palette = getColorModeById(params.colorMode);
  const rng = createRng(params.seed);
  const noise = createValueNoise(params.seed);

  onProgress?.({ stageIndex: 0, stageLabel: "Analyzing luminance & CLAHE", progress: 0.1 });
  await yieldTask();
  checkAbort();

  const scaleNorm = Math.min(outW, outH) / 1000;

  const analysisEdge = isPreview ? 380 : params.engineMode === "archival-local" ? 540 : 440;
  const field = analyzeImageField(
    source,
    srcW,
    srcH,
    analysisEdge,
    params.aspectRatio,
    params,
    engineMode.tensorPasses
  );
  checkAbort();

  onProgress?.({ stageIndex: 1, stageLabel: "Preparing canvas & orientation field", progress: 0.25 });
  const { canvas, ctx } = createCanvas(outW, outH);
  const svg = requestSvg ? new SvgCollector(outW, outH, palette.background) : null;

  paintPaperBackground(ctx, outW, outH, palette.background, palette.isDarkCanvas, rng);

  // Subtle photographic underpainting when Generation Strength < 96%
  const underpaintAlpha = Math.max(0, (1 - params.strength) * 0.58);
  if (underpaintAlpha > 0.02 && params.presetId !== "ascii-binary") {
    ctx.save();
    ctx.globalAlpha = underpaintAlpha;
    const crop = computeCoverCrop(srcW, srcH, outW, outH);
    ctx.drawImage(source, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, outW, outH);
    ctx.restore();
  }

  const densityNorm = params.lineDensity / 100;
  const detailNorm = params.detailLevel / 100;
  const structNorm = params.structuralPreservation / 100;
  const mult = engineMode.strokeMultiplier * (isPreview ? 0.78 : 1.0);
  const pMask = options.personMask;
  const fMask = options.faceBoostMask;

  let primitivesCount = 0;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  onProgress?.({ stageIndex: 2, stageLabel: "Rendering procedural geometry", progress: 0.35 });
  await yieldTask();
  checkAbort();

  // ---------------------------------------------------------
  // 1. ORGANIC FLOW: Structure-Tensor ETF + RK2 Streamlines
  // ---------------------------------------------------------
  if (params.presetId === "organic-flow") {
    const totalLines = Math.round((1050 + densityNorm * 2400) * mult);
    const maxSteps = Math.round(20 + detailNorm * 38);
    const stepLen = Math.max(2.2, (5.2 - detailNorm * 2.2) * scaleNorm);

    for (let i = 0; i < totalLines; i++) {
      if (i > 0 && i % 260 === 0) {
        onProgress?.({
          stageIndex: 3,
          stageLabel: "Advecting flow-field streamlines",
          progress: 0.35 + (i / totalLines) * 0.54,
        });
        await yieldTask();
        checkAbort();
      }

      const nx = rng();
      const ny = rng();
      const { visibility, boost } = evaluateSpatialWeights(nx, ny, params, pMask, fMask);
      if (rng() > visibility) continue;

      const sample = sampleField(field, nx, ny);
      const weight =
        (toneWeight(sample.smooth, palette.isDarkCanvas) * 0.7 + sample.grad * 0.55) * boost;
      if (weight < 0.1 && rng() > 0.22) continue;

      const pts: Array<[number, number]> = [];
      const cx = nx * outW;
      const cy = ny * outH;
      const prevDx = sample.tx;
      const prevDy = sample.ty;

      for (const dir of [-1, 1]) {
        let px = cx;
        let py = cy;
        let ldx = prevDx * dir;
        let ldy = prevDy * dir;
        const trace: Array<[number, number]> = [];

        for (let s = 0; s < maxSteps; s++) {
          const s1 = sampleField(field, px / outW, py / outH);
          const [cnx, cny] = noise.curl(px / (outW * 0.42), py / (outH * 0.42));
          let vx = s1.tx * structNorm + cnx * (1 - structNorm) * 0.85;
          let vy = s1.ty * structNorm + cny * (1 - structNorm) * 0.85;
          if (vx * ldx + vy * ldy < 0) {
            vx = -vx;
            vy = -vy;
          }
          const vlen = Math.hypot(vx, vy) || 1;
          vx /= vlen;
          vy /= vlen;

          const mx = px + vx * stepLen * 0.5;
          const my = py + vy * stepLen * 0.5;
          const s2 = sampleField(field, mx / outW, my / outH);
          let vx2 = s2.tx * structNorm + cnx * (1 - structNorm) * 0.85;
          let vy2 = s2.ty * structNorm + cny * (1 - structNorm) * 0.85;
          if (vx2 * vx + vy2 * vy < 0) {
            vx2 = -vx2;
            vy2 = -vy2;
          }
          const vlen2 = Math.hypot(vx2, vy2) || 1;
          ldx = vx2 / vlen2;
          ldy = vy2 / vlen2;
          px += ldx * stepLen;
          py += ldy * stepLen;

          if (px < 0 || py < 0 || px >= outW || py >= outH) break;
          trace.push([px, py]);
        }
        if (dir === -1) trace.reverse();
        pts.push(...trace);
        if (dir === -1) pts.push([cx, cy]);
      }

      if (pts.length < 4) continue;
      const isAccent =
        params.colorMode === "cobalt-accent"
          ? sample.grad > 0.45 && rng() < 0.35
          : sample.grad > 0.54;
      const alpha = clamp01((0.14 + weight * 0.58) * visibility);
      const col = resolveStrokeColor(palette, params.colorMode, sample, isAccent, alpha);
      const lw = Math.max(0.55, (0.55 + Math.min(1.4, weight) * 1.35) * scaleNorm);

      ctx.strokeStyle = col.rgba;
      ctx.lineWidth = lw;
      ctx.beginPath();
      ctx.moveTo(pts[0][0], pts[0][1]);
      let dStr = svg ? `M${fmt(pts[0][0])} ${fmt(pts[0][1])}` : "";
      for (let k = 1; k < pts.length - 1; k++) {
        const mx = (pts[k][0] + pts[k + 1][0]) * 0.5;
        const my = (pts[k][1] + pts[k + 1][1]) * 0.5;
        ctx.quadraticCurveTo(pts[k][0], pts[k][1], mx, my);
        if (svg && k % 2 === 1) {
          dStr += ` Q${fmt(pts[k][0])} ${fmt(pts[k][1])} ${fmt(mx)} ${fmt(my)}`;
        }
      }
      ctx.stroke();
      svg?.addPath(dStr, col.hex, lw, alpha);
      primitivesCount++;
    }
  }

  // ---------------------------------------------------------
  // 2. MATHEMATICAL CURVES: Harmonic Contours + Ruled Bézier
  // ---------------------------------------------------------
  else if (params.presetId === "mathematical-curves") {
    const numCurves = Math.round((85 + densityNorm * 145) * mult * 0.85);
    const freq = 2.4 + detailNorm * 5.2;
    const phaseBase = rng() * Math.PI * 2;
    const maxOffset = (18 + (1 - structNorm) * 28 + detailNorm * 16) * scaleNorm;
    const cx = outW * (0.48 + (rng() - 0.5) * 0.06);
    const cy = outH * (0.48 + (rng() - 0.5) * 0.06);
    const maxRad = Math.hypot(outW, outH) * 0.58;
    const ringCount = Math.round(numCurves * 0.58);

    for (let r = 0; r < ringCount; r++) {
      if (r % 24 === 0) {
        onProgress?.({
          stageIndex: 3,
          stageLabel: "Plotting harmonic Bézier envelopes",
          progress: 0.35 + (r / ringCount) * 0.28,
        });
        await yieldTask();
        checkAbort();
      }
      const radius = (r / ringCount) * maxRad + 8 * scaleNorm;
      const segments = Math.round(110 + detailNorm * 110);
      ctx.beginPath();
      let dStr = "";
      let prevX = 0;
      let prevY = 0;

      for (let s = 0; s <= segments; s++) {
        const ang = (s / segments) * Math.PI * 2;
        const bx = cx + Math.cos(ang) * radius;
        const by = cy + Math.sin(ang) * radius;
        const sp = sampleField(field, bx / outW, by / outH);
        const { visibility, boost } = evaluateSpatialWeights(bx / outW, by / outH, params, pMask, fMask);
        const tw = toneWeight(sp.smooth, palette.isDarkCanvas) * boost * visibility;
        const harmonic =
          Math.sin(ang * freq + phaseBase + r * 0.08) * (tw * maxOffset * 0.52) +
          sp.grad * maxOffset * 0.45 * visibility;
        const px = bx + Math.cos(ang) * harmonic;
        const py = by + Math.sin(ang) * harmonic;
        if (s === 0) {
          ctx.moveTo(px, py);
          if (svg) dStr += `M${fmt(px)} ${fmt(py)}`;
        } else {
          const mx = (prevX + px) * 0.5;
          const my = (prevY + py) * 0.5;
          ctx.quadraticCurveTo(prevX, prevY, mx, my);
          if (svg && s % 2 === 0) dStr += ` Q${fmt(prevX)} ${fmt(prevY)} ${fmt(mx)} ${fmt(my)}`;
        }
        prevX = px;
        prevY = py;
      }

      const midSample = sampleField(field, 0.5, 0.5);
      const isAccent = r % 9 === 0 && params.colorMode === "cobalt-accent";
      const alpha = isAccent ? 0.52 : 0.22;
      const lw = Math.max(0.55, (isAccent ? 1.15 : 0.72) * scaleNorm);
      const col = resolveStrokeColor(palette, params.colorMode, midSample, isAccent, alpha);
      ctx.strokeStyle = col.rgba;
      ctx.lineWidth = lw;
      ctx.stroke();
      svg?.addPath(dStr, col.hex, lw, alpha);
      primitivesCount++;
    }

    const ribbonCount = Math.round((800 + densityNorm * 1500) * mult * 0.8);
    for (let i = 0; i < ribbonCount; i++) {
      if (i % 250 === 0) {
        onProgress?.({
          stageIndex: 3,
          stageLabel: "Refining ruled spline curves",
          progress: 0.63 + (i / ribbonCount) * 0.26,
        });
        await yieldTask();
        checkAbort();
      }
      const nx = rng();
      const ny = rng();
      const { visibility, boost } = evaluateSpatialWeights(nx, ny, params, pMask, fMask);
      if (rng() > visibility) continue;

      const sp = sampleField(field, nx, ny);
      const tw = toneWeight(sp.smooth, palette.isDarkCanvas) * boost;
      if (tw + sp.grad * 0.65 < 0.2 && rng() > 0.14) continue;

      const x0 = nx * outW;
      const y0 = ny * outH;
      const span = (24 + Math.min(1.5, tw) * 54 + detailNorm * 22) * scaleNorm;
      const bend = (sp.grad * 20 + 8) * scaleNorm * (rng() < 0.5 ? 1 : -1);
      const x1 = x0 + sp.tx * span * 0.5 - sp.ty * bend;
      const y1 = y0 + sp.ty * span * 0.5 + sp.tx * bend;
      const x2 = x0 + sp.tx * span;
      const y2 = y0 + sp.ty * span;

      const isAccent =
        params.colorMode === "cobalt-accent" ? sp.grad > 0.45 && rng() < 0.4 : sp.grad > 0.52;
      const alpha = clamp01((0.18 + tw * 0.62) * visibility);
      const lw = Math.max(0.5, (0.45 + Math.min(1.3, tw) * 1.3) * scaleNorm);
      const col = resolveStrokeColor(palette, params.colorMode, sp, isAccent, alpha);
      ctx.strokeStyle = col.rgba;
      ctx.lineWidth = lw;
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.quadraticCurveTo(x1, y1, x2, y2);
      ctx.stroke();
      svg?.addPath(`M${fmt(x0)} ${fmt(y0)} Q${fmt(x1)} ${fmt(y1)} ${fmt(x2)} ${fmt(y2)}`, col.hex, lw, alpha);
      primitivesCount++;
    }
  }

  // ---------------------------------------------------------
  // 3. GENERATIVE LINE ART: Plotter Wave Engraving + Hatch
  // ---------------------------------------------------------
  else if (params.presetId === "generative-line-art") {
    const rows = Math.round((62 + densityNorm * 130) * Math.min(1.45, mult));
    const cols = Math.round(120 + detailNorm * 170);
    const waveAmp = (outH / rows) * (0.72 + (1 - structNorm) * 0.55);
    const marginX = outW * 0.03;
    const marginY = outH * 0.03;
    const drawW = outW - marginX * 2;
    const drawH = outH - marginY * 2;

    for (let r = 0; r < rows; r++) {
      if (r % 24 === 0) {
        onProgress?.({
          stageIndex: 3,
          stageLabel: "Plotting elevation scan ribbons",
          progress: 0.35 + (r / rows) * 0.42,
        });
        await yieldTask();
        checkAbort();
      }
      const baseY = marginY + (r / Math.max(1, rows - 1)) * drawH;
      let phase = r * 0.42;
      let dStr = "";

      ctx.beginPath();
      for (let c = 0; c <= cols; c++) {
        const x = marginX + (c / cols) * drawW;
        const sp = sampleField(field, x / outW, baseY / outH);
        const { visibility, boost } = evaluateSpatialWeights(x / outW, baseY / outH, params, pMask, fMask);
        const tw = toneWeight(sp.smooth, palette.isDarkCanvas) * visibility * Math.min(1.45, boost);
        phase += 0.22 + tw * (0.68 + detailNorm * 0.85);
        const y = baseY + Math.sin(phase) * (tw * waveAmp * 0.58) - tw * waveAmp * 0.42;
        if (c === 0) {
          ctx.moveTo(x, y);
          if (svg) dStr += `M${fmt(x)} ${fmt(y)}`;
        } else {
          ctx.lineTo(x, y);
          if (svg && c % 2 === 0) dStr += ` L${fmt(x)} ${fmt(y)}`;
        }
      }

      const rowSample = sampleField(field, 0.5, baseY / outH);
      const isAccent = params.colorMode === "cobalt-accent" && r % 11 === 0;
      const alpha = isAccent ? 0.65 : 0.72;
      const lw = Math.max(0.62, (0.6 + (1 - densityNorm) * 0.5) * scaleNorm);
      const col = resolveStrokeColor(palette, params.colorMode, rowSample, isAccent, alpha);
      ctx.strokeStyle = col.rgba;
      ctx.lineWidth = lw;
      ctx.stroke();
      svg?.addPath(dStr, col.hex, lw, alpha);
      primitivesCount++;
    }

    // Secondary diagonal contour hatching
    const hatchSpacing = Math.max(7, Math.round((20 - densityNorm * 11) * scaleNorm));
    const maxSpan = outW + outH;
    const spMid = sampleField(field, 0.5, 0.5);
    const colHatch = resolveStrokeColor(palette, params.colorMode, spMid, false, 0.3);
    ctx.strokeStyle = colHatch.rgba;
    ctx.lineWidth = Math.max(0.45, 0.58 * scaleNorm);

    for (let d = -outH; d < maxSpan; d += hatchSpacing) {
      let drawing = false;
      let dStr = "";
      ctx.beginPath();
      for (let y = 0; y < outH; y += Math.max(4, Math.round(8 * scaleNorm))) {
        const x = d + y * 0.65;
        if (x < 0 || x >= outW) {
          drawing = false;
          continue;
        }
        const { visibility, boost } = evaluateSpatialWeights(x / outW, y / outH, params, pMask, fMask);
        const sp = sampleField(field, x / outW, y / outH);
        const tw = toneWeight(sp.smooth, palette.isDarkCanvas) * visibility * boost;
        if (tw > 0.56) {
          if (!drawing) {
            ctx.moveTo(x, y);
            if (svg) dStr += `M${fmt(x)} ${fmt(y)}`;
            drawing = true;
          } else {
            ctx.lineTo(x, y);
            if (svg) dStr += ` L${fmt(x)} ${fmt(y)}`;
          }
          primitivesCount++;
        } else {
          drawing = false;
        }
      }
      ctx.stroke();
      if (dStr) svg?.addPath(dStr, colHatch.hex, Math.max(0.45, 0.58 * scaleNorm), 0.3);
    }
  }

  // ---------------------------------------------------------
  // 4. PARTICLE STRUCTURES: Weighted Stippling + Field Arcs
  // ---------------------------------------------------------
  else if (params.presetId === "particle-structures") {
    const targetDots = Math.round((4200 + densityNorm * 10500) * mult);
    const maxAttempts = targetDots * 4;
    const minRadius = Math.max(0.65, (0.65 + (1 - detailNorm) * 0.65) * scaleNorm);
    const maxRadius = Math.max(2.0, (2.2 + (1 - densityNorm) * 2.1) * scaleNorm);

    const anchors: Array<{ x: number; y: number; grad: number; vis: number }> = [];
    let accepted = 0;

    for (let i = 0; i < maxAttempts && accepted < targetDots; i++) {
      if (i > 0 && i % 4000 === 0) {
        onProgress?.({
          stageIndex: 3,
          stageLabel: "Sampling weighted stipple particles",
          progress: 0.35 + (accepted / targetDots) * 0.48,
        });
        await yieldTask();
        checkAbort();
      }
      const nx = rng();
      const ny = rng();
      const { visibility, boost } = evaluateSpatialWeights(nx, ny, params, pMask, fMask);
      if (rng() > visibility) continue;

      const sp = sampleField(field, nx, ny);
      const tw = toneWeight(sp.luma, palette.isDarkCanvas);
      const prob = Math.min(1, (Math.pow(tw, 1.32) * 0.85 + sp.grad * 0.55) * boost);
      if (rng() > prob) continue;

      const px = nx * outW;
      const py = ny * outH;
      const radius = minRadius + Math.pow(tw, 1.2) * (maxRadius - minRadius);
      const alpha = clamp01((0.3 + tw * 0.64) * visibility);
      const isAccent =
        params.colorMode === "cobalt-accent" ? sp.grad > 0.5 && rng() < 0.35 : false;
      const col = resolveStrokeColor(palette, params.colorMode, sp, isAccent, alpha);

      ctx.fillStyle = col.rgba;
      ctx.beginPath();
      ctx.arc(px, py, radius, 0, Math.PI * 2);
      ctx.fill();
      svg?.addCircle(px, py, radius, col.hex, alpha);

      if (sp.grad > 0.3 && anchors.length < 850 && rng() < 0.16) {
        anchors.push({ x: px, y: py, grad: sp.grad, vis: visibility });
      }
      accepted++;
      primitivesCount++;
    }

    ctx.lineWidth = Math.max(0.45, 0.56 * scaleNorm);
    for (const pt of anchors) {
      const sp = sampleField(field, pt.x / outW, pt.y / outH);
      const arcLen = (14 + pt.grad * 40) * scaleNorm;
      const cx = pt.x + sp.tx * arcLen * 0.5 - sp.ty * arcLen * 0.22;
      const cy = pt.y + sp.ty * arcLen * 0.5 + sp.tx * arcLen * 0.22;
      const ex = pt.x + sp.tx * arcLen;
      const ey = pt.y + sp.ty * arcLen;
      const alpha = 0.26 * pt.vis;
      const col = resolveStrokeColor(
        palette,
        params.colorMode,
        sp,
        params.colorMode === "cobalt-accent" && rng() < 0.45,
        alpha
      );
      ctx.strokeStyle = col.rgba;
      ctx.beginPath();
      ctx.moveTo(pt.x, pt.y);
      ctx.quadraticCurveTo(cx, cy, ex, ey);
      ctx.stroke();
      svg?.addPath(`M${fmt(pt.x)} ${fmt(pt.y)} Q${fmt(cx)} ${fmt(cy)} ${fmt(ex)} ${fmt(ey)}`, col.hex, Math.max(0.45, 0.56 * scaleNorm), alpha);
      primitivesCount++;
    }
  }

  // ---------------------------------------------------------
  // 5. GEOMETRIC ART: Exact Delaunay Triangulation Mesh
  // ---------------------------------------------------------
  else if (params.presetId === "geometric-art") {
    const vertexBudget = Math.round((360 + densityNorm * 820) * Math.min(1.4, mult));
    const pts: Point2D[] = [];
    const borderSteps = Math.max(6, Math.round(7 + densityNorm * 7));

    for (let i = 0; i <= borderSteps; i++) {
      const u = i / borderSteps;
      for (const [bx, by] of [
        [u * outW, 0],
        [u * outW, outH],
        [0, u * outH],
        [outW, u * outH],
      ]) {
        const sp = sampleField(field, bx / outW, by / outH);
        pts.push({ x: bx, y: by, r: sp.r, g: sp.g, b: sp.b, luma: sp.luma, grad: sp.grad });
      }
    }

    let attempts = 0;
    while (pts.length < vertexBudget && attempts < vertexBudget * 14) {
      attempts++;
      const nx = rng();
      const ny = rng();
      const { visibility, boost } = evaluateSpatialWeights(nx, ny, params, pMask, fMask);
      if (rng() > visibility) continue;
      const sp = sampleField(field, nx, ny);
      const prob = Math.min(1, (0.07 + Math.pow(sp.grad, 0.88) * 0.92 + (1 - structNorm) * 0.12) * boost);
      if (rng() > prob) continue;
      pts.push({ x: nx * outW, y: ny * outH, r: sp.r, g: sp.g, b: sp.b, luma: sp.luma, grad: sp.grad });
    }

    onProgress?.({ stageIndex: 3, stageLabel: "Computing Delaunay triangulation", progress: 0.56 });
    await yieldTask();
    checkAbort();

    const triangles = delaunayTriangulate(pts, outW, outH);
    const facetFillStrength = clamp01(0.26 + (1 - detailNorm) * 0.34);

    for (let t = 0; t < triangles.length; t++) {
      if (t % 300 === 0 && t > 0) {
        onProgress?.({
          stageIndex: 3,
          stageLabel: "Rendering parametric wireframe facets",
          progress: 0.65 + (t / triangles.length) * 0.25,
        });
        await yieldTask();
        checkAbort();
      }
      const tri = triangles[t];
      const A = pts[tri.a];
      const B = pts[tri.b];
      const C = pts[tri.c];
      const mx = (A.x + B.x + C.x) / 3;
      const my = (A.y + B.y + C.y) / 3;
      const { visibility } = evaluateSpatialWeights(mx / outW, my / outH, params, pMask, fMask);
      if (visibility < 0.08) continue;

      const sp = sampleField(field, mx / outW, my / outH);
      const tw = toneWeight(sp.smooth, palette.isDarkCanvas);

      let fillHex = "#000000";
      let fillAlpha = 0;
      if (params.colorMode === "full-spectral") {
        fillHex = rgbToHex(sp.r, sp.g, sp.b);
        fillAlpha = facetFillStrength * 0.62 * visibility;
      } else {
        const shade = palette.isDarkCanvas ? Math.round(16 + tw * 58) : Math.round(244 - tw * 62);
        fillHex = rgbToHex(shade, shade, shade + (palette.isDarkCanvas ? 6 : 0));
        fillAlpha = facetFillStrength * 0.42 * visibility;
      }

      const isAccent =
        params.colorMode === "cobalt-accent"
          ? sp.grad > 0.38 && rng() < 0.36
          : sp.grad > 0.56;
      const strokeAlpha = clamp01((0.18 + tw * 0.55 + sp.grad * 0.35) * visibility);
      const lw = Math.max(0.55, (isAccent ? 1.15 : 0.72) * scaleNorm);
      const col = resolveStrokeColor(palette, params.colorMode, sp, isAccent, strokeAlpha);

      ctx.beginPath();
      ctx.moveTo(A.x, A.y);
      ctx.lineTo(B.x, B.y);
      ctx.lineTo(C.x, C.y);
      ctx.closePath();
      ctx.fillStyle = rgbaStr(...hexToRgb(fillHex), fillAlpha);
      ctx.fill();
      ctx.strokeStyle = col.rgba;
      ctx.lineWidth = lw;
      ctx.stroke();

      svg?.addPolygon(
        `${fmt(A.x)},${fmt(A.y)} ${fmt(B.x)},${fmt(B.y)} ${fmt(C.x)},${fmt(C.y)}`,
        fillHex,
        fillAlpha,
        col.hex,
        lw,
        strokeAlpha
      );
      primitivesCount++;
    }
  }

  // ---------------------------------------------------------
  // 6. BOTANICAL GENERATIVE: Golden-Angle Phyllotaxis + Veins
  // ---------------------------------------------------------
  else if (params.presetId === "botanical-generative") {
    const goldenAngle = Math.PI * (3 - Math.sqrt(5));
    const seedCount = Math.round((400 + densityNorm * 1050) * mult * 0.9);
    const maxR = Math.hypot(outW, outH) * 0.54;
    const cx = outW * 0.5;
    const cy = outH * 0.5;

    for (let i = 0; i < seedCount; i++) {
      if (i % 180 === 0) {
        onProgress?.({
          stageIndex: 3,
          stageLabel: "Growing phyllotaxis vein networks",
          progress: 0.35 + (i / seedCount) * 0.52,
        });
        await yieldTask();
        checkAbort();
      }
      const r = Math.sqrt((i + 1) / seedCount) * maxR;
      const theta = i * goldenAngle + (params.seed % 628) * 0.01;
      const sx = cx + Math.cos(theta) * r;
      const sy = cy + Math.sin(theta) * r;
      if (sx < 0 || sy < 0 || sx >= outW || sy >= outH) continue;

      const { visibility, boost } = evaluateSpatialWeights(sx / outW, sy / outH, params, pMask, fMask);
      if (rng() > visibility) continue;

      const sp = sampleField(field, sx / outW, sy / outH);
      const tw = toneWeight(sp.smooth, palette.isDarkCanvas) * boost;
      if (tw + sp.grad * 0.5 < 0.16 && rng() > 0.2) continue;

      const steps = Math.round(12 + detailNorm * 22 + Math.min(1.3, tw) * 12);
      const stepLen = Math.max(2.5, (4.8 - detailNorm * 1.4) * scaleNorm);
      let px = sx;
      let py = sy;
      let vx = sp.tx;
      let vy = sp.ty;
      const alpha = clamp01((0.2 + tw * 0.55) * visibility);
      const lw = Math.max(0.5, (0.5 + Math.min(1.3, tw) * 1.05) * scaleNorm);
      const col = resolveStrokeColor(
        palette,
        params.colorMode,
        sp,
        params.colorMode === "cobalt-accent" ? sp.grad > 0.48 : false,
        alpha
      );

      ctx.strokeStyle = col.rgba;
      ctx.lineWidth = lw;
      ctx.beginPath();
      ctx.moveTo(px, py);
      let dStr = svg ? `M${fmt(px)} ${fmt(py)}` : "";

      for (let s = 0; s < steps; s++) {
        const curr = sampleField(field, px / outW, py / outH);
        const wobble = Math.sin(s * 0.45 + i) * (1 - structNorm) * 0.45;
        let nx = curr.tx + wobble * -curr.ty;
        let ny = curr.ty + wobble * curr.tx;
        if (nx * vx + ny * vy < 0) {
          nx = -nx;
          ny = -ny;
        }
        const len = Math.hypot(nx, ny) || 1;
        vx = nx / len;
        vy = ny / len;
        px += vx * stepLen;
        py += vy * stepLen;
        if (px < 0 || py < 0 || px >= outW || py >= outH) break;
        ctx.lineTo(px, py);
        if (svg && s % 2 === 0) dStr += ` L${fmt(px)} ${fmt(py)}`;
      }
      ctx.stroke();
      svg?.addPath(dStr, col.hex, lw, alpha);

      if (tw > 0.35 || sp.grad > 0.4) {
        const dotR = Math.max(0.9, (0.9 + Math.min(1.4, tw) * 2.0) * scaleNorm);
        const dotCol = resolveStrokeColor(palette, params.colorMode, sp, sp.grad > 0.45, alpha);
        ctx.fillStyle = dotCol.rgba;
        ctx.beginPath();
        ctx.arc(sx, sy, dotR, 0, Math.PI * 2);
        ctx.fill();
        svg?.addCircle(sx, sy, dotR, dotCol.hex, alpha);
      }
      primitivesCount++;
    }
  }

  // ---------------------------------------------------------
  // 7. ABSTRACT PROCEDURAL: Curl-Noise Ribbons + Moiré
  // ---------------------------------------------------------
  else if (params.presetId === "abstract-procedural") {
    const ribbons = Math.round((640 + densityNorm * 1500) * mult * 0.88);
    const steps = Math.round(26 + detailNorm * 42);
    const stepLen = Math.max(2.6, (5.8 - detailNorm * 1.6) * scaleNorm);
    const freqScale = 0.0018 + (1 - structNorm) * 0.0022;

    for (let i = 0; i < ribbons; i++) {
      if (i % 200 === 0) {
        onProgress?.({
          stageIndex: 3,
          stageLabel: "Tracing curl-noise procedural ribbons",
          progress: 0.35 + (i / ribbons) * 0.54,
        });
        await yieldTask();
        checkAbort();
      }
      let px = rng() * outW;
      let py = rng() * outH;
      const { visibility, boost } = evaluateSpatialWeights(px / outW, py / outH, params, pMask, fMask);
      if (rng() > visibility) continue;

      const origin = sampleField(field, px / outW, py / outH);
      const tw = toneWeight(origin.smooth, palette.isDarkCanvas) * boost;
      if (tw < 0.08 && rng() > 0.3) continue;

      let ldx = 1;
      let ldy = 0;
      ctx.beginPath();
      ctx.moveTo(px, py);
      let dStr = svg ? `M${fmt(px)} ${fmt(py)}` : "";

      for (let s = 0; s < steps; s++) {
        const sp = sampleField(field, px / outW, py / outH);
        const [cx, cy] = noise.curl(px * freqScale, py * freqScale);
        let vx = cx * (1 - structNorm * 0.72) + sp.tx * (structNorm * 0.72);
        let vy = cy * (1 - structNorm * 0.72) + sp.ty * (structNorm * 0.72);
        if (s > 0 && vx * ldx + vy * ldy < 0) {
          vx = -vx;
          vy = -vy;
        }
        const len = Math.hypot(vx, vy) || 1;
        ldx = vx / len;
        ldy = vy / len;
        px += ldx * stepLen;
        py += ldy * stepLen;
        if (px < 0 || py < 0 || px >= outW || py >= outH) break;
        ctx.lineTo(px, py);
        if (svg && s % 2 === 0) dStr += ` L${fmt(px)} ${fmt(py)}`;
      }

      const isAccent =
        params.colorMode === "cobalt-accent" ? i % 5 === 0 : origin.grad > 0.48;
      const alpha = clamp01((0.14 + tw * 0.54) * visibility);
      const lw = Math.max(0.6, (0.72 + Math.min(1.4, tw) * 2.0) * scaleNorm);
      const col = resolveStrokeColor(palette, params.colorMode, origin, isAccent, alpha);
      ctx.strokeStyle = col.rgba;
      ctx.lineWidth = lw;
      ctx.stroke();
      svg?.addPath(dStr, col.hex, lw, alpha);
      primitivesCount++;
    }
  }

  // ---------------------------------------------------------
  // 8. ASCII / BINARY ART: Matrix Glyph & 0/1 Luminance Map
  // ---------------------------------------------------------
  else if (params.presetId === "ascii-binary") {
    const cellPx = Math.max(6, Math.min(28, Math.round(params.asciiGridSize * scaleNorm * 1.15)));
    const charW = cellPx * 0.72;
    const charH = cellPx * 1.05;
    const cols = Math.floor(outW / charW);
    const rows = Math.floor(outH / charH);
    const offsetX = (outW - cols * charW) * 0.5;
    const offsetY = (outH - rows * charH) * 0.5 + charH * 0.8;

    const rawRamp = (params.asciiChars || DEFAULT_ASCII_RAMP).trimEnd();
    const ramp = rawRamp.length >= 2 ? rawRamp : DEFAULT_ASCII_RAMP;
    const isBinary = params.asciiMode === "binary";
    const contrast = Math.max(0.6, Math.min(2.4, params.asciiContrast || 1.25));

    ctx.font = `600 ${Math.max(6, Math.round(cellPx * 0.96))}px "JetBrains Mono", ui-monospace, monospace`;
    ctx.textBaseline = "alphabetic";
    ctx.textAlign = "center";

    for (let r = 0; r < rows; r++) {
      if (r % 16 === 0) {
        onProgress?.({
          stageIndex: 3,
          stageLabel: isBinary ? "Encoding Binary 0/1 matrix" : "Mapping ASCII tonal ramp",
          progress: 0.35 + (r / Math.max(1, rows)) * 0.58,
        });
        await yieldTask();
        checkAbort();
      }
      const py = offsetY + r * charH;
      const ny = clamp01(py / outH);
      let rowSvgBuffer = "";

      for (let c = 0; c < cols; c++) {
        const px = offsetX + (c + 0.5) * charW;
        const nx = clamp01(px / outW);
        const { visibility, boost } = evaluateSpatialWeights(nx, ny, params, pMask, fMask);

        const sp = sampleField(field, nx, ny);
        let tw = toneWeight(sp.smooth, palette.isDarkCanvas);
        // Apply adjustable contrast pivot around 0.5 + facial feature boost
        tw = clamp01((tw - 0.5) * contrast + 0.5 + sp.grad * 0.28 * (boost - 1));

        // Skip empty dark background cells when isolating person
        if (visibility < 0.08 && params.isolateBackground) {
          rowSvgBuffer += " ";
          continue;
        }

        // Density gating for sparse creative control
        if (tw < (1 - densityNorm) * 0.32 && !isBinary) {
          rowSvgBuffer += " ";
          continue;
        }

        let glyph = " ";
        if (isBinary) {
          // Use tone + deterministic edge bias to place "1" in primary contours & "0" in midtones
          if (tw < 0.14) {
            rowSvgBuffer += " ";
            continue;
          }
          glyph = tw + sp.grad * 0.25 > 0.52 || (rng() < tw * 0.35) ? "1" : "0";
        } else {
          // Dense characters at start of ramp for bright-on-dark or dark-on-light
          const idx = Math.min(ramp.length - 1, Math.max(0, Math.round((1 - tw) * (ramp.length - 1))));
          glyph = ramp[idx] ?? " ";
        }

        if (glyph === " ") {
          rowSvgBuffer += " ";
          continue;
        }

        const alpha = clamp01((0.26 + tw * 0.74) * visibility);
        const isAccent =
          sp.grad > 0.45 && (params.colorMode === "cobalt-accent" || params.colorMode === "terminal-green");
        const col = resolveStrokeColor(palette, params.colorMode, sp, isAccent, alpha);

        ctx.fillStyle = col.rgba;
        ctx.fillText(glyph, px, py);
        primitivesCount++;

        if (svg) {
          if (params.colorMode === "full-spectral" || isAccent) {
            svg.addText(px - charW * 0.32, py, glyph, col.hex, cellPx * 0.92, alpha);
          } else {
            rowSvgBuffer += glyph;
          }
        }
      }

      if (svg && rowSvgBuffer.trim().length > 0 && params.colorMode !== "full-spectral") {
        svg.addText(
          offsetX,
          py,
          rowSvgBuffer,
          palette.inkPrimary,
          cellPx * 0.92,
          0.9
        );
      }
    }
  }

  // Optional crisp Sobel/Canny contour ink pass (skipped on ASCII mode to preserve clean typography)
  if (params.useEdgeConditioning && params.presetId !== "ascii-binary") {
    onProgress?.({ stageIndex: 4, stageLabel: "Locking structural contour pass", progress: 0.94 });
    await yieldTask();
    checkAbort();
    drawEdgeContourOverlay(ctx, field, outW, outH, palette, params, pMask, fMask);
  }

  onProgress?.({ stageIndex: 4, stageLabel: "Encoding final static artwork", progress: 0.98 });
  await yieldTask();

  const blob = await canvasToBlob(canvas, "image/png");
  return {
    blob,
    width: outW,
    height: outH,
    elapsedMs: Math.round(performance.now() - startedAt),
    primitivesCount,
    svgContent: svg ? svg.build() : undefined,
  };
}
