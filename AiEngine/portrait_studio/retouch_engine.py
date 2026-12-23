"""High-speed CPU Portrait Retouch Engine (<200-400ms on preview images).

Features:
1. Hair Color (LAB luminance-preserving blend + Ombre two-tone gradient + Gloss/Lift/Feather)
2. Hairstyle Presets (CPU-friendly transparent PNG overlays auto-aligned to landmarks + optional AI inpaint hook disabled by default)
3. Eyes (left/right iris recoloring minus eyelids, iris scale, limbal ring, sclera whitening, catchlight boost)
4. Skin Tone (lightness, warmth/undertone, saturation, redness reduction strictly inside skin mask)
5. Blemishes & Retouch (auto DoG blemish detection + cv2.inpaint TELEA, interactive manual spot heal clicks, frequency separation smoothing with pore preservation, oil control, under-eye dark circle lift)
6. Bonus: Lips color/gloss, Eyebrows tint/strength, Teeth whitening
"""

from __future__ import annotations

import base64
import io
import math
import time
from abc import ABC, abstractmethod
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import cv2
import numpy as np
from PIL import Image

from config import ENGINE_DIR
from portrait_studio.face_analyzer import CachedPortraitData

HAIRSTYLES_DIR: Path = ENGINE_DIR / "assets" / "hairstyles"
HAIRSTYLES_DIR.mkdir(parents=True, exist_ok=True)


# ------------------------------------------------------------------
# Optional Heavy AI Inpainting Interface (Disabled by default on CPU)
# ------------------------------------------------------------------
class OptionalInpaintHairProvider(ABC):
    """Interface for optional local Diffusion/Inpainting hair replacement (requires high RAM/time)."""

    @property
    @abstractmethod
    def is_available(self) -> bool:
        ...

    @abstractmethod
    def generate_hairstyle(self, rgb: np.ndarray, hair_mask: np.ndarray, prompt: str) -> np.ndarray:
        ...


class DisabledInpaintHairProvider(OptionalInpaintHairProvider):
    @property
    def is_available(self) -> bool:
        return False

    def generate_hairstyle(self, rgb: np.ndarray, hair_mask: np.ndarray, prompt: str) -> np.ndarray:
        raise RuntimeError(
            "AI Diffusion hairstyle inpainting is disabled by default on CPU (requires large local model & high RAM). "
            "Use the fast Hairstyle Preset Overlays instead."
        )


def list_hairstyle_presets() -> List[Dict[str, str]]:
    presets = [{"id": "none", "name": "Original Hair", "path": ""}]
    for png in sorted(HAIRSTYLES_DIR.glob("*.png")):
        label = png.stem.replace("_", " ").title()
        presets.append({"id": png.stem, "name": label, "path": str(png)})
    return presets


def _hex_to_rgb(hex_color: str, fallback: Tuple[int, int, int] = (92, 56, 40)) -> Tuple[int, int, int]:
    if not hex_color:
        return fallback
    s = hex_color.strip().lstrip("#")
    if len(s) == 3:
        s = "".join(c * 2 for c in s)
    if len(s) != 6:
        return fallback
    try:
        return (int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16))
    except ValueError:
        return fallback


def _rgb_to_lab_single(rgb_tuple: Tuple[int, int, int]) -> Tuple[float, float, float]:
    pixel = np.array([[list(rgb_tuple)]], dtype=np.uint8)
    lab = cv2.cvtColor(pixel, cv2.COLOR_RGB2LAB).astype(np.float32)[0, 0]
    return (float(lab[0]), float(lab[1]), float(lab[2]))


def _feather_mask(mask: np.ndarray, radius_px: float) -> np.ndarray:
    r = int(round(max(0.0, radius_px)))
    if r <= 0:
        return mask
    k = r * 2 + 1
    return cv2.GaussianBlur(mask, (k, k), 0)


def _resize_mask(mask: np.ndarray, target_h: int, target_w: int) -> np.ndarray:
    if mask.shape[0] == target_h and mask.shape[1] == target_w:
        return mask
    return cv2.resize(mask, (target_w, target_h), interpolation=cv2.INTER_LINEAR)


# ------------------------------------------------------------------
# 1. Manual & Auto Blemish Healing (cv2.inpaint TELEA)
# ------------------------------------------------------------------
def _apply_manual_spots(img: np.ndarray, spots: List[Dict[str, Any]]) -> np.ndarray:
    if not spots:
        return img
    h, w = img.shape[:2]
    out = img.copy()
    spot_mask = np.zeros((h, w), dtype=np.uint8)
    has_any = False

    for sp in spots:
        try:
            nx = float(sp.get("x", -1))
            ny = float(sp.get("y", -1))
            nr = float(sp.get("radius", 0.015))
        except (TypeError, ValueError):
            continue
        if not (0.0 <= nx <= 1.0 and 0.0 <= ny <= 1.0):
            continue
        px = int(round(nx * w))
        py = int(round(ny * h))
        pr = max(3, int(round(nr * max(w, h))))
        cv2.circle(spot_mask, (px, py), pr, 255, -1)
        has_any = True

    if not has_any:
        return out

    # Inpaint only bounding crop for huge CPU speedup on full-res exports
    ys, xs = np.where(spot_mask > 0)
    pad = 24
    y0, y1 = max(0, int(ys.min()) - pad), min(h, int(ys.max()) + pad)
    x0, x1 = max(0, int(xs.min()) - pad), min(w, int(xs.max()) + pad)
    bgr_crop = cv2.cvtColor(out[y0:y1, x0:x1], cv2.COLOR_RGB2BGR)
    healed_crop = cv2.inpaint(bgr_crop, spot_mask[y0:y1, x0:x1], inpaintRadius=5, flags=cv2.INPAINT_TELEA)
    out[y0:y1, x0:x1] = cv2.cvtColor(healed_crop, cv2.COLOR_BGR2RGB)
    return out


def _apply_auto_blemish_removal(
    img: np.ndarray,
    skin_mask: np.ndarray,
    sensitivity: float,
    preserve_moles: bool,
) -> np.ndarray:
    sens = float(np.clip(sensitivity, 0.0, 1.0))
    if sens <= 0.02:
        return img

    h, w = img.shape[:2]
    skin_bin = (skin_mask > 0.55).astype(np.uint8)
    if np.count_nonzero(skin_bin) < 200:
        return img

    lab = cv2.cvtColor(img, cv2.COLOR_RGB2LAB).astype(np.float32)
    l_ch = lab[:, :, 0]
    a_ch = lab[:, :, 1]

    # Local skin baseline via median blur
    k_med = max(7, int(round(min(w, h) * 0.022)) | 1)
    l_base = cv2.medianBlur(l_ch.astype(np.uint8), min(31, k_med)).astype(np.float32)
    a_base = cv2.medianBlur(a_ch.astype(np.uint8), min(31, k_med)).astype(np.float32)

    # Blemish response: locally darker AND/OR redder than surrounding skin
    dark_diff = np.clip(l_base - l_ch, 0.0, 255.0)
    red_diff = np.clip(a_ch - a_base, 0.0, 255.0)
    score = dark_diff * 0.75 + red_diff * 1.15

    # Threshold scaled smoothly by sensitivity
    thresh = 26.0 - sens * 14.0
    cand = ((score > thresh) & (skin_bin > 0)).astype(np.uint8) * 255

    # If preserving moles, exclude very dark compact spots
    if preserve_moles:
        mole_keep = (dark_diff > 48.0).astype(np.uint8) * 255
        cand = cv2.bitwise_and(cand, cv2.bitwise_not(mole_keep))

    # Filter connected components by small blemish area (ignore wide shadows/contours)
    num_labels, labels, stats, _ = cv2.connectedComponentsWithStats(cand, connectivity=8)
    blemish_mask = np.zeros((h, w), dtype=np.uint8)
    max_area = max(30, int((w * h) * 0.00065))
    min_area = 3

    for i in range(1, num_labels):
        area = int(stats[i, cv2.CC_STAT_AREA])
        bw = int(stats[i, cv2.CC_STAT_WIDTH])
        bh = int(stats[i, cv2.CC_STAT_HEIGHT])
        if min_area <= area <= max_area and bw <= max(18, int(w * 0.04)) and bh <= max(18, int(h * 0.04)):
            blemish_mask[labels == i] = 255

    if np.count_nonzero(blemish_mask) == 0:
        return img

    blemish_mask = cv2.dilate(blemish_mask, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3)), iterations=1)
    bgr = cv2.cvtColor(img, cv2.COLOR_RGB2BGR)
    healed = cv2.inpaint(bgr, blemish_mask, inpaintRadius=4, flags=cv2.INPAINT_TELEA)
    return cv2.cvtColor(healed, cv2.COLOR_BGR2RGB)


# ------------------------------------------------------------------
# 2. Frequency Separation Skin Smoothing + Oil Control + Under-Eye
# ------------------------------------------------------------------
def _apply_skin_retouch(
    img: np.ndarray,
    skin_mask: np.ndarray,
    under_eye_mask: np.ndarray,
    smoothing: float,
    texture_preserve: float,
    oil_control: float,
    under_eye_lift: float,
) -> np.ndarray:
    out = img.astype(np.float32)

    if smoothing > 0.01:
        # Bilateral smoothing for even tone (fast small diameter for CPU)
        d = 7
        sigma = 24.0 + smoothing * 42.0
        low = cv2.bilateralFilter(img, d=d, sigmaColor=sigma, sigmaSpace=sigma).astype(np.float32)
        high = out - cv2.GaussianBlur(out, (7, 7), 1.4)
        # Recombine low-frequency evenness with high-frequency pores
        freq_sep = np.clip(low + high * float(np.clip(texture_preserve, 0.0, 1.0)), 0.0, 255.0)
        alpha = (skin_mask * float(np.clip(smoothing, 0.0, 1.0)) * 0.88)[:, :, None]
        out = out * (1.0 - alpha) + freq_sep * alpha

    if oil_control > 0.01:
        # Gently compress specular bright highlights inside skin
        luma = 0.299 * out[:, :, 0] + 0.587 * out[:, :, 1] + 0.114 * out[:, :, 2]
        shine = np.clip((luma - 185.0) / 70.0, 0.0, 1.0) * skin_mask * float(np.clip(oil_control, 0.0, 1.0))
        darken = 1.0 - shine * 0.28
        out = out * darken[:, :, None]

    if under_eye_lift > 0.01:
        ue = (under_eye_mask * float(np.clip(under_eye_lift, 0.0, 1.0)))[:, :, None]
        lab = cv2.cvtColor(np.clip(out, 0, 255).astype(np.uint8), cv2.COLOR_RGB2LAB).astype(np.float32)
        # Brighten under-eye shadow gently and calm bluish/purple tint
        lab[:, :, 0] = np.clip(lab[:, :, 0] + ue[:, :, 0] * 24.0, 0, 255)
        lab[:, :, 1] = lab[:, :, 1] * (1.0 - ue[:, :, 0] * 0.22) + 128.0 * (ue[:, :, 0] * 0.22)
        lab[:, :, 2] = np.clip(lab[:, :, 2] + ue[:, :, 0] * 3.5, 0, 255)
        out = cv2.cvtColor(lab.astype(np.uint8), cv2.COLOR_LAB2RGB).astype(np.float32)

    return np.clip(out, 0, 255).astype(np.uint8)


# ------------------------------------------------------------------
# 3. Skin Tone Adjustments (LAB Undertone / Lightness / Redness)
# ------------------------------------------------------------------
def _apply_skin_tone(
    img: np.ndarray,
    skin_mask: np.ndarray,
    lightness: float,
    warmth: float,
    saturation: float,
    redness_reduction: float,
) -> np.ndarray:
    if (
        abs(lightness) < 0.01
        and abs(warmth) < 0.01
        and abs(saturation) < 0.01
        and redness_reduction < 0.01
    ):
        return img

    lab = cv2.cvtColor(img, cv2.COLOR_RGB2LAB).astype(np.float32)
    m = skin_mask

    # Lightness shift (-1..1 -> -36..+36 L)
    if abs(lightness) >= 0.01:
        lab[:, :, 0] = np.clip(lab[:, :, 0] + m * lightness * 38.0, 0, 255)

    # Warmth / Undertone (-1 cool rosy .. +1 warm golden)
    if abs(warmth) >= 0.01:
        lab[:, :, 2] = np.clip(lab[:, :, 2] + m * warmth * 22.0, 0, 255)
        lab[:, :, 1] = np.clip(lab[:, :, 1] - m * warmth * 5.0, 0, 255)

    # Redness reduction (pulls excessive positive a* closer to neutral skin)
    if redness_reduction >= 0.01:
        excess_red = np.clip(lab[:, :, 1] - 134.0, 0.0, 60.0)
        lab[:, :, 1] = np.clip(lab[:, :, 1] - m * excess_red * redness_reduction * 0.65, 0, 255)

    # Saturation shift around neutral 128 in a*/b*
    if abs(saturation) >= 0.01:
        sat_factor = 1.0 + m * saturation * 0.55
        lab[:, :, 1] = np.clip(128.0 + (lab[:, :, 1] - 128.0) * sat_factor, 0, 255)
        lab[:, :, 2] = np.clip(128.0 + (lab[:, :, 2] - 128.0) * sat_factor, 0, 255)

    return cv2.cvtColor(lab.astype(np.uint8), cv2.COLOR_LAB2RGB)


# ------------------------------------------------------------------
# 4. Hair Color (LAB luminance-preserving + Ombre + Gloss)
# ------------------------------------------------------------------
def _apply_hair_color(
    img: np.ndarray,
    hair_mask: np.ndarray,
    color_hex: str,
    ombre_enabled: bool,
    ombre_tip_hex: str,
    strength: float,
    brightness: float,
    saturation: float,
    gloss: float,
    feather: float,
) -> np.ndarray:
    s = float(np.clip(strength, 0.0, 1.0))
    if s <= 0.01 and abs(brightness) < 0.01 and gloss < 0.01:
        return img

    m = _feather_mask(hair_mask, feather)
    ys, _ = np.where(m > 0.15)
    if ys.size == 0:
        return img

    lab = cv2.cvtColor(img, cv2.COLOR_RGB2LAB).astype(np.float32)
    h, w = img.shape[:2]

    _, a_root, b_root = _rgb_to_lab_single(_hex_to_rgb(color_hex))
    target_a = np.full((h, w), a_root, dtype=np.float32)
    target_b = np.full((h, w), b_root, dtype=np.float32)

    if ombre_enabled:
        _, a_tip, b_tip = _rgb_to_lab_single(_hex_to_rgb(ombre_tip_hex))
        y_min, y_max = float(ys.min()), float(max(ys.min() + 1, ys.max()))
        grad = np.clip((np.arange(h, dtype=np.float32) - y_min) / (y_max - y_min), 0.0, 1.0)
        # Smooth S-curve favoring roots on top and vivid ombre transition toward tips
        grad = np.clip((grad - 0.18) / 0.72, 0.0, 1.0)
        grad = grad * grad * (3.0 - 2.0 * grad)
        target_a = a_root * (1.0 - grad[:, None]) + a_tip * grad[:, None]
        target_b = b_root * (1.0 - grad[:, None]) + b_tip * grad[:, None]

    # Luminance-preserving tint with adjustable saturation & lift
    sat_boost = 1.0 + float(np.clip(saturation, -0.8, 1.2))
    blend = m * s
    lab[:, :, 1] = np.clip(lab[:, :, 1] * (1.0 - blend) + (128.0 + (target_a - 128.0) * sat_boost) * blend, 0, 255)
    lab[:, :, 2] = np.clip(lab[:, :, 2] * (1.0 - blend) + (128.0 + (target_b - 128.0) * sat_boost) * blend, 0, 255)

    # Brightness / Lift
    if abs(brightness) >= 0.01:
        lab[:, :, 0] = np.clip(lab[:, :, 0] + m * brightness * 46.0, 0, 255)

    # Gloss / Shine highlights on upper midtones of hair strands
    if gloss >= 0.01:
        shine_zone = np.clip((lab[:, :, 0] - 88.0) / 110.0, 0.0, 1.0)
        lab[:, :, 0] = np.clip(lab[:, :, 0] + m * shine_zone * gloss * 32.0, 0, 255)

    return cv2.cvtColor(lab.astype(np.uint8), cv2.COLOR_LAB2RGB)


# ------------------------------------------------------------------
# 5. Hairstyle Overlay (CPU-Friendly Auto-Aligned Template PNGs)
# ------------------------------------------------------------------
def _apply_hairstyle_overlay(
    img: np.ndarray,
    data: CachedPortraitData,
    preset_id: str,
    custom_png_path: str,
    volume: float,
    opacity: float,
    tint_hex: str,
    tint_strength: float,
) -> np.ndarray:
    overlay_path: Optional[Path] = None
    if custom_png_path and Path(custom_png_path).is_file():
        overlay_path = Path(custom_png_path)
    elif preset_id and preset_id != "none":
        cand = HAIRSTYLES_DIR / f"{preset_id}.png"
        if cand.is_file():
            overlay_path = cand

    if overlay_path is None or opacity <= 0.01:
        return img

    try:
        ov_pil = Image.open(overlay_path).convert("RGBA")
        ov = np.asarray(ov_pil, dtype=np.uint8)
    except Exception:
        return img

    h, w = img.shape[:2]
    oh, ow = ov.shape[:2]

    # Auto-scale relative to detected head width & user volume slider
    target_w = max(48, int(round(data.head_width_norm * w * 1.92 * float(np.clip(volume, 0.6, 1.6)))))
    scale = target_w / float(max(1, ow))
    target_h = max(48, int(round(oh * scale)))
    ov_res = cv2.resize(ov, (target_w, target_h), interpolation=cv2.INTER_AREA)

    # Rotate gently to match head roll angle
    angle = -float(np.clip(data.roll_angle_deg, -30.0, 30.0))
    if abs(angle) > 0.5:
        rot_mat = cv2.getRotationMatrix2D((target_w * 0.5, target_h * 0.35), angle, 1.0)
        ov_res = cv2.warpAffine(ov_res, rot_mat, (target_w, target_h), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=(0, 0, 0, 0))

    # Optional auto-tint to match selected hair color
    ov_rgb = ov_res[:, :, :3].astype(np.float32)
    ov_alpha = (ov_res[:, :, 3].astype(np.float32) / 255.0) * float(np.clip(opacity, 0.0, 1.0))

    if tint_strength > 0.05:
        t_rgb = np.array(_hex_to_rgb(tint_hex), dtype=np.float32)
        luma = (0.299 * ov_rgb[:, :, 0] + 0.587 * ov_rgb[:, :, 1] + 0.114 * ov_rgb[:, :, 2]) / 255.0
        tinted = np.clip((0.35 + 1.15 * luma)[:, :, None] * t_rgb[None, None, :], 0, 255)
        ov_rgb = ov_rgb * (1.0 - tint_strength * 0.85) + tinted * (tint_strength * 0.85)

    # Anchor near top-crown of head
    ax = int(round(data.crown_anchor[0] * w))
    ay = int(round(data.crown_anchor[1] * h))
    x0 = ax - target_w // 2
    y0 = ay - int(target_h * 0.14)

    # Safe clipped compositing
    dx0, dy0 = max(0, x0), max(0, y0)
    dx1, dy1 = min(w, x0 + target_w), min(h, y0 + target_h)
    if dx1 <= dx0 or dy1 <= dy0:
        return img

    sx0, sy0 = dx0 - x0, dy0 - y0
    sx1, sy1 = sx0 + (dx1 - dx0), sy0 + (dy1 - dy0)

    out = img.astype(np.float32)
    a = ov_alpha[sy0:sy1, sx0:sx1, None]
    out[dy0:dy1, dx0:dx1] = out[dy0:dy1, dx0:dx1] * (1.0 - a) + ov_rgb[sy0:sy1, sx0:sx1] * a
    return np.clip(out, 0, 255).astype(np.uint8)


# ------------------------------------------------------------------
# 6. Eyes (Iris Color, Scale, Limbal Ring, Sclera Whitening, Catchlight)
# ------------------------------------------------------------------
def _apply_eye_enhancements(
    img: np.ndarray,
    data: CachedPortraitData,
    iris_color_hex: str,
    intensity: float,
    iris_scale: float,
    limbal_ring: float,
    sclera_whitening: float,
    catchlight_boost: float,
) -> np.ndarray:
    h, w = img.shape[:2]
    out = img.copy()

    l_eye = _resize_mask(data.left_eye_mask, h, w)
    r_eye = _resize_mask(data.right_eye_mask, h, w)
    l_iris = _resize_mask(data.left_iris_mask, h, w)
    r_iris = _resize_mask(data.right_iris_mask, h, w)
    sclera = _resize_mask(data.sclera_mask, h, w)

    # Optional subtle iris scale zoom inside eye socket
    if abs(iris_scale - 1.0) > 0.02:
        for (cx_n, cy_n), r_n, eye_m in [
            (data.left_iris_center, data.left_iris_radius, l_eye),
            (data.right_iris_center, data.right_iris_radius, r_eye),
        ]:
            cx, cy = cx_n * w, cy_n * h
            rad = max(4.0, r_n * max(w, h) * 1.45)
            x0, y0 = max(0, int(cx - rad)), max(0, int(cy - rad))
            x1, y1 = min(w, int(cx + rad)), min(h, int(cy + rad))
            if x1 - x0 < 8 or y1 - y0 < 8:
                continue
            yy, xx = np.mgrid[y0:y1, x0:x1].astype(np.float32)
            dx, dy = xx - cx, yy - cy
            dist = np.sqrt(dx * dx + dy * dy) / rad
            factor = 1.0 / float(np.clip(iris_scale, 0.78, 1.30))
            warp = np.where(dist < 1.0, 1.0 + (factor - 1.0) * (1.0 - dist * dist), 1.0)
            map_x = (cx + dx * warp).astype(np.float32)
            map_y = (cy + dy * warp).astype(np.float32)
            patch = cv2.remap(out, map_x, map_y, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
            em = eye_m[y0:y1, x0:x1, None]
            out[y0:y1, x0:x1] = np.clip(out[y0:y1, x0:x1] * (1.0 - em) + patch * em, 0, 255).astype(np.uint8)

    # Sclera whitening (desaturate redness + lift slightly)
    if sclera_whitening > 0.01:
        lab = cv2.cvtColor(out, cv2.COLOR_RGB2LAB).astype(np.float32)
        sw = sclera * float(np.clip(sclera_whitening, 0.0, 1.0))
        lab[:, :, 0] = np.clip(lab[:, :, 0] + sw * 28.0, 0, 255)
        lab[:, :, 1] = lab[:, :, 1] * (1.0 - sw * 0.65) + 128.0 * (sw * 0.65)
        lab[:, :, 2] = lab[:, :, 2] * (1.0 - sw * 0.55) + 128.0 * (sw * 0.55)
        out = cv2.cvtColor(lab.astype(np.uint8), cv2.COLOR_LAB2RGB)

    # Iris recoloring (luminance-preserving radial blend keeping pupil center dark)
    iris_mask = np.clip(np.maximum(l_iris, r_iris), 0.0, 1.0)
    if intensity > 0.01 and np.any(iris_mask > 0.05):
        lab = cv2.cvtColor(out, cv2.COLOR_RGB2LAB).astype(np.float32)
        tl, ta, tb = _rgb_to_lab_single(_hex_to_rgb(iris_color_hex, (46, 134, 222)))
        # Keep pupil dark by scaling effect smoothly with iris luminance
        pupil_guard = np.clip((lab[:, :, 0] - 20.0) / 55.0, 0.12, 1.0)
        blend = iris_mask * float(np.clip(intensity, 0.0, 1.0)) * pupil_guard
        lab[:, :, 1] = np.clip(lab[:, :, 1] * (1.0 - blend) + ta * blend, 0, 255)
        lab[:, :, 2] = np.clip(lab[:, :, 2] * (1.0 - blend) + tb * blend, 0, 255)
        lab[:, :, 0] = np.clip(lab[:, :, 0] + blend * (tl - 120.0) * 0.25, 0, 255)
        out = cv2.cvtColor(lab.astype(np.uint8), cv2.COLOR_LAB2RGB)

    # Limbal ring (crisp darker rim around iris outer boundary)
    if limbal_ring > 0.01:
        ring = np.zeros((h, w), dtype=np.float32)
        for (cx_n, cy_n), r_n in [(data.left_iris_center, data.left_iris_radius), (data.right_iris_center, data.right_iris_radius)]:
            rad = max(3, int(round(r_n * max(w, h) * 1.02)))
            cv2.circle(ring, (int(round(cx_n * w)), int(round(cy_n * h))), rad, 1.0, max(1, int(round(rad * 0.20))))
        ring = cv2.GaussianBlur(ring, (5, 5), 0) * np.clip(np.maximum(l_eye, r_eye), 0.0, 1.0)
        darken = 1.0 - (ring * float(np.clip(limbal_ring, 0.0, 1.0)) * 0.58)
        out = np.clip(out.astype(np.float32) * darken[:, :, None], 0, 255).astype(np.uint8)

    # Catchlight boost (lifts tiny natural specular glints inside iris)
    if catchlight_boost > 0.01:
        luma = (0.299 * out[:, :, 0] + 0.587 * out[:, :, 1] + 0.114 * out[:, :, 2]).astype(np.float32)
        glint = np.clip((luma - 140.0) / 80.0, 0.0, 1.0) * iris_mask * float(np.clip(catchlight_boost, 0.0, 1.0))
        out = np.clip(out.astype(np.float32) + glint[:, :, None] * 68.0, 0, 255).astype(np.uint8)

    return out


# ------------------------------------------------------------------
# 7. Bonus: Lips, Eyebrows & Teeth
# ------------------------------------------------------------------
def _apply_lips_brows_teeth(
    img: np.ndarray,
    lips_mask: np.ndarray,
    mouth_inner_mask: np.ndarray,
    brows_mask: np.ndarray,
    lip_color_hex: str,
    lip_opacity: float,
    lip_gloss: float,
    brow_color_hex: str,
    brow_strength: float,
    teeth_whitening: float,
) -> np.ndarray:
    out = img

    if lip_opacity > 0.01 or lip_gloss > 0.01:
        lab = cv2.cvtColor(out, cv2.COLOR_RGB2LAB).astype(np.float32)
        if lip_opacity > 0.01:
            tl, ta, tb = _rgb_to_lab_single(_hex_to_rgb(lip_color_hex, (194, 65, 92)))
            blend = lips_mask * float(np.clip(lip_opacity, 0.0, 1.0)) * 0.85
            lab[:, :, 1] = np.clip(lab[:, :, 1] * (1.0 - blend) + ta * blend, 0, 255)
            lab[:, :, 2] = np.clip(lab[:, :, 2] * (1.0 - blend) + tb * blend, 0, 255)
            lab[:, :, 0] = np.clip(lab[:, :, 0] * (1.0 - blend * 0.25) + tl * (blend * 0.25), 0, 255)
        if lip_gloss > 0.01:
            shine = np.clip((lab[:, :, 0] - 125.0) / 85.0, 0.0, 1.0) * lips_mask * float(np.clip(lip_gloss, 0.0, 1.0))
            lab[:, :, 0] = np.clip(lab[:, :, 0] + shine * 42.0, 0, 255)
        out = cv2.cvtColor(lab.astype(np.uint8), cv2.COLOR_LAB2RGB)

    if brow_strength > 0.01:
        lab = cv2.cvtColor(out, cv2.COLOR_RGB2LAB).astype(np.float32)
        tl, ta, tb = _rgb_to_lab_single(_hex_to_rgb(brow_color_hex, (52, 38, 30)))
        blend = brows_mask * float(np.clip(brow_strength, 0.0, 1.0)) * 0.72
        lab[:, :, 0] = np.clip(lab[:, :, 0] * (1.0 - blend * 0.55) + tl * (blend * 0.55), 0, 255)
        lab[:, :, 1] = np.clip(lab[:, :, 1] * (1.0 - blend) + ta * blend, 0, 255)
        lab[:, :, 2] = np.clip(lab[:, :, 2] * (1.0 - blend) + tb * blend, 0, 255)
        out = cv2.cvtColor(lab.astype(np.uint8), cv2.COLOR_LAB2RGB)

    if teeth_whitening > 0.01:
        hsv = cv2.cvtColor(out, cv2.COLOR_RGB2HSV).astype(np.float32)
        # Only whiten bright, low-to-medium saturation teeth pixels inside inner lip opening
        tooth_prob = (
            np.clip((hsv[:, :, 2] - 110.0) / 80.0, 0.0, 1.0)
            * np.clip((115.0 - hsv[:, :, 1]) / 85.0, 0.0, 1.0)
            * mouth_inner_mask
            * float(np.clip(teeth_whitening, 0.0, 1.0))
        )
        hsv[:, :, 1] = np.clip(hsv[:, :, 1] * (1.0 - tooth_prob * 0.75), 0, 255)
        hsv[:, :, 2] = np.clip(hsv[:, :, 2] + tooth_prob * 32.0, 0, 255)
        out = cv2.cvtColor(hsv.astype(np.uint8), cv2.COLOR_HSV2RGB)

    return out


# ------------------------------------------------------------------
# Main Render Pipeline
# ------------------------------------------------------------------
def render_portrait_retouch(
    data: CachedPortraitData,
    opts: Dict[str, Any],
    full_resolution: bool = False,
) -> Tuple[np.ndarray, int]:
    t0 = time.perf_counter()
    base_rgb = data.rgb_full if full_resolution else data.rgb_preview
    h, w = base_rgb.shape[:2]
    img = base_rgb.copy()

    skin_m = _resize_mask(data.skin_mask, h, w)
    hair_m = _resize_mask(data.hair_mask, h, w)
    lips_m = _resize_mask(data.lips_mask, h, w)
    inner_m = _resize_mask(data.mouth_inner_mask, h, w)
    brows_m = _resize_mask(data.brows_mask, h, w)
    ue_m = _resize_mask(data.under_eye_mask, h, w)

    # 1. Manual spot healing clicks (always runs before smoothing)
    manual_spots = opts.get("manual_spots") or []
    if manual_spots:
        img = _apply_manual_spots(img, manual_spots)

    # 2. Automatic blemish detection & TELEA inpaint
    if opts.get("auto_blemish_enabled", False):
        img = _apply_auto_blemish_removal(
            img,
            skin_m,
            sensitivity=float(opts.get("blemish_sensitivity", 0.55)),
            preserve_moles=bool(opts.get("preserve_moles", True)),
        )

    # 3. Skin smoothing (frequency separation), oil control, under-eye lift
    img = _apply_skin_retouch(
        img,
        skin_m,
        ue_m,
        smoothing=float(opts.get("skin_smoothing", 0.0)),
        texture_preserve=float(opts.get("texture_preserve", 0.65)),
        oil_control=float(opts.get("oil_control", 0.0)),
        under_eye_lift=float(opts.get("under_eye_lift", 0.0)),
    )

    # 4. Skin tone adjustments
    img = _apply_skin_tone(
        img,
        skin_m,
        lightness=float(opts.get("skin_lightness", 0.0)),
        warmth=float(opts.get("skin_warmth", 0.0)),
        saturation=float(opts.get("skin_saturation", 0.0)),
        redness_reduction=float(opts.get("skin_redness_reduction", 0.0)),
    )

    # 5. Hair color (with ombre & gloss)
    img = _apply_hair_color(
        img,
        hair_m,
        color_hex=str(opts.get("hair_color", "#2C2220")),
        ombre_enabled=bool(opts.get("hair_ombre_enabled", False)),
        ombre_tip_hex=str(opts.get("hair_ombre_tip_color", "#8C52FF")),
        strength=float(opts.get("hair_strength", 0.0)),
        brightness=float(opts.get("hair_brightness", 0.0)),
        saturation=float(opts.get("hair_saturation", 0.0)),
        gloss=float(opts.get("hair_gloss", 0.0)),
        feather=float(opts.get("hair_feather", 3.0)),
    )

    # 6. Hairstyle overlay (CPU template or user custom PNG)
    img = _apply_hairstyle_overlay(
        img,
        data,
        preset_id=str(opts.get("hairstyle_preset", "none")),
        custom_png_path=str(opts.get("hairstyle_custom_png", "")),
        volume=float(opts.get("hairstyle_volume", 1.0)),
        opacity=float(opts.get("hairstyle_opacity", 0.90)),
        tint_hex=str(opts.get("hair_color", "#2C2220")),
        tint_strength=float(opts.get("hair_strength", 0.0)),
    )

    # 7. Eyes enhancements
    img = _apply_eye_enhancements(
        img,
        data,
        iris_color_hex=str(opts.get("eye_color", "#2E86DE")),
        intensity=float(opts.get("eye_intensity", 0.0)),
        iris_scale=float(opts.get("eye_iris_scale", 1.0)),
        limbal_ring=float(opts.get("eye_limbal_ring", 0.0)),
        sclera_whitening=float(opts.get("eye_sclera_whitening", 0.0)),
        catchlight_boost=float(opts.get("eye_catchlight_boost", 0.0)),
    )

    # 8. Lips, Eyebrows & Teeth
    img = _apply_lips_brows_teeth(
        img,
        lips_m,
        inner_m,
        brows_m,
        lip_color_hex=str(opts.get("lip_color", "#C2415C")),
        lip_opacity=float(opts.get("lip_opacity", 0.0)),
        lip_gloss=float(opts.get("lip_gloss", 0.0)),
        brow_color_hex=str(opts.get("brow_color", "#34261E")),
        brow_strength=float(opts.get("brow_strength", 0.0)),
        teeth_whitening=float(opts.get("teeth_whitening", 0.0)),
    )

    elapsed_ms = int((time.perf_counter() - t0) * 1000)
    return img, elapsed_ms


def encode_rgb_bytes(rgb: np.ndarray, fmt: str = "png", quality: int = 92) -> bytes:
    buf = io.BytesIO()
    pil = Image.fromarray(rgb)
    fmt_l = fmt.lower().strip()
    if fmt_l in ("jpg", "jpeg"):
        pil.save(buf, format="JPEG", quality=max(50, min(98, quality)), optimize=True)
    else:
        pil.save(buf, format="PNG")
    return buf.getvalue()
