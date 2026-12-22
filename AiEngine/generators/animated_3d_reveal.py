"""3D Point Cloud Reveal Animation Engine (inspired by bouquet-style particle intro + code shader).

Converts ANY 2D photo into:
  1. Masked 3D Point Cloud (X, Y, Z, R, G, B) driven by Depth Map
  2. Curved spiral/cubic ease-out Particle Intro Animation
  3. Smooth 3D Rotation / Parallax Yaw & Tilt with depth shading & soft bloom glow
  4. Optional Orbiting 3D Morpho Butterfly with flapping wings + luminous Dust Trail
  5. Switchable shader: Glowing 3D Particles OR Colored Code / ASCII Tokens
  6. Exports real MP4 (imageio-ffmpeg / OpenCV fallback) or optimized GIF (Pillow)
"""

from __future__ import annotations

import math
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

from config import MAX_ANIMATED_HEIGHT, MAX_ANIMATED_WIDTH, MAX_POINT_CLOUD_POINTS


def _load_mono_font(size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    for path in (
        "C:/Windows/Fonts/consola.ttf",
        "C:/Windows/Fonts/CascadiaMono.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
    ):
        try:
            return ImageFont.truetype(path, size=max(7, size))
        except OSError:
            continue
    return ImageFont.load_default()


def _build_point_cloud(
    rgb: np.ndarray,
    mask: Optional[np.ndarray],
    depth: Optional[np.ndarray],
    max_points: int,
    depth_strength: float,
    seed: int,
) -> Tuple[np.ndarray, np.ndarray]:
    """Returns (positions Nx3 float32 centered around origin, colors Nx3 uint8)."""
    h, w = rgb.shape[:2]
    rng = np.random.default_rng(seed)

    # Sample foreground grid proportionally to mask
    step = max(2, int(math.sqrt((w * h) / max(1000, max_points * 1.4))))
    ys = np.arange(0, h, step)
    xs = np.arange(0, w, step)
    gx, gy = np.meshgrid(xs, ys)
    gx = gx.ravel()
    gy = gy.ravel()

    if mask is not None:
        m_resized = cv2.resize(mask, (w, h), interpolation=cv2.INTER_LINEAR)
        fg = m_resized[gy, gx] >= 110
        gx = gx[fg]
        gy = gy[fg]

    if len(gx) == 0:
        return np.zeros((1, 3), dtype=np.float32), np.array([[220, 235, 255]], dtype=np.uint8)

    if len(gx) > max_points:
        pick = rng.choice(len(gx), size=max_points, replace=False)
        gx = gx[pick]
        gy = gy[pick]

    aspect = w / float(max(1, h))
    nx = (gx.astype(np.float32) / max(1.0, w - 1) - 0.5) * 2.0 * aspect
    ny = (gy.astype(np.float32) / max(1.0, h - 1) - 0.5) * 2.0

    if depth is not None:
        d_resized = cv2.resize(depth, (w, h), interpolation=cv2.INTER_LINEAR)
        nz = (d_resized[gy, gx].astype(np.float32) - 0.5) * depth_strength * 1.35
    else:
        nz = (1.0 - np.hypot(nx / max(0.5, aspect), ny) * 0.5) * depth_strength * 0.45

    positions = np.stack([nx, ny, nz], axis=1).astype(np.float32)
    colors = rgb[gy, gx].astype(np.uint8)
    return positions, colors


def _draw_morpho_butterfly(
    frame_bgr: np.ndarray,
    theta: float,
    t_sec: float,
    width: int,
    height: int,
    rot_y: float,
    rot_x: float,
    focal: float,
    cam_dist: float,
    add_trail: bool,
) -> None:
    """Renders a procedural 3D Morpho-blue butterfly orbiting the point cloud + glowing dust trail."""
    def project(pt: np.ndarray) -> Optional[Tuple[int, int, float]]:
        cy, sy = math.cos(rot_y), math.sin(rot_y)
        cx, sx = math.cos(rot_x), math.sin(rot_x)
        x = pt[0] * cy + pt[2] * sy
        z = -pt[0] * sy + pt[2] * cy
        y = pt[1] * cx - z * sx
        z2 = pt[1] * sx + z * cx + cam_dist
        if z2 <= 0.2:
            return None
        inv = focal / z2
        return (int(width * 0.5 + x * inv), int(height * 0.5 + y * inv), z2)

    # Orbiting dust trail behind the butterfly
    if add_trail:
        for i in range(1, 26):
            lag = i * 0.08
            ang = theta - lag
            rad = 1.25 + math.sin(ang * 2.0) * 0.12
            pos = np.array([
                math.cos(ang) * rad,
                math.sin(ang * 1.7) * 0.45 - 0.08,
                math.sin(ang) * rad * 0.9,
            ], dtype=np.float32)
            pr = project(pos)
            if pr is None:
                continue
            sx, sy, _ = pr
            if 2 <= sx < width - 2 and 2 <= sy < height - 2:
                fade = 1.0 - i / 26.0
                size = 1 if i > 12 else 2
                col_bgr = (int(255 * fade), int(215 * fade), int(85 * fade))
                cv2.circle(frame_bgr, (sx, sy), size, col_bgr, -1, cv2.LINE_AA)

    # Butterfly center & flapping wings
    rad = 1.25 + math.sin(theta * 2.0) * 0.12
    center = np.array([
        math.cos(theta) * rad,
        math.sin(theta * 1.7) * 0.45 - 0.08,
        math.sin(theta) * rad * 0.9,
    ], dtype=np.float32)

    heading = np.array([-math.sin(theta), 0.0, math.cos(theta)], dtype=np.float32)
    heading = heading / (np.linalg.norm(heading) + 1e-6)
    up = np.array([0.0, -1.0, 0.0], dtype=np.float32)
    right = np.cross(heading, up)
    right = right / (np.linalg.norm(right) + 1e-6)

    flap = math.sin(t_sec * 16.0) * 0.92
    wing_span = 0.23
    for side in (-1.0, 1.0):
        # Upper and lower Morpho wing quads
        tip_dir = right * side * math.cos(flap) + up * math.sin(flap) * 0.85
        p0 = center + heading * 0.04
        p1 = center + heading * 0.13 + tip_dir * wing_span
        p2 = center - heading * 0.07 + tip_dir * (wing_span * 0.88)
        p3 = center - heading * 0.11

        proj = [project(p) for p in (p0, p1, p2, p3)]
        if any(p is None for p in proj):
            continue
        poly = np.array([(p[0], p[1]) for p in proj if p is not None], dtype=np.int32)
        # Electric Morpho cyan-blue wings with dark outer rim
        cv2.fillConvexPoly(frame_bgr, poly, (255, 195, 40), cv2.LINE_AA)
        cv2.polylines(frame_bgr, [poly], True, (255, 240, 180), 1, cv2.LINE_AA)

    pc = project(center)
    if pc is not None:
        cv2.circle(frame_bgr, (pc[0], pc[1]), 2, (250, 250, 255), -1, cv2.LINE_AA)


def render_3d_reveal_animation(
    rgb: np.ndarray,
    mask: Optional[np.ndarray],
    depth: Optional[np.ndarray],
    output_path: Path,
    opts: Dict[str, Any],
) -> Dict[str, Any]:
    """Renders 3D Point Cloud / Particle Intro / Colored Code Token reveal to MP4 or GIF."""
    t0 = time.perf_counter()

    width = min(MAX_ANIMATED_WIDTH, max(320, int(opts.get("width", 640))))
    height = min(MAX_ANIMATED_HEIGHT, max(320, int(opts.get("height", 640))))
    # Enforce even dims for H.264/MP4 compatibility
    width -= width % 2
    height -= height % 2

    fps = max(12, min(30, int(opts.get("fps", 24))))
    duration_sec = max(2.0, min(10.0, float(opts.get("duration_sec", 4.5))))
    total_frames = int(round(fps * duration_sec))
    max_points = max(2000, min(MAX_POINT_CLOUD_POINTS, int(opts.get("max_points", 11000))))
    depth_strength = max(0.2, min(2.2, float(opts.get("depth_strength", 1.0))))
    rotation_deg = max(4.0, min(45.0, float(opts.get("rotation_deg", 18.0))))
    shader = str(opts.get("shader", "particles"))  # particles | code_tokens
    add_butterfly = bool(opts.get("add_butterfly", True))
    add_dust_trail = bool(opts.get("add_dust_trail", True))
    use_mask = bool(opts.get("use_mask", True)) and mask is not None
    use_depth = bool(opts.get("use_depth", True)) and depth is not None
    out_format = str(opts.get("format", "mp4")).lower()
    seed = int(opts.get("seed", 42108))
    tokens_raw = str(opts.get("code_tokens", "0 1 @ # * + AI 3D"))
    tokens = [t for t in tokens_raw.replace(",", " ").split() if t] or ["0", "1"]

    pts, colors_rgb = _build_point_cloud(
        rgb,
        mask if use_mask else None,
        depth if use_depth else None,
        max_points=max_points if shader == "particles" else min(3800, max_points),
        depth_strength=depth_strength,
        seed=seed,
    )
    n_pts = len(pts)
    rng = np.random.default_rng(seed)

    # Curved spiral origin positions for particle intro reveal
    angles = rng.uniform(0, math.pi * 2, size=n_pts).astype(np.float32)
    radii = rng.uniform(1.6, 3.8, size=n_pts).astype(np.float32)
    z_spread = rng.uniform(-2.2, 2.2, size=n_pts).astype(np.float32)
    start_pts = np.stack([
        np.cos(angles) * radii,
        np.sin(angles) * radii * 0.85,
        z_spread,
    ], axis=1).astype(np.float32)
    arrival_delay = rng.uniform(0.0, 0.34, size=n_pts).astype(np.float32)

    colors_bgr = colors_rgb[:, ::-1].astype(np.float32)
    focal = min(width, height) * 1.18
    cam_dist = 3.55
    mono_font = _load_mono_font(10) if shader == "code_tokens" else None

    frames_rgb: List[np.ndarray] = []
    bg_color_bgr = (16, 12, 10)  # deep obsidian #0A0C10

    for f_idx in range(total_frames):
        progress = f_idx / max(1, total_frames - 1)
        t_sec = f_idx / float(fps)

        # Particle gather easing (intro finishes around 58% of animation)
        local_t = np.clip((progress - arrival_delay) / 0.42, 0.0, 1.0)
        eased = 1.0 - np.power(1.0 - local_t, 3.0)
        swirl = (1.0 - eased) * 1.45

        cur = start_pts * (1.0 - eased[:, None]) + pts * eased[:, None]
        if np.any(swirl > 0.001):
            cs = np.cos(swirl)
            sn = np.sin(swirl)
            rx = cur[:, 0] * cs - cur[:, 2] * sn
            rz = cur[:, 0] * sn + cur[:, 2] * cs
            cur[:, 0] = rx
            cur[:, 2] = rz

        # Smooth sinusoidal 3D parallax Yaw + Tilt
        yaw = math.radians(rotation_deg) * math.sin(progress * math.pi * 2.0)
        pitch = math.radians(rotation_deg * 0.38) * math.sin(progress * math.pi * 2.0 + 1.1)

        cy, sy = math.cos(yaw), math.sin(yaw)
        cx, sx = math.cos(pitch), math.sin(pitch)

        x_rot = cur[:, 0] * cy + cur[:, 2] * sy
        z_tmp = -cur[:, 0] * sy + cur[:, 2] * cy
        y_rot = cur[:, 1] * cx - z_tmp * sx
        z_rot = cur[:, 1] * sx + z_tmp * cx + cam_dist

        valid = z_rot > 0.35
        inv_z = np.where(valid, focal / np.maximum(z_rot, 0.35), 0.0)
        proj_x = (width * 0.5 + x_rot * inv_z).astype(np.int32)
        proj_y = (height * 0.5 + y_rot * inv_z).astype(np.int32)

        in_bounds = valid & (proj_x >= 1) & (proj_x < width - 1) & (proj_y >= 1) & (proj_y < height - 1)
        order = np.argsort(-z_rot[in_bounds])
        vis_idx = np.nonzero(in_bounds)[0][order]

        frame_bgr = np.full((height, width, 3), bg_color_bgr, dtype=np.uint8)

        # Subtle depth lighting + shimmer
        depth_shade = np.clip(1.38 - (z_rot[vis_idx] - (cam_dist - 1.2)) * 0.35, 0.42, 1.32)
        shimmer = 0.92 + 0.08 * np.sin(t_sec * 4.0 + angles[vis_idx])
        lit_bgr = np.clip(colors_bgr[vis_idx] * (depth_shade * shimmer)[:, None], 0, 255).astype(np.uint8)

        if shader == "code_tokens" and mono_font is not None:
            pil = Image.fromarray(frame_bgr[:, :, ::-1], mode="RGB")
            draw = ImageDraw.Draw(pil)
            # Sample subset evenly so glyphs stay crisp & readable
            step_g = max(1, len(vis_idx) // 1600)
            for k in range(0, len(vis_idx), step_g):
                pi = vis_idx[k]
                sx_p, sy_p = int(proj_x[pi]), int(proj_y[pi])
                c_b, c_g, c_r = int(lit_bgr[k, 0]), int(lit_bgr[k, 1]), int(lit_bgr[k, 2])
                tok = tokens[pi % len(tokens)]
                draw.text((sx_p, sy_p), tok, fill=(c_r, c_g, c_b), font=mono_font)
            frame_bgr = np.asarray(pil, dtype=np.uint8)[:, :, ::-1].copy()
        else:
            # Fast vectorized glowing 2x2 / 1x1 particles in NumPy + soft bloom pass
            xs_p = proj_x[vis_idx]
            ys_p = proj_y[vis_idx]
            frame_bgr[ys_p, xs_p] = lit_bgr
            # Crisp 2px core for closer foreground particles
            near = depth_shade > 0.98
            if np.any(near):
                nx = np.clip(xs_p[near] + 1, 0, width - 1)
                ny = np.clip(ys_p[near] + 1, 0, height - 1)
                frame_bgr[ys_p[near], nx] = lit_bgr[near]
                frame_bgr[ny, xs_p[near]] = lit_bgr[near]
            # Soft bloom glow (fast downscaled Gaussian add)
            glow = cv2.resize(frame_bgr, (width // 2, height // 2), interpolation=cv2.INTER_AREA)
            glow = cv2.GaussianBlur(glow, (0, 0), 2.8)
            glow = cv2.resize(glow, (width, height), interpolation=cv2.INTER_LINEAR)
            frame_bgr = cv2.addWeighted(frame_bgr, 1.0, glow, 0.55, 0)

        if add_butterfly:
            theta = progress * math.pi * 2.2 - 0.6
            _draw_morpho_butterfly(
                frame_bgr,
                theta=theta,
                t_sec=t_sec,
                width=width,
                height=height,
                rot_y=yaw,
                rot_x=pitch,
                focal=focal,
                cam_dist=cam_dist,
                add_trail=add_dust_trail,
            )

        frames_rgb.append(cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2RGB))

    # Encode video (MP4 via imageio-ffmpeg or OpenCV fallback, or GIF via Pillow)
    encoder_used = "pillow-gif"
    if out_format == "gif":
        output_path = output_path.with_suffix(".gif")
        pil_frames = [Image.fromarray(fr, mode="RGB").quantize(colors=128) for fr in frames_rgb]
        pil_frames[0].save(
            output_path,
            save_all=True,
            append_images=pil_frames[1:],
            duration=int(round(1000.0 / fps)),
            loop=0,
            optimize=True,
        )
    else:
        output_path = output_path.with_suffix(".mp4")
        try:
            import imageio.v2 as imageio

            with imageio.get_writer(
                str(output_path),
                fps=fps,
                codec="libx264",
                quality=7,
                pixelformat="yuv420p",
                macro_block_size=1,
            ) as writer:
                for fr in frames_rgb:
                    writer.append_data(fr)
            encoder_used = "imageio-ffmpeg:libx264"
        except Exception:
            # OpenCV mp4v fallback (works without external ffmpeg)
            fourcc = cv2.VideoWriter_fourcc(*"mp4v")
            vw = cv2.VideoWriter(str(output_path), fourcc, float(fps), (width, height))
            for fr in frames_rgb:
                vw.write(cv2.cvtColor(fr, cv2.COLOR_RGB2BGR))
            vw.release()
            encoder_used = "opencv:mp4v"

    return {
        "file_path": str(output_path),
        "file_name": output_path.name,
        "format": out_format if out_format in ("mp4", "gif") else "mp4",
        "width": width,
        "height": height,
        "fps": fps,
        "frames": len(frames_rgb),
        "points_count": n_pts,
        "elapsed_ms": int((time.perf_counter() - t0) * 1000),
        "encoder": encoder_used,
    }
