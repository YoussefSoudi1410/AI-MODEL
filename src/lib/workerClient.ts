/**
 * Typed client controller for the Generative Art Web Worker.
 * Features:
 *  - Zero-copy ImageBitmap transfers
 *  - Automatic cancellation of superseded jobs on rapid slider changes
 *  - Safe main-thread Canvas 2D fallback when Worker / OffscreenCanvas is unavailable
 *  - Explicit destroy() disposal to prevent memory leaks on unmount
 */

import type { EdgeMapMode, GenerationParams, MaskBuffer } from "../types/studio.ts";
import type { WorkerRequest, WorkerResponse } from "../workers/generativeWorker.ts";
import { extractStructuralEdgeMap } from "./edgeDetection.ts";
import { renderGenerativeArtwork, type GenerativeProgress } from "./generativeEngine.ts";

export interface EdgeJobResult {
  blob: Blob;
  edgeCoveragePct: number;
  width: number;
  height: number;
}

export interface RenderJobResult {
  blob: Blob;
  width: number;
  height: number;
  elapsedMs: number;
  primitivesCount: number;
  svgContent?: string;
}

interface PendingJob {
  resolve: (value: never) => void;
  reject: (err: Error) => void;
  onProgress?: (info: GenerativeProgress) => void;
}

function canUseOffscreenWorker(): boolean {
  return (
    typeof Worker !== "undefined" &&
    typeof OffscreenCanvas !== "undefined" &&
    typeof createImageBitmap === "function"
  );
}

async function dataUrlToBitmap(dataUrl: string): Promise<ImageBitmap> {
  const res = await fetch(dataUrl);
  const blob = await res.blob();
  return createImageBitmap(blob);
}

async function blobFromDataUrl(dataUrl: string): Promise<Blob> {
  const res = await fetch(dataUrl);
  return res.blob();
}

export class GenerativeWorkerClient {
  private worker: Worker | null = null;
  private nextId = 1;
  private currentEdgeId = 0;
  private currentRenderId = 0;
  private pending = new Map<number, PendingJob>();
  private useWorker = false;

  constructor() {
    if (canUseOffscreenWorker()) {
      try {
        this.worker = new Worker(
          new URL("../workers/generativeWorker.ts", import.meta.url),
          { type: "module" }
        );
        this.worker.onmessage = (e: MessageEvent<WorkerResponse>) => this.handleMessage(e.data);
        this.worker.onerror = () => {
          // Disable worker cleanly and let callers fall back to Canvas 2D
          this.useWorker = false;
          this.rejectAll(new Error("Web Worker failed to initialize; retrying locally."));
        };
        this.useWorker = true;
      } catch {
        this.useWorker = false;
      }
    }
  }

  get isWorkerActive(): boolean {
    return this.useWorker && this.worker !== null;
  }

  private handleMessage(msg: WorkerResponse) {
    const entry = this.pending.get(msg.requestId);
    if (!entry) return;

    if (msg.type === "progress") {
      entry.onProgress?.({
        stageIndex: 3,
        stageLabel: msg.stageLabel,
        progress: msg.progress,
      });
      return;
    }

    this.pending.delete(msg.requestId);
    if (msg.type === "error") {
      entry.reject(new Error(msg.message));
    } else if (msg.type === "edge_result") {
      (entry.resolve as (v: EdgeJobResult) => void)({
        blob: msg.blob,
        edgeCoveragePct: msg.edgeCoveragePct,
        width: msg.width,
        height: msg.height,
      });
    } else if (msg.type === "render_result") {
      (entry.resolve as (v: RenderJobResult) => void)({
        blob: msg.blob,
        width: msg.width,
        height: msg.height,
        elapsedMs: msg.elapsedMs,
        primitivesCount: msg.primitivesCount,
        svgContent: msg.svgContent,
      });
    }
  }

  private rejectAll(err: Error) {
    for (const [, entry] of this.pending) {
      entry.reject(err);
    }
    this.pending.clear();
  }

  cancelChannel(channel: "edge" | "render") {
    const id = channel === "edge" ? this.currentEdgeId : this.currentRenderId;
    if (id <= 0) return;

    if (this.worker && this.useWorker) {
      const cancelMsg: WorkerRequest = { type: "cancel", channel, requestId: id };
      this.worker.postMessage(cancelMsg);
    }
    const pending = this.pending.get(id);
    if (pending) {
      this.pending.delete(id);
      pending.reject(new DOMException("Cancelled", "AbortError"));
    }
    if (channel === "edge") this.currentEdgeId = 0;
    else this.currentRenderId = 0;
  }

  async computeEdgeMap(
    sourceDataUrl: string,
    opts: {
      structuralPreservation: number;
      mapMode: EdgeMapMode;
      useBilateralFilter: boolean;
      useClahe: boolean;
    }
  ): Promise<EdgeJobResult> {
    this.cancelChannel("edge");
    const requestId = this.nextId++;
    this.currentEdgeId = requestId;

    if (this.worker && this.useWorker) {
      const bmp = await dataUrlToBitmap(sourceDataUrl);
      if (this.currentEdgeId !== requestId) {
        bmp.close();
        throw new DOMException("Cancelled", "AbortError");
      }

      return new Promise<EdgeJobResult>((resolve, reject) => {
        this.pending.set(requestId, {
          resolve: resolve as (v: never) => void,
          reject,
        });
        const req: WorkerRequest = {
          type: "edge",
          requestId,
          imageBitmap: bmp,
          structuralPreservation: opts.structuralPreservation,
          mapMode: opts.mapMode,
          useBilateralFilter: opts.useBilateralFilter,
          useClahe: opts.useClahe,
        };
        this.worker!.postMessage(req, [bmp]);
      });
    }

    // Safe main-thread fallback
    const fallback = await extractStructuralEdgeMap(sourceDataUrl, opts.structuralPreservation, {
      mapMode: opts.mapMode,
      useBilateralFilter: opts.useBilateralFilter,
      useClahe: opts.useClahe,
    });
    const blob = await blobFromDataUrl(fallback.dataUrl);
    return {
      blob,
      edgeCoveragePct: fallback.edgeCoveragePct,
      width: 0,
      height: 0,
    };
  }

  async renderArtwork(
    sourceDataUrl: string,
    params: GenerationParams,
    options: {
      isPreview: boolean;
      requestSvg?: boolean;
      personMask?: MaskBuffer | null;
      faceBoostMask?: MaskBuffer | null;
      onProgress?: (info: GenerativeProgress) => void;
    }
  ): Promise<RenderJobResult> {
    this.cancelChannel("render");
    const requestId = this.nextId++;
    this.currentRenderId = requestId;

    if (this.worker && this.useWorker) {
      const bmp = await dataUrlToBitmap(sourceDataUrl);
      if (this.currentRenderId !== requestId) {
        bmp.close();
        throw new DOMException("Cancelled", "AbortError");
      }

      return new Promise<RenderJobResult>((resolve, reject) => {
        this.pending.set(requestId, {
          resolve: resolve as (v: never) => void,
          reject,
          onProgress: options.onProgress,
        });
        const req: WorkerRequest = {
          type: "render",
          requestId,
          imageBitmap: bmp,
          params,
          isPreview: options.isPreview,
          requestSvg: Boolean(options.requestSvg),
          personMask: options.personMask,
          faceBoostMask: options.faceBoostMask,
        };
        this.worker!.postMessage(req, [bmp]);
      });
    }

    // Safe main-thread Canvas 2D fallback
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.crossOrigin = "anonymous";
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Could not decode source image."));
      el.src = sourceDataUrl;
    });

    const out = await renderGenerativeArtwork(
      img,
      img.naturalWidth,
      img.naturalHeight,
      params,
      {
        isPreview: options.isPreview,
        requestSvg: options.requestSvg,
        personMask: options.personMask,
        faceBoostMask: options.faceBoostMask,
        shouldAbort: () => this.currentRenderId !== requestId,
      },
      options.onProgress
    );
    return {
      blob: out.blob,
      width: out.width,
      height: out.height,
      elapsedMs: out.elapsedMs,
      primitivesCount: out.primitivesCount,
      svgContent: out.svgContent,
    };
  }

  destroy() {
    this.rejectAll(new DOMException("Worker disposed", "AbortError"));
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    this.useWorker = false;
  }
}
