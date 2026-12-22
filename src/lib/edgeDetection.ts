/**
 * Worker-compatible image preprocessing & structure-map extractor.
 * Includes:
 *  - Edge-preserving fast Bilateral Filter (suppresses skin noise while preserving sharp edges)
 *  - CLAHE (Contrast Limited Adaptive Histogram Equalization, 8x8 tiles + bilinear interpolation)
 *  - Sobel gradients + Non-Maximum Suppression
 *  - 3 map modes: "edges" | "grayscale-contrast" | "inverted-depth"
 */

import type { EdgeMapMode } from "../types/studio.ts";

export interface EdgeMapOptions {
  structuralPreservation: number; // 1..100
  mapMode: EdgeMapMode;
  useBilateralFilter: boolean;
  useClahe: boolean;
}

export interface EdgeMapPixelResult {
  imageData: ImageData;
  width: number;
  height: number;
  edgeCoveragePct: number;
}

export interface EdgeMapResult {
  dataUrl: string;
  base64: string;
  mimeType: "image/png";
  edgeCoveragePct: number;
}

const MAX_EDGE_DIMENSION = 1024;

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/**
 * Fast 5x5 edge-preserving Bilateral Filter on normalized [0..255] grayscale luminance.
 * Tuned for smooth performance on dual-core CPUs (Intel i7-7500U).
 */
export function applyBilateralFilterGray(
  src: Float32Array<ArrayBufferLike>,
  width: number,
  height: number,
  sigmaSpace = 2.0,
  sigmaRange = 24.0
): Float32Array<ArrayBufferLike> {
  const out = new Float32Array(width * height);
  const radius = 2; // 5x5 kernel
  const twoSigmaSpace2 = 2 * sigmaSpace * sigmaSpace;
  const twoSigmaRange2 = 2 * sigmaRange * sigmaRange;

  // Precompute 5x5 spatial Gaussian weights
  const spatial = new Float32Array(25);
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      spatial[(dy + radius) * 5 + (dx + radius)] = Math.exp(
        -(dx * dx + dy * dy) / twoSigmaSpace2
      );
    }
  }

  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const center = src[row + x];
      let wSum = 0;
      let vSum = 0;

      for (let dy = -radius; dy <= radius; dy++) {
        const sy = y + dy < 0 ? 0 : y + dy >= height ? height - 1 : y + dy;
        const sRow = sy * width;
        const spRow = (dy + radius) * 5;
        for (let dx = -radius; dx <= radius; dx++) {
          const sx = x + dx < 0 ? 0 : x + dx >= width ? width - 1 : x + dx;
          const val = src[sRow + sx];
          const diff = val - center;
          const w = spatial[spRow + (dx + radius)] * Math.exp(-(diff * diff) / twoSigmaRange2);
          wSum += w;
          vSum += val * w;
        }
      }
      out[row + x] = wSum > 0 ? vSum / wSum : center;
    }
  }
  return out;
}

/**
 * Contrast Limited Adaptive Histogram Equalization (CLAHE) on [0..255] grayscale luminance.
 * Enhances eyes, nose, lips, and fine architectural textures locally without blowing out highlights.
 */
export function applyClaheGray(
  src: Float32Array<ArrayBufferLike>,
  width: number,
  height: number,
  tilesX = 8,
  tilesY = 8,
  clipLimitFactor = 2.2
): Float32Array<ArrayBufferLike> {
  const bins = 64; // 64 bins gives crisp tonal contrast while running 4x faster on CPU
  const scaleToBin = (bins - 1) / 255;
  const cdfs = new Array<Float32Array>(tilesX * tilesY);

  const tileW = width / tilesX;
  const tileH = height / tilesY;

  for (let ty = 0; ty < tilesY; ty++) {
    const y0 = Math.floor(ty * tileH);
    const y1 = Math.min(height, Math.ceil((ty + 1) * tileH));
    for (let tx = 0; tx < tilesX; tx++) {
      const x0 = Math.floor(tx * tileW);
      const x1 = Math.min(width, Math.ceil((tx + 1) * tileW));

      const hist = new Float32Array(bins);
      let count = 0;
      for (let y = y0; y < y1; y++) {
        const row = y * width;
        for (let x = x0; x < x1; x++) {
          const b = Math.min(bins - 1, Math.max(0, Math.round(src[row + x] * scaleToBin)));
          hist[b]++;
          count++;
        }
      }

      // Clip histogram and redistribute excess uniformly
      const clipLimit = Math.max(1, (count / bins) * clipLimitFactor);
      let excess = 0;
      for (let b = 0; b < bins; b++) {
        if (hist[b] > clipLimit) {
          excess += hist[b] - clipLimit;
          hist[b] = clipLimit;
        }
      }
      const add = excess / bins;
      const cdf = new Float32Array(bins);
      let running = 0;
      const invCount = count > 0 ? 1 / count : 0;
      for (let b = 0; b < bins; b++) {
        running += hist[b] + add;
        cdf[b] = running * invCount * 255;
      }
      cdfs[ty * tilesX + tx] = cdf;
    }
  }

  // Bilinear interpolation across neighboring tile CDFs to eliminate tile seams
  const out = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    const fy = (y + 0.5) / tileH - 0.5;
    const ty0 = Math.max(0, Math.min(tilesY - 1, Math.floor(fy)));
    const ty1 = Math.max(0, Math.min(tilesY - 1, ty0 + 1));
    const wy = clamp01(fy - ty0);
    const row = y * width;

    for (let x = 0; x < width; x++) {
      const fx = (x + 0.5) / tileW - 0.5;
      const tx0 = Math.max(0, Math.min(tilesX - 1, Math.floor(fx)));
      const tx1 = Math.max(0, Math.min(tilesX - 1, tx0 + 1));
      const wx = clamp01(fx - tx0);

      const bin = Math.min(bins - 1, Math.max(0, Math.round(src[row + x] * scaleToBin)));
      const v00 = cdfs[ty0 * tilesX + tx0][bin];
      const v10 = cdfs[ty0 * tilesX + tx1][bin];
      const v01 = cdfs[ty1 * tilesX + tx0][bin];
      const v11 = cdfs[ty1 * tilesX + tx1][bin];

      const top = v00 * (1 - wx) + v10 * wx;
      const bot = v01 * (1 - wx) + v11 * wx;
      out[row + x] = top * (1 - wy) + bot * wy;
    }
  }
  return out;
}

/**
 * Pure pixel computation usable inside both Web Workers and main thread.
 */
export function computeStructureMapPixels(
  srcImageData: ImageData,
  options: EdgeMapOptions
): EdgeMapPixelResult {
  const { width, height, data: srcData } = srcImageData;
  const size = width * height;

  // 1. CIE-601 grayscale conversion [0..255]
  let gray: Float32Array<ArrayBufferLike> = new Float32Array(size);
  for (let i = 0; i < size; i++) {
    const idx = i * 4;
    gray[i] = 0.299 * srcData[idx] + 0.587 * srcData[idx + 1] + 0.114 * srcData[idx + 2];
  }

  // 2. Edge-preserving Bilateral Filter (reduces skin noise)
  if (options.useBilateralFilter) {
    gray = applyBilateralFilterGray(gray, width, height, 2.0, 24.0);
  }

  // 3. CLAHE Adaptive Histogram Equalization (brings out eyes/nose/mouth)
  if (options.useClahe) {
    gray = applyClaheGray(gray, width, height, 8, 8, 2.2);
  }

  // Light 3x3 Gaussian smoothing before derivatives
  const blurred = new Float32Array(size);
  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const i = row + x;
      blurred[i] =
        (gray[i - width - 1] +
          2 * gray[i - width] +
          gray[i - width + 1] +
          2 * gray[i - 1] +
          4 * gray[i] +
          2 * gray[i + 1] +
          gray[i + width - 1] +
          2 * gray[i + width] +
          gray[i + width + 1]) /
        16;
    }
  }

  // Compute Sobel gradient magnitude + orientation
  const mag = new Float32Array(size);
  const dir = new Float32Array(size);
  let maxMag = 0;
  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const i = row + x;
      const gx =
        -blurred[i - width - 1] +
        blurred[i - width + 1] -
        2 * blurred[i - 1] +
        2 * blurred[i + 1] -
        blurred[i + width - 1] +
        blurred[i + width + 1];
      const gy =
        -blurred[i - width - 1] -
        2 * blurred[i - width] -
        blurred[i - width + 1] +
        blurred[i + width - 1] +
        2 * blurred[i + width] +
        blurred[i + width + 1];
      const g = Math.hypot(gx, gy);
      mag[i] = g;
      if (g > maxMag) maxMag = g;
      dir[i] = Math.atan2(gy, gx);
    }
  }

  const out = new Uint8ClampedArray(size * 4);
  const clamped = Math.max(1, Math.min(100, options.structuralPreservation));
  const normScale = maxMag > 0 ? 255 / maxMag : 1;
  let strongCount = 0;

  if (options.mapMode === "grayscale-contrast") {
    for (let i = 0; i < size; i++) {
      const v = Math.max(0, Math.min(255, Math.round(gray[i])));
      const oi = i * 4;
      out[oi] = v;
      out[oi + 1] = v;
      out[oi + 2] = v;
      out[oi + 3] = 255;
      if (mag[i] * normScale > 38) strongCount++;
    }
  } else if (options.mapMode === "inverted-depth") {
    // Pseudo-depth relief: combines inverted tonal distance with local center bias & gradient ridge
    const cx = width * 0.5;
    const cy = height * 0.48;
    const maxDist = Math.hypot(cx, cy) || 1;
    const ridgeWeight = 0.25 + (clamped / 100) * 0.4;

    for (let y = 0; y < height; y++) {
      const row = y * width;
      for (let x = 0; x < width; x++) {
        const i = row + x;
        const radial = 1 - Math.hypot(x - cx, y - cy) / maxDist;
        const invTone = (255 - blurred[i]) / 255;
        const ridge = (mag[i] * normScale) / 255;
        const depth = clamp01(invTone * 0.58 + radial * 0.34 + ridge * ridgeWeight);
        const v = Math.round(depth * 255);
        const oi = i * 4;
        out[oi] = Math.round(v * 0.86);
        out[oi + 1] = Math.round(v * 0.94);
        out[oi + 2] = v;
        out[oi + 3] = 255;
        if (ridge > 0.16) strongCount++;
      }
    }
  } else {
    // Default: Non-maximum-suppressed Sobel/Canny structural edges
    const highThreshold = Math.max(14, 74 - clamped * 0.58);
    const lowThreshold = highThreshold * 0.4;

    for (let y = 1; y < height - 1; y++) {
      const row = y * width;
      for (let x = 1; x < width - 1; x++) {
        const i = row + x;
        const m = mag[i] * normScale;
        const oi = i * 4;

        if (m < lowThreshold) {
          out[oi] = 10;
          out[oi + 1] = 12;
          out[oi + 2] = 16;
          out[oi + 3] = 255;
          continue;
        }

        const angle = ((dir[i] * 180) / Math.PI + 180) % 180;
        let q = 0;
        let r = 0;
        if (angle < 22.5 || angle >= 157.5) {
          q = mag[i + 1] * normScale;
          r = mag[i - 1] * normScale;
        } else if (angle < 67.5) {
          q = mag[i + width - 1] * normScale;
          r = mag[i - width + 1] * normScale;
        } else if (angle < 112.5) {
          q = mag[i + width] * normScale;
          r = mag[i - width] * normScale;
        } else {
          q = mag[i + width + 1] * normScale;
          r = mag[i - width - 1] * normScale;
        }

        if (m >= q && m >= r) {
          const val =
            m >= highThreshold
              ? Math.min(255, Math.round(188 + m * 0.52))
              : Math.min(182, Math.round(m * 1.15));
          if (m >= highThreshold) strongCount++;
          out[oi] = Math.round(val * 0.94);
          out[oi + 1] = Math.round(val * 0.97);
          out[oi + 2] = val;
          out[oi + 3] = 255;
        } else {
          out[oi] = 10;
          out[oi + 1] = 12;
          out[oi + 2] = 16;
          out[oi + 3] = 255;
        }
      }
    }

    // Paint clean dark borders
    for (let x = 0; x < width; x++) {
      const top = x * 4;
      const bot = ((height - 1) * width + x) * 4;
      out[top] = out[bot] = 10;
      out[top + 1] = out[bot + 1] = 12;
      out[top + 2] = out[bot + 2] = 16;
      out[top + 3] = out[bot + 3] = 255;
    }
  }

  return {
    imageData: new ImageData(out, width, height),
    width,
    height,
    edgeCoveragePct: Math.round((strongCount / Math.max(1, size)) * 1000) / 10,
  };
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Could not decode image for edge extraction."));
    img.src = src;
  });
}

/**
 * Main-thread fallback helper (used only when Web Worker / OffscreenCanvas is unavailable).
 */
export async function extractStructuralEdgeMap(
  sourceDataUrl: string,
  structuralPreservation: number,
  options?: Partial<Omit<EdgeMapOptions, "structuralPreservation">>
): Promise<EdgeMapResult> {
  const img = await loadImage(sourceDataUrl);
  const scale = Math.min(1, MAX_EDGE_DIMENSION / Math.max(img.naturalWidth, img.naturalHeight));
  const width = Math.max(64, Math.round(img.naturalWidth * scale));
  const height = Math.max(64, Math.round(img.naturalHeight * scale));

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("Canvas 2D context is unavailable.");

  ctx.drawImage(img, 0, 0, width, height);
  const srcData = ctx.getImageData(0, 0, width, height);
  const processed = computeStructureMapPixels(srcData, {
    structuralPreservation,
    mapMode: options?.mapMode ?? "edges",
    useBilateralFilter: options?.useBilateralFilter ?? true,
    useClahe: options?.useClahe ?? true,
  });

  ctx.putImageData(processed.imageData, 0, 0);
  const dataUrl = canvas.toDataURL("image/png");
  return {
    dataUrl,
    base64: dataUrl.split(",")[1] ?? "",
    mimeType: "image/png",
    edgeCoveragePct: processed.edgeCoveragePct,
  };
}
