"""Central configuration tuned for Intel Core i7-7500U (2 cores / 4 threads, 8GB RAM)."""

from pathlib import Path
import os

HOST: str = "127.0.0.1"
PORT: int = int(os.environ.get("GENART_PORT", "8765"))

ENGINE_DIR: Path = Path(__file__).resolve().parent
MODELS_DIR: Path = ENGINE_DIR / "models"
OUTPUTS_DIR: Path = ENGINE_DIR / "outputs"

MODELS_DIR.mkdir(parents=True, exist_ok=True)
OUTPUTS_DIR.mkdir(parents=True, exist_ok=True)

# Hardware / memory guardrails (target ceiling <= 3.5 GB RSS)
ONNX_INTRA_OP_THREADS: int = max(1, min(4, os.cpu_count() or 2))
ONNX_INTER_OP_THREADS: int = 1

MAX_ANALYSIS_EDGE: int = 640
MAX_STATIC_PREVIEW_EDGE: int = 1024
MAX_STATIC_EXPORT_EDGE: int = 2400
MAX_ANIMATED_WIDTH: int = 720
MAX_ANIMATED_HEIGHT: int = 720
MAX_POINT_CLOUD_POINTS: int = 20000
MAX_VORONOI_POINTS: int = 2200

# Optional local ONNX model filenames placed inside AiEngine/models/
ISNET_MODEL_PATH: Path = MODELS_DIR / "isnet-general-use.onnx"
BIREFNET_MODEL_PATH: Path = MODELS_DIR / "birefnet-lite.onnx"
DEPTH_ANYTHING_MODEL_PATH: Path = MODELS_DIR / "depth_anything_v2_vits.onnx"
PIDINET_MODEL_PATH: Path = MODELS_DIR / "pidinet.onnx"
DEXINED_MODEL_PATH: Path = MODELS_DIR / "dexined.onnx"
