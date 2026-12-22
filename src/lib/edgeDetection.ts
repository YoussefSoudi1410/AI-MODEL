/**
 * Real client-side Sobel / Canny-inspired edge structure extractor.
 * Generates a clean high-contrast contour map used both for live visual preview
 * and as an optional structural conditioning image sent alongside the source image.
 */

export interface EdgeMapResult {
  dataUrl: string;
  base64: string;
  mimeType: "image/png";
  edgeCoveragePct: number;
}

const MAX_EDGE_DIMENSION = 1024;

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Could not decode image for edge extraction."));
    img.src = src;
  });
}

export async function extractStructuralEdgeMap(
  sourceDataUrl: string,
  structuralPreservation: number
): Promise<EdgeMapResult> {
  const img = await loadImage(sourceDataUrl);
  const scale = Math.min(1, MAX_EDGE_DIMENSION / Math.max(img.naturalWidth, img.naturalHeight));
  const width = Math.max(64, Math.round(img.naturalWidth * scale));
  const height = Math.max(64, Math.round(img.naturalHeight * scale));

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) {
    throw new Error("Canvas 2D context is unavailable.");
  }

  ctx.drawImage(img, 0, 0, width, height);
  const srcData = ctx.getImageData(0, 0, width, height).data;
  const size = width * height;

  // 1. Luminance grayscale conversion
  const gray = new Float32Array(size);
  for (let i = 0; i < size; i++) {
    const idx = i * 4;
    gray[i] = 0.299 * srcData[idx] + 0.587 * srcData[idx + 1] + 0.114 * srcData[idx + 2];
  }

  // 2. 3x3 Gaussian blur to suppress sensor noise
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

  // 3. Sobel gradient magnitude + orientation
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

  // 4. Non-maximum suppression & adaptive threshold driven by Structural Preservation (1..100)
  // Higher structuralPreservation keeps finer structural contours (lower threshold).
  const clamped = Math.max(1, Math.min(100, structuralPreservation));
  const normScale = maxMag > 0 ? 255 / maxMag : 1;
  const highThreshold = Math.max(14, 72 - clamped * 0.56);
  const lowThreshold = highThreshold * 0.42;

  const output = ctx.createImageData(width, height);
  const out = output.data;
  let strongCount = 0;

  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const i = row + x;
      const m = mag[i] * normScale;

      if (m < lowThreshold) {
        const oi = i * 4;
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

      const oi = i * 4;
      if (m >= q && m >= r) {
        const val =
          m >= highThreshold
            ? Math.min(255, Math.round(185 + m * 0.55))
            : Math.min(180, Math.round(m * 1.15));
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

  // Paint border pixels solid dark so frame has no artifacts
  for (let x = 0; x < width; x++) {
    const top = x * 4;
    const bot = ((height - 1) * width + x) * 4;
    out[top] = out[bot] = 10;
    out[top + 1] = out[bot + 1] = 12;
    out[top + 2] = out[bot + 2] = 16;
    out[top + 3] = out[bot + 3] = 255;
  }

  ctx.putImageData(output, 0, 0);
  const dataUrl = canvas.toDataURL("image/png");
  const base64 = dataUrl.split(",")[1] ?? "";
  const edgeCoveragePct = Math.round((strongCount / Math.max(1, size)) * 1000) / 10;

  return {
    dataUrl,
    base64,
    mimeType: "image/png",
    edgeCoveragePct,
  };
}
