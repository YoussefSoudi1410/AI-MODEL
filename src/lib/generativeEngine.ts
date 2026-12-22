/**
 * 100% Local Image-Processing & Procedural Generative Art Engine.
 * Zero external API calls. Operates entirely on HTML5 Canvas pixel buffers using:
 *  - CIE luminance conversion + percentile contrast normalization
 *  - Separable Gaussian smoothing
 *  - Sobel gradient magnitude / orientation
 *  - Structure Tensor smoothing -> Edge Tangent Flow (ETF) vector field
 *  - Seeded Mulberry32 PRNG for deterministic reproducible seeds
 *  - Multi-octave seeded value / curl noise
 *  - 2nd-order Runge-Kutta (RK2) streamline advection
 *  - Exact Bowyer-Watson Delaunay triangulation
 *  - Importance-sampled weighted stippling & golden-angle phyllotaxis branching
 */

import type { AspectRatioOption, GenerationParams } from "../types/studio.ts";
import { getColorModeById, getEngineModeById } from "./presets.ts";
import { resolveClosestAspectRatio } from "./imageUtils.ts";

export interface GenerativeProgress {
  stageIndex: number;
  stageLabel: string;
  progress: number; // 0 to 1
}

export interface GenerativeOutput {
  dataUrl: string;
  width: number;
  height: number;
  elapsedMs: number;
  primitivesCount: number;
}

interface ImageField {
  width: number;
  height: number;
  /** Original RGBA pixel array (for spectral sampling / low-strength blend) */
  rgba: Uint8ClampedArray;
  /** Contrast-normalized luminance [0..1] (0 = black, 1 = white) */
  luma: Float32Array;
  /** Gaussian-smoothed luminance [0..1] */
  smooth: Float32Array;
  /** Sobel gradient magnitude normalized [0..1] */
  gradMag: Float32Array;
  /** Raw Sobel derivatives */
  gx: Float32Array;
  gy: Float32Array;
  /** Smoothed Edge Tangent Flow unit vectors */
  tx: Float32Array;
  ty: Float32Array;
  /** Binary-like crisp edge strength [0..1] */
  edges: Float32Array;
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

function rgbaStr(r: number, g: number, b: number, a: number): string {
  return `rgba(${r | 0},${g | 0},${b | 0},${a.toFixed(3)})`;
}

function yieldFrame(): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, 0));
}

function loadHtmlImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Could not decode the source image."));
    img.src = src;
  });
}

function computeTargetDimensions(
  srcW: number,
  srcH: number,
  resolution: GenerationParams["outputResolution"],
  aspectOption: AspectRatioOption
): { width: number; height: number } {
  const maxEdge = resolution === "4K" ? 2800 : resolution === "2K" ? 1920 : 1200;
  if (aspectOption === "auto") {
    const scale = maxEdge / Math.max(srcW, srcH);
    return {
      width: Math.max(256, Math.round(srcW * scale)),
      height: Math.max(256, Math.round(srcH * scale)),
    };
  }
  const chosen = resolveClosestAspectRatio(srcW, srcH, aspectOption);
  const ratio = ASPECT_RATIO_VALUES[chosen];
  if (ratio >= 1) {
    return { width: maxEdge, height: Math.max(256, Math.round(maxEdge / ratio)) };
  }
  return { width: Math.max(256, Math.round(maxEdge * ratio)), height: maxEdge };
}

/**
 * Separable 1D Gaussian blur kernel on a Float32Array image buffer.
 */
function gaussianBlur(
  src: Float32Array,
  width: number,
  height: number,
  radius: number
): Float32Array {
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

  // Horizontal pass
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

  // Vertical pass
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

/**
 * Percentile contrast stretching so low-contrast photos retain full tonal dynamic range.
 */
function normalizeContrast(luma: Float32Array): Float32Array {
  const hist = new Uint32Array(256);
  const n = luma.length;
  for (let i = 0; i < n; i++) {
    const bin = Math.min(255, Math.max(0, Math.round(luma[i] * 255)));
    hist[bin]++;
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
  for (let i = 0; i < n; i++) {
    out[i] = clamp01((luma[i] - lo) * invSpan);
  }
  return out;
}

/**
 * Builds the full Image Processing analysis field (luminance, Sobel gradients,
 * smoothed Structure Tensor Edge Tangent Flow, and adaptive Canny-like contours).
 */
function analyzeImageField(
  img: HTMLImageElement,
  analysisMaxEdge: number,
  aspectOption: AspectRatioOption,
  detailLevel: number,
  structuralPreservation: number,
  tensorPasses: number
): ImageField {
  const dims = computeTargetDimensions(
    img.naturalWidth,
    img.naturalHeight,
    analysisMaxEdge > 800 ? "2K" : "1K",
    aspectOption
  );
  const scale = Math.min(1, analysisMaxEdge / Math.max(dims.width, dims.height));
  const width = Math.max(160, Math.round(dims.width * scale));
  const height = Math.max(160, Math.round(dims.height * scale));

  const work = document.createElement("canvas");
  work.width = width;
  work.height = height;
  const ctx = work.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("Canvas 2D context unavailable.");

  // Center-crop cover fit matching target aspect ratio
  const srcRatio = img.naturalWidth / Math.max(1, img.naturalHeight);
  const dstRatio = width / Math.max(1, height);
  let sx = 0;
  let sy = 0;
  let sw = img.naturalWidth;
  let sh = img.naturalHeight;
  if (srcRatio > dstRatio) {
    sw = img.naturalHeight * dstRatio;
    sx = (img.naturalWidth - sw) * 0.5;
  } else {
    sh = img.naturalWidth / dstRatio;
    sy = (img.naturalHeight - sh) * 0.5;
  }
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, width, height);

  const rgba = ctx.getImageData(0, 0, width, height).data;
  const size = width * height;
  const rawLuma = new Float32Array(size);
  for (let i = 0; i < size; i++) {
    const o = i * 4;
    rawLuma[i] = (0.299 * rgba[o] + 0.587 * rgba[o + 1] + 0.114 * rgba[o + 2]) / 255;
  }

  const luma = normalizeContrast(rawLuma);
  const blurRadius = Math.max(1, Math.round(4 - (detailLevel / 100) * 2.6));
  const smooth = gaussianBlur(luma, width, height, blurRadius);

  // Sobel gradients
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

  // Structure Tensor smoothing (Jxx = gx^2, Jxy = gx*gy, Jyy = gy^2)
  // Smooths orientation cleanly without canceling opposite gradient signs!
  let jxx: Float32Array<ArrayBufferLike> = new Float32Array(size);
  let jxy: Float32Array<ArrayBufferLike> = new Float32Array(size);
  let jyy: Float32Array<ArrayBufferLike> = new Float32Array(size);
  for (let i = 0; i < size; i++) {
    jxx[i] = gx[i] * gx[i];
    jxy[i] = gx[i] * gy[i];
    jyy[i] = gy[i] * gy[i];
  }

  const tensorRadius = Math.max(2, Math.round(5 - (structuralPreservation / 100) * 2));
  for (let p = 0; p < tensorPasses; p++) {
    jxx = gaussianBlur(jxx, width, height, tensorRadius);
    jxy = gaussianBlur(jxy, width, height, tensorRadius);
    jyy = gaussianBlur(jyy, width, height, tensorRadius);
  }

  // Extract dominant eigenvector (minimum eigenvalue direction = edge tangent!)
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
    // Rotate gradient eigenvector by 90 deg to obtain tangent along contour
    const len = Math.hypot(vx, vy);
    tx[i] = -vy / len;
    ty[i] = vx / len;
  }

  // Adaptive non-maximum suppression edge mask for crisp structural ink passes
  const edges = new Float32Array(size);
  const thresh = Math.max(0.06, 0.34 - (structuralPreservation / 100) * 0.24);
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

/**
 * Computes visual ink tone weight [0..1] adapted for dark vs light paper.
 * Dark canvas highlights bright features with bright ink; light canvas draws dark shadows with dark ink.
 */
function toneWeight(luma: number, isDarkCanvas: boolean): number {
  return isDarkCanvas ? clamp01(luma) : clamp01(1 - luma);
}

/**
 * Seeded smooth 2D value noise + curl vector helper.
 */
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
    0.58 * sample(x, y) + 0.28 * sample(x * 2.03 + 11.7, y * 2.03 - 5.1) + 0.14 * sample(x * 4.11 - 3.2, y * 4.11 + 8.9);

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
 * Adds subtle archival rag/matte paper grain so generated artwork feels tactile and printed.
 */
function paintPaperBackground(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  bgHex: string,
  isDark: boolean,
  rng: () => number
) {
  ctx.fillStyle = bgHex;
  ctx.fillRect(0, 0, width, height);

  // Subtle vignette depth
  const grad = ctx.createRadialGradient(
    width * 0.5,
    height * 0.5,
    Math.min(width, height) * 0.2,
    width * 0.5,
    height * 0.5,
    Math.max(width, height) * 0.72
  );
  grad.addColorStop(0, isDark ? "rgba(255,255,255,0.025)" : "rgba(255,255,255,0.18)");
  grad.addColorStop(1, isDark ? "rgba(0,0,0,0.22)" : "rgba(20,18,14,0.06)");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, width, height);

  // Sparse archival fiber speckles
  const speckCount = Math.min(2800, Math.round((width * height) / 700));
  ctx.fillStyle = isDark ? "rgba(255,255,255,0.028)" : "rgba(30,25,20,0.032)";
  for (let i = 0; i < speckCount; i++) {
    const x = rng() * width;
    const y = rng() * height;
    const s = 0.8 + rng() * 1.4;
    ctx.fillRect(x, y, s, s);
  }
}

/**
 * Crisp Canny-like edge contour ink overlay controlled by structuralPreservation.
 */
function drawEdgeContourOverlay(
  ctx: CanvasRenderingContext2D,
  field: ImageField,
  outW: number,
  outH: number,
  palette: ReturnType<typeof getColorModeById>,
  colorMode: GenerationParams["colorMode"],
  strengthFactor: number
) {
  if (strengthFactor <= 0.05) return;
  const accentRgb = hexToRgb(colorMode === "cobalt-accent" ? palette.inkAccent : palette.inkPrimary);
  const stepX = outW / field.width;
  const stepY = outH / field.height;
  const strokeSize = Math.max(1, Math.min(outW, outH) / 680);

  ctx.lineCap = "round";
  ctx.lineWidth = strokeSize;

  for (let y = 1; y < field.height - 1; y += 1) {
    const row = y * field.width;
    for (let x = 1; x < field.width - 1; x += 1) {
      const e = field.edges[row + x];
      if (e < 0.14) continue;
      const alpha = clamp01(e * 0.55 * strengthFactor);
      if (colorMode === "full-spectral") {
        const o = (row + x) * 4;
        ctx.fillStyle = rgbaStr(
          Math.min(255, field.rgba[o] + 35),
          Math.min(255, field.rgba[o + 1] + 35),
          Math.min(255, field.rgba[o + 2] + 35),
          alpha
        );
      } else {
        ctx.fillStyle = rgbaStr(accentRgb[0], accentRgb[1], accentRgb[2], alpha);
      }
      ctx.fillRect(x * stepX, y * stepY, strokeSize * 1.15, strokeSize * 1.15);
    }
  }
}

function resolveStrokeColor(
  palette: ReturnType<typeof getColorModeById>,
  colorMode: GenerationParams["colorMode"],
  sampled: { r: number; g: number; b: number; grad: number },
  useAccent: boolean,
  alpha: number
): string {
  if (colorMode === "full-spectral") {
    const lift = palette.isDarkCanvas ? 28 : -18;
    const r = Math.max(0, Math.min(255, sampled.r + lift));
    const g = Math.max(0, Math.min(255, sampled.g + lift));
    const b = Math.max(0, Math.min(255, sampled.b + lift));
    return rgbaStr(r, g, b, alpha);
  }
  const rgb = hexToRgb(useAccent ? palette.inkAccent : palette.inkPrimary);
  return rgbaStr(rgb[0], rgb[1], rgb[2], alpha);
}

/**
 * Exact Bowyer-Watson Delaunay triangulation for Geometric Art preset.
 */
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
      if (circumcircleContains(pts, triangles[t], p.x, p.y)) {
        bad.push(triangles[t]);
      } else {
        good.push(triangles[t]);
      }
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
      if (count === 1) {
        good.push({ a: u, b: v, c: pi });
      }
    }
    triangles = good;
  }

  return triangles.filter((t) => t.a < s0 && t.b < s0 && t.c < s0);
}

/**
 * Main asynchronous generative pipeline entry point.
 */
export async function runGenerativePipeline(
  sourceDataUrl: string,
  params: GenerationParams,
  onProgress?: (info: GenerativeProgress) => void,
  signal?: AbortSignal
): Promise<GenerativeOutput> {
  const startedAt = performance.now();
  const checkAbort = () => {
    if (signal?.aborted) {
      throw new DOMException("Generation cancelled by user.", "AbortError");
    }
  };

  onProgress?.({ stageIndex: 0, stageLabel: "Decoding & normalizing luminance", progress: 0.08 });
  const img = await loadHtmlImage(sourceDataUrl);
  checkAbort();

  const engineMode = getEngineModeById(params.engineMode);
  const palette = getColorModeById(params.colorMode);
  const rng = createRng(params.seed);
  const noise = createValueNoise(params.seed);

  const outDims = computeTargetDimensions(
    img.naturalWidth,
    img.naturalHeight,
    params.outputResolution,
    params.aspectRatio
  );
  const { width: outW, height: outH } = outDims;
  const scaleNorm = Math.min(outW, outH) / 1000;

  onProgress?.({ stageIndex: 1, stageLabel: "Computing Sobel & Structure Tensor field", progress: 0.22 });
  await yieldFrame();
  checkAbort();

  const analysisEdge = params.engineMode === "archival-local" ? 560 : 440;
  const field = analyzeImageField(
    img,
    analysisEdge,
    params.aspectRatio,
    params.detailLevel,
    params.structuralPreservation,
    engineMode.tensorPasses
  );
  checkAbort();

  const canvas = document.createElement("canvas");
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 2D context unavailable.");

  // Paint tactile archival background
  paintPaperBackground(ctx, outW, outH, palette.background, palette.isDarkCanvas, rng);

  // If Generation Strength < 0.96, gently blend preserved tonal underpainting
  const underpaintAlpha = Math.max(0, (1 - params.strength) * 0.62);
  if (underpaintAlpha > 0.02) {
    ctx.save();
    ctx.globalAlpha = underpaintAlpha;
    if (!palette.isDarkCanvas) ctx.filter = "grayscale(65%) contrast(1.08)";
    else ctx.filter = "brightness(0.85) contrast(1.12)";
    const srcRatio = img.naturalWidth / Math.max(1, img.naturalHeight);
    const dstRatio = outW / Math.max(1, outH);
    let sx = 0, sy = 0, sw = img.naturalWidth, sh = img.naturalHeight;
    if (srcRatio > dstRatio) {
      sw = img.naturalHeight * dstRatio;
      sx = (img.naturalWidth - sw) * 0.5;
    } else {
      sh = img.naturalWidth / dstRatio;
      sy = (img.naturalHeight - sh) * 0.5;
    }
    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, outW, outH);
    ctx.restore();
  }

  const densityNorm = params.lineDensity / 100;
  const detailNorm = params.detailLevel / 100;
  const structNorm = params.structuralPreservation / 100;
  const mult = engineMode.strokeMultiplier;

  let primitivesCount = 0;

  onProgress?.({ stageIndex: 2, stageLabel: "Synthesizing procedural linework", progress: 0.42 });
  await yieldFrame();
  checkAbort();

  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  // ---------------------------------------------------------
  // 1. ORGANIC FLOW: Structure-Tensor ETF + RK2 Streamlines
  // ---------------------------------------------------------
  if (params.presetId === "organic-flow") {
    const totalLines = Math.round((1100 + densityNorm * 2800) * mult);
    const maxSteps = Math.round(22 + detailNorm * 42);
    const stepLen = Math.max(2.2, (5.2 - detailNorm * 2.2) * scaleNorm);
    const chunkSize = 260;

    for (let i = 0; i < totalLines; i++) {
      if (i > 0 && i % chunkSize === 0) {
        onProgress?.({
          stageIndex: 3,
          stageLabel: "Advecting flow-field streamlines",
          progress: 0.42 + (i / totalLines) * 0.45,
        });
        await yieldFrame();
        checkAbort();
      }

      // Importance sampling biased toward expressive tone and edges
      let nx = rng();
      let ny = rng();
      let sample = sampleField(field, nx, ny);
      let weight = toneWeight(sample.smooth, palette.isDarkCanvas) * 0.72 + sample.grad * 0.55;
      if (rng() > weight + 0.14) {
        nx = rng();
        ny = rng();
        sample = sampleField(field, nx, ny);
        weight = toneWeight(sample.smooth, palette.isDarkCanvas) * 0.72 + sample.grad * 0.55;
      }
      if (weight < 0.08 && rng() > 0.25) continue;

      const pts: Array<[number, number]> = [];
      let cx = nx * outW;
      let cy = ny * outH;
      let prevDx = sample.tx;
      let prevDy = sample.ty;

      // Forward + backward trace along Edge Tangent Flow using RK2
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

          // RK2 midpoint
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
          ? sample.grad > 0.46 && rng() < 0.34
          : sample.grad > 0.55;
      const alpha = clamp01(0.16 + weight * 0.62);
      ctx.strokeStyle = resolveStrokeColor(palette, params.colorMode, sample, isAccent, alpha);
      ctx.lineWidth = Math.max(0.55, (0.55 + weight * 1.45) * scaleNorm);

      ctx.beginPath();
      ctx.moveTo(pts[0][0], pts[0][1]);
      for (let k = 1; k < pts.length - 1; k++) {
        const mx = (pts[k][0] + pts[k + 1][0]) * 0.5;
        const my = (pts[k][1] + pts[k + 1][1]) * 0.5;
        ctx.quadraticCurveTo(pts[k][0], pts[k][1], mx, my);
      }
      ctx.stroke();
      primitivesCount++;
    }
  }

  // ---------------------------------------------------------
  // 2. MATHEMATICAL CURVES: Harmonic Contours + Ruled Bézier
  // ---------------------------------------------------------
  else if (params.presetId === "mathematical-curves") {
    const numCurves = Math.round((95 + densityNorm * 165) * mult * 0.85);
    const freq = 2.4 + detailNorm * 5.2;
    const phaseBase = rng() * Math.PI * 2;
    const maxOffset = (18 + (1 - structNorm) * 28 + detailNorm * 16) * scaleNorm;

    // Layer A: Concentric subject-guided harmonic ellipses
    const cx = outW * (0.48 + (rng() - 0.5) * 0.06);
    const cy = outH * (0.48 + (rng() - 0.5) * 0.06);
    const maxRad = Math.hypot(outW, outH) * 0.58;
    const ringCount = Math.round(numCurves * 0.62);

    for (let r = 0; r < ringCount; r++) {
      if (r % 25 === 0) {
        onProgress?.({
          stageIndex: 3,
          stageLabel: "Plotting harmonic Bézier envelopes",
          progress: 0.42 + (r / ringCount) * 0.28,
        });
        await yieldFrame();
        checkAbort();
      }
      const radius = (r / ringCount) * maxRad + 8 * scaleNorm;
      const segments = Math.round(140 + detailNorm * 120);
      ctx.beginPath();
      let prevX = 0;
      let prevY = 0;

      for (let s = 0; s <= segments; s++) {
        const ang = (s / segments) * Math.PI * 2;
        const bx = cx + Math.cos(ang) * radius;
        const by = cy + Math.sin(ang) * radius;
        const sp = sampleField(field, bx / outW, by / outH);
        const tw = toneWeight(sp.smooth, palette.isDarkCanvas);
        const harmonic =
          Math.sin(ang * freq + phaseBase + r * 0.08) * (tw * maxOffset * 0.55) +
          sp.grad * maxOffset * 0.48;
        const px = bx + Math.cos(ang) * harmonic;
        const py = by + Math.sin(ang) * harmonic;
        if (s === 0) ctx.moveTo(px, py);
        else {
          ctx.quadraticCurveTo(prevX, prevY, (prevX + px) * 0.5, (prevY + py) * 0.5);
        }
        prevX = px;
        prevY = py;
      }

      const midSample = sampleField(field, 0.5, 0.5);
      const isAccent = r % 9 === 0 && params.colorMode === "cobalt-accent";
      ctx.strokeStyle = resolveStrokeColor(palette, params.colorMode, midSample, isAccent, isAccent ? 0.55 : 0.24);
      ctx.lineWidth = Math.max(0.55, (isAccent ? 1.15 : 0.72) * scaleNorm);
      ctx.stroke();
      primitivesCount++;
    }

    // Layer B: Sweeping tangent Bézier ribbons locking tightly onto image contours
    const ribbonCount = Math.round((850 + densityNorm * 1700) * mult * 0.8);
    for (let i = 0; i < ribbonCount; i++) {
      if (i % 250 === 0) {
        onProgress?.({
          stageIndex: 3,
          stageLabel: "Refining ruled spline curves",
          progress: 0.7 + (i / ribbonCount) * 0.2,
        });
        await yieldFrame();
        checkAbort();
      }
      const nx = rng();
      const ny = rng();
      const sp = sampleField(field, nx, ny);
      const tw = toneWeight(sp.smooth, palette.isDarkCanvas);
      if (tw + sp.grad * 0.65 < 0.2 && rng() > 0.15) continue;

      const x0 = nx * outW;
      const y0 = ny * outH;
      const span = (26 + tw * 58 + detailNorm * 24) * scaleNorm;
      const bend = (sp.grad * 22 + 8) * scaleNorm * (rng() < 0.5 ? 1 : -1);
      const x1 = x0 + sp.tx * span * 0.5 - sp.ty * bend;
      const y1 = y0 + sp.ty * span * 0.5 + sp.tx * bend;
      const x2 = x0 + sp.tx * span;
      const y2 = y0 + sp.ty * span;

      const isAccent =
        params.colorMode === "cobalt-accent" ? sp.grad > 0.45 && rng() < 0.4 : sp.grad > 0.52;
      ctx.strokeStyle = resolveStrokeColor(
        palette,
        params.colorMode,
        sp,
        isAccent,
        clamp01(0.2 + tw * 0.68)
      );
      ctx.lineWidth = Math.max(0.5, (0.45 + tw * 1.35) * scaleNorm);
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.quadraticCurveTo(x1, y1, x2, y2);
      ctx.stroke();
      primitivesCount++;
    }
  }

  // ---------------------------------------------------------
  // 3. GENERATIVE LINE ART: Plotter Wave Engraving + Hatch
  // ---------------------------------------------------------
  else if (params.presetId === "generative-line-art") {
    const rows = Math.round((64 + densityNorm * 140) * Math.min(1.5, mult));
    const cols = Math.round(130 + detailNorm * 190);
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
          progress: 0.42 + (r / rows) * 0.36,
        });
        await yieldFrame();
        checkAbort();
      }
      const baseY = marginY + (r / Math.max(1, rows - 1)) * drawH;
      let phase = r * 0.42;

      ctx.beginPath();
      for (let c = 0; c <= cols; c++) {
        const u = c / cols;
        const x = marginX + u * drawW;
        const sp = sampleField(field, x / outW, baseY / outH);
        const tw = toneWeight(sp.smooth, palette.isDarkCanvas);
        phase += 0.22 + tw * (0.7 + detailNorm * 0.85);
        const dy = Math.sin(phase) * (tw * waveAmp * 0.62) - tw * waveAmp * 0.45;
        const y = baseY + dy;
        if (c === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }

      const rowSample = sampleField(field, 0.5, baseY / outH);
      const isAccent = params.colorMode === "cobalt-accent" && r % 11 === 0;
      ctx.strokeStyle = resolveStrokeColor(
        palette,
        params.colorMode,
        rowSample,
        isAccent,
        isAccent ? 0.65 : 0.72
      );
      ctx.lineWidth = Math.max(0.65, (0.62 + (1 - densityNorm) * 0.55) * scaleNorm);
      ctx.stroke();
      primitivesCount++;
    }

    // Secondary crisp diagonal contour cross-hatching in deep shadow/bright zones
    const hatchSpacing = Math.max(6, Math.round((19 - densityNorm * 11) * scaleNorm));
    const maxSpan = outW + outH;
    ctx.lineWidth = Math.max(0.45, 0.62 * scaleNorm);
    for (let d = -outH; d < maxSpan; d += hatchSpacing) {
      let drawing = false;
      ctx.beginPath();
      for (let y = 0; y < outH; y += Math.max(4, Math.round(7 * scaleNorm))) {
        const x = d + y * 0.65;
        if (x < 0 || x >= outW) {
          drawing = false;
          continue;
        }
        const sp = sampleField(field, x / outW, y / outH);
        const tw = toneWeight(sp.smooth, palette.isDarkCanvas);
        if (tw > 0.56) {
          if (!drawing) {
            ctx.moveTo(x, y);
            drawing = true;
          } else {
            ctx.lineTo(x, y);
          }
          primitivesCount++;
        } else {
          drawing = false;
        }
      }
      const spMid = sampleField(field, 0.5, 0.5);
      ctx.strokeStyle = resolveStrokeColor(palette, params.colorMode, spMid, false, 0.34);
      ctx.stroke();
    }
  }

  // ---------------------------------------------------------
  // 4. PARTICLE STRUCTURES: Weighted Stippling + Field Arcs
  // ---------------------------------------------------------
  else if (params.presetId === "particle-structures") {
    const targetDots = Math.round((4500 + densityNorm * 11500) * mult);
    const maxAttempts = targetDots * 4;
    const minRadius = Math.max(0.65, (0.65 + (1 - detailNorm) * 0.7) * scaleNorm);
    const maxRadius = Math.max(2.0, (2.2 + (1 - densityNorm) * 2.2) * scaleNorm);

    const anchors: Array<{ x: number; y: number; grad: number; r: number; g: number; b: number }> = [];
    let accepted = 0;

    for (let i = 0; i < maxAttempts && accepted < targetDots; i++) {
      if (i > 0 && i % 4000 === 0) {
        onProgress?.({
          stageIndex: 3,
          stageLabel: "Sampling weighted particle stipple field",
          progress: 0.42 + (accepted / targetDots) * 0.42,
        });
        await yieldFrame();
        checkAbort();
      }
      const nx = rng();
      const ny = rng();
      const sp = sampleField(field, nx, ny);
      const tw = toneWeight(sp.luma, palette.isDarkCanvas);
      const prob = Math.pow(tw, 1.35) * 0.85 + sp.grad * 0.55;
      if (rng() > prob) continue;

      const px = nx * outW;
      const py = ny * outH;
      const radius = minRadius + Math.pow(tw, 1.2) * (maxRadius - minRadius);
      const alpha = clamp01(0.32 + tw * 0.62);
      const isAccent =
        params.colorMode === "cobalt-accent" ? sp.grad > 0.5 && rng() < 0.35 : false;

      ctx.fillStyle = resolveStrokeColor(palette, params.colorMode, sp, isAccent, alpha);
      ctx.beginPath();
      ctx.arc(px, py, radius, 0, Math.PI * 2);
      ctx.fill();

      // Store high-gradient points for delicate orbital field arcs
      if (sp.grad > 0.3 && anchors.length < 950 && rng() < 0.16) {
        anchors.push({ x: px, y: py, grad: sp.grad, r: sp.r, g: sp.g, b: sp.b });
      }
      accepted++;
      primitivesCount++;
    }

    // Subtle curved tangent whiskers / constellation field lines
    ctx.lineWidth = Math.max(0.45, 0.58 * scaleNorm);
    for (const pt of anchors) {
      const sp = sampleField(field, pt.x / outW, pt.y / outH);
      const arcLen = (14 + pt.grad * 42) * scaleNorm;
      const cx = pt.x + sp.tx * arcLen * 0.5 - sp.ty * arcLen * 0.22;
      const cy = pt.y + sp.ty * arcLen * 0.5 + sp.tx * arcLen * 0.22;
      const ex = pt.x + sp.tx * arcLen;
      const ey = pt.y + sp.ty * arcLen;
      ctx.strokeStyle = resolveStrokeColor(
        palette,
        params.colorMode,
        sp,
        params.colorMode === "cobalt-accent" && rng() < 0.45,
        0.28
      );
      ctx.beginPath();
      ctx.moveTo(pt.x, pt.y);
      ctx.quadraticCurveTo(cx, cy, ex, ey);
      ctx.stroke();
      primitivesCount++;
    }
  }

  // ---------------------------------------------------------
  // 5. GEOMETRIC ART: Exact Delaunay Triangulation Mesh
  // ---------------------------------------------------------
  else if (params.presetId === "geometric-art") {
    const vertexBudget = Math.round((380 + densityNorm * 950) * Math.min(1.5, mult));
    const pts: Point2D[] = [];

    // Lock clean border corners & frame anchors
    const borderSteps = Math.max(6, Math.round(8 + densityNorm * 8));
    for (let i = 0; i <= borderSteps; i++) {
      const u = i / borderSteps;
      const samples = [
        [u * outW, 0],
        [u * outW, outH],
        [0, u * outH],
        [outW, u * outH],
      ];
      for (const [bx, by] of samples) {
        const sp = sampleField(field, bx / outW, by / outH);
        pts.push({ x: bx, y: by, r: sp.r, g: sp.g, b: sp.b, luma: sp.luma, grad: sp.grad });
      }
    }

    // Importance-sampled interior vertices biased strongly toward sharp gradients / edges
    let attempts = 0;
    while (pts.length < vertexBudget && attempts < vertexBudget * 14) {
      attempts++;
      const nx = rng();
      const ny = rng();
      const sp = sampleField(field, nx, ny);
      const prob = 0.08 + Math.pow(sp.grad, 0.9) * 0.92 + (1 - structNorm) * 0.12;
      if (rng() > prob) continue;
      pts.push({
        x: nx * outW,
        y: ny * outH,
        r: sp.r,
        g: sp.g,
        b: sp.b,
        luma: sp.luma,
        grad: sp.grad,
      });
    }

    onProgress?.({ stageIndex: 3, stageLabel: "Computing Delaunay triangulation", progress: 0.6 });
    await yieldFrame();
    checkAbort();

    const triangles = delaunayTriangulate(pts, outW, outH);
    const facetFillStrength = clamp01(0.28 + (1 - detailNorm) * 0.35);

    for (let t = 0; t < triangles.length; t++) {
      if (t % 300 === 0 && t > 0) {
        onProgress?.({
          stageIndex: 3,
          stageLabel: "Rendering parametric wireframe facets",
          progress: 0.68 + (t / triangles.length) * 0.22,
        });
        await yieldFrame();
        checkAbort();
      }
      const tri = triangles[t];
      const A = pts[tri.a];
      const B = pts[tri.b];
      const C = pts[tri.c];
      const mx = (A.x + B.x + C.x) / 3;
      const my = (A.y + B.y + C.y) / 3;
      const sp = sampleField(field, mx / outW, my / outH);
      const tw = toneWeight(sp.smooth, palette.isDarkCanvas);

      ctx.beginPath();
      ctx.moveTo(A.x, A.y);
      ctx.lineTo(B.x, B.y);
      ctx.lineTo(C.x, C.y);
      ctx.closePath();

      // Subtle architectural facet plane shading
      if (params.colorMode === "full-spectral") {
        ctx.fillStyle = rgbaStr(sp.r, sp.g, sp.b, facetFillStrength * 0.65);
      } else {
        const shade = palette.isDarkCanvas
          ? Math.round(16 + tw * 58)
          : Math.round(244 - tw * 62);
        ctx.fillStyle = rgbaStr(shade, shade, shade + (palette.isDarkCanvas ? 6 : 0), facetFillStrength * 0.42);
      }
      ctx.fill();

      const isAccent =
        params.colorMode === "cobalt-accent"
          ? sp.grad > 0.38 && rng() < 0.36
          : sp.grad > 0.56;
      ctx.strokeStyle = resolveStrokeColor(
        palette,
        params.colorMode,
        sp,
        isAccent,
        clamp01(0.2 + tw * 0.55 + sp.grad * 0.35)
      );
      ctx.lineWidth = Math.max(0.55, (isAccent ? 1.15 : 0.72) * scaleNorm);
      ctx.stroke();
      primitivesCount++;
    }
  }

  // ---------------------------------------------------------
  // 6. BOTANICAL GENERATIVE: Golden-Angle Phyllotaxis + Veins
  // ---------------------------------------------------------
  else if (params.presetId === "botanical-generative") {
    const goldenAngle = Math.PI * (3 - Math.sqrt(5)); // 137.50776 deg
    const seedCount = Math.round((420 + densityNorm * 1150) * mult * 0.9);
    const maxR = Math.hypot(outW, outH) * 0.54;
    const cx = outW * 0.5;
    const cy = outH * 0.5;

    for (let i = 0; i < seedCount; i++) {
      if (i % 180 === 0) {
        onProgress?.({
          stageIndex: 3,
          stageLabel: "Growing phyllotaxis vein networks",
          progress: 0.42 + (i / seedCount) * 0.44,
        });
        await yieldFrame();
        checkAbort();
      }
      const r = Math.sqrt((i + 1) / seedCount) * maxR;
      const theta = i * goldenAngle + (params.seed % 628) * 0.01;
      const sx = cx + Math.cos(theta) * r;
      const sy = cy + Math.sin(theta) * r;
      if (sx < 0 || sy < 0 || sx >= outW || sy >= outH) continue;

      const sp = sampleField(field, sx / outW, sy / outH);
      const tw = toneWeight(sp.smooth, palette.isDarkCanvas);
      if (tw + sp.grad * 0.5 < 0.16 && rng() > 0.2) continue;

      // Grow organic curved stem / vein spline following local edge tangents
      const steps = Math.round(12 + detailNorm * 24 + tw * 14);
      const stepLen = Math.max(2.5, (4.8 - detailNorm * 1.4) * scaleNorm);
      let px = sx;
      let py = sy;
      let vx = sp.tx;
      let vy = sp.ty;

      ctx.strokeStyle = resolveStrokeColor(
        palette,
        params.colorMode,
        sp,
        params.colorMode === "cobalt-accent" ? sp.grad > 0.48 : false,
        clamp01(0.22 + tw * 0.58)
      );
      ctx.lineWidth = Math.max(0.5, (0.52 + tw * 1.1) * scaleNorm);
      ctx.beginPath();
      ctx.moveTo(px, py);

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
      }
      ctx.stroke();

      // Botanical stipple node at origin of strong veins
      if (tw > 0.35 || sp.grad > 0.4) {
        const dotR = Math.max(0.9, (0.9 + tw * 2.2) * scaleNorm);
        ctx.fillStyle = resolveStrokeColor(
          palette,
          params.colorMode,
          sp,
          sp.grad > 0.45,
          clamp01(0.38 + tw * 0.55)
        );
        ctx.beginPath();
        ctx.arc(sx, sy, dotR, 0, Math.PI * 2);
        ctx.fill();
      }
      primitivesCount++;
    }
  }

  // ---------------------------------------------------------
  // 7. ABSTRACT PROCEDURAL: Curl-Noise Ribbons + Moiré Arcs
  // ---------------------------------------------------------
  else {
    const ribbons = Math.round((680 + densityNorm * 1650) * mult * 0.9);
    const steps = Math.round(28 + detailNorm * 46);
    const stepLen = Math.max(2.6, (5.8 - detailNorm * 1.6) * scaleNorm);
    const freqScale = 0.0018 + (1 - structNorm) * 0.0022;

    for (let i = 0; i < ribbons; i++) {
      if (i % 200 === 0) {
        onProgress?.({
          stageIndex: 3,
          stageLabel: "Tracing curl-noise procedural ribbons",
          progress: 0.42 + (i / ribbons) * 0.46,
        });
        await yieldFrame();
        checkAbort();
      }
      let px = rng() * outW;
      let py = rng() * outH;
      const origin = sampleField(field, px / outW, py / outH);
      const tw = toneWeight(origin.smooth, palette.isDarkCanvas);
      if (tw < 0.08 && rng() > 0.35) continue;

      let ldx = 1;
      let ldy = 0;
      ctx.beginPath();
      ctx.moveTo(px, py);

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
      }

      const isAccent =
        params.colorMode === "cobalt-accent" ? i % 5 === 0 : origin.grad > 0.48;
      ctx.strokeStyle = resolveStrokeColor(
        palette,
        params.colorMode,
        origin,
        isAccent,
        clamp01(0.14 + tw * 0.56)
      );
      ctx.lineWidth = Math.max(0.6, (0.75 + tw * 2.2) * scaleNorm);
      ctx.stroke();
      primitivesCount++;
    }
  }

  // Optional crisp structural contour conditioning pass (like ControlNet Canny lock)
  if (params.useEdgeConditioning) {
    onProgress?.({ stageIndex: 4, stageLabel: "Locking structural contour pass", progress: 0.92 });
    await yieldFrame();
    checkAbort();
    drawEdgeContourOverlay(
      ctx,
      field,
      outW,
      outH,
      palette,
      params.colorMode,
      params.structuralPreservation / 100
    );
  }

  onProgress?.({ stageIndex: 4, stageLabel: "Encoding final static artwork", progress: 0.98 });
  await yieldFrame();
  const dataUrl = canvas.toDataURL("image/png");

  return {
    dataUrl,
    width: outW,
    height: outH,
    elapsedMs: Math.round(performance.now() - startedAt),
    primitivesCount,
  };
}
