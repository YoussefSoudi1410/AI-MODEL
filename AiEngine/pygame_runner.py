"""Headless deterministic Pygame script runner & FFmpeg/GIF exporter.

Runs untrusted/user Pygame scripts inside an isolated temporary subprocess with:
- SDL_VIDEODRIVER=dummy & SDL_AUDIODRIVER=dummy (no popup window)
- Virtual deterministic clock (monkey-patched time.perf_counter, time.time, pygame.time.get_ticks, Clock.tick)
- Zero-copy frame capture inside pygame.display.flip / update via tobytes('RGB')
- Direct pipe streaming to FFmpeg (libx264 + yuv420p for WPF MediaElement compatibility)
- Fallbacks to cv2.VideoWriter / imageio when FFmpeg is missing
- High-quality palettegen/paletteuse GIF export (with Pillow quantize fallback)
- Live progress, stdout/stderr log capture, timeout guardrails, and instant process cancellation
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Optional

from config import OUTPUTS_DIR

PROGRESS_PREFIX = "__GENART_PROGRESS__:"

SAMPLE_PYGAME_CODE = '''"""Sample Generative Blooming Bouquet (Pygame Runner Demo).
Works seamlessly with Deterministic Virtual Time and headless MP4/GIF export.
"""
import math
import time
import pygame

WIDTH, HEIGHT = 540, 720
FPS = 30

pygame.init()
screen = pygame.display.set_mode((WIDTH, HEIGHT))
pygame.display.set_caption("Generative Bloom")
clock = pygame.time.Clock()

bg_surface = pygame.Surface((WIDTH, HEIGHT))
bg_surface.fill((10, 14, 24))
for y in range(HEIGHT):
    t = y / HEIGHT
    c = (int(10 + 14 * t), int(14 + 22 * t), int(26 + 38 * t))
    pygame.draw.line(bg_surface, c, (0, y), (WIDTH, y))

start_time = time.perf_counter()
running = True

def draw_flower(surf, cx, cy, base_r, petals, hue_mix, progress, phase):
    if progress <= 0.01:
        return
    layers = 4
    for layer in range(layers):
        lp = max(0.0, min(1.0, (progress - layer * 0.14) / 0.58))
        if lp <= 0.0:
            continue
        r_len = base_r * (1.0 - layer * 0.18) * lp
        r_wid = r_len * 0.42
        for i in range(petals):
            ang = phase + (2 * math.pi * i / petals) + layer * 0.28
            px = cx + math.cos(ang) * (r_len * 0.55)
            py = cy + math.sin(ang) * (r_len * 0.55)
            pts = []
            for k in range(12):
                u = (k / 12) * 2 * math.pi
                lx = math.cos(u) * r_len * 0.52
                ly = math.sin(u) * r_wid * 0.52
                rx = px + lx * math.cos(ang) - ly * math.sin(ang)
                ry = py + lx * math.sin(ang) + ly * math.cos(ang)
                pts.append((rx, ry))
            r_col = int(45 + 145 * hue_mix + layer * 22)
            g_col = int(110 + 115 * (1.0 - hue_mix * 0.4) + layer * 14)
            b_col = int(225 + 28 * (1.0 - layer * 0.25))
            color = (min(255, r_col), min(255, g_col), min(255, b_col))
            pygame.draw.polygon(surf, color, pts)
            pygame.draw.polygon(surf, (215, 240, 255), pts, 1)
    core_r = max(2, int(base_r * 0.15 * min(1.0, progress * 1.4)))
    pygame.draw.circle(surf, (255, 215, 110), (int(cx), int(cy)), core_r)

stems = [
    (270, 260, 82, 7, 0.25, 0.0, 0.00),
    (165, 325, 68, 6, 0.65, 0.5, 0.35),
    (375, 320, 72, 8, 0.10, 1.1, 0.55),
    (210, 415, 58, 6, 0.85, 0.8, 0.85),
    (335, 420, 62, 7, 0.45, 0.3, 1.10),
]

while running:
    for event in pygame.event.get():
        if event.type == pygame.QUIT:
            running = False

    elapsed = time.perf_counter() - start_time
    screen.blit(bg_surface, (0, 0))

    # Draw stems gently swaying
    base_pt = (WIDTH // 2, HEIGHT + 20)
    for tx, ty, rad, petals, hmix, ph, delay in stems:
        sp = max(0.0, min(1.0, (elapsed - delay) / 2.2))
        sway = math.sin(elapsed * 1.4 + ph * 2.0) * 10.0 * sp
        ex, ey = tx + sway, ty + (1.0 - sp) * 120.0
        mid = ((base_pt[0] + ex) * 0.5 - sway * 0.6, (base_pt[1] + ey) * 0.5)
        pts = []
        for s in range(21):
            t = s / 20.0
            bx = (1 - t) ** 2 * base_pt[0] + 2 * (1 - t) * t * mid[0] + t ** 2 * ex
            by = (1 - t) ** 2 * base_pt[1] + 2 * (1 - t) * t * mid[1] + t ** 2 * ey
            pts.append((bx, by))
        pygame.draw.lines(screen, (36, 155, 130), False, pts, 4)

    # Draw blooms
    for tx, ty, rad, petals, hmix, ph, delay in stems:
        bp = max(0.0, min(1.0, (elapsed - delay - 0.6) / 3.2))
        sway = math.sin(elapsed * 1.4 + ph * 2.0) * 10.0
        draw_flower(screen, tx + sway, ty, rad, petals, hmix, bp, ph + elapsed * 0.35)

    # Floating luminous pollen particles
    for i in range(42):
        ang = i * 2.3999 + elapsed * (0.25 + (i % 5) * 0.05)
        px = (WIDTH * 0.5) + math.sin(ang) * (120 + (i * 19) % 140)
        py = (HEIGHT * 0.55) - ((elapsed * (22 + (i % 7) * 5) + i * 31) % 520) + 120
        r = 1 + (i % 3)
        pygame.draw.circle(screen, (56, 214, 255), (int(px), int(py)), r)

    pygame.display.flip()
    clock.tick(FPS)

pygame.quit()
'''


def resolve_ffmpeg_executable() -> Optional[str]:
    """Finds ffmpeg binary from imageio-ffmpeg bundle or system PATH."""
    try:
        import imageio_ffmpeg  # type: ignore

        exe = imageio_ffmpeg.get_ffmpeg_exe()
        if exe and Path(exe).exists():
            return exe
    except Exception:
        pass
    return shutil.which("ffmpeg")


def _build_shim_script(
    user_script_path: str,
    out_mp4_path: str,
    out_gif_path: str,
    fps: int,
    duration_sec: float,
    output_format: str,
    target_width: int,
    target_height: int,
    deterministic: bool,
    gif_scale_width: int,
    gif_fps: int,
    ffmpeg_exe: str,
) -> str:
    """Builds the self-contained headless deterministic runner shim executed in a subprocess."""
    cfg = {
        "user_script": user_script_path,
        "out_mp4": out_mp4_path,
        "out_gif": out_gif_path,
        "fps": fps,
        "duration_sec": duration_sec,
        "output_format": output_format,
        "target_width": target_width,
        "target_height": target_height,
        "deterministic": deterministic,
        "gif_scale_width": gif_scale_width,
        "gif_fps": gif_fps,
        "ffmpeg_exe": ffmpeg_exe,
    }
    cfg_json = json.dumps(cfg)

    return f'''# Auto-generated headless deterministic shim for Generative Art Studio
import atexit
import concurrent.futures
import json
import os
import queue
import runpy
import shutil
import subprocess
import sys
import threading
import time

os.environ["SDL_VIDEODRIVER"] = "dummy"
os.environ["SDL_AUDIODRIVER"] = "dummy"
os.environ["PYGAME_HIDE_SUPPORT_PROMPT"] = "1"

CFG = json.loads({cfg_json!r})
PROGRESS_PREFIX = {PROGRESS_PREFIX!r}
_EMIT_LOCK = threading.Lock()
_CREATION_FLAGS = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000) if os.name == "nt" else 0

def emit(payload):
    with _EMIT_LOCK:
        sys.stdout.write(PROGRESS_PREFIX + json.dumps(payload, ensure_ascii=False) + "\\n")
        sys.stdout.flush()

try:
    import pygame
except ImportError:
    sys.stderr.write(
        "ERROR: Python package 'pygame' is not installed.\\n"
        "Install it with: pip install pygame\\n"
    )
    sys.stderr.flush()
    sys.exit(2)

# Resolve ffmpeg if available
ffmpeg_exe = CFG["ffmpeg_exe"] or shutil.which("ffmpeg") or ""
if not ffmpeg_exe:
    try:
        import imageio_ffmpeg
        ffmpeg_exe = imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        ffmpeg_exe = ""

TARGET_FPS = max(1, int(CFG["fps"]))
DURATION_SEC = max(0.5, float(CFG["duration_sec"]))
TOTAL_FRAMES = max(1, int(round(TARGET_FPS * DURATION_SEC)))
DT = 1.0 / float(TARGET_FPS)
OUT_FORMAT = CFG["output_format"]
WANT_MP4 = OUT_FORMAT in ("mp4", "both")
WANT_GIF = OUT_FORMAT in ("gif", "both")
DETERMINISTIC = bool(CFG["deterministic"])
FORCE_W = int(CFG["target_width"])
FORCE_H = int(CFG["target_height"])

# Preserve real OS clocks before any virtual-time monkey-patching
_orig_perf_counter = time.perf_counter
_orig_time = time.time
_orig_monotonic = time.monotonic
_orig_get_ticks = pygame.time.get_ticks
_wall_start = _orig_perf_counter()
_virtual_base_epoch = _orig_time()
_clocks_patched = False

def _patch_clocks():
    global _clocks_patched
    if DETERMINISTIC and not _clocks_patched:
        time.perf_counter = lambda: _state["virtual_sec"]
        time.monotonic = lambda: _state["virtual_sec"]
        time.time = lambda: _virtual_base_epoch + _state["virtual_sec"]
        pygame.time.get_ticks = lambda: int(_state["virtual_sec"] * 1000.0)
        _clocks_patched = True

def _restore_clocks():
    global _clocks_patched
    if _clocks_patched:
        time.perf_counter = _orig_perf_counter
        time.monotonic = _orig_monotonic
        time.time = _orig_time
        pygame.time.get_ticks = _orig_get_ticks
        _clocks_patched = False

_work_dir = os.path.dirname(os.path.abspath(CFG["user_script"]))
_ffmpeg_err_path = os.path.join(_work_dir, "ffmpeg_stderr.log")

_state = {{
    "virtual_sec": 0.0,
    "frame_idx": 0,
    "quit_injected": False,
    "done": False,
    "finalized": False,
    "outputs_ready": False,
    "enc_failed": False,
    "done_emitted": False,
    "enc_kind": "",
    "out_w": 0,
    "out_h": 0,
    "cv_writer": None,
    "imageio_writer": None,
    "ffmpeg_proc": None,
    "ffmpeg_err_file": None,
}}

class _RenderFinished(SystemExit):
    pass

def _kill_ffmpeg_if_running():
    proc = _state.get("ffmpeg_proc")
    if proc is not None and proc.poll() is None:
        try:
            proc.kill()
        except Exception:
            pass
    err_file = _state.get("ffmpeg_err_file")
    if err_file is not None:
        try:
            err_file.close()
        except Exception:
            pass
        _state["ffmpeg_err_file"] = None

atexit.register(_kill_ffmpeg_if_running)

def _read_ffmpeg_stderr():
    err_file = _state.get("ffmpeg_err_file")
    if err_file is not None:
        try:
            err_file.flush()
            err_file.close()
        except Exception:
            pass
        _state["ffmpeg_err_file"] = None
    try:
        if os.path.exists(_ffmpeg_err_path):
            with open(_ffmpeg_err_path, "r", encoding="utf-8", errors="replace") as f:
                return f.read().strip()
    except Exception:
        pass
    return ""

# Ensure even dimensions for libx264 yuv420p
def _even(n):
    return n if n % 2 == 0 else n + 1

def _open_encoder(w, h):
    _state["out_w"] = w
    _state["out_h"] = h
    mp4_path = CFG["out_mp4"]

    if ffmpeg_exe:
        cmd = [
            ffmpeg_exe, "-y",
            "-loglevel", "error",
            "-f", "rawvideo",
            "-vcodec", "rawvideo",
            "-pix_fmt", "rgb24",
            "-s", f"{{w}}x{{h}}",
            "-r", str(TARGET_FPS),
            "-i", "-",
            "-an",
            "-vcodec", "libx264",
            "-pix_fmt", "yuv420p",
            "-preset", "veryfast",
            "-crf", "22",
            "-movflags", "+faststart",
            mp4_path,
        ]
        try:
            # Write ffmpeg stderr to a file instead of an unread PIPE so Windows cannot deadlock
            err_file = open(_ffmpeg_err_path, "w", encoding="utf-8", errors="replace")
            proc = subprocess.Popen(
                cmd,
                stdin=subprocess.PIPE,
                stdout=subprocess.DEVNULL,
                stderr=err_file,
                creationflags=_CREATION_FLAGS,
            )
            _state["ffmpeg_proc"] = proc
            _state["ffmpeg_err_file"] = err_file
            _state["enc_kind"] = "ffmpeg-libx264"
            return
        except Exception as exc:
            _kill_ffmpeg_if_running()
            sys.stderr.write(f"WARN: FFmpeg pipe failed ({{exc}}), trying OpenCV/imageio fallback...\\n")

    # Fallback 1: imageio
    try:
        import imageio
        writer = imageio.get_writer(mp4_path, fps=TARGET_FPS, macro_block_size=1)
        _state["imageio_writer"] = writer
        _state["enc_kind"] = "imageio"
        return
    except Exception:
        pass

    # Fallback 2: OpenCV VideoWriter
    try:
        import cv2
        import numpy as np
        fourcc = cv2.VideoWriter_fourcc(*"mp4v")
        writer = cv2.VideoWriter(mp4_path, fourcc, float(TARGET_FPS), (w, h))
        if writer.isOpened():
            _state["cv_writer"] = writer
            _state["enc_kind"] = "opencv-mp4v"
            return
    except Exception:
        pass

    raise RuntimeError(
        "No video encoder available. Install 'imageio-ffmpeg' (pip install imageio-ffmpeg) or add ffmpeg to PATH."
    )

def _write_frame_bytes(raw_rgb, w, h):
    if _state["enc_kind"] == "ffmpeg-libx264":
        proc = _state["ffmpeg_proc"]
        if proc is None or proc.stdin is None:
            raise RuntimeError("FFmpeg encoder process is not running.")
        try:
            proc.stdin.write(raw_rgb)
        except (BrokenPipeError, OSError) as exc:
            _close_encoder()
            err_txt = _read_ffmpeg_stderr()
            raise RuntimeError(
                f"FFmpeg closed unexpectedly while writing frame {{_state['frame_idx'] + 1}}: "
                f"{{err_txt or exc}}"
            ) from exc
    elif _state["enc_kind"] == "imageio":
        import numpy as np
        arr = np.frombuffer(raw_rgb, dtype=np.uint8).reshape((h, w, 3))
        _state["imageio_writer"].append_data(arr)
    elif _state["enc_kind"] == "opencv-mp4v":
        import cv2
        import numpy as np
        arr = np.frombuffer(raw_rgb, dtype=np.uint8).reshape((h, w, 3))
        _state["cv_writer"].write(cv2.cvtColor(arr, cv2.COLOR_RGB2BGR))

def _close_encoder():
    ok = True
    if _state["ffmpeg_proc"] is not None:
        proc = _state["ffmpeg_proc"]
        try:
            if proc.stdin:
                proc.stdin.flush()
                proc.stdin.close()
        except Exception:
            pass
        try:
            proc.wait(timeout=60)
        except Exception:
            ok = False
            try:
                proc.kill()
                proc.wait(timeout=5)
            except Exception:
                pass
            sys.stderr.write("ERROR: FFmpeg timed out while finalizing MP4.\\n")
        stderr_text = _read_ffmpeg_stderr()
        if proc.returncode not in (0, None):
            ok = False
            if stderr_text:
                sys.stderr.write("FFMPEG ERROR: " + stderr_text + "\\n")
            else:
                sys.stderr.write(f"FFMPEG ERROR: Encoder exited with code {{proc.returncode}}.\\n")
        sys.stderr.flush()
        _state["ffmpeg_proc"] = None

    if _state["imageio_writer"] is not None:
        try:
            _state["imageio_writer"].close()
        except Exception as exc:
            ok = False
            sys.stderr.write(f"ERROR: imageio finalize failed: {{exc}}\\n")
        _state["imageio_writer"] = None

    if _state["cv_writer"] is not None:
        try:
            _state["cv_writer"].release()
        except Exception as exc:
            ok = False
            sys.stderr.write(f"ERROR: OpenCV finalize failed: {{exc}}\\n")
        _state["cv_writer"] = None

    if not ok:
        _state["enc_failed"] = True
    return ok

def _export_gif_from_mp4():
    mp4_path = CFG["out_mp4"]
    gif_path = CFG["out_gif"]
    if not os.path.exists(mp4_path):
        return False
    gw = max(120, int(CFG["gif_scale_width"]))
    gfps = max(6, min(TARGET_FPS, int(CFG["gif_fps"])))

    if ffmpeg_exe:
        palette_path = gif_path + ".palette.png"
        vf_base = f"fps={{gfps}},scale={{gw}}:-1:flags=lanczos"
        try:
            subprocess.run(
                [ffmpeg_exe, "-y", "-loglevel", "error", "-i", mp4_path,
                 "-vf", f"{{vf_base}},palettegen=max_colors=192:stats_mode=diff", palette_path],
                check=True,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=120,
                creationflags=_CREATION_FLAGS,
            )
            subprocess.run(
                [ffmpeg_exe, "-y", "-loglevel", "error", "-i", mp4_path, "-i", palette_path,
                 "-lavfi", f"{{vf_base}}[x];[x][1:v]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle",
                 "-loop", "0", gif_path],
                check=True,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=180,
                creationflags=_CREATION_FLAGS,
            )
            try:
                os.remove(palette_path)
            except Exception:
                pass
            return os.path.exists(gif_path)
        except Exception as exc:
            detail = getattr(exc, "stderr", "") or str(exc)
            sys.stderr.write(f"WARN: FFmpeg GIF palette export failed ({{detail}}), trying Pillow fallback...\\n")

    # Pillow fallback if ffmpeg GIF failed
    try:
        import cv2
        from PIL import Image
        cap = cv2.VideoCapture(mp4_path)
        step = max(1, int(round(TARGET_FPS / float(gfps))))
        frames = []
        idx = 0
        while True:
            ok, bgr = cap.read()
            if not ok:
                break
            if idx % step == 0:
                rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
                im = Image.fromarray(rgb)
                if im.width > gw:
                    nh = max(2, int(round(im.height * (gw / im.width))))
                    im = im.resize((gw, nh), Image.Resampling.LANCZOS)
                frames.append(im.quantize(colors=128, method=Image.Quantize.MEDIANCUT))
            idx += 1
        cap.release()
        if frames:
            frames[0].save(
                gif_path,
                save_all=True,
                append_images=frames[1:],
                duration=int(round(1000.0 / gfps)),
                loop=0,
                optimize=True,
            )
            return os.path.exists(gif_path)
    except Exception as exc:
        sys.stderr.write(f"ERROR: GIF export failed: {{exc}}\\n")
    return False

def _finalize_outputs(emit_done_if_ok=True):
    if _state["finalized"]:
        return not _state["enc_failed"]
    _state["finalized"] = True
    _state["done"] = True
    _restore_clocks()

    has_frames = _state["frame_idx"] > 0
    if has_frames:
        emit({{"event": "stage", "status": "finalizing", "message": "Finalizing MP4 video..."}})

    ok = _close_encoder()
    if not ok:
        return False

    if not has_frames:
        return True

    if WANT_GIF:
        emit({{"event": "stage", "status": "encoding_gif", "message": "Encoding high-quality GIF palette..."}})
        gif_ok = _export_gif_from_mp4()
        if not gif_ok and not WANT_MP4:
            sys.stderr.write("ERROR: GIF export produced no output file.\\n")
            _state["enc_failed"] = True
            return False

    if not WANT_MP4 and WANT_GIF:
        try:
            if os.path.exists(CFG["out_mp4"]):
                os.remove(CFG["out_mp4"])
        except Exception:
            pass

    has_mp4 = os.path.exists(CFG["out_mp4"])
    has_gif = os.path.exists(CFG["out_gif"])
    _state["outputs_ready"] = bool(has_mp4 or has_gif)

    if emit_done_if_ok and _state["outputs_ready"] and not _state["done_emitted"]:
        _state["done_emitted"] = True
        emit({{
            "event": "done",
            "frame": _state["frame_idx"],
            "total_frames": TOTAL_FRAMES,
            "width": _state["out_w"],
            "height": _state["out_h"],
            "encoder": _state["enc_kind"],
            "elapsed_sec": round(max(0.01, _orig_perf_counter() - _wall_start), 2),
            "has_mp4": has_mp4,
            "has_gif": has_gif,
        }})
    return _state["outputs_ready"]

def _start_exit_watchdog(timeout_sec=4.0):
    def _watch():
        time.sleep(timeout_sec)
        try:
            with _EMIT_LOCK:
                sys.stdout.write(
                    PROGRESS_PREFIX + json.dumps({{
                        "event": "note",
                        "message": "Video finalized; stopped lingering script cleanup threads.",
                    }}, ensure_ascii=False) + "\\n"
                )
                sys.stdout.flush()
            sys.stderr.flush()
        except Exception:
            pass
        os._exit(0)
    t = threading.Thread(target=_watch, daemon=True)
    t.start()

def _surface_to_rgb_bytes(surf):
    w, h = surf.get_size()
    target_w = _even(FORCE_W if FORCE_W > 0 else w)
    target_h = _even(FORCE_H if FORCE_H > 0 else h)
    work = surf
    if (w, h) != (target_w, target_h):
        work = pygame.transform.smoothscale(surf, (target_w, target_h))
    if hasattr(pygame.image, "tobytes"):
        raw = pygame.image.tobytes(work, "RGB")
    else:
        raw = pygame.image.tostring(work, "RGB")
    return raw, target_w, target_h

def _capture_current_frame():
    if _state["done"]:
        raise _RenderFinished(0)
    surf = pygame.display.get_surface()
    if surf is None:
        return

    raw, w, h = _surface_to_rgb_bytes(surf)
    if _state["enc_kind"] == "":
        _open_encoder(w, h)
        emit({{
            "event": "started",
            "width": w,
            "height": h,
            "total_frames": TOTAL_FRAMES,
            "encoder": _state["enc_kind"],
        }})

    _write_frame_bytes(raw, w, h)
    _state["frame_idx"] += 1
    if DETERMINISTIC:
        _state["virtual_sec"] += DT

    fi = _state["frame_idx"]
    # Emit frequently (and every single frame for the last 15 frames) so progress never looks stalled
    if fi == 1 or fi % 2 == 0 or fi >= TOTAL_FRAMES - 15:
        wall_elapsed = max(0.001, _orig_perf_counter() - _wall_start)
        fps_actual = fi / wall_elapsed
        eta = max(0.0, (TOTAL_FRAMES - fi) / max(0.1, fps_actual))
        emit({{
            "event": "progress",
            "frame": fi,
            "total_frames": TOTAL_FRAMES,
            "elapsed_sec": round(wall_elapsed, 2),
            "eta_sec": round(eta, 2),
            "width": _state["out_w"],
            "height": _state["out_h"],
            "encoder": _state["enc_kind"],
        }})

    if fi >= TOTAL_FRAMES and not _state["quit_injected"]:
        _state["quit_injected"] = True
        # Finalize MP4/GIF immediately while all frames are safely written so a hanging
        # user cleanup (e.g., ThreadPoolExecutor.shutdown(wait=True)) cannot stall or corrupt output.
        ok = _finalize_outputs(emit_done_if_ok=True)
        if not ok:
            raise _RenderFinished(4)
        try:
            pygame.event.post(pygame.event.Event(pygame.QUIT))
        except Exception:
            pass
        _start_exit_watchdog(4.0)

# Safe Clock replacement that avoids sleeping and supports deterministic dt
class _VirtualClock:
    def __init__(self):
        self._last_ms = int(round(DT * 1000.0))

    def tick(self, framerate=0):
        return self._last_ms

    def tick_busy_loop(self, framerate=0):
        return self._last_ms

    def get_time(self):
        return self._last_ms

    def get_rawtime(self):
        return 0

    def get_fps(self):
        return float(TARGET_FPS)

pygame.time.Clock = _VirtualClock
_patch_clocks()

# Monkey-patch display set_mode / flip / update
_orig_set_mode = pygame.display.set_mode
def _patched_set_mode(size=(0, 0), flags=0, depth=0, display=0, vsync=0):
    if FORCE_W > 0 and FORCE_H > 0 and (size == (0, 0) or size is None):
        size = (FORCE_W, FORCE_H)
    return _orig_set_mode(size, flags, depth, display, 0)

pygame.display.set_mode = _patched_set_mode
pygame.display.flip = lambda: _capture_current_frame()
pygame.display.update = lambda *args, **kwargs: _capture_current_frame()

# Add script directory to sys.path so relative imports work
script_dir = os.path.dirname(os.path.abspath(CFG["user_script"]))
if script_dir and script_dir not in sys.path:
    sys.path.insert(0, script_dir)

exit_code = 0
try:
    runpy.run_path(CFG["user_script"], run_name="__main__")
except _RenderFinished as rf:
    exit_code = 0 if rf.code in (0, None) else int(rf.code)
except SystemExit as se:
    exit_code = 0 if se.code in (0, None) else (se.code if isinstance(se.code, int) else 1)
except Exception:
    import traceback
    if _state["outputs_ready"]:
        sys.stderr.write("WARN: Script raised an error during cleanup after output was finalized:\\n")
        traceback.print_exc(file=sys.stderr)
        exit_code = 0
    else:
        traceback.print_exc(file=sys.stderr)
        exit_code = 1
finally:
    _restore_clocks()
    if not _state["finalized"]:
        ok = _finalize_outputs(emit_done_if_ok=(exit_code == 0 and _state["frame_idx"] > 0))
        if not ok and exit_code == 0:
            exit_code = 4
    try:
        pygame.quit()
    except Exception:
        pass

if exit_code == 0 and _state["frame_idx"] == 0:
    sys.stderr.write("ERROR: Script finished without calling pygame.display.flip() or update(). No frames captured.\\n")
    exit_code = 3

sys.exit(exit_code)
'''


def _kill_process_tree(proc: subprocess.Popen) -> None:
    """Terminates a subprocess and all its children (prevents orphaned ffmpeg.exe on Windows)."""
    if proc.poll() is not None:
        return
    if os.name == "nt":
        try:
            subprocess.run(
                ["taskkill", "/T", "/F", "/PID", str(proc.pid)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000),
                timeout=5,
            )
            return
        except Exception:
            pass
    try:
        proc.terminate()
        try:
            proc.wait(timeout=1.5)
        except subprocess.TimeoutExpired:
            proc.kill()
    except Exception:
        pass


@dataclass
class PygameJob:
    job_id: str
    status: str = "queued"  # queued | running | finalizing | encoding_gif | completed | failed | cancelled
    message: str = "Queued..."
    frame: int = 0
    total_frames: int = 0
    width: int = 0
    height: int = 0
    fps: int = 30
    duration_sec: float = 10.0
    elapsed_sec: float = 0.0
    eta_sec: float = 0.0
    encoder: str = ""
    output_format: str = "mp4"
    mp4_path: Optional[Path] = None
    gif_path: Optional[Path] = None
    error: Optional[str] = None
    logs: List[Dict[str, str]] = field(default_factory=list)
    process: Optional[subprocess.Popen] = None
    temp_dir: Optional[Path] = None
    lock: threading.Lock = field(default_factory=threading.Lock)
    cancelled: bool = False
    started_wall: Optional[float] = None
    last_progress_wall: Optional[float] = None
    stall_logged: bool = False

    def add_log(self, stream: str, text: str) -> None:
        line = text.rstrip("\r\n")
        if not line:
            return
        with self.lock:
            self.logs.append({"stream": stream, "text": line})
            if len(self.logs) > 400:
                self.logs = self.logs[-400:]

    def to_status_dict(self) -> Dict[str, Any]:
        with self.lock:
            pct = (self.frame / float(self.total_frames) * 100.0) if self.total_frames > 0 else 0.0
            has_mp4 = self.mp4_path is not None and self.mp4_path.exists()
            has_gif = self.gif_path is not None and self.gif_path.exists()
            live_elapsed = self.elapsed_sec
            if self.status in ("running", "finalizing", "encoding_gif") and self.started_wall is not None:
                live_elapsed = round(max(live_elapsed, time.perf_counter() - self.started_wall), 1)
            return {
                "job_id": self.job_id,
                "status": self.status,
                "message": self.message,
                "frame": self.frame,
                "total_frames": self.total_frames,
                "progress_pct": round(min(100.0, pct), 1),
                "width": self.width,
                "height": self.height,
                "fps": self.fps,
                "duration_sec": self.duration_sec,
                "elapsed_sec": live_elapsed,
                "eta_sec": self.eta_sec,
                "encoder": self.encoder,
                "output_format": self.output_format,
                "has_mp4": has_mp4,
                "has_gif": has_gif,
                "mp4_url": f"/pygame/file/{self.job_id}/mp4" if has_mp4 else None,
                "gif_url": f"/pygame/file/{self.job_id}/gif" if has_gif else None,
                "error": self.error,
                "logs": list(self.logs),
            }


class PygameJobManager:
    def __init__(self) -> None:
        self._jobs: Dict[str, PygameJob] = {}
        self._lock = threading.Lock()

    def start_job(
        self,
        code: str,
        fps: int = 30,
        duration_sec: float = 10.0,
        resolution: str = "native",
        output_format: str = "mp4",
        deterministic: bool = True,
        gif_scale_width: int = 480,
        gif_fps: int = 15,
        timeout_sec: int = 240,
    ) -> PygameJob:
        if not code or not code.strip():
            raise ValueError("Pygame script code is empty.")

        fps = max(10, min(60, int(fps)))
        duration_sec = max(1.0, min(60.0, float(duration_sec)))
        output_format = output_format.lower().strip()
        if output_format not in ("mp4", "gif", "both"):
            output_format = "mp4"

        target_w, target_h = 0, 0
        if resolution and resolution.lower() != "native" and "x" in resolution.lower():
            parts = resolution.lower().split("x")
            if len(parts) == 2 and parts[0].isdigit() and parts[1].isdigit():
                target_w = max(128, min(1920, int(parts[0])))
                target_h = max(128, min(1920, int(parts[1])))

        job_id = uuid.uuid4().hex[:12]
        out_mp4 = OUTPUTS_DIR / f"pygame_{job_id}.mp4"
        out_gif = OUTPUTS_DIR / f"pygame_{job_id}.gif"
        temp_dir = Path(tempfile.mkdtemp(prefix=f"genart_pg_{job_id}_"))

        job = PygameJob(
            job_id=job_id,
            status="queued",
            message="Preparing headless Pygame runner...",
            total_frames=max(1, int(round(fps * duration_sec))),
            fps=fps,
            duration_sec=duration_sec,
            output_format=output_format,
            mp4_path=out_mp4,
            gif_path=out_gif,
            temp_dir=temp_dir,
        )

        with self._lock:
            self._jobs[job_id] = job
            if len(self._jobs) > 25:
                old_keys = list(self._jobs.keys())[:-25]
                for k in old_keys:
                    if self._jobs[k].status not in ("running", "queued", "finalizing", "encoding_gif"):
                        self._jobs.pop(k, None)

        thread = threading.Thread(
            target=self._run_job_thread,
            args=(job, code, target_w, target_h, deterministic, gif_scale_width, gif_fps, timeout_sec),
            daemon=True,
        )
        thread.start()
        return job

    def get_job(self, job_id: str) -> Optional[PygameJob]:
        with self._lock:
            return self._jobs.get(job_id)

    def cancel_job(self, job_id: str) -> bool:
        job = self.get_job(job_id)
        if job is None:
            return False
        with job.lock:
            job.cancelled = True
            proc = job.process
            if job.status in ("queued", "running", "finalizing", "encoding_gif"):
                job.status = "cancelled"
                job.message = "Cancelled by user."
        if proc is not None:
            _kill_process_tree(proc)
        job.add_log("stderr", "Job cancelled by user.")
        return True

    def cancel_all(self) -> None:
        with self._lock:
            ids = list(self._jobs.keys())
        for jid in ids:
            self.cancel_job(jid)

    def _run_job_thread(
        self,
        job: PygameJob,
        code: str,
        target_w: int,
        target_h: int,
        deterministic: bool,
        gif_scale_width: int,
        gif_fps: int,
        timeout_sec: int,
    ) -> None:
        temp_dir = job.temp_dir
        assert temp_dir is not None
        user_script = temp_dir / "user_script.py"
        shim_script = temp_dir / "runner_shim.py"
        ffmpeg_exe = resolve_ffmpeg_executable() or ""

        try:
            user_script.write_text(code, encoding="utf-8")
            shim_code = _build_shim_script(
                user_script_path=str(user_script),
                out_mp4_path=str(job.mp4_path),
                out_gif_path=str(job.gif_path),
                fps=job.fps,
                duration_sec=job.duration_sec,
                output_format=job.output_format,
                target_width=target_w,
                target_height=target_h,
                deterministic=deterministic,
                gif_scale_width=gif_scale_width,
                gif_fps=gif_fps,
                ffmpeg_exe=ffmpeg_exe,
            )
            shim_script.write_text(shim_code, encoding="utf-8")

            env = os.environ.copy()
            env["PYTHONUTF8"] = "1"
            env["SDL_VIDEODRIVER"] = "dummy"
            env["SDL_AUDIODRIVER"] = "dummy"
            env["PYGAME_HIDE_SUPPORT_PROMPT"] = "1"

            creation_flags = 0
            if os.name == "nt":
                creation_flags = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)

            t_start = time.perf_counter()

            with job.lock:
                if job.cancelled:
                    return
                job.status = "running"
                job.message = f"Rendering {job.total_frames} frames @ {job.fps} FPS..."
                job.started_wall = t_start
                job.last_progress_wall = t_start
                job.process = subprocess.Popen(
                    [sys.executable, "-u", str(shim_script)],
                    cwd=str(temp_dir),
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    env=env,
                    creationflags=creation_flags,
                )
                proc = job.process

            job.add_log("stdout", f"Started headless runner ({sys.executable})")
            if ffmpeg_exe:
                job.add_log("stdout", f"Encoder ready: {Path(ffmpeg_exe).name}")
            else:
                job.add_log("stderr", "WARN: FFmpeg not found; falling back to imageio/OpenCV encoder.")

            def read_stdout() -> None:
                assert proc.stdout is not None
                for raw in proc.stdout:
                    if raw.startswith(PROGRESS_PREFIX):
                        try:
                            data = json.loads(raw[len(PROGRESS_PREFIX):].strip())
                        except Exception:
                            continue
                        evt = data.get("event")
                        now = time.perf_counter()
                        with job.lock:
                            if evt == "started":
                                job.width = int(data.get("width", 0))
                                job.height = int(data.get("height", 0))
                                job.total_frames = int(data.get("total_frames", job.total_frames))
                                job.encoder = str(data.get("encoder", ""))
                                job.last_progress_wall = now
                                job.stall_logged = False
                                job.message = f"Capturing {job.width}×{job.height} via {job.encoder}..."
                            elif evt == "progress":
                                job.frame = int(data.get("frame", job.frame))
                                job.total_frames = int(data.get("total_frames", job.total_frames))
                                job.elapsed_sec = float(data.get("elapsed_sec", job.elapsed_sec))
                                job.eta_sec = float(data.get("eta_sec", job.eta_sec))
                                job.width = int(data.get("width", job.width))
                                job.height = int(data.get("height", job.height))
                                job.encoder = str(data.get("encoder", job.encoder))
                                job.last_progress_wall = now
                                job.stall_logged = False
                                job.message = f"Frame {job.frame} / {job.total_frames}"
                            elif evt == "stage":
                                job.status = str(data.get("status", "encoding_gif"))
                                job.message = str(data.get("message", "Finalizing..."))
                                job.last_progress_wall = now
                                job.stall_logged = False
                            elif evt == "done":
                                job.frame = int(data.get("frame", job.frame))
                                job.elapsed_sec = float(data.get("elapsed_sec", job.elapsed_sec))
                                job.eta_sec = 0.0
                                job.width = int(data.get("width", job.width))
                                job.height = int(data.get("height", job.height))
                                job.encoder = str(data.get("encoder", job.encoder))
                                job.last_progress_wall = now
                                job.stall_logged = False
                        if evt in ("stage", "note"):
                            job.add_log("stdout", str(data.get("message", "")))
                    else:
                        job.add_log("stdout", raw)

            def read_stderr() -> None:
                assert proc.stderr is not None
                for raw in proc.stderr:
                    job.add_log("stderr", raw)

            th_out = threading.Thread(target=read_stdout, daemon=True)
            th_err = threading.Thread(target=read_stderr, daemon=True)
            th_out.start()
            th_err.start()

            # Wait with timeout, stall hint, and cancellation check
            while proc.poll() is None:
                if job.cancelled:
                    break
                now = time.perf_counter()
                if now - t_start > timeout_sec:
                    job.add_log("stderr", f"ERROR: Render timed out after {timeout_sec}s.")
                    _kill_process_tree(proc)
                    with job.lock:
                        job.status = "failed"
                        job.error = f"Timed out after {timeout_sec} seconds."
                        job.message = job.error
                    return
                with job.lock:
                    should_warn_stall = (
                        job.status == "running"
                        and job.last_progress_wall is not None
                        and not job.stall_logged
                        and job.frame > 0
                        and (now - job.last_progress_wall) > 20.0
                    )
                    stalled_frame = job.frame + 1
                    if should_warn_stall:
                        job.stall_logged = True
                if should_warn_stall:
                    job.add_log(
                        "stderr",
                        f"WAIT: No frame update for >20s while rendering frame {stalled_frame}/{job.total_frames}.",
                    )
                time.sleep(0.15)

            th_out.join(timeout=3.0)
            th_err.join(timeout=3.0)

            with job.lock:
                if job.cancelled:
                    return
                rc = proc.returncode
                has_mp4 = job.mp4_path is not None and job.mp4_path.exists()
                has_gif = job.gif_path is not None and job.gif_path.exists()

                if rc == 0 and (has_mp4 or has_gif):
                    job.status = "completed"
                    job.eta_sec = 0.0
                    job.elapsed_sec = round(time.perf_counter() - t_start, 2)
                    job.message = f"Done in {job.elapsed_sec:.1f}s ({job.frame} frames)"
                    job.add_log("stdout", f"Completed successfully: {job.frame} frames in {job.elapsed_sec:.2f}s.")
                else:
                    job.status = "failed"
                    tail_err = ""
                    for entry in reversed(job.logs):
                        if entry["stream"] == "stderr":
                            tail_err = entry["text"]
                            break
                    job.error = tail_err or f"Pygame runner exited with code {rc}."
                    job.message = f"Failed: {job.error}"

        except Exception as exc:
            with job.lock:
                if not job.cancelled:
                    job.status = "failed"
                    job.error = str(exc)
                    job.message = f"Failed: {exc}"
            job.add_log("stderr", f"ERROR: {exc}")
        finally:
            try:
                shutil.rmtree(temp_dir, ignore_errors=True)
            except Exception:
                pass
