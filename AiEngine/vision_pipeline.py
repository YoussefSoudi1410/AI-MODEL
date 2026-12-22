"""Local CPU Computer Vision pipeline using ONNX Runtime (IS-Net / Depth Anything V2 / PiDiNet)
with clean, transparent OpenCV fallbacks when optional ONNX weights are not yet downloaded."""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Dict, Optional, Tuple

import cv2
import numpy as np

from config import (
    BIREFNET_MODEL_PATH,
    DEPTH_ANYTHING_MODEL_PATH,
    DEXINED_MODEL_PATH,
    ISNET_MODEL_PATH,
    MAX_ANALYSIS_EDGE,
    ONNX_INTER_OP_THREADS,
    ONNX_INTRA_OP_THREADS,
    PIDINET_MODEL_PATH,
)

logger = logging.getLogger("vision_pipeline")


def _create_ort_session(model_path: Path):
    """Creates a memory-frugal ONNX Runtime CPU session."""
    import onnxruntime as ort

    opts = ort.SessionOptions()
    opts.intra_op_num_threads = ONNX_INTRA_OP_THREADS
    opts.inter_op_num_threads = ONNX_INTER_OP_THREADS
    opts.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    opts.enable_mem_pattern = True
    opts.enable_cpu_mem_arena = False  # reduces peak idle RAM on 8GB laptops

    return ort.InferenceSession(
        str(model_path),
        sess_options=opts,
        providers=["CPUExecutionProvider"],
    )


def _resize_keep_aspect(img: np.ndarray, max_edge: int) -> np.ndarray:
    h, w = img.shape[:2]
    largest = max(h, w)
    if largest <= max_edge:
        return img
    scale = max_edge / float(largest)
    nw = max(16, int(round(w * scale)))
    nh = max(16, int(round(h * scale)))
    return cv2.resize(img, (nw, nh), interpolation=cv2.INTER_AREA)


class LocalVisionPipeline:
    """Lazy-loading ONNX Runtime CPU vision suite with graceful OpenCV fallbacks."""

    def __init__(self) -> None:
        self._rembg_session = None
        self._rembg_unavailable = False

        self._seg_session = None
        self._seg_backend: Optional[str] = None

        self._depth_session = None
        self._depth_backend: Optional[str] = None

        self._edge_session = None
        self._edge_backend: Optional[str] = None

        self.active_backends: Dict[str, str] = {
            "background_removal": "unloaded",
            "depth_estimation": "unloaded",
            "edge_detection": "unloaded",
        }

    # ------------------------------------------------------------------
    # 1. Background Removal (IS-Net / BiRefNet-lite ONNX -> rembg -> GrabCut)
    # ------------------------------------------------------------------
    def _ensure_segmentation(self) -> None:
        if self._seg_backend is not None:
            return

        # Priority A: Direct local ONNX file (BiRefNet-lite or IS-Net)
        for label, path in [
            ("onnx:birefnet-lite", BIREFNET_MODEL_PATH),
            ("onnx:isnet-general-use", ISNET_MODEL_PATH),
        ]:
            if path.exists():
                try:
                    self._seg_session = _create_ort_session(path)
                    self._seg_backend = label
                    self.active_backends["background_removal"] = label
                    return
                except Exception as exc:
                    logger.warning("Failed loading %s: %s", path.name, exc)

        # Priority B: rembg with IS-Net (CPU session)
        if not self._rembg_unavailable:
            try:
                from rembg import new_session

                self._rembg_session = new_session(
                    "isnet-general-use",
                    providers=["CPUExecutionProvider"],
                )
                self._seg_backend = "rembg:isnet-general-use"
                self.active_backends["background_removal"] = self._seg_backend
                return
            except Exception as exc:
                logger.warning("rembg IS-Net unavailable, falling back to GrabCut: %s", exc)
                self._rembg_unavailable = True

        self._seg_backend = "opencv:grabcut-fallback"
        self.active_backends["background_removal"] = self._seg_backend

    def remove_background(self, rgb: np.ndarray) -> Tuple[np.ndarray, str]:
        """Returns soft alpha mask HxW uint8 [0..255] plus backend name."""
        self._ensure_segmentation()
        h, w = rgb.shape[:2]

        # Direct ONNX inference (BiRefNet / IS-Net standard 1024x1024 normalization)
        if self._seg_session is not None and self._seg_backend:
            try:
                in_meta = self._seg_session.get_inputs()[0]
                in_shape = in_meta.shape
                size_h = in_shape[2] if isinstance(in_shape[2], int) and in_shape[2] > 0 else 1024
                size_w = in_shape[3] if isinstance(in_shape[3], int) and in_shape[3] > 0 else 1024
                # Keep RAM modest on i7-7500U if model accepts dynamic shapes
                if not (isinstance(in_shape[2], int) and in_shape[2] > 0):
                    size_h = size_w = 512

                inp = cv2.resize(rgb, (size_w, size_h), interpolation=cv2.INTER_LINEAR).astype(np.float32) / 255.0
                if "birefnet" in self._seg_backend:
                    mean = np.array([0.485, 0.456, 0.406], dtype=np.float32)
                    std = np.array([0.229, 0.224, 0.225], dtype=np.float32)
                    inp = (inp - mean) / std
                else:
                    inp = inp - 0.5
                tensor = np.transpose(inp, (2, 0, 1))[None, ...]
                pred = self._seg_session.run(None, {in_meta.name: tensor})[0]
                mask = np.squeeze(pred).astype(np.float32)
                if mask.min() < 0 or mask.max() > 1:
                    mask = 1.0 / (1.0 + np.exp(-np.clip(mask, -20.0, 20.0)))
                mask = (mask - mask.min()) / max(1e-6, mask.max() - mask.min())
                mask_u8 = (np.clip(mask, 0.0, 1.0) * 255.0).astype(np.uint8)
                mask_u8 = cv2.resize(mask_u8, (w, h), interpolation=cv2.INTER_LINEAR)
                mask_u8 = cv2.GaussianBlur(mask_u8, (3, 3), 0)
                return mask_u8, self._seg_backend
            except Exception as exc:
                logger.warning("Direct ONNX segmentation failed, using fallback: %s", exc)

        # rembg IS-Net inference
        if self._rembg_session is not None:
            try:
                from rembg import remove

                bgr = cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)
                small_bgr = _resize_keep_aspect(bgr, MAX_ANALYSIS_EDGE)
                out_rgba = remove(small_bgr, session=self._rembg_session, only_mask=True)
                mask_u8 = np.asarray(out_rgba, dtype=np.uint8)
                if mask_u8.ndim == 3:
                    mask_u8 = mask_u8[:, :, 0]
                mask_u8 = cv2.resize(mask_u8, (w, h), interpolation=cv2.INTER_LINEAR)
                return mask_u8, "rembg:isnet-general-use"
            except Exception as exc:
                logger.warning("rembg inference failed, falling back to GrabCut: %s", exc)

        # Clean OpenCV fallback: center-prior GrabCut with soft feathering
        return self._grabcut_fallback(rgb), "opencv:grabcut-fallback"

    @staticmethod
    def _grabcut_fallback(rgb: np.ndarray) -> np.ndarray:
        h, w = rgb.shape[:2]
        small = _resize_keep_aspect(rgb, 360)
        sh, sw = small.shape[:2]
        bgr = cv2.cvtColor(small, cv2.COLOR_RGB2BGR)

        gc_mask = np.zeros((sh, sw), np.uint8)
        bg_model = np.zeros((1, 65), np.float64)
        fg_model = np.zeros((1, 65), np.float64)

        pad_x = max(4, int(sw * 0.08))
        pad_y = max(4, int(sh * 0.06))
        rect = (pad_x, pad_y, max(8, sw - pad_x * 2), max(8, sh - pad_y * 2))

        try:
            cv2.grabCut(bgr, gc_mask, rect, bg_model, fg_model, 4, cv2.GC_INIT_WITH_RECT)
            fg = np.where((gc_mask == cv2.GC_FGD) | (gc_mask == cv2.GC_PR_FGD), 255, 0).astype(np.uint8)
            # If GrabCut collapses to empty or full frame, keep a gentle center mask
            ratio = float(np.count_nonzero(fg)) / max(1.0, fg.size)
            if ratio < 0.05 or ratio > 0.96:
                yy, xx = np.mgrid[0:sh, 0:sw]
                dist = np.sqrt(((xx - sw * 0.5) / (sw * 0.45)) ** 2 + ((yy - sh * 0.48) / (sh * 0.48)) ** 2)
                fg = (np.clip(1.25 - dist, 0.0, 1.0) * 255.0).astype(np.uint8)
        except Exception:
            fg = np.full((sh, sw), 255, dtype=np.uint8)

        fg = cv2.GaussianBlur(fg, (7, 7), 0)
        return cv2.resize(fg, (w, h), interpolation=cv2.INTER_LINEAR)

    # ------------------------------------------------------------------
    # 2. Depth Estimation (Depth Anything V2 Small ONNX -> CV Pseudo-Depth)
    # ------------------------------------------------------------------
    def _ensure_depth(self) -> None:
        if self._depth_backend is not None:
            return
        if DEPTH_ANYTHING_MODEL_PATH.exists():
            try:
                self._depth_session = _create_ort_session(DEPTH_ANYTHING_MODEL_PATH)
                self._depth_backend = "onnx:depth-anything-v2-small"
                self.active_backends["depth_estimation"] = self._depth_backend
                return
            except Exception as exc:
                logger.warning("Failed loading Depth Anything V2 ONNX: %s", exc)

        self._depth_backend = "opencv:pseudo-depth-fallback"
        self.active_backends["depth_estimation"] = self._depth_backend

    def estimate_depth(self, rgb: np.ndarray, mask: Optional[np.ndarray] = None) -> Tuple[np.ndarray, str]:
        """Returns normalized depth map HxW float32 [0..1] (1.0 = closest to camera)."""
        self._ensure_depth()
        h, w = rgb.shape[:2]

        if self._depth_session is not None:
            try:
                in_meta = self._depth_session.get_inputs()[0]
                # Depth Anything V2 Small standard input size (multiple of 14)
                inp_size = 518
                inp = cv2.resize(rgb, (inp_size, inp_size), interpolation=cv2.INTER_CUBIC).astype(np.float32) / 255.0
                mean = np.array([0.485, 0.456, 0.406], dtype=np.float32)
                std = np.array([0.229, 0.224, 0.225], dtype=np.float32)
                inp = (inp - mean) / std
                tensor = np.transpose(inp, (2, 0, 1))[None, ...]

                pred = self._depth_session.run(None, {in_meta.name: tensor})[0]
                depth = np.squeeze(pred).astype(np.float32)
                d_min, d_max = float(depth.min()), float(depth.max())
                depth = (depth - d_min) / max(1e-6, d_max - d_min)
                depth = cv2.resize(depth, (w, h), interpolation=cv2.INTER_CUBIC)
                return np.clip(depth, 0.0, 1.0), "onnx:depth-anything-v2-small"
            except Exception as exc:
                logger.warning("Depth Anything V2 inference failed, using fallback: %s", exc)

        return self._pseudo_depth_fallback(rgb, mask), "opencv:pseudo-depth-fallback"

    @staticmethod
    def _pseudo_depth_fallback(rgb: np.ndarray, mask: Optional[np.ndarray]) -> np.ndarray:
        """Fast geometric depth approximation combining local sharpness, CLAHE tone, and mask distance."""
        h, w = rgb.shape[:2]
        gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY).astype(np.float32) / 255.0
        smooth = cv2.GaussianBlur(gray, (0, 0), 3.0)

        # High-frequency local sharpness hints foreground focus
        lap = np.abs(cv2.Laplacian(smooth, cv2.CV_32F, ksize=3))
        lap = cv2.GaussianBlur(lap, (0, 0), 11.0)
        lap = lap / max(1e-6, float(lap.max()))

        # Smooth tonal relief
        tone = cv2.GaussianBlur(gray, (0, 0), 7.0)

        # Gentle vertical + radial prior
        yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
        radial = 1.0 - np.clip(
            np.sqrt(((xx - w * 0.5) / (w * 0.65)) ** 2 + ((yy - h * 0.45) / (h * 0.68)) ** 2),
            0.0,
            1.0,
        )

        depth = 0.42 * radial + 0.36 * tone + 0.22 * lap
        if mask is not None:
            m = mask.astype(np.float32) / 255.0
            dist = cv2.distanceTransform((m > 0.4).astype(np.uint8), cv2.DIST_L2, 5)
            if dist.max() > 1e-4:
                dist = dist / float(dist.max())
            depth = depth * 0.45 + dist * 0.55 * m

        depth = cv2.GaussianBlur(depth.astype(np.float32), (0, 0), 4.0)
        d_min, d_max = float(depth.min()), float(depth.max())
        return np.clip((depth - d_min) / max(1e-6, d_max - d_min), 0.0, 1.0)

    # ------------------------------------------------------------------
    # 3. Artistic Edge Detection (PiDiNet / DexiNed ONNX -> Bilateral+CLAHE+Canny)
    # ------------------------------------------------------------------
    def _ensure_edge(self) -> None:
        if self._edge_backend is not None:
            return
        for label, path in [
            ("onnx:pidinet", PIDINET_MODEL_PATH),
            ("onnx:dexined", DEXINED_MODEL_PATH),
        ]:
            if path.exists():
                try:
                    self._edge_session = _create_ort_session(path)
                    self._edge_backend = label
                    self.active_backends["edge_detection"] = label
                    return
                except Exception as exc:
                    logger.warning("Failed loading %s: %s", path.name, exc)

        self._edge_backend = "opencv:bilateral-clahe-canny"
        self.active_backends["edge_detection"] = self._edge_backend

    def detect_edges(self, rgb: np.ndarray) -> Tuple[np.ndarray, str]:
        """Returns normalized artistic contour map HxW float32 [0..1]."""
        self._ensure_edge()
        h, w = rgb.shape[:2]

        if self._edge_session is not None and self._edge_backend:
            try:
                in_meta = self._edge_session.get_inputs()[0]
                size = 512
                inp = cv2.resize(rgb, (size, size), interpolation=cv2.INTER_LINEAR).astype(np.float32) / 255.0
                if "pidinet" in self._edge_backend:
                    mean = np.array([0.485, 0.456, 0.406], dtype=np.float32)
                    std = np.array([0.229, 0.224, 0.225], dtype=np.float32)
                    inp = (inp - mean) / std
                else:
                    # DexiNed expects BGR minus dataset mean
                    inp = inp[:, :, ::-1] * 255.0 - np.array([103.939, 116.779, 123.68], dtype=np.float32)
                tensor = np.transpose(inp, (2, 0, 1))[None, ...]
                outs = self._edge_session.run(None, {in_meta.name: tensor})
                edge = np.squeeze(outs[-1]).astype(np.float32)
                if edge.min() < 0 or edge.max() > 1:
                    edge = 1.0 / (1.0 + np.exp(-np.clip(edge, -20.0, 20.0)))
                edge = cv2.resize(edge, (w, h), interpolation=cv2.INTER_LINEAR)
                return np.clip(edge, 0.0, 1.0), self._edge_backend
            except Exception as exc:
                logger.warning("ONNX edge detection failed, using OpenCV fallback: %s", exc)

        # OpenCV artistic fallback: Bilateral Filter + CLAHE + dual-scale Canny/Sobel blend
        gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
        bilateral = cv2.bilateralFilter(gray, d=7, sigmaColor=42, sigmaSpace=42)
        clahe = cv2.createCLAHE(clipLimit=2.2, tileGridSize=(8, 8))
        enhanced = clahe.apply(bilateral)

        med = float(np.median(enhanced))
        lower = int(max(15, 0.55 * med))
        upper = int(min(240, 1.25 * med + 25))
        canny = cv2.Canny(enhanced, lower, upper).astype(np.float32) / 255.0

        sx = cv2.Sobel(enhanced, cv2.CV_32F, 1, 0, ksize=3)
        sy = cv2.Sobel(enhanced, cv2.CV_32F, 0, 1, ksize=3)
        mag = np.hypot(sx, sy)
        mag = mag / max(1e-6, float(np.percentile(mag, 98)))
        mag = np.clip(mag, 0.0, 1.0)

        combined = np.clip(canny * 0.65 + mag * 0.55, 0.0, 1.0)
        combined = cv2.GaussianBlur(combined, (3, 3), 0)
        return combined.astype(np.float32), "opencv:bilateral-clahe-canny"

    def unload_all(self) -> None:
        self._rembg_session = None
        self._seg_session = None
        self._depth_session = None
        self._edge_session = None
        self._seg_backend = None
        self._depth_backend = None
        self._edge_backend = None
        self.active_backends = {
            "background_removal": "unloaded",
            "depth_estimation": "unloaded",
            "edge_detection": "unloaded",
        }
