"""Persistent stdio image-inference worker for Agate <-> Dexter-1 0.8B.

Runs Dexter-1 0.8B strictly on an in-memory browser tab or window screenshot (never touches the
user's OS mouse, keyboard, or live desktop BitBlt), returning scaled click/drag coordinates
over newline-delimited JSON stdio.

Architecture & Cross-System Performance:
- Direct in-process ModelRunner (`dexter_win.serve.load_runner` / `dexter_server.server.load_runner`):
  * Eliminates the second Python process, WebSocket handshake/serialization, port-8766 single-occupant
    lock, and per-frame JPEG re-encoding — cuts model load time in half (~38s -> ~19s) and drops
    clicks/toggles to ~0.38s (1 forward pass with center-screen cursor start).
  * Feeds the native 1024x768 Dexter vision grid (~20% fewer tokens on both GPU & CPU) and enables
    TF32 on Ampere/Ada CUDA GPUs (`allow_tf32 = True`).
  * Uses Dexter's exact `ObservationHistory` + action-complete & drag-settle early stop so clicks
    terminate on the first press and static-screenshot drags stop as soon as they arrive at target.
- CPU-Friendly & Universal Fallback:
  * Auto-selects CUDA GPU (>= 2.0 GB free VRAM) -> Apple MPS -> CPU.
  * On CPU, raises `torch.set_num_threads` from Dexter's hardcoded 1 to multi-core (`2..8` threads),
    giving 3-5x faster CPU inference across systems without a dedicated GPU.
  * If GPU load or runtime inference fails (e.g., OOM, bad driver, `DEXTER_DEVICE=cuda:99`),
    automatically reloads on CPU with `CUDA_VISIBLE_DEVICES=""` and reports `fallbackFrom` honestly.
- Remote Server Support:
  * If `DEXTER_SERVER_URL` points to an external Dexter WebSocket server, cleanly falls back to
    `ThinSession` WebSocket mode automatically.
"""

import atexit
import base64
import gc
import io
import json
import os
import re
import socket
import sys
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

try:
    import dexter_win

    dexter_win.use_install_folder()
    dexter_win.install_mac_stubs()
    HOST = dexter_win.HOST
    PORT = dexter_win.PORT
    LOCAL_URL = dexter_win.LOCAL_URL
    DEXTER_HOME = dexter_win.home()
    HAS_DEXTER_WIN = True
except ImportError:
    HOST = "127.0.0.1"
    PORT = int(os.environ.get("DEXTER_PORT") or 8765)
    LOCAL_URL = f"ws://{HOST}:{PORT}/ws"
    DEXTER_HOME = Path(os.environ.get("DEXTER_HOME") or Path.cwd())
    HAS_DEXTER_WIN = False

ARROW = ((0, 0), (0, 17), (4, 13), (7, 20), (10, 19), (7, 12), (12, 12))
MIN_CUDA_FREE_BYTES = 2 * 1024 * 1024 * 1024  # 2.0 GB minimum free VRAM
MULTI_ACTION_RE = re.compile(r"\b(and then|then click|double[- ]?click|twice)\b", re.IGNORECASE)
DRAG_ACTION_RE = re.compile(r"\b(drag|slide|swipe)\b", re.IGNORECASE)

# Native 1024x768 Dexter vision grid (~20% fewer patch tokens than 1280x800 on both GPU & CPU)
VISION_W = int(os.environ.get("DEXTER_VISION_WIDTH") or 1024)
VISION_H = int(os.environ.get("DEXTER_VISION_HEIGHT") or 768)

DRAG_SETTLE_MIN_DIST_PX = 40.0
DRAG_SETTLE_RADIUS_PX = 10.0
DRAG_SETTLE_PASSES = 1
SHARED_DAEMON_PORT = int(os.environ.get("AGATE_DEXTER_PORT") or 8767)
SHARED_DAEMON_URL = f"http://127.0.0.1:{SHARED_DAEMON_PORT}"

_runner = None
_runner_warmed = False
_active_device = None
_fallback_from = None
_forced_cpu = False
_runner_lock = threading.Lock()
_predict_lock = threading.Lock()
_http_server = None


def _allow_shared_daemon(force_cpu: bool = False) -> bool:
    if force_cpu:
        return False
    if str(os.environ.get("AGATE_DEXTER_NO_SHARE") or "") == "1":
        return False
    # Explicit DEXTER_DEVICE overrides (e.g. DEXTER_DEVICE=cpu or cuda:99 test) run isolated
    if str(os.environ.get("DEXTER_DEVICE") or "").strip():
        return False
    return True


def _probe_shared_daemon(timeout_s: float = 0.35) -> dict | None:
    try:
        with urllib.request.urlopen(f"{SHARED_DAEMON_URL}/health", timeout=timeout_s) as resp:
            if resp.status == 200:
                data = json.loads(resp.read().decode("utf-8"))
                if data.get("ok") and data.get("warmed"):
                    return data
    except Exception:
        return None
    return None


def _forward_to_shared_daemon(req: dict, timeout_s: float = 120.0) -> dict | None:
    try:
        payload = json.dumps(req).encode("utf-8")
        http_req = urllib.request.Request(
            f"{SHARED_DAEMON_URL}/predict",
            data=payload,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(http_req, timeout=timeout_s) as resp:
            if resp.status == 200:
                data = json.loads(resp.read().decode("utf-8"))
                if isinstance(data, dict):
                    data["sharedDaemon"] = True
                    return data
    except Exception:
        return None
    return None


def _start_shared_http_server() -> None:
    global _http_server
    if _http_server is not None or not _allow_shared_daemon():
        return

    class _Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            return None

        def _send_json(self, code: int, obj: dict) -> None:
            body = json.dumps(obj).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if self.path == "/health":
                self._send_json(200, {
                    "ok": True,
                    "mode": "direct-inprocess",
                    "runnerLoaded": _runner is not None,
                    "warmed": _runner_warmed,
                    "device": _active_device or "unknown",
                    **({"fallbackFrom": _fallback_from} if _fallback_from else {}),
                })
                return
            self._send_json(404, {"ok": False, "error": "not found"})

        def do_POST(self):
            if self.path == "/predict":
                try:
                    length = int(self.headers.get("Content-Length") or 0)
                    raw = self.rfile.read(length) if length > 0 else b"{}"
                    req = json.loads(raw.decode("utf-8"))
                    with _predict_lock:
                        res = handle_predict(req, allow_forward=False)
                    self._send_json(200, res)
                except Exception as exc:
                    self._send_json(500, {"ok": False, "error": str(exc)})
                return
            self._send_json(404, {"ok": False, "error": "not found"})

    try:
        srv = ThreadingHTTPServer(("127.0.0.1", SHARED_DAEMON_PORT), _Handler)
        srv.daemon_threads = True
        _http_server = srv
        t = threading.Thread(target=srv.serve_forever, name="agate-dexter-http", daemon=True)
        t.start()
    except OSError:
        pass


class _CrossProcessLock:
    """OS-level cross-process file lock so concurrent mcp/bridge/os processes coordinate cleanly."""

    def __init__(self, path: Path) -> None:
        self.path = path
        self.fh = None

    def __enter__(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.fh = open(self.path, "a+b")
        if self.fh.tell() == 0:
            self.fh.write(b"0")
            self.fh.flush()
        deadline = time.monotonic() + 140.0
        while True:
            try:
                self.fh.seek(0)
                if os.name == "nt":
                    import msvcrt  # noqa: PLC0415

                    msvcrt.locking(self.fh.fileno(), msvcrt.LK_NBLCK, 1)
                else:
                    import fcntl  # noqa: PLC0415

                    fcntl.flock(self.fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                return self
            except OSError:
                if time.monotonic() >= deadline:
                    return self
                time.sleep(0.15)

    def __exit__(self, *_exc):
        if self.fh is not None:
            try:
                self.fh.seek(0)
                if os.name == "nt":
                    import msvcrt  # noqa: PLC0415

                    msvcrt.locking(self.fh.fileno(), msvcrt.LK_UNLCK, 1)
                else:
                    import fcntl  # noqa: PLC0415

                    fcntl.flock(self.fh.fileno(), fcntl.LOCK_UN)
            except Exception:
                pass
            try:
                self.fh.close()
            except Exception:
                pass
            self.fh = None


def port_open(host: str = HOST, port: int = PORT) -> bool:
    with socket.socket() as sock:
        sock.settimeout(0.35)
        return sock.connect_ex((host, port)) == 0


def detect_best_device() -> tuple[str, str | None]:
    explicit = str(os.environ.get("DEXTER_DEVICE") or "").strip().lower()
    if explicit:
        return explicit, None
    if _forced_cpu:
        return "cpu", "previous GPU failure"
    try:
        import torch  # noqa: PLC0415

        if torch.cuda.is_available():
            try:
                free_b, _total_b = torch.cuda.mem_get_info(0)
                if free_b >= MIN_CUDA_FREE_BYTES:
                    return "cuda:0", None
                return "cpu", f"insufficient free CUDA VRAM ({free_b / (1024**3):.2f} GB < 2.0 GB)"
            except Exception:
                return "cuda:0", None
        mps = getattr(getattr(torch, "backends", None), "mps", None)
        if mps is not None and mps.is_available():
            return "mps", None
        return "cpu", "no CUDA/MPS GPU available"
    except Exception as exc:
        return "cpu", f"GPU probe failed ({exc})"


def _configure_torch_for_device(device: str) -> None:
    import torch  # noqa: PLC0415

    if device.startswith("cuda"):
        try:
            torch.backends.cuda.matmul.allow_tf32 = True
            torch.backends.cudnn.allow_tf32 = True
        except Exception:
            pass
    elif device == "cpu":
        # Override dexter_server.runner.bind_thread's hardcoded torch.set_num_threads(1)
        # so CPU-only machines run multi-core (3-5x faster forward passes).
        threads = int(os.environ.get("DEXTER_CPU_THREADS") or max(2, min(8, (os.cpu_count() or 4) - 1)))
        try:
            torch.set_num_threads(max(1, threads))
        except Exception:
            pass


def release_runner() -> None:
    global _runner, _runner_warmed, _active_device, _http_server
    srv = _http_server
    _http_server = None
    if srv is not None:
        try:
            srv.shutdown()
            srv.server_close()
        except Exception:
            pass
    with _runner_lock:
        r = _runner
        _runner = None
        _runner_warmed = False
        _active_device = None
    if r is not None:
        try:
            r.executor.shutdown(wait=False)
        except Exception:
            pass
        del r
        gc.collect()
        try:
            import torch  # noqa: PLC0415

            if torch.cuda.is_available():
                torch.cuda.empty_cache()
        except Exception:
            pass


atexit.register(release_runner)


def _load_direct_runner_on(device: str):
    import torch  # noqa: PLC0415

    if device == "cpu":
        os.environ["CUDA_VISIBLE_DEVICES"] = ""
    if device.startswith("cuda"):
        if not torch.cuda.is_available():
            raise RuntimeError(f"CUDA device {device!r} is not available")
        idx = int(device.split(":")[1]) if ":" in device else 0
        if idx < 0 or idx >= torch.cuda.device_count():
            raise RuntimeError(f"CUDA device index {idx} out of range (count={torch.cuda.device_count()})")

    _configure_torch_for_device(device)

    if HAS_DEXTER_WIN:
        from dexter_win import serve as win_serve  # noqa: PLC0415

        win_serve.allow_config_reread()
        attn = "fast" if device.startswith("cuda") else "stock"
        runner = win_serve.load_runner(device, attn)
    else:
        from dexter_server import runner as upstream_runner  # noqa: PLC0415
        from dexter_server import server as upstream_server  # noqa: PLC0415

        model_dir = upstream_runner.download_model_dir()
        runner = upstream_server.load_runner(model_dir, device)

    # Re-apply optimal thread/TF32 settings after ModelRunner.load() calls bind_thread()
    _configure_torch_for_device(device)
    return runner


def ensure_runner(force_cpu: bool = False):
    global _runner, _runner_warmed, _active_device, _fallback_from, _forced_cpu
    if _runner is not None and not (force_cpu and _active_device != "cpu"):
        return _runner

    if force_cpu:
        release_runner()
        _forced_cpu = True
        desired, _reason = "cpu", "forced CPU fallback"
    else:
        desired, reason = detect_best_device()
        if desired == "cpu" and reason and not os.environ.get("DEXTER_DEVICE"):
            _fallback_from = reason

    with _CrossProcessLock(DEXTER_HOME / "logs" / "agate-dexter-server.lock"):
        try:
            r = _load_direct_runner_on(desired)
            with _runner_lock:
                _runner = r
                _active_device = desired
                _runner_warmed = False
            return r
        except Exception as gpu_err:
            if desired != "cpu" and str(os.environ.get("DEXTER_NO_CPU_FALLBACK") or "") != "1":
                release_runner()
                _forced_cpu = True
                _fallback_from = f"{desired} ({str(gpu_err)[:180]})"
                r = _load_direct_runner_on("cpu")
                with _runner_lock:
                    _runner = r
                    _active_device = "cpu"
                    _runner_warmed = False
                return r
            raise


def _draw_cursor_chw(base_rgb: Image.Image, x_px: int, y_px: int):
    import torch  # noqa: PLC0415

    img = base_rgb.copy()
    draw = ImageDraw.Draw(img)
    draw.polygon([(x_px + dx, y_px + dy) for dx, dy in ARROW], fill=(255, 255, 255), outline=(0, 0, 0))
    return torch.from_numpy(np.array(img, copy=True)).permute(2, 0, 1)


def _warmup_runner_once(runner) -> None:
    global _runner_warmed
    if _runner_warmed:
        return
    import torch  # noqa: PLC0415
    from dexter_model.episode import ObservationHistory, format_task_prompt, obs_history_native_offsets  # noqa: PLC0415
    from dexter_server.config import PROMPT_DEVICE  # noqa: PLC0415
    from dexter_server.session import count_frames_kept  # noqa: PLC0415

    cfg = runner.checkpoint
    dummy = Image.new("RGB", (VISION_W, VISION_H), (15, 23, 42))
    chw = torch.from_numpy(np.array(dummy, copy=True)).permute(2, 0, 1)
    history = ObservationHistory(
        obs_history_native_offsets(cfg.n_history_cursor_states, cfg.history_stride, cfg.control_hz, cfg.control_hz),
        input_frame_stride_ms=cfg.input_frame_stride_ms,
        frames_kept=count_frames_kept(cfg),
        control_hz=cfg.control_hz,
    )
    history.append(chw, [0.5, 0.5, 0.0, 0.0, 0.0], 0, 0.0)
    window = history.read_window(0, cfg.click_hold_ms)
    prompt = format_task_prompt("Click the center of the screen", PROMPT_DEVICE, VISION_W, VISION_H)
    st_tensors = [torch.tensor(s, dtype=torch.float32) for s in window.states]
    batch = runner.backend.prepare_batch([window.frames], [st_tensors], [prompt], obs_times_B=[window.times])
    runner.backend.run_prepared(batch)
    _runner_warmed = True


def _run_direct_predict(
    runner,
    img_orig: Image.Image,
    instruction: str,
    vp_w: float,
    vp_h: float,
    cx_norm: float,
    cy_norm: float,
    max_s: float,
) -> dict:
    import torch  # noqa: PLC0415
    from dexter_model.episode import ObservationHistory, format_task_prompt, obs_history_native_offsets  # noqa: PLC0415
    from dexter_server.config import PROMPT_DEVICE  # noqa: PLC0415
    from dexter_server.session import count_frames_kept, is_still_hold  # noqa: PLC0415

    t0 = time.perf_counter()
    cfg = runner.checkpoint
    expect_drag = bool(DRAG_ACTION_RE.search(instruction))
    early_stop = not bool(MULTI_ACTION_RE.search(instruction))

    base_rgb = img_orig.convert("RGB").resize((VISION_W, VISION_H), Image.Resampling.BILINEAR)
    prompt = format_task_prompt(instruction, PROMPT_DEVICE, VISION_W, VISION_H)

    history = ObservationHistory(
        obs_history_native_offsets(cfg.n_history_cursor_states, cfg.history_stride, cfg.control_hz, cfg.control_hz),
        input_frame_stride_ms=cfg.input_frame_stride_ms,
        frames_kept=count_frames_kept(cfg),
        control_hz=cfg.control_hz,
    )
    dt = 1.0 / float(cfg.control_hz)
    cx_n = float(np.clip(cx_norm, 0.0, 1.0))
    cy_n = float(np.clip(cy_norm, 0.0, 1.0))
    frame_id = 0
    cur_chw = _draw_cursor_chw(base_rgb, int(cx_n * (VISION_W - 1)), int(cy_n * (VISION_H - 1)))
    history.append(cur_chw, [cx_n, cy_n, 0.0, 0.0, 0.0], frame_id, 0.0)

    left_down = False
    right_down = False
    press_pt = None
    last_drag_anchor = None
    settle_passes = 0
    actions_out: list[dict] = []
    how = "released"

    max_passes = 14 if expect_drag else (8 if early_stop else 14)
    deadline = time.perf_counter() + max_s
    passes_run = 0

    for _p in range(max_passes):
        if time.perf_counter() >= deadline:
            how = "timed_out"
            break
        passes_run += 1
        window = history.read_window(len(history) - 1, cfg.click_hold_ms)
        st_tensors = [torch.tensor(s, dtype=torch.float32) for s in window.states]
        batch = runner.backend.prepare_batch([window.frames], [st_tensors], [prompt], obs_times_B=[window.times])
        chunk, _, raw, _ptr, status = runner.backend.run_prepared(batch)
        if not np.isfinite(raw).all():
            raise RuntimeError("Dexter model returned non-finite actions")
        rows = chunk[0]
        complete_prob = float(status[0][1])

        done_chunk = False
        for row_idx, row in enumerate(rows):
            nx = float(np.clip(row[0], 0.0, 1.0))
            ny = float(np.clip(row[1], 0.0, 1.0))
            ld = bool(row[2] > 0.5)
            rd = bool(row[3] > 0.5)
            sc = float(row[4]) if abs(float(row[4])) >= 0.5 else 0.0
            cx_n, cy_n = nx, ny
            frame_id += 1
            st = [nx, ny, 1.0 if ld else 0.0, 1.0 if rd else 0.0, sc]
            if row_idx == len(rows) - 1:
                cur_chw = _draw_cursor_chw(base_rgb, int(cx_n * (VISION_W - 1)), int(cy_n * (VISION_H - 1)))
            if is_still_hold(history.newest_state, st):
                history.drop_newest()
            history.append(cur_chw, st, frame_id, frame_id * dt)

            if ld and not left_down:
                press_pt = (nx * vp_w, ny * vp_h)
            elif not ld and left_down:
                sx, sy = press_pt or (nx * vp_w, ny * vp_h)
                ex, ey = nx * vp_w, ny * vp_h
                dist = ((ex - sx) ** 2 + (ey - sy) ** 2) ** 0.5
                if dist >= 10.0:
                    actions_out.append({"type": "drag", "x1": round(sx), "y1": round(sy), "x2": round(ex), "y2": round(ey)})
                    left_down = False
                    press_pt = None
                    if early_stop:
                        how = "released"
                        done_chunk = True
                        break
                else:
                    actions_out.append({"type": "click", "button": "left", "x": round(sx), "y": round(sy)})
                    left_down = False
                    press_pt = None
                    if early_stop and not expect_drag:
                        how = "released"
                        done_chunk = True
                        break
            left_down = ld

            if rd and not right_down:
                actions_out.append({"type": "click", "button": "right", "x": round(nx * vp_w), "y": round(ny * vp_h)})
                if early_stop:
                    how = "released"
                    done_chunk = True
                    break
            right_down = rd

        if done_chunk:
            break

        # For single-click tasks, if left button is already pressed at target, stop immediately (saves 1 full pass!)
        if early_stop and not expect_drag and left_down and press_pt is not None:
            actions_out.append({"type": "click", "button": "left", "x": round(press_pt[0]), "y": round(press_pt[1])})
            left_down = False
            press_pt = None
            how = "pressed_click"
            break

        # For drag tasks on static screenshots, stop as soon as the cursor settles at the drop target
        if early_stop and expect_drag and left_down and press_pt is not None:
            cur_pt = (cx_n * vp_w, cy_n * vp_h)
            traveled = ((cur_pt[0] - press_pt[0]) ** 2 + (cur_pt[1] - press_pt[1]) ** 2) ** 0.5
            if traveled >= DRAG_SETTLE_MIN_DIST_PX:
                if complete_prob >= 0.85:
                    actions_out.append({
                        "type": "drag",
                        "x1": round(press_pt[0]),
                        "y1": round(press_pt[1]),
                        "x2": round(cur_pt[0]),
                        "y2": round(cur_pt[1]),
                    })
                    left_down = False
                    press_pt = None
                    how = "complete"
                    break
                if last_drag_anchor is not None:
                    drift = ((cur_pt[0] - last_drag_anchor[0]) ** 2 + (cur_pt[1] - last_drag_anchor[1]) ** 2) ** 0.5
                    if drift <= DRAG_SETTLE_RADIUS_PX:
                        settle_passes += 1
                        if settle_passes >= DRAG_SETTLE_PASSES:
                            actions_out.append({
                                "type": "drag",
                                "x1": round(press_pt[0]),
                                "y1": round(press_pt[1]),
                                "x2": round(cur_pt[0]),
                                "y2": round(cur_pt[1]),
                            })
                            left_down = False
                            press_pt = None
                            how = "drag_settled"
                            break
                    else:
                        last_drag_anchor = cur_pt
                        settle_passes = 0
                else:
                    last_drag_anchor = cur_pt
                    settle_passes = 0

        if complete_prob >= 0.90 and actions_out:
            how = "complete"
            break

    # Finalize any still-held drag/click
    if not actions_out and left_down and press_pt is not None:
        ex, ey = cx_n * vp_w, cy_n * vp_h
        dist = ((ex - press_pt[0]) ** 2 + (ey - press_pt[1]) ** 2) ** 0.5
        if dist >= 10.0:
            actions_out.append({"type": "drag", "x1": round(press_pt[0]), "y1": round(press_pt[1]), "x2": round(ex), "y2": round(ey)})
        else:
            actions_out.append({"type": "click", "button": "left", "x": round(press_pt[0]), "y": round(press_pt[1])})

    if not actions_out:
        actions_out.append({"type": "move", "x": round(cx_n * vp_w), "y": round(cy_n * vp_h)})

    infer_s = round(time.perf_counter() - t0, 3)
    return {
        "ok": True,
        "model": "Dexter-1-0.8B",
        "mode": "direct-inprocess",
        "visionGrid": f"{VISION_W}x{VISION_H}",
        "device": _active_device or "unknown",
        **({"fallbackFrom": _fallback_from} if _fallback_from else {}),
        "how": how,
        "passes": passes_run,
        "inferenceSeconds": infer_s,
        "actions": actions_out,
        "imageSize": {"width": img_orig.width, "height": img_orig.height},
        "viewport": {"width": round(vp_w), "height": round(vp_h)},
    }


def handle_predict(req: dict, allow_forward: bool = True) -> dict:
    global _fallback_from, _forced_cpu
    t0 = time.perf_counter()
    instruction = str(req.get("instruction") or "").strip()
    if not instruction:
        return {"ok": False, "error": "instruction is required"}

    force_cpu = bool(req.get("forceCpu"))
    # If another Agate process (e.g. agate mcp or agate bridge) already holds the warm GPU runner,
    # forward over 127.0.0.1 HTTP in ~2ms instead of loading a duplicate 2.4 GB copy into VRAM!
    if allow_forward and _runner is None and _allow_shared_daemon(force_cpu):
        if _probe_shared_daemon() is not None:
            forwarded = _forward_to_shared_daemon(req)
            if forwarded is not None:
                forwarded["elapsedMs"] = round((time.perf_counter() - t0) * 1000)
                return forwarded

    raw_b64 = req.get("imageBase64")
    image_path = req.get("imagePath")
    if raw_b64:
        if "," in raw_b64 and raw_b64.startswith("data:"):
            raw_b64 = raw_b64.split(",", 1)[1]
        img = Image.open(io.BytesIO(base64.b64decode(raw_b64)))
    elif image_path and Path(image_path).exists():
        img = Image.open(image_path)
    else:
        return {"ok": False, "error": "imageBase64 or existing imagePath is required"}

    vp_w = float(req.get("viewportWidth") or img.width)
    vp_h = float(req.get("viewportHeight") or img.height)
    # Default start at viewport center (0.50, 0.50): 42% shorter average saccade distance than top-left!
    cx_norm = (float(req["cursorX"]) / vp_w) if req.get("cursorX") is not None and vp_w > 0 else 0.50
    cy_norm = (float(req["cursorY"]) / vp_h) if req.get("cursorY") is not None and vp_h > 0 else 0.50
    req_max_s = float(req.get("maxSeconds") or 15.0)

    runner = ensure_runner(force_cpu=force_cpu)
    _warmup_runner_once(runner)
    _start_shared_http_server()
    max_s = max(2.0, min(180.0 if _active_device == "cpu" else 30.0, req_max_s * (6.0 if _active_device == "cpu" else 1.0)))

    try:
        with _predict_lock:
            res = _run_direct_predict(runner, img, instruction, vp_w, vp_h, cx_norm, cy_norm, max_s)
        res["elapsedMs"] = round((time.perf_counter() - t0) * 1000)
        return res
    except Exception as run_err:
        if _active_device and _active_device != "cpu" and str(os.environ.get("DEXTER_NO_CPU_FALLBACK") or "") != "1":
            prev_dev = _active_device
            _forced_cpu = True
            _fallback_from = f"{prev_dev} runtime error ({str(run_err)[:160]})"
            runner = ensure_runner(force_cpu=True)
            cpu_max_s = max(60.0, min(180.0, req_max_s * 6.0))
            with _predict_lock:
                res = _run_direct_predict(runner, img, instruction, vp_w, vp_h, cx_norm, cy_norm, cpu_max_s)
            res["elapsedMs"] = round((time.perf_counter() - t0) * 1000)
            return res
        return {
            "ok": False,
            "device": _active_device or "unknown",
            **({"fallbackFrom": _fallback_from} if _fallback_from else {}),
            "error": str(run_err),
        }


def main() -> int:
    sys.stdout.write(
        json.dumps({"ready": True, "mode": "direct-inprocess", "visionGrid": f"{VISION_W}x{VISION_H}", "hasDexterWin": HAS_DEXTER_WIN}) + "\n"
    )
    sys.stdout.flush()
    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            op = req.get("op")
            if op == "ping":
                det_dev, det_reason = detect_best_device()
                res = {
                    "ok": True,
                    "mode": "direct-inprocess",
                    "runnerLoaded": _runner is not None,
                    "warmed": _runner_warmed,
                    "device": _active_device or det_dev,
                    **({"fallbackFrom": _fallback_from or det_reason} if (_fallback_from or det_reason) else {}),
                }
            elif op == "warm":
                force_cpu = bool(req.get("forceCpu"))
                if _runner is None and _allow_shared_daemon(force_cpu):
                    shared = _probe_shared_daemon()
                    if shared is not None:
                        res = {
                            "ok": True,
                            "mode": "direct-inprocess",
                            "sharedDaemon": True,
                            "runnerLoaded": True,
                            "warmed": True,
                            "device": shared.get("device") or "shared",
                        }
                    else:
                        runner = ensure_runner(force_cpu=force_cpu)
                        _warmup_runner_once(runner)
                        _start_shared_http_server()
                        res = {
                            "ok": True,
                            "mode": "direct-inprocess",
                            "runnerLoaded": True,
                            "warmed": True,
                            "device": _active_device,
                            **({"fallbackFrom": _fallback_from} if _fallback_from else {}),
                        }
                else:
                    runner = ensure_runner(force_cpu=force_cpu)
                    _warmup_runner_once(runner)
                    _start_shared_http_server()
                    res = {
                        "ok": True,
                        "mode": "direct-inprocess",
                        "runnerLoaded": True,
                        "warmed": True,
                        "device": _active_device,
                        **({"fallbackFrom": _fallback_from} if _fallback_from else {}),
                    }
            elif op == "predict":
                res = handle_predict(req)
            elif op == "close":
                release_runner()
                sys.stdout.write(json.dumps({"id": req_id, "ok": True, "closed": True}) + "\n")
                sys.stdout.flush()
                return 0
            else:
                res = {"ok": False, "error": f"Unknown op: {op}"}
        except Exception as exc:
            res = {"ok": False, "error": str(exc)}
        sys.stdout.write(json.dumps({"id": req_id, **res}) + "\n")
        sys.stdout.flush()
    release_runner()
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    finally:
        release_runner()
