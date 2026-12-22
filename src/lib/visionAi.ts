/**
 * Lightweight Local Browser AI Vision Module.
 * Lazy-loads @mediapipe/tasks-vision on CPU delegate ONLY when toggled on:
 *  - ImageSegmenter (selfie_segmenter) -> soft person foreground alpha mask
 *  - FaceLandmarker (478 landmarks) -> Gaussian density boost heatmap over eyes, brows, nose & lips
 * Includes clean disposal (.close()) to avoid WASM memory leaks on 8GB RAM laptops,
 * plus an honest local classical-CV heuristic fallback if the CDN WASM/model is offline.
 */

import type { MaskBuffer, VisionAnalysisResult } from "../types/studio.ts";

const MASK_MAX_EDGE = 256;
const WASM_CDN = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.22-rc.20250304/wasm";
const SELFIE_MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/latest/selfie_segmenter.tflite";
const FACE_MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/latest/face_landmarker.task";

// Key MediaPipe FaceMesh landmark indices for eyes, eyebrows, nose, and lips
const EYE_BROW_NOSE_LIPS_INDICES = [
  // Left eye
  33, 133, 159, 145, 160, 144, 158, 153,
  // Right eye
  362, 263, 386, 374, 385, 380, 387, 373,
  // Eyebrows
  70, 63, 105, 66, 107, 336, 296, 334, 293, 300,
  // Nose tip & bridge
  1, 2, 4, 5, 6, 98, 327, 168,
  // Lips outer & inner
  61, 291, 0, 17, 13, 14, 78, 308, 37, 267, 84, 314,
];

let segmenterPromise: Promise<import("@mediapipe/tasks-vision").ImageSegmenter> | null = null;
let segmenterInstance: import("@mediapipe/tasks-vision").ImageSegmenter | null = null;

let landmarkerPromise: Promise<import("@mediapipe/tasks-vision").FaceLandmarker> | null = null;
let landmarkerInstance: import("@mediapipe/tasks-vision").FaceLandmarker | null = null;

async function getSegmenter() {
  if (segmenterInstance) return segmenterInstance;
  if (!segmenterPromise) {
    segmenterPromise = (async () => {
      const vision = await import("@mediapipe/tasks-vision");
      const fileset = await vision.FilesetResolver.forVisionTasks(WASM_CDN);
      const instance = await vision.ImageSegmenter.createFromOptions(fileset, {
        baseOptions: {
          modelAssetPath: SELFIE_MODEL_URL,
          delegate: "CPU",
        },
        runningMode: "IMAGE",
        outputCategoryMask: false,
        outputConfidenceMasks: true,
      });
      segmenterInstance = instance;
      return instance;
    })().catch((err) => {
      segmenterPromise = null;
      throw err;
    });
  }
  return segmenterPromise;
}

async function getLandmarker() {
  if (landmarkerInstance) return landmarkerInstance;
  if (!landmarkerPromise) {
    landmarkerPromise = (async () => {
      const vision = await import("@mediapipe/tasks-vision");
      const fileset = await vision.FilesetResolver.forVisionTasks(WASM_CDN);
      const instance = await vision.FaceLandmarker.createFromOptions(fileset, {
        baseOptions: {
          modelAssetPath: FACE_MODEL_URL,
          delegate: "CPU",
        },
        runningMode: "IMAGE",
        numFaces: 2,
        outputFaceBlendshapes: false,
      });
      landmarkerInstance = instance;
      return instance;
    })().catch((err) => {
      landmarkerPromise = null;
      throw err;
    });
  }
  return landmarkerPromise;
}

export function disposeVisionModels(): void {
  try {
    segmenterInstance?.close();
  } catch {
    // ignore disposal error
  }
  segmenterInstance = null;
  segmenterPromise = null;

  try {
    landmarkerInstance?.close();
  } catch {
    // ignore disposal error
  }
  landmarkerInstance = null;
  landmarkerPromise = null;
}

function loadScaledCanvas(
  sourceDataUrl: string,
  maxEdge: number
): Promise<{ canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D; width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      const scale = Math.min(1, maxEdge / Math.max(img.naturalWidth, img.naturalHeight));
      const width = Math.max(48, Math.round(img.naturalWidth * scale));
      const height = Math.max(48, Math.round(img.naturalHeight * scale));
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) {
        reject(new Error("Canvas context unavailable."));
        return;
      }
      ctx.drawImage(img, 0, 0, width, height);
      resolve({ canvas, ctx, width, height });
    };
    img.onerror = () => reject(new Error("Failed loading image for vision analysis."));
    img.src = sourceDataUrl;
  });
}

function softenMask(mask: Float32Array, width: number, height: number): Uint8Array {
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sum = 0;
      let count = 0;
      for (let dy = -2; dy <= 2; dy++) {
        const sy = Math.max(0, Math.min(height - 1, y + dy));
        for (let dx = -2; dx <= 2; dx++) {
          const sx = Math.max(0, Math.min(width - 1, x + dx));
          sum += mask[sy * width + sx];
          count++;
        }
      }
      out[y * width + x] = Math.max(0, Math.min(255, Math.round((sum / count) * 255)));
    }
  }
  return out;
}

/**
 * Fast local fallback person matte using border background color distance + gentle center prior.
 * Used transparently when the MediaPipe WASM/model CDN is unreachable (offline mode).
 */
function computeHeuristicPersonMask(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number
): MaskBuffer {
  const rgba = ctx.getImageData(0, 0, width, height).data;
  let br = 0;
  let bg = 0;
  let bb = 0;
  let bCount = 0;

  // Estimate background color from outer frame border pixels
  for (let x = 0; x < width; x++) {
    for (const y of [0, 1, height - 2, height - 1]) {
      const o = (y * width + x) * 4;
      br += rgba[o];
      bg += rgba[o + 1];
      bb += rgba[o + 2];
      bCount++;
    }
  }
  br /= Math.max(1, bCount);
  bg /= Math.max(1, bCount);
  bb /= Math.max(1, bCount);

  const raw = new Float32Array(width * height);
  const cx = width * 0.5;
  const cy = height * 0.48;
  const maxR = Math.hypot(cx, cy) || 1;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      const o = idx * 4;
      const dist = Math.hypot(rgba[o] - br, rgba[o + 1] - bg, rgba[o + 2] - bb) / 220;
      const centerBias = Math.max(0, 1 - Math.pow(Math.hypot((x - cx) / (width * 0.52), (y - cy) / (height * 0.62)), 2.2));
      const score = Math.min(1, Math.max(0, dist * 1.15 + centerBias * 0.48 - 0.18));
      raw[idx] = Math.min(1, Math.max(0, score * (1 - 0.15 * (Math.hypot(x - cx, y - cy) / maxR))));
    }
  }
  return { width, height, data: softenMask(raw, width, height) };
}

/**
 * Fast local fallback facial-detail heatmap using upper-center edge/contrast density.
 */
function computeHeuristicFaceBoostMask(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number
): MaskBuffer {
  const rgba = ctx.getImageData(0, 0, width, height).data;
  const raw = new Float32Array(width * height);
  const cx = width * 0.5;
  const cy = height * 0.39;

  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const idx = y * width + x;
      const o = idx * 4;
      const l = 0.299 * rgba[o] + 0.587 * rgba[o + 1] + 0.114 * rgba[o + 2];
      const lr = 0.299 * rgba[o + 4] + 0.587 * rgba[o + 5] + 0.114 * rgba[o + 6];
      const ld = 0.299 * rgba[o + width * 4] + 0.587 * rgba[o + width * 4 + 1] + 0.114 * rgba[o + width * 4 + 2];
      const grad = Math.min(1, Math.hypot(lr - l, ld - l) / 55);
      const d = Math.hypot((x - cx) / (width * 0.26), (y - cy) / (height * 0.24));
      const ellipse = Math.exp(-(d * d) * 1.15);
      raw[idx] = Math.min(1, ellipse * (0.45 + grad * 0.85));
    }
  }
  return { width, height, data: softenMask(raw, width, height) };
}

function paintLandmarkHeatmap(
  faces: Array<Array<{ x: number; y: number }>>,
  width: number,
  height: number
): MaskBuffer {
  const raw = new Float32Array(width * height);
  const radius = Math.max(8, Math.round(Math.min(width, height) * 0.075));
  const twoSigma2 = 2 * (radius * 0.52) * (radius * 0.52);

  for (const landmarks of faces) {
    for (const idx of EYE_BROW_NOSE_LIPS_INDICES) {
      const lm = landmarks[idx];
      if (!lm) continue;
      const px = Math.round(lm.x * width);
      const py = Math.round(lm.y * height);
      const x0 = Math.max(0, px - radius);
      const x1 = Math.min(width - 1, px + radius);
      const y0 = Math.max(0, py - radius);
      const y1 = Math.min(height - 1, py + radius);

      for (let y = y0; y <= y1; y++) {
        const dy2 = (y - py) * (y - py);
        const row = y * width;
        for (let x = x0; x <= x1; x++) {
          const dx2 = (x - px) * (x - px);
          const g = Math.exp(-(dx2 + dy2) / twoSigma2);
          if (g > raw[row + x]) raw[row + x] = g;
        }
      }
    }
  }
  return { width, height, data: softenMask(raw, width, height) };
}

export async function analyzeVisionMasks(
  sourceDataUrl: string,
  options: { isolateBackground: boolean; boostFaceFeatures: boolean }
): Promise<VisionAnalysisResult> {
  if (!options.isolateBackground && !options.boostFaceFeatures) {
    return {};
  }

  const { canvas, ctx, width, height } = await loadScaledCanvas(sourceDataUrl, MASK_MAX_EDGE);
  const result: VisionAnalysisResult = {};
  const notices: string[] = [];

  if (options.isolateBackground) {
    try {
      const seg = await getSegmenter();
      const segResult = seg.segment(canvas);
      const confMask = segResult.confidenceMasks?.[0];
      if (confMask) {
        const srcFloat = confMask.getAsFloat32Array();
        const mw = confMask.width;
        const mh = confMask.height;
        const resized = new Float32Array(width * height);
        for (let y = 0; y < height; y++) {
          const sy = Math.min(mh - 1, Math.floor((y / height) * mh));
          for (let x = 0; x < width; x++) {
            const sx = Math.min(mw - 1, Math.floor((x / width) * mw));
            resized[y * width + x] = Math.max(0, Math.min(1, srcFloat[sy * mw + sx]));
          }
        }
        result.personMask = { width, height, data: softenMask(resized, width, height) };
        result.personSource = "mediapipe";
        confMask.close?.();
      } else {
        throw new Error("No confidence mask returned");
      }
    } catch {
      result.personMask = computeHeuristicPersonMask(ctx, width, height);
      result.personSource = "heuristic";
      notices.push("MediaPipe segmentation unavailable offline — using local color/saliency matte.");
    }
  }

  if (options.boostFaceFeatures) {
    try {
      const lm = await getLandmarker();
      const detect = lm.detect(canvas);
      if (detect.faceLandmarks && detect.faceLandmarks.length > 0) {
        result.faceBoostMask = paintLandmarkHeatmap(detect.faceLandmarks, width, height);
        result.faceSource = "mediapipe";
        result.faceLandmarksCount = detect.faceLandmarks.reduce((acc, f) => acc + f.length, 0);
      } else {
        result.faceBoostMask = computeHeuristicFaceBoostMask(ctx, width, height);
        result.faceSource = "heuristic";
        notices.push("No face detected directly — using upper-center contrast attention boost.");
      }
    } catch {
      result.faceBoostMask = computeHeuristicFaceBoostMask(ctx, width, height);
      result.faceSource = "heuristic";
      notices.push("MediaPipe FaceLandmarker unavailable offline — using local facial contrast attention.");
    }
  }

  if (notices.length > 0) {
    result.notice = notices.join(" ");
  }
  return result;
}
