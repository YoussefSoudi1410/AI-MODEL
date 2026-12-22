"""Optional CLI helper to pre-download local ONNX weights into AiEngine/models/ for 100% offline use.

Usage:
    python download_models.py --isnet --depth
"""

from __future__ import annotations

import argparse
import sys
import urllib.request

from config import DEPTH_ANYTHING_MODEL_PATH, ISNET_MODEL_PATH

MODEL_URLS = {
    "depth": (
        "https://huggingface.co/onnx-community/depth-anything-v2-small/resolve/main/onnx/model_quantized.onnx",
        DEPTH_ANYTHING_MODEL_PATH,
        "Depth Anything V2 Small (quantized ONNX, CPU-fast)",
    ),
    "isnet": (
        "https://github.com/danielgatis/rembg/releases/download/v0.0.0/isnet-general-use.onnx",
        ISNET_MODEL_PATH,
        "IS-Net General Use (Background Removal ONNX)",
    ),
}


def download(url: str, dest, label: str) -> None:
    if dest.exists() and dest.stat().st_size > 1_000_000:
        print(f"[SKIP] {label} already exists at {dest}")
        return
    print(f"[DOWNLOADING] {label} -> {dest}")
    temp = dest.with_suffix(".part")

    def _progress(blocks: int, block_size: int, total: int) -> None:
        if total > 0:
            pct = min(100.0, (blocks * block_size * 100.0) / total)
            sys.stdout.write(f"\r  {pct:5.1f}%")
            sys.stdout.flush()

    urllib.request.urlretrieve(url, str(temp), _progress)
    print()
    temp.replace(dest)
    print(f"[DONE] Saved {dest.name} ({dest.stat().st_size / (1024 * 1024):.1f} MB)")


def main() -> None:
    parser = argparse.ArgumentParser(description="Pre-download local ONNX models for Generative Art Studio.")
    parser.add_argument("--depth", action="store_true", help="Download Depth Anything V2 Small (quantized ONNX)")
    parser.add_argument("--isnet", action="store_true", help="Download IS-Net background removal ONNX")
    parser.add_argument("--all", action="store_true", help="Download all optional models")
    args = parser.parse_args()

    selected = []
    if args.all or args.isnet:
        selected.append("isnet")
    if args.all or args.depth:
        selected.append("depth")

    if not selected:
        parser.print_help()
        print("\nNote: Even without optional ONNX weights, AiEngine runs locally using OpenCV fallbacks.")
        return

    for key in selected:
        url, dest, label = MODEL_URLS[key]
        download(url, dest, label)


if __name__ == "__main__":
    main()
