"""FastAPI local AI engine server hosted strictly on 127.0.0.1:8765.

Launched silently in the background by DesktopApp (C# WPF / .NET 8) with CreateNoWindow = true.
Caches Mask, Depth Map, and Edge Map per image hash so slider/style tweaks re-render in milliseconds.
"""

from __future__ import annotations

import base64
import hashlib
import io
import os
import threading
import time
from pathlib import Path
from typing import Any, Dict, Optional

import cv2
import numpy as np
import psutil
import uvicorn
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse, JSONResponse
from PIL import Image
from pydantic import BaseModel

from cache_manager import CachedVisionArtifacts, VisionCacheManager
from config import (
    HOST,
    MAX_STATIC_EXPORT_EDGE,
    MAX_STATIC_PREVIEW_EDGE,
    OUTPUTS_DIR,
    PORT,
)
from generators.animated_3d_reveal import render_3d_reveal_animation
from generators.static_art import render_static_artwork
from portrait_studio.face_analyzer import (
    CachedPortraitData,
    LocalPortraitAnalyzer,
    PortraitCacheManager,
    mask_to_b64_png,
)
from portrait_studio.retouch_engine import (
    DisabledInpaintHairProvider,
    encode_rgb_bytes,
    list_hairstyle_presets,
    render_portrait_retouch,
)
from pygame_runner import PygameJobManager, SAMPLE_PYGAME_CODE
from vision_pipeline import LocalVisionPipeline

app = FastAPI(title="Generative Art Studio - Local AI Engine", version="1.1.0")
cache = VisionCacheManager()
vision = LocalVisionPipeline()
pygame_jobs = PygameJobManager()
portrait_cache = PortraitCacheManager(max_items=3)
portrait_analyzer = LocalPortraitAnalyzer()
inpaint_hair_provider = DisabledInpaintHairProvider()
process = psutil.Process(os.getpid())


def _resize_max_edge(rgb: np.ndarray, max_edge: int) -> np.ndarray:
    h, w = rgb.shape[:2]
    largest = max(h, w)
    if largest <= max_edge:
        return rgb
    scale = max_edge / float(largest)
    return cv2.resize(rgb, (max(32, int(round(w * scale))), max(32, int(round(h * scale)))), interpolation=cv2.INTER_AREA)


def _array_to_b64_png(arr: np.ndarray) -> str:
    pil = Image.fromarray(arr)
    buf = io.BytesIO()
    pil.save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode("ascii")


def _ram_usage_mb() -> float:
    return round(process.memory_info().rss / (1024.0 * 1024.0), 1)


@app.get("/health")
def health() -> Dict[str, Any]:
    active = cache.get()
    return {
        "status": "ok",
        "ram_mb": _ram_usage_mb(),
        "cached_image_hash": active.image_hash if active else None,
        "cached_size": [active.width, active.height] if active else None,
        "backends": vision.active_backends,
    }


@app.post("/analyze")
async def analyze_image(
    file: UploadFile = File(...),
    remove_background: bool = Form(True),
    estimate_depth: bool = Form(True),
    detect_edges: bool = Form(True),
) -> Dict[str, Any]:
    """Uploads an image once, computes & caches Mask + Depth + Edge maps for instant re-rendering."""
    t0 = time.perf_counter()
    raw = await file.read()
    if not raw:
        raise HTTPException(status_code=400, detail="Uploaded image file is empty.")

    img_hash = hashlib.sha256(raw).hexdigest()[:16]
    existing = cache.get(img_hash)
    if existing is not None:
        # Compute only any newly requested missing vision artifacts
        updated = False
        if remove_background and existing.mask is None:
            existing.mask, backend = vision.remove_background(existing.rgb)
            existing.backends["background_removal"] = backend
            updated = True
        if estimate_depth and existing.depth is None:
            existing.depth, backend = vision.estimate_depth(existing.rgb, existing.mask)
            existing.backends["depth_estimation"] = backend
            updated = True
        if detect_edges and existing.edges is None:
            existing.edges, backend = vision.detect_edges(existing.rgb)
            existing.backends["edge_detection"] = backend
            updated = True
        if updated:
            cache.put(existing)

        return {
            "image_hash": existing.image_hash,
            "width": existing.width,
            "height": existing.height,
            "cache_hit": not updated,
            "elapsed_ms": int((time.perf_counter() - t0) * 1000),
            "ram_mb": _ram_usage_mb(),
            "backends": existing.backends,
            "mask_preview_b64": _array_to_b64_png(existing.mask) if existing.mask is not None else None,
            "depth_preview_b64": _array_to_b64_png((existing.depth * 255).astype(np.uint8))
            if existing.depth is not None
            else None,
            "edge_preview_b64": _array_to_b64_png((existing.edges * 255).astype(np.uint8))
            if existing.edges is not None
            else None,
        }

    try:
        pil = Image.open(io.BytesIO(raw)).convert("RGB")
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Invalid image file: {exc}")

    rgb_orig = np.asarray(pil, dtype=np.uint8)
    orig_h, orig_w = rgb_orig.shape[:2]
    rgb_full = _resize_max_edge(rgb_orig, MAX_STATIC_EXPORT_EDGE)
    rgb_prev = _resize_max_edge(rgb_full, MAX_STATIC_PREVIEW_EDGE)

    backends: Dict[str, str] = {}
    mask_arr: Optional[np.ndarray] = None
    depth_arr: Optional[np.ndarray] = None
    edge_arr: Optional[np.ndarray] = None

    if remove_background:
        mask_arr, backends["background_removal"] = vision.remove_background(rgb_prev)
    if estimate_depth:
        depth_arr, backends["depth_estimation"] = vision.estimate_depth(rgb_prev, mask_arr)
    if detect_edges:
        edge_arr, backends["edge_detection"] = vision.detect_edges(rgb_prev)

    artifacts = CachedVisionArtifacts(
        image_hash=img_hash,
        width=orig_w,
        height=orig_h,
        rgb=rgb_prev,
        rgb_full=rgb_full,
        mask=mask_arr,
        depth=depth_arr,
        edges=edge_arr,
        backends=backends,
    )
    cache.put(artifacts)

    return {
        "image_hash": img_hash,
        "width": orig_w,
        "height": orig_h,
        "cache_hit": False,
        "elapsed_ms": int((time.perf_counter() - t0) * 1000),
        "ram_mb": _ram_usage_mb(),
        "backends": backends,
        "mask_preview_b64": _array_to_b64_png(mask_arr) if mask_arr is not None else None,
        "depth_preview_b64": _array_to_b64_png((depth_arr * 255).astype(np.uint8))
        if depth_arr is not None
        else None,
        "edge_preview_b64": _array_to_b64_png((edge_arr * 255).astype(np.uint8))
        if edge_arr is not None
        else None,
    }


class StaticRenderRequest(BaseModel):
    image_hash: Optional[str] = None
    style: str = "flow_field"  # flow_field | voronoi_stipple | ascii_art | pixel_art
    full_resolution: bool = False
    include_svg: bool = True
    color_theme: str = "charcoal_ivory"
    density: float = 70.0
    detail: float = 75.0
    depth_warp: float = 0.45
    use_mask: bool = True
    use_depth: bool = True
    edge_overlay: bool = True
    bg_opacity: float = 0.12
    seed: int = 42108
    stipple_method: str = "voronoi"
    ascii_mode: str = "binary"
    ascii_grid_size: int = 10
    ascii_contrast: float = 1.25
    ascii_chars: str = "@#%*+=-:. "
    code_tokens: str = "def return self async await yield class"
    pixel_size: int = 10
    pixel_palette: str = "pico8"
    pixel_color_count: int = 12
    pixel_dithering: str = "bayer"
    pixel_grid_lines: bool = False
    pixel_grid_width: float = 1.0
    pixel_grid_color: str = "#0C0E12"
    pixel_bg_mode: str = "transparent"
    pixel_bg_color: str = "#0C0E12"


@app.post("/render/static")
def render_static(req: StaticRenderRequest) -> Dict[str, Any]:
    artifacts = cache.get(req.image_hash)
    if artifacts is None:
        raise HTTPException(status_code=404, detail="No cached image found. Call /analyze first.")

    src_rgb = artifacts.rgb_full if req.full_resolution else artifacts.rgb
    opts = req.model_dump()
    result = render_static_artwork(
        rgb=src_rgb,
        mask=artifacts.mask,
        depth=artifacts.depth,
        edges=artifacts.edges,
        style=req.style,
        opts=opts,
    )

    return {
        "image_b64": base64.b64encode(result.png_bytes).decode("ascii"),
        "svg_content": result.svg_content if req.include_svg else None,
        "width": result.width,
        "height": result.height,
        "elapsed_ms": result.elapsed_ms,
        "primitives_count": result.primitives_count,
        "ram_mb": _ram_usage_mb(),
        "backends": artifacts.backends,
    }


class AnimatedRenderRequest(BaseModel):
    image_hash: Optional[str] = None
    format: str = "mp4"  # mp4 | gif
    shader: str = "particles"  # particles | code_tokens
    width: int = 640
    height: int = 640
    fps: int = 24
    duration_sec: float = 4.5
    max_points: int = 11000
    depth_strength: float = 1.0
    rotation_deg: float = 18.0
    add_butterfly: bool = True
    add_dust_trail: bool = True
    use_mask: bool = True
    use_depth: bool = True
    code_tokens: str = "0 1 @ # * + AI 3D"
    seed: int = 42108


@app.post("/render/animated")
def render_animated(req: AnimatedRenderRequest) -> Dict[str, Any]:
    artifacts = cache.get(req.image_hash)
    if artifacts is None:
        raise HTTPException(status_code=404, detail="No cached image found. Call /analyze first.")

    out_stem = f"reveal_{artifacts.image_hash}_{int(time.time())}"
    out_path = OUTPUTS_DIR / out_stem
    info = render_3d_reveal_animation(
        rgb=artifacts.rgb,
        mask=artifacts.mask,
        depth=artifacts.depth,
        output_path=out_path,
        opts=req.model_dump(),
    )
    info["download_url"] = f"/outputs/{info['file_name']}"
    info["ram_mb"] = _ram_usage_mb()
    return info


@app.get("/outputs/{filename}")
def get_output_file(filename: str):
    safe_name = Path(filename).name
    target = OUTPUTS_DIR / safe_name
    if not target.exists() or not target.is_file():
        raise HTTPException(status_code=404, detail="Output file not found.")
    media_type = "image/gif" if target.suffix.lower() == ".gif" else "video/mp4"
    return FileResponse(str(target), media_type=media_type, filename=safe_name)


# ------------------------------------------------------------------
# Pygame Runner Endpoints
# ------------------------------------------------------------------
class PygameRenderRequest(BaseModel):
    code: str
    fps: int = 30
    duration_sec: float = 10.0
    resolution: str = "native"  # native | 540x960 | 720x1280 | 1080x1920 | 720x720 | 1280x720
    output_format: str = "mp4"  # mp4 | gif | both
    deterministic: bool = True
    gif_scale_width: int = 480
    gif_fps: int = 15
    timeout_sec: int = 240


@app.get("/pygame/sample")
def get_pygame_sample() -> Dict[str, Any]:
    return {"code": SAMPLE_PYGAME_CODE, "title": "Generative Bloom"}


@app.post("/pygame/render")
def start_pygame_render(req: PygameRenderRequest) -> Dict[str, Any]:
    try:
        job = pygame_jobs.start_job(
            code=req.code,
            fps=req.fps,
            duration_sec=req.duration_sec,
            resolution=req.resolution,
            output_format=req.output_format,
            deterministic=req.deterministic,
            gif_scale_width=req.gif_scale_width,
            gif_fps=req.gif_fps,
            timeout_sec=req.timeout_sec,
        )
        return job.to_status_dict()
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.get("/pygame/status/{job_id}")
def get_pygame_status(job_id: str) -> Dict[str, Any]:
    job = pygame_jobs.get_job(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Pygame job not found.")
    data = job.to_status_dict()
    data["ram_mb"] = _ram_usage_mb()
    return data


@app.post("/pygame/cancel/{job_id}")
def cancel_pygame_job(job_id: str) -> Dict[str, Any]:
    ok = pygame_jobs.cancel_job(job_id)
    if not ok:
        raise HTTPException(status_code=404, detail="Pygame job not found.")
    return {"cancelled": True, "job_id": job_id}


@app.get("/pygame/file/{job_id}/{kind}")
def get_pygame_file(job_id: str, kind: str):
    job = pygame_jobs.get_job(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Pygame job not found.")
    kind_l = kind.lower().strip()
    if kind_l == "mp4":
        target = job.mp4_path
        media_type = "video/mp4"
    elif kind_l == "gif":
        target = job.gif_path
        media_type = "image/gif"
    else:
        raise HTTPException(status_code=400, detail="Unsupported file kind. Use 'mp4' or 'gif'.")
    if target is None or not target.exists():
        raise HTTPException(status_code=404, detail=f"{kind_l.upper()} output not available for this job.")
    return FileResponse(str(target), media_type=media_type, filename=target.name)


# ------------------------------------------------------------------
# Portrait Studio Endpoints
# ------------------------------------------------------------------
@app.get("/portrait/hairstyles")
def get_hairstyle_presets() -> Dict[str, Any]:
    return {
        "presets": list_hairstyle_presets(),
        "ai_inpaint_available": inpaint_hair_provider.is_available,
    }


@app.post("/portrait/analyze")
async def analyze_portrait(file: UploadFile = File(...)) -> Dict[str, Any]:
    t0 = time.perf_counter()
    raw = await file.read()
    if not raw:
        raise HTTPException(status_code=400, detail="Uploaded portrait image is empty.")

    img_hash = hashlib.sha256(raw).hexdigest()[:16]
    existing = portrait_cache.get(img_hash)
    if existing is not None:
        return {
            "image_hash": existing.image_hash,
            "width": existing.orig_width,
            "height": existing.orig_height,
            "cache_hit": True,
            "elapsed_ms": int((time.perf_counter() - t0) * 1000),
            "ram_mb": _ram_usage_mb(),
            "landmarks_detected": existing.landmarks_detected,
            "backends": existing.backends,
            "original_preview_b64": _array_to_b64_png(existing.rgb_preview),
            "hair_mask_b64": mask_to_b64_png(existing.hair_mask, (96, 165, 250)),
            "skin_mask_b64": mask_to_b64_png(existing.skin_mask, (245, 158, 11)),
            "eyes_mask_b64": mask_to_b64_png(np.maximum(existing.left_iris_mask, existing.right_iris_mask), (16, 185, 129)),
            "lips_mask_b64": mask_to_b64_png(existing.lips_mask, (236, 72, 153)),
        }

    try:
        pil = Image.open(io.BytesIO(raw)).convert("RGB")
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Invalid portrait image: {exc}")

    rgb_orig = np.asarray(pil, dtype=np.uint8)
    orig_h, orig_w = rgb_orig.shape[:2]
    rgb_full = _resize_max_edge(rgb_orig, MAX_STATIC_EXPORT_EDGE)
    rgb_prev = _resize_max_edge(rgb_full, MAX_STATIC_PREVIEW_EDGE)

    data: CachedPortraitData = portrait_analyzer.analyze(img_hash, rgb_prev, rgb_full, orig_w, orig_h)
    portrait_cache.put(data)

    return {
        "image_hash": data.image_hash,
        "width": data.orig_width,
        "height": data.orig_height,
        "cache_hit": False,
        "elapsed_ms": int((time.perf_counter() - t0) * 1000),
        "ram_mb": _ram_usage_mb(),
        "landmarks_detected": data.landmarks_detected,
        "backends": data.backends,
        "original_preview_b64": _array_to_b64_png(data.rgb_preview),
        "hair_mask_b64": mask_to_b64_png(data.hair_mask, (96, 165, 250)),
        "skin_mask_b64": mask_to_b64_png(data.skin_mask, (245, 158, 11)),
        "eyes_mask_b64": mask_to_b64_png(np.maximum(data.left_iris_mask, data.right_iris_mask), (16, 185, 129)),
        "lips_mask_b64": mask_to_b64_png(data.lips_mask, (236, 72, 153)),
    }


class SpotHealPoint(BaseModel):
    x: float
    y: float
    radius: float = 0.015


class PortraitRenderRequest(BaseModel):
    image_hash: Optional[str] = None
    # Hair color & style
    hair_color: str = "#2C2220"
    hair_ombre_enabled: bool = False
    hair_ombre_tip_color: str = "#8C52FF"
    hair_strength: float = 0.0
    hair_brightness: float = 0.0
    hair_saturation: float = 0.0
    hair_gloss: float = 0.0
    hair_feather: float = 3.0
    hairstyle_preset: str = "none"
    hairstyle_custom_png: str = ""
    hairstyle_volume: float = 1.0
    hairstyle_opacity: float = 0.90
    # Eyes
    eye_color: str = "#2E86DE"
    eye_intensity: float = 0.0
    eye_iris_scale: float = 1.0
    eye_limbal_ring: float = 0.0
    eye_sclera_whitening: float = 0.0
    eye_catchlight_boost: float = 0.0
    # Skin tone
    skin_lightness: float = 0.0
    skin_warmth: float = 0.0
    skin_saturation: float = 0.0
    skin_redness_reduction: float = 0.0
    # Blemishes & retouch
    auto_blemish_enabled: bool = False
    blemish_sensitivity: float = 0.55
    preserve_moles: bool = True
    manual_spots: list[SpotHealPoint] = []
    skin_smoothing: float = 0.0
    texture_preserve: float = 0.65
    oil_control: float = 0.0
    under_eye_lift: float = 0.0
    # Lips, brows, teeth
    lip_color: str = "#C2415C"
    lip_opacity: float = 0.0
    lip_gloss: float = 0.0
    brow_color: str = "#34261E"
    brow_strength: float = 0.0
    teeth_whitening: float = 0.0
    # Export options
    export_format: str = "png"
    jpeg_quality: int = 92


@app.post("/portrait/render")
def render_portrait(req: PortraitRenderRequest) -> Dict[str, Any]:
    data = portrait_cache.get(req.image_hash)
    if data is None:
        raise HTTPException(status_code=404, detail="No cached portrait found. Call /portrait/analyze first.")

    out_rgb, elapsed_ms = render_portrait_retouch(data, req.model_dump(), full_resolution=False)
    png_bytes = encode_rgb_bytes(out_rgb, fmt="png")
    return {
        "image_b64": base64.b64encode(png_bytes).decode("ascii"),
        "width": int(out_rgb.shape[1]),
        "height": int(out_rgb.shape[0]),
        "elapsed_ms": elapsed_ms,
        "ram_mb": _ram_usage_mb(),
        "backends": data.backends,
    }


@app.post("/portrait/export")
def export_portrait(req: PortraitRenderRequest) -> Dict[str, Any]:
    data = portrait_cache.get(req.image_hash)
    if data is None:
        raise HTTPException(status_code=404, detail="No cached portrait found. Call /portrait/analyze first.")

    out_rgb, elapsed_ms = render_portrait_retouch(data, req.model_dump(), full_resolution=True)
    fmt = "jpg" if req.export_format.lower() in ("jpg", "jpeg") else "png"
    img_bytes = encode_rgb_bytes(out_rgb, fmt=fmt, quality=req.jpeg_quality)
    return {
        "image_b64": base64.b64encode(img_bytes).decode("ascii"),
        "format": fmt,
        "width": int(out_rgb.shape[1]),
        "height": int(out_rgb.shape[0]),
        "elapsed_ms": elapsed_ms,
        "ram_mb": _ram_usage_mb(),
    }


@app.post("/cache/clear")
def clear_cache() -> Dict[str, Any]:
    cache.clear()
    vision.unload_all()
    portrait_cache.clear()
    portrait_analyzer.unload_all()
    return {"cleared": True, "ram_mb": _ram_usage_mb()}


@app.post("/shutdown")
def shutdown() -> JSONResponse:
    def _exit():
        pygame_jobs.cancel_all()
        time.sleep(0.15)
        os._exit(0)

    threading.Thread(target=_exit, daemon=True).start()
    return JSONResponse({"status": "shutting_down"})


if __name__ == "__main__":
    uvicorn.run(app, host=HOST, port=PORT, log_level="warning")
