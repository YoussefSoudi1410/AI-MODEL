/// <reference lib="webworker" />

import type { EdgeMapMode, GenerationParams, MaskBuffer } from "../types/studio.ts";
import { computeStructureMapPixels } from "../lib/edgeDetection.ts";
import { renderGenerativeArtwork } from "../lib/generativeEngine.ts";

export type WorkerRequest =
  | {
      type: "edge";
      requestId: number;
      imageBitmap: ImageBitmap;
      structuralPreservation: number;
      mapMode: EdgeMapMode;
      useBilateralFilter: boolean;
      useClahe: boolean;
    }
  | {
      type: "render";
      requestId: number;
      imageBitmap: ImageBitmap;
      params: GenerationParams;
      isPreview: boolean;
      requestSvg: boolean;
      personMask?: MaskBuffer | null;
      faceBoostMask?: MaskBuffer | null;
    }
  | {
      type: "cancel";
      channel: "edge" | "render";
      requestId: number;
    };

export type WorkerResponse =
  | {
      type: "progress";
      requestId: number;
      stageLabel: string;
      progress: number;
    }
  | {
      type: "edge_result";
      requestId: number;
      blob: Blob;
      edgeCoveragePct: number;
      width: number;
      height: number;
    }
  | {
      type: "render_result";
      requestId: number;
      blob: Blob;
      width: number;
      height: number;
      elapsedMs: number;
      primitivesCount: number;
      svgContent?: string;
    }
  | {
      type: "error";
      requestId: number;
      message: string;
    };

const MAX_EDGE_DIM = 1024;
let activeEdgeId = 0;
let activeRenderId = 0;

function postMsg(msg: WorkerResponse) {
  (self as DedicatedWorkerGlobalScope).postMessage(msg);
}

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;

  if (msg.type === "cancel") {
    if (msg.channel === "edge" && activeEdgeId === msg.requestId) {
      activeEdgeId = -1;
    } else if (msg.channel === "render" && activeRenderId === msg.requestId) {
      activeRenderId = -1;
    }
    return;
  }

  if (msg.type === "edge") {
    activeEdgeId = msg.requestId;
    const bmp = msg.imageBitmap;
    try {
      if (typeof OffscreenCanvas === "undefined") {
        throw new Error("OffscreenCanvas is unavailable in this worker.");
      }

      const scale = Math.min(1, MAX_EDGE_DIM / Math.max(bmp.width, bmp.height));
      const width = Math.max(64, Math.round(bmp.width * scale));
      const height = Math.max(64, Math.round(bmp.height * scale));
      const canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) throw new Error("Worker 2D context unavailable.");

      ctx.drawImage(bmp, 0, 0, width, height);
      const srcData = ctx.getImageData(0, 0, width, height);

      if (activeEdgeId !== msg.requestId) return;

      const processed = computeStructureMapPixels(srcData, {
        structuralPreservation: msg.structuralPreservation,
        mapMode: msg.mapMode,
        useBilateralFilter: msg.useBilateralFilter,
        useClahe: msg.useClahe,
      });

      if (activeEdgeId !== msg.requestId) return;

      ctx.putImageData(processed.imageData, 0, 0);
      const blob = await canvas.convertToBlob({ type: "image/png" });

      if (activeEdgeId !== msg.requestId) return;

      postMsg({
        type: "edge_result",
        requestId: msg.requestId,
        blob,
        edgeCoveragePct: processed.edgeCoveragePct,
        width,
        height,
      });
    } catch (err) {
      if (activeEdgeId === msg.requestId) {
        postMsg({
          type: "error",
          requestId: msg.requestId,
          message: err instanceof Error ? err.message : "Structure map computation failed.",
        });
      }
    } finally {
      bmp.close();
    }
    return;
  }

  if (msg.type === "render") {
    activeRenderId = msg.requestId;
    const bmp = msg.imageBitmap;
    try {
      const output = await renderGenerativeArtwork(
        bmp,
        bmp.width,
        bmp.height,
        msg.params,
        {
          isPreview: msg.isPreview,
          requestSvg: msg.requestSvg,
          personMask: msg.personMask,
          faceBoostMask: msg.faceBoostMask,
          shouldAbort: () => activeRenderId !== msg.requestId,
        },
        (info) => {
          if (activeRenderId === msg.requestId) {
            postMsg({
              type: "progress",
              requestId: msg.requestId,
              stageLabel: info.stageLabel,
              progress: info.progress,
            });
          }
        }
      );

      if (activeRenderId !== msg.requestId) return;

      postMsg({
        type: "render_result",
        requestId: msg.requestId,
        blob: output.blob,
        width: output.width,
        height: output.height,
        elapsedMs: output.elapsedMs,
        primitivesCount: output.primitivesCount,
        svgContent: output.svgContent,
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      if (activeRenderId === msg.requestId) {
        postMsg({
          type: "error",
          requestId: msg.requestId,
          message: err instanceof Error ? err.message : "Local generative render failed.",
        });
      }
    } finally {
      bmp.close();
    }
  }
};
