import type { AspectRatioOption, SourceImageMeta } from "../types/studio.ts";

export const ALLOWED_IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
]);

export const MAX_UPLOAD_BYTES = 15 * 1024 * 1024; // 15 MB

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / Math.pow(1024, idx);
  return `${value >= 10 || idx === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[idx]}`;
}

export function computeAspectLabel(width: number, height: number): string {
  if (!width || !height) return "—";
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
  const divisor = gcd(width, height);
  const rw = width / divisor;
  const rh = height / divisor;
  if (rw <= 21 && rh <= 21) return `${rw}:${rh}`;
  return `${(width / height).toFixed(2)}:1`;
}

export function resolveClosestAspectRatio(
  width: number,
  height: number,
  preferred: AspectRatioOption
): Exclude<AspectRatioOption, "auto"> {
  if (preferred !== "auto") return preferred;
  const ratio = width / Math.max(1, height);
  const candidates: Array<{ label: Exclude<AspectRatioOption, "auto">; value: number }> = [
    { label: "1:1", value: 1 },
    { label: "4:3", value: 4 / 3 },
    { label: "3:4", value: 3 / 4 },
    { label: "3:2", value: 3 / 2 },
    { label: "2:3", value: 2 / 3 },
    { label: "16:9", value: 16 / 9 },
    { label: "9:16", value: 9 / 16 },
  ];
  let best = candidates[0];
  let minDiff = Math.abs(ratio - best.value);
  for (const candidate of candidates) {
    const diff = Math.abs(ratio - candidate.value);
    if (diff < minDiff) {
      minDiff = diff;
      best = candidate;
    }
  }
  return best.label;
}

export function splitDataUrl(dataUrl: string): { mimeType: string; base64: string } {
  const match = /^data:([^;]+);base64,(.+)$/.exec(dataUrl);
  if (!match) {
    throw new Error("Invalid image data URL format.");
  }
  return { mimeType: match[1], base64: match[2] };
}

export async function readImageFile(file: File): Promise<{ dataUrl: string; meta: SourceImageMeta }> {
  if (!ALLOWED_IMAGE_MIME_TYPES.has(file.type)) {
    throw new Error("Unsupported file format. Please upload a PNG, JPEG, or WebP image.");
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    throw new Error("Image exceeds the 15 MB limit. Please resize or compress it before uploading.");
  }

  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error("Could not read uploaded file."));
    };
    reader.onerror = () => reject(new Error("Failed reading uploaded file."));
    reader.readAsDataURL(file);
  });

  const dims = await getImageDimensions(dataUrl);
  return {
    dataUrl,
    meta: {
      name: file.name,
      mimeType: file.type,
      width: dims.width,
      height: dims.height,
      fileSizeBytes: file.size,
      aspectLabel: computeAspectLabel(dims.width, dims.height),
    },
  };
}

export async function loadImageUrlAsDataUrl(
  url: string,
  name: string
): Promise<{ dataUrl: string; meta: SourceImageMeta }> {
  const res = await fetch(url);
  if (!res.ok) throw new Error("Could not load sample image.");
  const blob = await res.blob();
  const mimeType = ALLOWED_IMAGE_MIME_TYPES.has(blob.type) ? blob.type : "image/jpeg";
  const file = new File([blob], name, { type: mimeType });
  return readImageFile(file);
}

export function getImageDimensions(src: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
    img.onerror = () => reject(new Error("Could not load image dimensions."));
    img.src = src;
  });
}

/**
 * Downscales huge source images prior to API upload so requests remain responsive
 * while preserving sharp geometry for conditioning.
 */
export async function prepareImageForApi(
  dataUrl: string,
  maxEdge = 1536
): Promise<{ base64: string; mimeType: "image/png" | "image/jpeg" }> {
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.crossOrigin = "anonymous";
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error("Failed decoding image."));
    el.src = dataUrl;
  });

  const { mimeType: origMime, base64: origBase64 } = splitDataUrl(dataUrl);
  const largest = Math.max(img.naturalWidth, img.naturalHeight);
  if (largest <= maxEdge && (origMime === "image/png" || origMime === "image/jpeg")) {
    return { base64: origBase64, mimeType: origMime };
  }

  const scale = Math.min(1, maxEdge / largest);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas context unavailable.");
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

  const outMime: "image/png" | "image/jpeg" = origMime === "image/png" ? "image/png" : "image/jpeg";
  const encoded = canvas.toDataURL(outMime, 0.92);
  return {
    base64: encoded.split(",")[1] ?? "",
    mimeType: outMime,
  };
}

export async function exportImageDataUrl(
  dataUrl: string,
  filename: string,
  format: "png" | "jpeg",
  quality = 0.94,
  scaleMultiplier = 1,
  nearestNeighbor = false
): Promise<void> {
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.crossOrigin = "anonymous";
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error("Failed decoding image for export."));
    el.src = dataUrl;
  });

  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(img.naturalWidth * scaleMultiplier));
  canvas.height = Math.max(1, Math.round(img.naturalHeight * scaleMultiplier));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas context unavailable.");
  ctx.imageSmoothingEnabled = !nearestNeighbor;
  if (!nearestNeighbor) {
    ctx.imageSmoothingQuality = "high";
  }

  if (format === "jpeg") {
    ctx.fillStyle = "#0C0E12";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

  const mime = format === "png" ? "image/png" : "image/jpeg";
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob((b) => resolve(b), mime, format === "jpeg" ? quality : undefined)
  );
  if (!blob) throw new Error("Failed encoding export file.");

  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${filename}.${format === "jpeg" ? "jpg" : "png"}`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function copyImageToClipboard(dataUrl: string): Promise<void> {
  if (!navigator.clipboard || typeof ClipboardItem === "undefined") {
    throw new Error("Clipboard image copy is not supported in this browser.");
  }

  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.crossOrigin = "anonymous";
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error("Failed decoding image for clipboard."));
    el.src = dataUrl;
  });

  const canvas = document.createElement("canvas");
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas context unavailable.");
  ctx.drawImage(img, 0, 0);

  const pngBlob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob((b) => resolve(b), "image/png")
  );
  if (!pngBlob) throw new Error("Failed converting image to PNG for clipboard.");

  await navigator.clipboard.write([new ClipboardItem({ "image/png": pngBlob })]);
}

export function triggerTextDownload(filename: string, content: string, mimeType = "text/plain") {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
