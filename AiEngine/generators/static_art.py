"""Static Vector & Raster Generative Art Engine (100% local CPU).

Implements:
  1. flow_field      - Structure-Tensor ETF + RK2 streamlines warped by Depth Map & Mask + SVG <path>
  2. voronoi_stipple - Weighted Lloyd-relaxed Voronoi stippling (scipy) / Floyd-Steinberg + SVG <circle>
  3. ascii_art       - Binary (0/1), ASCII ramp, or Colored Custom Code Tokens + SVG <text>
  4. pixel_art       - Box-averaged pixelation, Retro palettes, Bayer 4x4 / Floyd-Steinberg dithering,
                       transparent/solid cutout mask, grid overlay + RLE-merged SVG <rect>
"""

from __future__ import annotations

import html
import io
import math
import time
from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Tuple

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

from config import MAX_VORONOI_POINTS

BAYER_4X4 = np.array(
    [
        [0, 8, 2, 10],
        [12, 4, 14, 6],
        [3, 11, 1, 9],
        [15, 7, 13, 5],
    ],
    dtype=np.float32,
)

PIXEL_PALETTES: Dict[str, Optional[List[Tuple[int, int, int]]]] = {
    "original": None,
    "gameboy": [(15, 56, 15), (48, 98, 48), (139, 172, 15), (155, 188, 15)],
    "pico8": [
        (0, 0, 0), (29, 43, 83), (126, 37, 83), (0, 135, 81),
        (171, 82, 54), (95, 87, 79), (194, 195, 199), (255, 241, 232),
        (255, 0, 77), (255, 163, 0), (255, 236, 39), (0, 228, 54),
        (41, 173, 255), (131, 118, 156), (255, 119, 168), (255, 204, 170),
    ],
    "cyber_neon": [
        (9, 10, 20), (26, 16, 60), (76, 29, 149), (168, 85, 247),
        (236, 72, 153), (244, 63, 94), (6, 182, 212), (34, 211, 238),
        (253, 224, 71), (248, 250, 252),
    ],
    "grayscale": None,
    "custom": None,
}

COLOR_THEMES: Dict[str, Dict[str, Any]] = {
    "charcoal_ivory": {"bg": "#101216", "ink": "#F4F4F0", "accent": "#60A5FA", "dark": True},
    "monochrome_ink": {"bg": "#F4F3EF", "ink": "#111317", "accent": "#2563EB", "dark": False},
    "cobalt_accent": {"bg": "#F4F5F7", "ink": "#1A1F29", "accent": "#2563EB", "dark": False},
    "warm_sepia": {"bg": "#F2ECE1", "ink": "#2B2118", "accent": "#8B5E3C", "dark": False},
    "terminal_green": {"bg": "#090D0B", "ink": "#34D399", "accent": "#A7F3D0", "dark": True},
    "full_spectral": {"bg": "#0E1117", "ink": "#EAEFF5", "accent": "#60A5FA", "dark": True},
}


@dataclass
class StaticRenderResult:
    png_bytes: bytes
    svg_content: str
    width: int
    height: int
    elapsed_ms: int
    primitives_count: int


def _hex_to_rgb(hx: str) -> Tuple[int, int, int]:
    s = hx.strip().lstrip("#")
    if len(s) != 6:
        return (12, 14, 18)
    return (int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16))


def _rgb_to_hex(r: int, g: int, b: int) -> str:
    return f"#{max(0, min(255, int(r))):02x}{max(0, min(255, int(g))):02x}{max(0, min(255, int(b))):02x}"


def _load_mono_font(size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    candidates = [
        "C:/Windows/Fonts/consola.ttf",
        "C:/Windows/Fonts/CascadiaMono.ttf",
        "C:/Windows/Fonts/cour.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
    ]
    for path in candidates:
        try:
            return ImageFont.truetype(path, size=max(6, size))
        except OSError:
            continue
    return ImageFont.load_default()


def _encode_png(img: Image.Image) -> bytes:
    buf = io.BytesIO()
    img.save(buf, format="PNG", optimize=False)
    return buf.getvalue()


def _wrap_svg(width: int, height: int, bg_hex: Optional[str], body: List[str], crisp: bool = False) -> str:
    crisp_attr = ' shape-rendering="crispEdges"' if crisp else ""
    lines = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" width="{width}" height="{height}"{crisp_attr}>',
    ]
    if bg_hex:
        lines.append(f'<rect width="{width}" height="{height}" fill="{bg_hex}"/>')
    lines.extend(body)
    lines.append("</svg>")
    return "\n".join(lines)


def _compute_structure_tensor(gray: np.ndarray, blur_sigma: float = 2.6) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Returns unit edge-tangent vector field (tx, ty) and normalized gradient magnitude."""
    gx = cv2.Sobel(gray, cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(gray, cv2.CV_32F, 0, 1, ksize=3)

    jxx = cv2.GaussianBlur(gx * gx, (0, 0), blur_sigma)
    jxy = cv2.GaussianBlur(gx * gy, (0, 0), blur_sigma)
    jyy = cv2.GaussianBlur(gy * gy, (0, 0), blur_sigma)

    diff = jxx - jyy
    disc = np.sqrt(diff * diff + 4.0 * jxy * jxy)
    lambda1 = 0.5 * (jxx + jyy + disc)

    vx = jxy
    vy = lambda1 - jxx
    vlen = np.hypot(vx, vy)
    valid = vlen > 1e-6
    vx = np.where(valid, vx / np.maximum(vlen, 1e-6), 1.0)
    vy = np.where(valid, vy / np.maximum(vlen, 1e-6), 0.0)

    # Tangent is perpendicular to dominant gradient eigenvector
    tx = -vy
    ty = vx

    mag = np.hypot(gx, gy)
    mag = mag / max(1e-6, float(np.percentile(mag, 98.5)))
    return tx.astype(np.float32), ty.astype(np.float32), np.clip(mag, 0.0, 1.0).astype(np.float32)


def _resize_mask_depth_edges(
    w: int,
    h: int,
    mask: Optional[np.ndarray],
    depth: Optional[np.ndarray],
    edges: Optional[np.ndarray],
) -> Tuple[Optional[np.ndarray], Optional[np.ndarray], Optional[np.ndarray]]:
    m = cv2.resize(mask, (w, h), interpolation=cv2.INTER_LINEAR).astype(np.float32) / 255.0 if mask is not None else None
    d = cv2.resize(depth, (w, h), interpolation=cv2.INTER_LINEAR).astype(np.float32) if depth is not None else None
    e = cv2.resize(edges, (w, h), interpolation=cv2.INTER_LINEAR).astype(np.float32) if edges is not None else None
    return m, d, e


# ------------------------------------------------------------------
# 1. Flow Field / Plotter Ink
# ------------------------------------------------------------------
def _render_flow_field(
    rgb: np.ndarray,
    mask: Optional[np.ndarray],
    depth: Optional[np.ndarray],
    edges: Optional[np.ndarray],
    opts: Dict[str, Any],
) -> StaticRenderResult:
    t0 = time.perf_counter()
    h, w = rgb.shape[:2]
    theme = COLOR_THEMES.get(opts.get("color_theme", "charcoal_ivory"), COLOR_THEMES["charcoal_ivory"])
    use_spectral = opts.get("color_theme") == "full_spectral"
    is_dark = bool(theme["dark"])
    bg_rgb = _hex_to_rgb(theme["bg"])
    ink_rgb = _hex_to_rgb(theme["ink"])
    acc_rgb = _hex_to_rgb(theme["accent"])

    rng = np.random.default_rng(int(opts.get("seed", 42108)))
    density = float(opts.get("density", 70)) / 100.0
    detail = float(opts.get("detail", 75)) / 100.0
    depth_warp = float(opts.get("depth_warp", 0.45))
    use_mask = bool(opts.get("use_mask", True)) and mask is not None
    use_depth = bool(opts.get("use_depth", True)) and depth is not None
    bg_floor = float(opts.get("bg_opacity", 0.12))

    m, d, e = _resize_mask_depth_edges(w, h, mask if use_mask else None, depth if use_depth else None, edges)
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY).astype(np.float32) / 255.0
    gray = cv2.bilateralFilter(gray, 5, 0.18, 5.0)
    tx, ty, grad = _compute_structure_tensor(gray, blur_sigma=max(1.2, 3.8 - detail * 2.0))

    # Optional depth-gradient deflection bends streamlines across 3D contours
    if d is not None:
        dgx = cv2.Sobel(d, cv2.CV_32F, 1, 0, ksize=3)
        dgy = cv2.Sobel(d, cv2.CV_32F, 0, 1, ksize=3)
        dtx = -dgy
        dty = dgx
        dlen = np.hypot(dtx, dty)
        valid = dlen > 1e-5
        dtx = np.where(valid, dtx / np.maximum(dlen, 1e-5), 0.0)
        dty = np.where(valid, dty / np.maximum(dlen, 1e-5), 0.0)
        tx = tx * (1.0 - depth_warp * 0.45) + dtx * (depth_warp * 0.45)
        ty = ty * (1.0 - depth_warp * 0.45) + dty * (depth_warp * 0.45)
        nlen = np.hypot(tx, ty)
        tx = tx / np.maximum(nlen, 1e-5)
        ty = ty / np.maximum(nlen, 1e-5)

    canvas = np.full((h, w, 3), bg_rgb, dtype=np.uint8)
    svg_body: List[str] = []

    line_count = int(900 + density * 2400)
    max_steps = int(16 + detail * 30)
    step_len = max(2.2, (5.2 - detail * 2.0) * (min(w, h) / 900.0))
    primitives = 0

    for _ in range(line_count):
        sx = float(rng.uniform(0, w - 1))
        sy = float(rng.uniform(0, h - 1))
        ix, iy = int(sx), int(sy)

        vis = 1.0
        if m is not None:
            vis = bg_floor + (1.0 - bg_floor) * float(m[iy, ix])
            if rng.random() > vis:
                continue

        tone = float(gray[iy, ix]) if is_dark else (1.0 - float(gray[iy, ix]))
        edge_boost = float(e[iy, ix]) if e is not None else float(grad[iy, ix])
        weight = tone * 0.72 + edge_boost * 0.55
        if weight < 0.12 and rng.random() > 0.18:
            continue

        pts: List[Tuple[float, float]] = [(sx, sy)]
        init_vx, init_vy = float(tx[iy, ix]), float(ty[iy, ix])

        for direction in (-1.0, 1.0):
            px, py = sx, sy
            ldx, ldy = init_vx * direction, init_vy * direction
            trace: List[Tuple[float, float]] = []
            for _s in range(max_steps):
                cx, cy = int(round(px)), int(round(py))
                if cx < 1 or cy < 1 or cx >= w - 1 or cy >= h - 1:
                    break
                vx, vy = float(tx[cy, cx]), float(ty[cy, cx])
                if vx * ldx + vy * ldy < 0:
                    vx, vy = -vx, -vy
                # RK2 midpoint
                mx = int(np.clip(round(px + vx * step_len * 0.5), 1, w - 2))
                my = int(np.clip(round(py + vy * step_len * 0.5), 1, h - 2))
                vx2, vy2 = float(tx[my, mx]), float(ty[my, mx])
                if vx2 * vx + vy2 * vy < 0:
                    vx2, vy2 = -vx2, -vy2
                l2 = math.hypot(vx2, vy2) or 1.0
                ldx, ldy = vx2 / l2, vy2 / l2
                px += ldx * step_len
                py += ldy * step_len
                if px < 0 or py < 0 or px >= w or py >= h:
                    break
                trace.append((px, py))
            if direction < 0:
                trace.reverse()
                pts = trace + pts
            else:
                pts.extend(trace)

        if len(pts) < 4:
            continue

        if use_spectral:
            sr, sg, sb = [int(v) for v in rgb[iy, ix]]
            col = (min(255, sr + 20), min(255, sg + 20), min(255, sb + 20))
        else:
            col = acc_rgb if (edge_boost > 0.55 and opts.get("color_theme") == "cobalt_accent") else ink_rgb

        col_hex = _rgb_to_hex(*col)
        thickness = 1 if weight < 0.72 else 2
        alpha = max(0.18, min(0.92, (0.22 + weight * 0.65) * vis))
        cv_pts = np.array([(int(round(p[0])), int(round(p[1]))) for p in pts], dtype=np.int32)
        cv2.polylines(canvas, [cv_pts], False, col, thickness, cv2.LINE_AA)

        d_str = f"M{pts[0][0]:.1f} {pts[0][1]:.1f}"
        for px, py in pts[1::2]:
            d_str += f" L{px:.1f} {py:.1f}"
        svg_body.append(
            f'<path d="{d_str}" fill="none" stroke="{col_hex}" stroke-width="{thickness:.1f}" stroke-opacity="{alpha:.2f}" stroke-linecap="round"/>'
        )
        primitives += 1

    # Subtle contour lock using DexiNed/PiDiNet or OpenCV edges
    if e is not None and bool(opts.get("edge_overlay", True)):
        edge_mask = (e > 0.25)
        if m is not None:
            edge_mask = edge_mask & (m > 0.22)
        ys, xs = np.where(edge_mask)
        if len(xs) > 0:
            blend = canvas[ys, xs].astype(np.float32) * 0.58 + np.array(ink_rgb, dtype=np.float32) * 0.42
            canvas[ys, xs] = blend.astype(np.uint8)

    img = Image.fromarray(canvas, mode="RGB")
    svg = _wrap_svg(w, h, theme["bg"], svg_body)
    return StaticRenderResult(
        png_bytes=_encode_png(img),
        svg_content=svg,
        width=w,
        height=h,
        elapsed_ms=int((time.perf_counter() - t0) * 1000),
        primitives_count=primitives,
    )


# ------------------------------------------------------------------
# 2. Weighted Voronoi Stippling (scipy.spatial.Voronoi + Lloyd)
# ------------------------------------------------------------------
def _render_voronoi_stipple(
    rgb: np.ndarray,
    mask: Optional[np.ndarray],
    depth: Optional[np.ndarray],
    edges: Optional[np.ndarray],
    opts: Dict[str, Any],
) -> StaticRenderResult:
    t0 = time.perf_counter()
    h, w = rgb.shape[:2]
    theme = COLOR_THEMES.get(opts.get("color_theme", "monochrome_ink"), COLOR_THEMES["monochrome_ink"])
    use_spectral = opts.get("color_theme") == "full_spectral"
    is_dark = bool(theme["dark"])
    bg_hex = theme["bg"]
    ink_hex = theme["ink"]
    acc_hex = theme["accent"]
    use_mask = bool(opts.get("use_mask", True)) and mask is not None
    density = float(opts.get("density", 70)) / 100.0
    use_floyd = opts.get("stipple_method", "voronoi") == "floyd"
    rng = np.random.default_rng(int(opts.get("seed", 42108)))

    m, d, e = _resize_mask_depth_edges(w, h, mask if use_mask else None, depth, edges)
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY).astype(np.float32) / 255.0
    tone_map = gray if is_dark else (1.0 - gray)
    if e is not None:
        tone_map = np.clip(tone_map * 0.78 + e * 0.45, 0.0, 1.0)
    if m is not None:
        tone_map = tone_map * (0.08 + 0.92 * m)

    img = Image.new("RGB", (w, h), _hex_to_rgb(bg_hex))
    draw = ImageDraw.Draw(img)
    svg_body: List[str] = []
    primitives = 0

    if use_floyd:
        # Fast Floyd-Steinberg Stippling grid
        step = max(3, int(round(9 - density * 5)))
        gh, gw = max(16, h // step), max(16, w // step)
        small = cv2.resize(tone_map, (gw, gh), interpolation=cv2.INTER_AREA).copy()
        for y in range(gh):
            for x in range(gw):
                old = float(small[y, x])
                new_val = 1.0 if old > 0.5 else 0.0
                err = old - new_val
                if x + 1 < gw:
                    small[y, x + 1] += err * (7 / 16)
                if y + 1 < gh:
                    if x > 0:
                        small[y + 1, x - 1] += err * (3 / 16)
                    small[y + 1, x] += err * (5 / 16)
                    if x + 1 < gw:
                        small[y + 1, x + 1] += err * (1 / 16)
                if new_val > 0.5:
                    px = (x + 0.5) * (w / gw)
                    py = (y + 0.5) * (h / gh)
                    rad = max(0.8, step * (0.28 + 0.24 * min(1.0, old)))
                    c_hex = _rgb_to_hex(*rgb[min(h - 1, int(py)), min(w - 1, int(px))]) if use_spectral else ink_hex
                    draw.ellipse((px - rad, py - rad, px + rad, py + rad), fill=_hex_to_rgb(c_hex))
                    svg_body.append(f'<circle cx="{px:.1f}" cy="{py:.1f}" r="{rad:.1f}" fill="{c_hex}"/>')
                    primitives += 1
    else:
        # Weighted Voronoi Stippling with 1-2 fast Lloyd relaxation iterations via scipy.spatial.Voronoi
        from scipy.spatial import Voronoi

        target_pts = int(450 + density * (MAX_VORONOI_POINTS - 450))
        prob = np.power(np.clip(tone_map, 0.0, 1.0), 1.45).ravel()
        total_p = float(prob.sum())
        if total_p <= 1e-6:
            prob = np.full(prob.shape, 1.0 / len(prob))
        else:
            prob = prob / total_p

        chosen = rng.choice(len(prob), size=min(target_pts, len(prob)), replace=False, p=prob)
        ys, xs = np.divmod(chosen, w)
        pts = np.column_stack([xs.astype(np.float32), ys.astype(np.float32)])

        # Fast weighted Lloyd relaxation using bounded Voronoi ridge/region centers
        try:
            for _iter in range(1):
                mirrored = np.vstack([
                    pts,
                    np.column_stack([-pts[:, 0], pts[:, 1]]),
                    np.column_stack([2 * w - pts[:, 0], pts[:, 1]]),
                    np.column_stack([pts[:, 0], -pts[:, 1]]),
                    np.column_stack([pts[:, 0], 2 * h - pts[:, 1]]),
                ])
                vor = Voronoi(mirrored)
                new_pts = pts.copy()
                for i in range(len(pts)):
                    region = vor.regions[vor.point_region[i]]
                    if not region or -1 in region:
                        continue
                    verts = vor.vertices[region]
                    verts[:, 0] = np.clip(verts[:, 0], 0, w - 1)
                    verts[:, 1] = np.clip(verts[:, 1], 0, h - 1)
                    centroid = verts.mean(axis=0)
                    ix, iy = int(centroid[0]), int(centroid[1])
                    wt = float(tone_map[iy, ix])
                    new_pts[i] = pts[i] * (0.45 - 0.15 * wt) + centroid * (0.55 + 0.15 * wt)
                pts = new_pts
        except Exception:
            pass

        scale = min(w, h) / 900.0
        for px, py in pts:
            ix, iy = int(np.clip(round(px), 0, w - 1)), int(np.clip(round(py), 0, h - 1))
            wt = float(tone_map[iy, ix])
            if wt < 0.06 and m is not None and m[iy, ix] < 0.25:
                continue
            rad = max(0.9, (0.9 + (wt ** 1.15) * 3.1) * scale)
            if d is not None:
                rad *= 0.8 + 0.35 * float(d[iy, ix])
            if use_spectral:
                c_hex = _rgb_to_hex(*rgb[iy, ix])
            else:
                c_hex = acc_hex if (e is not None and e[iy, ix] > 0.65 and opts.get("color_theme") == "cobalt_accent") else ink_hex
            draw.ellipse((px - rad, py - rad, px + rad, py + rad), fill=_hex_to_rgb(c_hex))
            svg_body.append(f'<circle cx="{px:.1f}" cy="{py:.1f}" r="{rad:.1f}" fill="{c_hex}"/>')
            primitives += 1

    return StaticRenderResult(
        png_bytes=_encode_png(img),
        svg_content=_wrap_svg(w, h, bg_hex, svg_body),
        width=w,
        height=h,
        elapsed_ms=int((time.perf_counter() - t0) * 1000),
        primitives_count=primitives,
    )


# ------------------------------------------------------------------
# 3. ASCII / Binary / Code Token Art
# ------------------------------------------------------------------
def _render_ascii_art(
    rgb: np.ndarray,
    mask: Optional[np.ndarray],
    edges: Optional[np.ndarray],
    opts: Dict[str, Any],
) -> StaticRenderResult:
    t0 = time.perf_counter()
    h, w = rgb.shape[:2]
    theme = COLOR_THEMES.get(opts.get("color_theme", "terminal_green"), COLOR_THEMES["terminal_green"])
    use_spectral = opts.get("color_theme") == "full_spectral"
    is_dark = bool(theme["dark"])
    bg_hex = theme["bg"]
    ink_hex = theme["ink"]
    acc_hex = theme["accent"]

    sub_mode = opts.get("ascii_mode", "binary")  # binary | ascii | tokens
    cell_size = max(6, min(26, int(opts.get("ascii_grid_size", 10))))
    contrast = max(0.6, min(2.4, float(opts.get("ascii_contrast", 1.25))))
    ramp = str(opts.get("ascii_chars", "@#%*+=-:. ")) or "@#%*+=-:. "
    tokens_raw = str(opts.get("code_tokens", "def return self async await yield lambda class"))
    tokens = [t for t in tokens_raw.replace(",", " ").split() if t] or ["0", "1"]
    use_mask = bool(opts.get("use_mask", True)) and mask is not None

    m, _d, e = _resize_mask_depth_edges(w, h, mask if use_mask else None, None, edges)
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY).astype(np.float32) / 255.0
    rng = np.random.default_rng(int(opts.get("seed", 42108)))

    font = _load_mono_font(cell_size)
    char_w = cell_size * (0.64 if sub_mode != "tokens" else 0.62)
    char_h = cell_size * 1.05
    cols = max(12, int(w / char_w))
    rows = max(12, int(h / char_h))

    img = Image.new("RGB", (w, h), _hex_to_rgb(bg_hex))
    draw = ImageDraw.Draw(img)
    svg_body: List[str] = []
    primitives = 0

    for r in range(rows):
        py = r * char_h
        ny = int(np.clip(round((r + 0.5) * (h / rows)), 0, h - 1))
        col_cursor = 0
        while col_cursor < cols:
            nx = int(np.clip(round((col_cursor + 0.5) * (w / cols)), 0, w - 1))
            if m is not None and m[ny, nx] < 0.35:
                col_cursor += 1
                continue

            tone = float(gray[ny, nx]) if is_dark else (1.0 - float(gray[ny, nx]))
            tone = float(np.clip((tone - 0.5) * contrast + 0.5, 0.0, 1.0))
            edge_val = float(e[ny, nx]) if e is not None else 0.0

            if tone < 0.12 and edge_val < 0.25:
                col_cursor += 1
                continue

            if sub_mode == "binary":
                text = "1" if (tone + edge_val * 0.25 > 0.52 or rng.random() < tone * 0.32) else "0"
                advance = 1
            elif sub_mode == "tokens":
                text = tokens[(r * 7 + col_cursor) % len(tokens)]
                advance = max(2, len(text) + 1)
            else:
                idx = min(len(ramp) - 1, max(0, int(round((1.0 - tone) * (len(ramp) - 1)))))
                text = ramp[idx]
                advance = 1

            px = col_cursor * char_w
            if use_spectral:
                sr, sg, sb = [int(min(255, v * (0.65 + 0.6 * tone))) for v in rgb[ny, nx]]
                c_hex = _rgb_to_hex(sr, sg, sb)
            else:
                c_hex = acc_hex if edge_val > 0.5 else ink_hex

            draw.text((px, py), text, fill=_hex_to_rgb(c_hex), font=font)
            svg_body.append(
                f'<text x="{px:.1f}" y="{py + cell_size * 0.85:.1f}" fill="{c_hex}" font-size="{cell_size * 0.9:.1f}" font-family="Consolas, monospace" xml:space="preserve">{html.escape(text)}</text>'
            )
            primitives += 1
            col_cursor += advance

    return StaticRenderResult(
        png_bytes=_encode_png(img),
        svg_content=_wrap_svg(w, h, bg_hex, svg_body),
        width=w,
        height=h,
        elapsed_ms=int((time.perf_counter() - t0) * 1000),
        primitives_count=primitives,
    )


# ------------------------------------------------------------------
# 4. Pixel Art / Retro Mosaic (Median-Cut, Bayer 4x4, Floyd-Steinberg, RLE SVG)
# ------------------------------------------------------------------
def _quantize_median_cut(pixels_rgb: np.ndarray, colors: int) -> np.ndarray:
    pil = Image.fromarray(pixels_rgb, mode="RGB")
    q = pil.quantize(colors=max(2, min(64, colors)), method=Image.Quantize.MEDIANCUT)
    pal = q.getpalette()[: colors * 3]
    arr = np.array(pal, dtype=np.float32).reshape(-1, 3)
    return arr


def _nearest_palette(rgb_arr: np.ndarray, palette: np.ndarray) -> np.ndarray:
    # Fast perceptual RGB matching
    r_mean = 0.5 * (rgb_arr[:, :, 0:1] + palette[None, None, :, 0])
    dr = rgb_arr[:, :, 0:1] - palette[None, None, :, 0]
    dg = rgb_arr[:, :, 1:2] - palette[None, None, :, 1]
    db = rgb_arr[:, :, 2:3] - palette[None, None, :, 2]
    dist = (2.0 + r_mean / 256.0) * dr * dr + 4.0 * dg * dg + (2.0 + (255.0 - r_mean) / 256.0) * db * db
    idx = np.argmin(dist, axis=-1)
    return palette[idx]


def _render_pixel_art(
    rgb: np.ndarray,
    mask: Optional[np.ndarray],
    opts: Dict[str, Any],
) -> StaticRenderResult:
    t0 = time.perf_counter()
    h, w = rgb.shape[:2]
    pixel_size = max(4, min(32, int(opts.get("pixel_size", 10))))
    palette_id = str(opts.get("pixel_palette", "pico8"))
    color_count = max(2, min(32, int(opts.get("pixel_color_count", 12))))
    dither_mode = str(opts.get("pixel_dithering", "bayer"))  # none | bayer | floyd-steinberg
    grid_lines = bool(opts.get("pixel_grid_lines", False))
    grid_width = max(0.5, min(3.0, float(opts.get("pixel_grid_width", 1.0))))
    grid_hex = str(opts.get("pixel_grid_color", "#0C0E12"))
    bg_mode = str(opts.get("pixel_bg_mode", "transparent"))  # transparent | solid
    bg_hex = str(opts.get("pixel_bg_color", "#0C0E12"))
    use_mask = bool(opts.get("use_mask", True)) and mask is not None

    cols = max(12, int(round(w / pixel_size)))
    rows = max(12, int(round(h / pixel_size)))

    small_rgb = cv2.resize(rgb, (cols, rows), interpolation=cv2.INTER_AREA).astype(np.float32)
    fg_mask = (
        cv2.resize(mask, (cols, rows), interpolation=cv2.INTER_AREA) >= 115
        if use_mask and mask is not None
        else np.ones((rows, cols), dtype=bool)
    )

    palette: Optional[np.ndarray] = None
    if palette_id == "grayscale":
        levels = np.linspace(12, 244, max(2, min(16, color_count)), dtype=np.float32)
        palette = np.stack([levels, levels, levels], axis=1)
        lum = 0.299 * small_rgb[:, :, 0] + 0.587 * small_rgb[:, :, 1] + 0.114 * small_rgb[:, :, 2]
        small_rgb = np.stack([lum, lum, lum], axis=-1)
    elif palette_id == "custom":
        fg_pixels = np.clip(small_rgb[fg_mask], 0, 255).astype(np.uint8)
        if len(fg_pixels) > 0:
            side = max(1, int(math.ceil(math.sqrt(len(fg_pixels)))))
            padded = np.zeros((side * side, 3), dtype=np.uint8)
            padded[: len(fg_pixels)] = fg_pixels
            palette = _quantize_median_cut(padded.reshape(side, side, 3), color_count)
    else:
        fixed = PIXEL_PALETTES.get(palette_id)
        if fixed:
            palette = np.array(fixed, dtype=np.float32)

    spread = 46.0 if palette is not None and len(palette) <= 4 else 32.0 if palette is not None else 16.0
    out_rgba = np.zeros((rows, cols, 4), dtype=np.uint8)
    solid_rgb = _hex_to_rgb(bg_hex)

    if dither_mode == "bayer":
        bayer_tile = np.tile(BAYER_4X4, ((rows + 3) // 4, (cols + 3) // 4))[:rows, :cols]
        offset = (bayer_tile / 16.0 - 0.5) * spread
        work = np.clip(small_rgb + offset[:, :, None], 0.0, 255.0)
        quant = _nearest_palette(work, palette) if palette is not None else np.round(work / 8.0) * 8.0
    elif dither_mode == "floyd-steinberg" and palette is not None:
        work = small_rgb.copy()
        quant = np.zeros_like(work)
        for y in range(rows):
            for x in range(cols):
                if not fg_mask[y, x]:
                    continue
                old = np.clip(work[y, x], 0.0, 255.0)
                idx = int(np.argmin(np.sum((palette - old) ** 2, axis=1)))
                new_col = palette[idx]
                quant[y, x] = new_col
                err = old - new_col
                if x + 1 < cols and fg_mask[y, x + 1]:
                    work[y, x + 1] += err * (7 / 16)
                if y + 1 < rows:
                    if x > 0 and fg_mask[y + 1, x - 1]:
                        work[y + 1, x - 1] += err * (3 / 16)
                    if fg_mask[y + 1, x]:
                        work[y + 1, x] += err * (5 / 16)
                    if x + 1 < cols and fg_mask[y + 1, x + 1]:
                        work[y + 1, x + 1] += err * (1 / 16)
    else:
        quant = _nearest_palette(small_rgb, palette) if palette is not None else small_rgb

    quant_u8 = np.clip(np.round(quant), 0, 255).astype(np.uint8)
    out_rgba[fg_mask, :3] = quant_u8[fg_mask]
    out_rgba[fg_mask, 3] = 255

    transparent_bg = use_mask and bg_mode == "transparent"
    if not transparent_bg and use_mask:
        out_rgba[~fg_mask, :3] = solid_rgb
        out_rgba[~fg_mask, 3] = 255

    # Nearest-neighbor upscale keeping razor-sharp pixel borders
    small_img = Image.fromarray(out_rgba, mode="RGBA")
    out_img = small_img.resize((w, h), resample=Image.Resampling.NEAREST)

    cell_w = w / float(cols)
    cell_h = h / float(rows)

    # Horizontal run-length merged SVG <rect> export
    svg_body: List[str] = []
    primitives = 0
    for y in range(rows):
        x = 0
        while x < cols:
            if out_rgba[y, x, 3] == 0:
                x += 1
                continue
            r, g, b = int(out_rgba[y, x, 0]), int(out_rgba[y, x, 1]), int(out_rgba[y, x, 2])
            run_end = x + 1
            while run_end < cols:
                if (
                    out_rgba[y, run_end, 3] == 0
                    or out_rgba[y, run_end, 0] != r
                    or out_rgba[y, run_end, 1] != g
                    or out_rgba[y, run_end, 2] != b
                ):
                    break
                run_end += 1
            hx = _rgb_to_hex(r, g, b)
            svg_body.append(
                f'<rect x="{x * cell_w:.1f}" y="{y * cell_h:.1f}" width="{(run_end - x) * cell_w:.1f}" height="{cell_h:.1f}" fill="{hx}"/>'
            )
            primitives += 1
            x = run_end

    if grid_lines:
        draw = ImageDraw.Draw(out_img)
        gr, gg, gb = _hex_to_rgb(grid_hex)
        gw_px = max(1, int(round(grid_width)))
        grid_d = ""
        for x in range(1, cols):
            gx = x * cell_w
            draw.line((gx, 0, gx, h), fill=(gr, gg, gb, 190), width=gw_px)
            grid_d += f"M{gx:.1f} 0V{h}"
        for y in range(1, rows):
            gy = y * cell_h
            draw.line((0, gy, w, gy), fill=(gr, gg, gb, 190), width=gw_px)
            grid_d += f"M0 {gy:.1f}H{w}"
        if grid_d:
            svg_body.append(
                f'<path d="{grid_d}" fill="none" stroke="{grid_hex}" stroke-width="{grid_width:.1f}" stroke-opacity="0.75"/>'
            )

    svg_bg = None if transparent_bg else (bg_hex if use_mask else None)
    return StaticRenderResult(
        png_bytes=_encode_png(out_img),
        svg_content=_wrap_svg(w, h, svg_bg, svg_body, crisp=True),
        width=w,
        height=h,
        elapsed_ms=int((time.perf_counter() - t0) * 1000),
        primitives_count=primitives,
    )


def render_static_artwork(
    rgb: np.ndarray,
    mask: Optional[np.ndarray],
    depth: Optional[np.ndarray],
    edges: Optional[np.ndarray],
    style: str,
    opts: Dict[str, Any],
) -> StaticRenderResult:
    if style == "voronoi_stipple":
        return _render_voronoi_stipple(rgb, mask, depth, edges, opts)
    if style == "ascii_art":
        return _render_ascii_art(rgb, mask, edges, opts)
    if style == "pixel_art":
        return _render_pixel_art(rgb, mask, opts)
    return _render_flow_field(rgb, mask, depth, edges, opts)
