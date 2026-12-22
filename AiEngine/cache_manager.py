"""Thread-safe single-image vision cache avoiding redundant ONNX inference on slider changes."""

from __future__ import annotations

import gc
import threading
from dataclasses import dataclass, field
from typing import Dict, Optional

import numpy as np


@dataclass
class CachedVisionArtifacts:
    image_hash: str
    width: int
    height: int
    rgb: np.ndarray  # HxWx3 uint8 (analysis resolution, capped <= 1024px)
    rgb_full: np.ndarray  # HxWx3 uint8 (original or capped <= 2400px for crisp export)
    mask: Optional[np.ndarray] = None  # HxW uint8 [0..255]
    depth: Optional[np.ndarray] = None  # HxW float32 [0..1] (1 = closest / foreground)
    edges: Optional[np.ndarray] = None  # HxW float32 [0..1]
    backends: Dict[str, str] = field(default_factory=dict)


class VisionCacheManager:
    """Keeps only the active image's vision tensors in RAM to stay strictly under 3-4GB."""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._current: Optional[CachedVisionArtifacts] = None

    def get(self, image_hash: Optional[str] = None) -> Optional[CachedVisionArtifacts]:
        with self._lock:
            if self._current is None:
                return None
            if image_hash is not None and self._current.image_hash != image_hash:
                return None
            return self._current

    def put(self, artifacts: CachedVisionArtifacts) -> None:
        with self._lock:
            self._current = artifacts
            gc.collect()

    def clear(self) -> None:
        with self._lock:
            self._current = None
            gc.collect()

    @property
    def active_hash(self) -> Optional[str]:
        with self._lock:
            return self._current.image_hash if self._current else None
