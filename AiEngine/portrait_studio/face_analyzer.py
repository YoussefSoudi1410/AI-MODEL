"""Portrait face analysis & mask caching for CPU-only inference (Intel i7-7500U / 8GB RAM).

Uses (when installed/present):
1. MediaPipe FaceMesh (refine_landmarks=True -> 478 landmarks incl. iris contours)
2. Optional local BiSeNet CelebAMask-HQ ONNX (AiEngine/models/bisenet_celebamask.onnx)
3. Graceful OpenCV anatomical fallback (Haar face/eye + YCrCb/HSV skin + cranial hair)

All masks and landmarks are cached in memory per image hash so retouch sliders re-render in <300ms.
"""

from __future__ import annotations

import base64
import io
import math
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import cv2
import numpy as np
from PIL import Image

from config import MODELS_DIR, ONNX_INTER_OP_THREADS, ONNX_INTRA_OP_THREADS

BISENET_MODEL_PATH: Path = MODELS_DIR / "bisenet_celebamask.onnx"

# MediaPipe FaceMesh landmark indices
LEFT_EYE_OUTLINE = [33, 246, 161, 160, 159, 158, 157, 173, 133, 155, 154, 153, 145, 144, 163, 7]
RIGHT_EYE_OUTLINE = [263, 466, 388, 387, 386, 385, 384, 398, 362, 382, 381, 380, 374, 373, 390, 249]
LEFT_IRIS = [468, 469, 470, 471, 472]
RIGHT_IRIS = [473, 474, 475, 476, 477]
LEFT_BROW = [70, 63, 105, 66, 107, 55, 65, 52, 53, 46]
RIGHT_BROW = [300, 293, 334, 296, 336, 285, 295, 282, 283, 276]
OUTER_LIPS = [61, 146, 91, 181, 84, 17, 314, 405, 321, 375, 291, 409, 270, 269, 267, 0, 37, 39, 40, 185]
INNER_LIPS = [78, 95, 88, 178, 87, 14, 317, 402, 318, 324, 308, 415, 310, 311, 312, 13, 82, 81, 80, 191]
FACE_OVAL = [
    10, 338, 297, 332, 284, 251, 389, 356, 454, 323, 361, 288,
    397, 365, 379, 378, 400, 377, 152, 148, 176, 149, 150, 136,
    172, 58, 132, 93, 234, 127, 162, 21, 54, 103, 67, 109,
]
LEFT_UNDER_EYE = [33, 7, 163, 144, 145, 153, 154, 155, 133, 243, 112, 26, 22, 23, 24, 110, 25]
RIGHT_UNDER_EYE = [263, 249, 390, 373, 374, 380, 381, 382, 362, 463, 341, 256, 252, 253, 254, 339, 255]


@dataclass
class CachedPortraitData:
    image_hash: str
    orig_width: int
    orig_height: int
    rgb_preview: np.ndarray
    rgb_full: np.ndarray
    # Float masks [0..1] at preview resolution
    skin_mask: np.ndarray
    hair_mask: np.ndarray
    left_iris_mask: np.ndarray
    right_iris_mask: np.ndarray
    left_eye_mask: np.ndarray
    right_eye_mask: np.ndarray
    sclera_mask: np.ndarray
    lips_mask: np.ndarray
    mouth_inner_mask: np.ndarray
    brows_mask: np.ndarray
    under_eye_mask: np.ndarray
    # Geometry metadata (normalized [0..1] coordinates so they scale cleanly to full export)
    face_box: Tuple[float, float, float, float]  # x, y, w, h
    roll_angle_deg: float
    left_iris_center: Tuple[float, float]
    left_iris_radius: float
    right_iris_center: Tuple[float, float]
    right_iris_radius: float
    crown_anchor: Tuple[float, float]
    head_width_norm: float
    landmarks_detected: bool
    backends: Dict[str, str] = field(default_factory=dict)


class PortraitCacheManager:
    """Thread-safe LRU cache holding up to 3 portrait analyses to stay well under 8GB RAM."""

    def __init__(self, max_items: int = 3) -> None:
        self._max_items = max_items
        self._items: OrderedDict[str, CachedPortraitData] = OrderedDict()
        self._lock = threading.Lock()

    def put(self, data: CachedPortraitData) -> None:
        with self._lock:
            self._items[data.image_hash] = data
            self._items.move_to_end(data.image_hash)
            while len(self._items) > self._max_items:
                self._items.popitem(last=False)

    def get(self, image_hash: Optional[str] = None) -> Optional[CachedPortraitData]:
        with self._lock:
            if image_hash and image_hash in self._items:
                self._items.move_to_end(image_hash)
                return self._items[image_hash]
            if not image_hash and self._items:
                return next(reversed(self._items.values()))
            return None

    def clear(self) -> None:
        with self._lock:
            self._items.clear()


class LocalPortraitAnalyzer:
    """CPU-friendly portrait landmark & semantic mask extractor."""

    def __init__(self) -> None:
        self._bisenet_session = None
        self._bisenet_tried = False
        self._mp_mesh = None
        self._mp_tried = False
        self._mp_available = False
        self._face_cascade = None
        self._eye_cascade = None

    def _ensure_cascades(self) -> None:
        if self._face_cascade is not None:
            return
        try:
            haar_dir = cv2.data.haarcascades
            self._face_cascade = cv2.CascadeClassifier(haar_dir + "haarcascade_frontalface_default.xml")
            self._eye_cascade = cv2.CascadeClassifier(haar_dir + "haarcascade_eye.xml")
        except Exception:
            self._face_cascade = None
            self._eye_cascade = None

    def _ensure_mediapipe(self) -> bool:
        if self._mp_tried:
            return self._mp_available
        self._mp_tried = True
        try:
            import mediapipe as mp  # type: ignore

            if hasattr(mp, "solutions") and hasattr(mp.solutions, "face_mesh"):
                self._mp_mesh = mp.solutions.face_mesh.FaceMesh(
                    static_image_mode=True,
                    max_num_faces=1,
                    refine_landmarks=True,
                    min_detection_confidence=0.45,
                )
                self._mp_available = True
        except Exception:
            self._mp_mesh = None
            self._mp_available = False
        return self._mp_available

    def _ensure_bisenet(self):
        if self._bisenet_tried:
            return self._bisenet_session
        self._bisenet_tried = True
        if not BISENET_MODEL_PATH.exists():
            return None
        try:
            import onnxruntime as ort  # type: ignore

            so = ort.SessionOptions()
            so.intra_op_num_threads = ONNX_INTRA_OP_THREADS
            so.inter_op_num_threads = ONNX_INTER_OP_THREADS
            self._bisenet_session = ort.InferenceSession(
                str(BISENET_MODEL_PATH), sess_options=so, providers=["CPUExecutionProvider"]
            )
        except Exception:
            self._bisenet_session = None
        return self._bisenet_session

    def unload_all(self) -> None:
        self._bisenet_session = None
        self._bisenet_tried = False
        if self._mp_mesh is not None:
            try:
                self._mp_mesh.close()
            except Exception:
                pass
            self._mp_mesh = None
            self._mp_tried = False
            self._mp_available = False

    def analyze(self, image_hash: str, rgb_preview: np.ndarray, rgb_full: np.ndarray, orig_w: int, orig_h: int) -> CachedPortraitData:
        h, w = rgb_preview.shape[:2]
        backends: Dict[str, str] = {}

        # 1. Optional BiSeNet CelebAMask-HQ semantic parsing (if local ONNX model exists)
        bisenet_parse = self._run_bisenet_parse(rgb_preview)
        if bisenet_parse is not None:
            backends["segmentation"] = "bisenet-celebamask-onnx"
        else:
            backends["segmentation"] = "anatomical-opencv-ycrcb"

        # 2. Landmarks: prefer MediaPipe FaceMesh (478 points incl. iris)
        pts = None
        if self._ensure_mediapipe() and self._mp_mesh is not None:
            try:
                res = self._mp_mesh.process(rgb_preview)
                if res.multi_face_landmarks:
                    lm = res.multi_face_landmarks[0].landmark
                    pts = np.array([(p.x * w, p.y * h) for p in lm], dtype=np.float32)
                    backends["landmarks"] = "mediapipe-facemesh-478"
            except Exception:
                pts = None

        if pts is not None and len(pts) >= 478:
            data = self._build_from_mediapipe(image_hash, rgb_preview, rgb_full, orig_w, orig_h, pts, bisenet_parse, backends)
        else:
            backends["landmarks"] = "opencv-haar-fallback"
            data = self._build_from_opencv_fallback(image_hash, rgb_preview, rgb_full, orig_w, orig_h, bisenet_parse, backends)

        return data

    def _run_bisenet_parse(self, rgb: np.ndarray) -> Optional[np.ndarray]:
        sess = self._ensure_bisenet()
        if sess is None:
            return None
        try:
            h, w = rgb.shape[:2]
            inp = cv2.resize(rgb, (512, 512), interpolation=cv2.INTER_LINEAR).astype(np.float32) / 255.0
            mean = np.array([0.485, 0.456, 0.406], dtype=np.float32)
            std = np.array([0.229, 0.224, 0.225], dtype=np.float32)
            inp = ((inp - mean) / std).transpose(2, 0, 1)[None, ...]
            input_name = sess.get_inputs()[0].name
            out = sess.run(None, {input_name: inp})[0]
            parsing = np.argmax(out[0], axis=0).astype(np.uint8)
            return cv2.resize(parsing, (w, h), interpolation=cv2.INTER_NEAREST)
        except Exception:
            return None

    def _poly_mask(self, h: int, w: int, pts: np.ndarray, indices: List[int], feather: int = 3) -> np.ndarray:
        mask = np.zeros((h, w), dtype=np.float32)
        poly = np.round(pts[indices]).astype(np.int32)
        cv2.fillPoly(mask, [poly], 1.0)
        if feather > 0:
            k = feather if feather % 2 == 1 else feather + 1
            mask = cv2.GaussianBlur(mask, (k, k), 0)
        return mask

    def _build_from_mediapipe(
        self,
        image_hash: str,
        rgb_preview: np.ndarray,
        rgb_full: np.ndarray,
        orig_w: int,
        orig_h: int,
        pts: np.ndarray,
        bisenet: Optional[np.ndarray],
        backends: Dict[str, str],
    ) -> CachedPortraitData:
        h, w = rgb_preview.shape[:2]

        face_oval = self._poly_mask(h, w, pts, FACE_OVAL, feather=7)
        left_eye = self._poly_mask(h, w, pts, LEFT_EYE_OUTLINE, feather=3)
        right_eye = self._poly_mask(h, w, pts, RIGHT_EYE_OUTLINE, feather=3)
        brows = np.maximum(
            self._poly_mask(h, w, pts, LEFT_BROW, feather=5),
            self._poly_mask(h, w, pts, RIGHT_BROW, feather=5),
        )
        outer_lips = self._poly_mask(h, w, pts, OUTER_LIPS, feather=4)
        inner_lips = self._poly_mask(h, w, pts, INNER_LIPS, feather=2)
        lips = np.clip(outer_lips - inner_lips * 0.92, 0.0, 1.0)

        # Under-eye crescent masks (shifted slightly down below lower eyelid)
        left_ue_pts = pts[LEFT_UNDER_EYE].copy()
        left_ue_pts[:, 1] += h * 0.015
        right_ue_pts = pts[RIGHT_UNDER_EYE].copy()
        right_ue_pts[:, 1] += h * 0.015
        under_eye = np.zeros((h, w), dtype=np.float32)
        cv2.fillPoly(under_eye, [np.round(left_ue_pts).astype(np.int32)], 1.0)
        cv2.fillPoly(under_eye, [np.round(right_ue_pts).astype(np.int32)], 1.0)
        under_eye = cv2.GaussianBlur(under_eye, (21, 21), 0)
        under_eye = np.clip(under_eye * (1.0 - np.maximum(left_eye, right_eye)), 0.0, 1.0)

        # Iris masks strictly clipped by eyelid outline so color never bleeds onto lashes/eyelids
        li_center = pts[LEFT_IRIS[0]]
        ri_center = pts[RIGHT_IRIS[0]]
        li_r = float(np.mean(np.linalg.norm(pts[LEFT_IRIS[1:]] - li_center, axis=1)))
        ri_r = float(np.mean(np.linalg.norm(pts[RIGHT_IRIS[1:]] - ri_center, axis=1)))
        li_r = max(2.5, li_r)
        ri_r = max(2.5, ri_r)

        left_iris = np.zeros((h, w), dtype=np.float32)
        right_iris = np.zeros((h, w), dtype=np.float32)
        cv2.circle(left_iris, (int(round(li_center[0])), int(round(li_center[1]))), int(round(li_r * 1.05)), 1.0, -1)
        cv2.circle(right_iris, (int(round(ri_center[0])), int(round(ri_center[1]))), int(round(ri_r * 1.05)), 1.0, -1)
        left_iris = cv2.GaussianBlur(left_iris, (5, 5), 0) * np.clip(left_eye * 1.15, 0.0, 1.0)
        right_iris = cv2.GaussianBlur(right_iris, (5, 5), 0) * np.clip(right_eye * 1.15, 0.0, 1.0)

        # Sclera = eye opening minus iris
        sclera = np.clip(np.maximum(left_eye, right_eye) - np.maximum(left_iris, right_iris) * 1.15, 0.0, 1.0)

        # Face geometry & roll angle from eye centers
        dx = float(ri_center[0] - li_center[0])
        dy = float(ri_center[1] - li_center[1])
        roll_deg = math.degrees(math.atan2(dy, dx))

        oval_pts = pts[FACE_OVAL]
        fx0, fy0 = float(np.min(oval_pts[:, 0])), float(np.min(oval_pts[:, 1]))
        fx1, fy1 = float(np.max(oval_pts[:, 0])), float(np.max(oval_pts[:, 1]))
        fw, fh = max(20.0, fx1 - fx0), max(20.0, fy1 - fy0)

        crown_x = float((fx0 + fx1) * 0.5) / w
        crown_y = max(0.0, float(fy0 - fh * 0.14)) / h

        # Skin & Hair masks
        if bisenet is not None:
            skin_raw = ((bisenet == 1) | (bisenet == 14)).astype(np.float32)  # face + neck
            hair_raw = (bisenet == 17).astype(np.float32)
            skin_mask = cv2.GaussianBlur(skin_raw, (9, 9), 0)
            hair_mask = cv2.GaussianBlur(hair_raw, (11, 11), 0)
        else:
            skin_mask = self._estimate_skin_mask_ycrcb(rgb_preview, face_oval)
            hair_mask = self._estimate_hair_mask_cranial(rgb_preview, (fx0, fy0, fw, fh), skin_mask)

        # Strictly exclude eyes, brows, lips, hair from skin mask
        exclusions = np.clip(
            np.maximum.reduce([left_eye, right_eye, brows, outer_lips, hair_mask * 0.85]),
            0.0,
            1.0,
        )
        skin_mask = np.clip(skin_mask * (1.0 - exclusions), 0.0, 1.0)

        return CachedPortraitData(
            image_hash=image_hash,
            orig_width=orig_w,
            orig_height=orig_h,
            rgb_preview=rgb_preview,
            rgb_full=rgb_full,
            skin_mask=skin_mask,
            hair_mask=hair_mask,
            left_iris_mask=left_iris,
            right_iris_mask=right_iris,
            left_eye_mask=left_eye,
            right_eye_mask=right_eye,
            sclera_mask=sclera,
            lips_mask=lips,
            mouth_inner_mask=inner_lips,
            brows_mask=brows,
            under_eye_mask=under_eye,
            face_box=(fx0 / w, fy0 / h, fw / w, fh / h),
            roll_angle_deg=roll_deg,
            left_iris_center=(float(li_center[0]) / w, float(li_center[1]) / h),
            left_iris_radius=li_r / float(max(w, h)),
            right_iris_center=(float(ri_center[0]) / w, float(ri_center[1]) / h),
            right_iris_radius=ri_r / float(max(w, h)),
            crown_anchor=(crown_x, crown_y),
            head_width_norm=fw / float(w),
            landmarks_detected=True,
            backends=backends,
        )

    def _build_from_opencv_fallback(
        self,
        image_hash: str,
        rgb_preview: np.ndarray,
        rgb_full: np.ndarray,
        orig_w: int,
        orig_h: int,
        bisenet: Optional[np.ndarray],
        backends: Dict[str, str],
    ) -> CachedPortraitData:
        self._ensure_cascades()
        h, w = rgb_preview.shape[:2]
        gray = cv2.cvtColor(rgb_preview, cv2.COLOR_RGB2GRAY)

        face_detected = False
        fx0, fy0, fw, fh = w * 0.25, h * 0.18, w * 0.50, h * 0.58
        if self._face_cascade is not None and not self._face_cascade.empty():
            faces = self._face_cascade.detectMultiScale(gray, scaleFactor=1.12, minNeighbors=5, minSize=(int(min(w, h) * 0.16), int(min(w, h) * 0.16)))
            if len(faces) > 0:
                best = max(faces, key=lambda b: b[2] * b[3])
                fx0, fy0, fw, fh = [float(v) for v in best]
                face_detected = True

        # Approximate face oval
        face_oval = np.zeros((h, w), dtype=np.float32)
        cx, cy = int(fx0 + fw * 0.5), int(fy0 + fh * 0.52)
        cv2.ellipse(face_oval, (cx, cy), (int(fw * 0.44), int(fh * 0.54)), 0, 0, 360, 1.0, -1)
        face_oval = cv2.GaussianBlur(face_oval, (15, 15), 0)

        # Eye detection inside upper half of face box
        left_eye_c = (fx0 + fw * 0.31, fy0 + fh * 0.38)
        right_eye_c = (fx0 + fw * 0.69, fy0 + fh * 0.38)
        eye_rx, eye_ry = fw * 0.105, fh * 0.048
        if self._eye_cascade is not None and not self._eye_cascade.empty():
            ux0, uy0 = max(0, int(fx0)), max(0, int(fy0 + fh * 0.15))
            ux1, uy1 = min(w, int(fx0 + fw)), min(h, int(fy0 + fh * 0.58))
            roi = gray[uy0:uy1, ux0:ux1]
            if roi.size > 0:
                eyes = self._eye_cascade.detectMultiScale(roi, scaleFactor=1.08, minNeighbors=4, minSize=(int(fw * 0.11), int(fh * 0.08)))
                if len(eyes) >= 2:
                    eyes_sorted = sorted(eyes, key=lambda b: b[2] * b[3], reverse=True)[:2]
                    eyes_lr = sorted(eyes_sorted, key=lambda b: b[0])
                    le, re_ = eyes_lr[0], eyes_lr[1]
                    left_eye_c = (ux0 + le[0] + le[2] * 0.5, uy0 + le[1] + le[3] * 0.5)
                    right_eye_c = (ux0 + re_[0] + re_[2] * 0.5, uy0 + re_[1] + re_[3] * 0.5)
                    eye_rx = max(6.0, float(le[2] + re_[2]) * 0.18)
                    eye_ry = max(4.0, float(le[3] + re_[3]) * 0.12)

        left_eye = np.zeros((h, w), dtype=np.float32)
        right_eye = np.zeros((h, w), dtype=np.float32)
        cv2.ellipse(left_eye, (int(left_eye_c[0]), int(left_eye_c[1])), (int(eye_rx), int(eye_ry)), 0, 0, 360, 1.0, -1)
        cv2.ellipse(right_eye, (int(right_eye_c[0]), int(right_eye_c[1])), (int(eye_rx), int(eye_ry)), 0, 0, 360, 1.0, -1)
        left_eye = cv2.GaussianBlur(left_eye, (5, 5), 0)
        right_eye = cv2.GaussianBlur(right_eye, (5, 5), 0)

        iris_r = max(3.5, eye_ry * 0.92)
        left_iris = np.zeros((h, w), dtype=np.float32)
        right_iris = np.zeros((h, w), dtype=np.float32)
        cv2.circle(left_iris, (int(left_eye_c[0]), int(left_eye_c[1])), int(iris_r), 1.0, -1)
        cv2.circle(right_iris, (int(right_eye_c[0]), int(right_eye_c[1])), int(iris_r), 1.0, -1)
        left_iris = cv2.GaussianBlur(left_iris, (5, 5), 0) * np.clip(left_eye * 1.15, 0.0, 1.0)
        right_iris = cv2.GaussianBlur(right_iris, (5, 5), 0) * np.clip(right_eye * 1.15, 0.0, 1.0)

        sclera = np.clip(np.maximum(left_eye, right_eye) - np.maximum(left_iris, right_iris) * 1.15, 0.0, 1.0)

        # Approximate brows & lips & under-eye
        brows = np.zeros((h, w), dtype=np.float32)
        cv2.ellipse(brows, (int(left_eye_c[0]), int(left_eye_c[1] - fh * 0.095)), (int(eye_rx * 1.2), int(max(3, fh * 0.028))), -6, 0, 360, 1.0, -1)
        cv2.ellipse(brows, (int(right_eye_c[0]), int(right_eye_c[1] - fh * 0.095)), (int(eye_rx * 1.2), int(max(3, fh * 0.028))), 6, 0, 360, 1.0, -1)
        brows = cv2.GaussianBlur(brows, (7, 7), 0)

        lips = np.zeros((h, w), dtype=np.float32)
        lip_cx, lip_cy = int(fx0 + fw * 0.5), int(fy0 + fh * 0.77)
        cv2.ellipse(lips, (lip_cx, lip_cy), (int(fw * 0.165), int(fh * 0.055)), 0, 0, 360, 1.0, -1)
        lips = cv2.GaussianBlur(lips, (9, 9), 0)

        inner_lips = np.zeros((h, w), dtype=np.float32)
        cv2.ellipse(inner_lips, (lip_cx, lip_cy), (int(fw * 0.12), int(fh * 0.022)), 0, 0, 360, 1.0, -1)

        under_eye = np.zeros((h, w), dtype=np.float32)
        cv2.ellipse(under_eye, (int(left_eye_c[0]), int(left_eye_c[1] + fh * 0.068)), (int(eye_rx * 1.15), int(max(4, fh * 0.042))), 0, 0, 360, 1.0, -1)
        cv2.ellipse(under_eye, (int(right_eye_c[0]), int(right_eye_c[1] + fh * 0.068)), (int(eye_rx * 1.15), int(max(4, fh * 0.042))), 0, 0, 360, 1.0, -1)
        under_eye = cv2.GaussianBlur(under_eye, (21, 21), 0)
        under_eye = np.clip(under_eye * (1.0 - np.maximum(left_eye, right_eye)), 0.0, 1.0)

        if bisenet is not None:
            skin_mask = cv2.GaussianBlur(((bisenet == 1) | (bisenet == 14)).astype(np.float32), (9, 9), 0)
            hair_mask = cv2.GaussianBlur((bisenet == 17).astype(np.float32), (11, 11), 0)
        else:
            skin_mask = self._estimate_skin_mask_ycrcb(rgb_preview, face_oval)
            hair_mask = self._estimate_hair_mask_cranial(rgb_preview, (fx0, fy0, fw, fh), skin_mask)

        exclusions = np.clip(np.maximum.reduce([left_eye, right_eye, brows, lips, hair_mask * 0.85]), 0.0, 1.0)
        skin_mask = np.clip(skin_mask * (1.0 - exclusions), 0.0, 1.0)

        dx = float(right_eye_c[0] - left_eye_c[0])
        dy = float(right_eye_c[1] - left_eye_c[1])
        roll_deg = math.degrees(math.atan2(dy, dx))

        return CachedPortraitData(
            image_hash=image_hash,
            orig_width=orig_w,
            orig_height=orig_h,
            rgb_preview=rgb_preview,
            rgb_full=rgb_full,
            skin_mask=skin_mask,
            hair_mask=hair_mask,
            left_iris_mask=left_iris,
            right_iris_mask=right_iris,
            left_eye_mask=left_eye,
            right_eye_mask=right_eye,
            sclera_mask=sclera,
            lips_mask=lips,
            mouth_inner_mask=inner_lips,
            brows_mask=brows,
            under_eye_mask=under_eye,
            face_box=(fx0 / w, fy0 / h, fw / w, fh / h),
            roll_angle_deg=roll_deg,
            left_iris_center=(left_eye_c[0] / w, left_eye_c[1] / h),
            left_iris_radius=iris_r / float(max(w, h)),
            right_iris_center=(right_eye_c[0] / w, right_eye_c[1] / h),
            right_iris_radius=iris_r / float(max(w, h)),
            crown_anchor=((fx0 + fw * 0.5) / w, max(0.0, fy0 - fh * 0.14) / h),
            head_width_norm=fw / float(w),
            landmarks_detected=face_detected,
            backends=backends,
        )

    def _estimate_skin_mask_ycrcb(self, rgb: np.ndarray, face_oval: np.ndarray) -> np.ndarray:
        h, w = rgb.shape[:2]
        ycrcb = cv2.cvtColor(rgb, cv2.COLOR_RGB2YCrCb)
        hsv = cv2.cvtColor(rgb, cv2.COLOR_RGB2HSV)

        # Sample adaptive skin tone statistics inside central face oval
        sample_zone = face_oval > 0.65
        if np.count_nonzero(sample_zone) > 150:
            cr_med = float(np.median(ycrcb[:, :, 1][sample_zone]))
            cb_med = float(np.median(ycrcb[:, :, 2][sample_zone]))
            cr_dist = np.abs(ycrcb[:, :, 1].astype(np.float32) - cr_med)
            cb_dist = np.abs(ycrcb[:, :, 2].astype(np.float32) - cb_med)
            adaptive = np.exp(-((cr_dist / 18.0) ** 2 + (cb_dist / 18.0) ** 2))
        else:
            adaptive = np.ones((h, w), dtype=np.float32)

        generic = ((ycrcb[:, :, 1] >= 132) & (ycrcb[:, :, 1] <= 178) & (ycrcb[:, :, 2] >= 75) & (ycrcb[:, :, 2] <= 132) & (hsv[:, :, 2] > 35)).astype(np.float32)
        combined = np.clip(0.55 * adaptive + 0.45 * generic, 0.0, 1.0)
        # Allow skin softly inside face oval + gentle neck extension below
        mask = combined * np.clip(face_oval * 1.15, 0.0, 1.0)
        mask = cv2.GaussianBlur(mask, (11, 11), 0)
        return np.clip(mask, 0.0, 1.0)

    def _estimate_hair_mask_cranial(self, rgb: np.ndarray, face_box: Tuple[float, float, float, float], skin_mask: np.ndarray) -> np.ndarray:
        h, w = rgb.shape[:2]
        fx0, fy0, fw, fh = face_box

        # Cranial arch region above and framing the face
        arch = np.zeros((h, w), dtype=np.float32)
        cx = int(fx0 + fw * 0.5)
        cy = int(fy0 + fh * 0.25)
        cv2.ellipse(arch, (cx, cy), (int(fw * 0.80), int(fh * 0.78)), 0, 0, 360, 1.0, -1)
        arch = cv2.GaussianBlur(arch, (31, 31), 0)

        # Sample likely hair color above forehead
        sy0 = max(0, int(fy0 - fh * 0.26))
        sy1 = max(sy0 + 4, int(fy0 + fh * 0.04))
        sx0 = max(0, int(fx0 + fw * 0.22))
        sx1 = min(w, int(fx0 + fw * 0.78))
        lab = cv2.cvtColor(rgb, cv2.COLOR_RGB2LAB).astype(np.float32)

        if sy1 > sy0 and sx1 > sx0:
            sample = lab[sy0:sy1, sx0:sx1]
            # Use darker half of forehead-top patch to avoid bright wall background leaking in
            l_vals = sample[:, :, 0]
            thresh = float(np.percentile(l_vals, 55))
            sel = l_vals <= thresh
            if np.count_nonzero(sel) > 20:
                ref_l = float(np.median(sample[:, :, 0][sel]))
                ref_a = float(np.median(sample[:, :, 1][sel]))
                ref_b = float(np.median(sample[:, :, 2][sel]))
            else:
                ref_l, ref_a, ref_b = float(np.median(sample[:, :, 0])), float(np.median(sample[:, :, 1])), float(np.median(sample[:, :, 2]))
        else:
            ref_l, ref_a, ref_b = 45.0, 128.0, 128.0

        dist = np.sqrt(
            ((lab[:, :, 0] - ref_l) / 36.0) ** 2
            + ((lab[:, :, 1] - ref_a) / 20.0) ** 2
            + ((lab[:, :, 2] - ref_b) / 20.0) ** 2
        )
        color_prob = np.exp(-0.75 * (dist ** 2))
        hair = arch * color_prob * (1.0 - np.clip(skin_mask * 1.35, 0.0, 1.0))

        # Keep lower face center clean from false beard/collar capture
        face_inner = np.zeros((h, w), dtype=np.float32)
        cv2.ellipse(face_inner, (int(fx0 + fw * 0.5), int(fy0 + fh * 0.56)), (int(fw * 0.36), int(fh * 0.42)), 0, 0, 360, 1.0, -1)
        face_inner = cv2.GaussianBlur(face_inner, (21, 21), 0)
        hair = hair * (1.0 - face_inner)

        hair = cv2.GaussianBlur(hair, (9, 9), 0)
        return np.clip(hair * 1.35, 0.0, 1.0)


def mask_to_b64_png(mask_float: np.ndarray, tint_rgb: Tuple[int, int, int]) -> str:
    h, w = mask_float.shape[:2]
    scale = min(1.0, 220.0 / float(max(h, w)))
    if scale < 1.0:
        m = cv2.resize(mask_float, (max(16, int(w * scale)), max(16, int(h * scale))), interpolation=cv2.INTER_AREA)
    else:
        m = mask_float
    mh, mw = m.shape[:2]
    canvas = np.full((mh, mw, 3), 14, dtype=np.uint8)
    for c in range(3):
        canvas[:, :, c] = np.clip(canvas[:, :, c] * (1.0 - m) + tint_rgb[c] * m, 0, 255).astype(np.uint8)
    buf = io.BytesIO()
    Image.fromarray(canvas).save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode("ascii")
