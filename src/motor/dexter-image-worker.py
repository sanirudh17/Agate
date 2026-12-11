"""Persistent stdio image-inference worker for Agate <-> Dexter-1 0.8B.

Runs Dexter-1 0.8B strictly on an in-memory browser tab or window screenshot (never touches the
user's OS mouse, keyboard, or live desktop BitBlt), returning scaled click/drag coordinates
over newline-delimited JSON stdio.

Cross-system reliability:
- Auto-selects the best available accelerator (CUDA GPU with >= 2.0 GB free VRAM -> Apple MPS -> CPU),
  honoring explicit DEXTER_DEVICE if set.
- Automatically falls back from GPU (cuda/mps) to CPU if the GPU server fails to start (missing driver,
  CUDA mismatch, OOM) or crashes during inference, reporting `device` and `fallbackFrom` honestly.
- Redirects model server stderr to a log file (never a pipe) so verbose logging never deadlocks on Windows.
- Terminates any model server it started on exit so GPU VRAM / RAM is always released cleanly.
"""

import atexit
import base64
import io
import json
import os
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path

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

from vla_client import session as vla_session_mod  # noqa: E402
from vla_client.screen import MouseCommand, ScreenPoint  # noqa: E402
from vla_client.session import FixedEndpoint, Phase, ThinSession  # noqa: E402
from vla_protocol import Platform, Rect  # noqa: E402

ARROW = ((0, 0), (0, 17), (4, 13), (7, 20), (10, 19), (7, 12), (12, 12))
MIN_CUDA_FREE_BYTES = 2 * 1024 * 1024 * 1024  # 2.0 GB minimum free VRAM for 0.8B weights + KV cache

_server_proc = None
_server_log_path = None
_server_log_fh = None
_active_device = None
_fallback_from = None
_forced_cpu = False


def port_open(host: str = HOST, port: int = PORT) -> bool:
    with socket.socket() as sock:
        sock.settimeout(0.35)
        return sock.connect_ex((host, port)) == 0


def detect_best_device() -> tuple[str, str | None]:
    """Return (device, reason_if_cpu_fallback). Honors DEXTER_DEVICE if explicitly configured."""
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


def stop_owned_server() -> None:
    global _server_proc, _server_log_fh
    proc = _server_proc
    _server_proc = None
    if proc is not None and proc.poll() is None:
        try:
            proc.terminate()
            proc.wait(timeout=4)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
    if _server_log_fh is not None:
        try:
            _server_log_fh.close()
        except Exception:
            pass
        _server_log_fh = None


atexit.register(stop_owned_server)


def _read_server_log_tail(max_chars: int = 600) -> str:
    try:
        if _server_log_path and _server_log_path.exists():
            return _server_log_path.read_text(encoding="utf-8", errors="replace")[-max_chars:]
    except Exception:
        pass
    return ""


def _launch_server_on(device: str, timeout_s: float) -> None:
    global _server_proc, _server_log_path, _server_log_fh, _active_device
    stop_owned_server()
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    log_dir = DEXTER_HOME / "logs"
    log_dir.mkdir(parents=True, exist_ok=True)
    _server_log_path = log_dir / f"agate-image-server-{os.getpid()}-{device.replace(':', '_')}.log"
    _server_log_fh = open(_server_log_path, "wb")
    if HAS_DEXTER_WIN:
        attn = "fast" if device.startswith("cuda") else "stock"
        cmd = [
            sys.executable,
            "-I",
            "-m",
            "dexter_win.serve",
            "--device",
            device,
            "--attention",
            attn,
            "--idle-exit-s",
            "0",
        ]
    else:
        cmd = [sys.executable, "-m", "dexter_server.cli", "serve", "--host", HOST, "--port", str(PORT), "--device", device]
    sub_env = dict(os.environ)
    sub_env["DEXTER_DEVICE"] = device
    if device == "cpu":
        # Hide CUDA completely so lerobot/torch cannot try to re-select a broken or OOM GPU.
        sub_env["CUDA_VISIBLE_DEVICES"] = ""
    _server_proc = subprocess.Popen(
        cmd,
        cwd=str(DEXTER_HOME),
        env=sub_env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=_server_log_fh,
        creationflags=flags,
    )
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if port_open():
            _active_device = device
            return
        if _server_proc is not None and _server_proc.poll() is not None:
            err = _read_server_log_tail()
            raise RuntimeError(f"Dexter server on {device} exited early (code {_server_proc.returncode}): {err}")
        time.sleep(0.2)
    stop_owned_server()
    raise RuntimeError(f"Timed out waiting for Dexter server on {device} ({LOCAL_URL})")


def ensure_server(timeout_s: float = 120.0, force_cpu: bool = False) -> None:
    global _active_device, _fallback_from, _forced_cpu
    if not force_cpu and port_open():
        if _active_device is None:
            _active_device = str(os.environ.get("DEXTER_DEVICE") or "external")
        return

    if force_cpu:
        _forced_cpu = True
        desired, _reason = "cpu", "forced CPU fallback"
    else:
        desired, reason = detect_best_device()
        if desired == "cpu" and reason and not os.environ.get("DEXTER_DEVICE"):
            _fallback_from = reason

    try:
        _launch_server_on(desired, timeout_s)
    except Exception as gpu_err:
        # Automatic GPU -> CPU fallback so Dexter works on every machine even if CUDA/MPS fails.
        if desired != "cpu" and str(os.environ.get("DEXTER_NO_CPU_FALLBACK") or "") != "1":
            _forced_cpu = True
            _fallback_from = f"{desired} ({str(gpu_err)[:180]})"
            _launch_server_on("cpu", max(timeout_s, 180.0))
            return
        raise


class StaticImageScreen:
    """Virtual FrameSource + Desktop backed purely by a browser tab or window screenshot."""

    def __init__(self, image: Image.Image, start_x: int, start_y: int) -> None:
        self.base = image.convert("RGB")
        self.rect = Rect(0, 0, self.base.width, self.base.height)
        self.point = ScreenPoint(
            max(0, min(self.base.width - 1, int(start_x))),
            max(0, min(self.base.height - 1, int(start_y))),
        )
        self.left_down = False
        self.right_down = False
        self.left_press_pt: ScreenPoint | None = None
        self.actions: list[dict] = []
        self.lock = threading.Lock()

    def display_rects(self) -> tuple[Rect, ...]:
        return (self.rect,)

    def list_windows(self) -> tuple:
        return ()

    def position(self) -> ScreenPoint:
        return self.point

    def apply(self, cmd: MouseCommand) -> None:
        with self.lock:
            pt = cmd.position
            self.point = pt
            if cmd.left_down and not self.left_down:
                self.left_press_pt = pt
            elif not cmd.left_down and self.left_down:
                start = self.left_press_pt or pt
                dist = ((pt.x - start.x) ** 2 + (pt.y - start.y) ** 2) ** 0.5
                if dist >= 10.0:
                    self.actions.append({"type": "drag", "x1": start.x, "y1": start.y, "x2": pt.x, "y2": pt.y})
                else:
                    self.actions.append({"type": "click", "button": "left", "x": start.x, "y": start.y})
                self.left_press_pt = None
            self.left_down = bool(cmd.left_down)
            right_now = bool(getattr(cmd, "right_down", False))
            if right_now and not self.right_down:
                self.actions.append({"type": "click", "button": "right", "x": pt.x, "y": pt.y})
            self.right_down = right_now

    def finalize(self) -> None:
        with self.lock:
            if self.left_down and self.left_press_pt is not None:
                start = self.left_press_pt
                pt = self.point
                dist = ((pt.x - start.x) ** 2 + (pt.y - start.y) ** 2) ** 0.5
                if dist >= 10.0:
                    self.actions.append({"type": "drag", "x1": start.x, "y1": start.y, "x2": pt.x, "y2": pt.y})
                else:
                    self.actions.append({"type": "click", "button": "left", "x": start.x, "y": start.y})
                self.left_down = False
                self.left_press_pt = None

    def release_all(self) -> None:
        self.finalize()

    def type_text(self, text: str) -> None:
        return None

    def press_keys(self, keys) -> None:
        return None

    def start(self, display: Rect) -> None:
        return None

    def newest(self, rect: Rect) -> bytes:
        img = self.base.copy()
        draw = ImageDraw.Draw(img)
        with self.lock:
            pt = self.point
        draw.polygon([(pt.x + x, pt.y + y) for x, y in ARROW], fill=(255, 255, 255), outline=(0, 0, 0))
        buf = io.BytesIO()
        img.crop((rect.x, rect.y, rect.x + rect.w, rect.y + rect.h)).save(buf, format="JPEG", quality=65)
        return buf.getvalue()

    def check(self) -> None:
        return None

    def stop(self) -> None:
        return None

    def restarts(self) -> tuple:
        return ()


def scale_actions(actions: list[dict], img_w: int, img_h: int, vp_w: float, vp_h: float) -> list[dict]:
    sx = (vp_w / img_w) if img_w > 0 and vp_w > 0 else 1.0
    sy = (vp_h / img_h) if img_h > 0 and vp_h > 0 else 1.0
    out = []
    for a in actions:
        if a["type"] == "drag":
            out.append({
                "type": "drag",
                "x1": round(a["x1"] * sx),
                "y1": round(a["y1"] * sy),
                "x2": round(a["x2"] * sx),
                "y2": round(a["y2"] * sy),
            })
        else:
            out.append({
                "type": a["type"],
                **({"button": a["button"]} if "button" in a else {}),
                "x": round(a["x"] * sx),
                "y": round(a["y"] * sy),
            })
    return out


def _run_predict_once(img: Image.Image, instruction: str, vp_w: float, vp_h: float, cx: int, cy: int, max_s: float) -> dict:
    # Upstream vla_client defaults ANSWER_TIMEOUT_S to 10s (tuned for GPU); CPU forward passes take ~12-25s.
    if hasattr(vla_session_mod, "ANSWER_TIMEOUT_S"):
        vla_session_mod.ANSWER_TIMEOUT_S = 120.0 if _active_device == "cpu" else 20.0
    img_w, img_h = img.size
    screen = StaticImageScreen(img, cx, cy)
    sess = ThinSession(FixedEndpoint(LOCAL_URL, None), screen, screen, Platform.LINUX, "0.1.0")
    sess.open()
    try:
        deadline = time.monotonic() + 90.0
        while sess.state().phase is not Phase.READY:
            if sess.state().phase in (Phase.FAILED, Phase.CLOSED) or time.monotonic() > deadline:
                raise RuntimeError(f"Dexter session failed: {sess.state().shown()}")
            time.sleep(0.05)
        end = sess.play_pointer(instruction, None, max_s, threading.Event())
        screen.finalize()
        actions = scale_actions(screen.actions, img_w, img_h, vp_w, vp_h)
        if not actions:
            actions = scale_actions([{"type": "move", "x": screen.point.x, "y": screen.point.y}], img_w, img_h, vp_w, vp_h)
        return {
            "ok": True,
            "model": "Dexter-1-0.8B",
            "device": _active_device or "unknown",
            **({"fallbackFrom": _fallback_from} if _fallback_from else {}),
            "how": end.how.value,
            "inferenceSeconds": round(end.seconds, 3),
            "actions": actions,
            "imageSize": {"width": img_w, "height": img_h},
            "viewport": {"width": round(vp_w), "height": round(vp_h)},
        }
    finally:
        sess.close()


def handle_predict(req: dict) -> dict:
    global _fallback_from, _forced_cpu
    t0 = time.perf_counter()
    instruction = str(req.get("instruction") or "").strip()
    if not instruction:
        return {"ok": False, "error": "instruction is required"}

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

    img_w, img_h = img.size
    vp_w = float(req.get("viewportWidth") or img_w)
    vp_h = float(req.get("viewportHeight") or img_h)
    cx = int(req.get("cursorX") if req.get("cursorX") is not None else img_w * 0.22)
    cy = int(req.get("cursorY") if req.get("cursorY") is not None else img_h * 0.25)
    # CPU inference takes longer per step than CUDA; allow a generous step window on CPU.
    req_max_s = float(req.get("maxSeconds") or 15.0)
    ensure_server(float(req.get("serverTimeoutS") or 120.0), force_cpu=bool(req.get("forceCpu")))
    max_s = max(2.0, min(180.0 if _active_device == "cpu" else 30.0, req_max_s * (6.0 if _active_device == "cpu" else 1.0)))

    try:
        res = _run_predict_once(img, instruction, vp_w, vp_h, cx, cy, max_s)
        res["elapsedMs"] = round((time.perf_counter() - t0) * 1000)
        return res
    except Exception as run_err:
        # Runtime GPU failure (CUDA OOM, driver reset, server crash) -> seamlessly restart on CPU and retry once!
        if _active_device and _active_device != "cpu" and str(os.environ.get("DEXTER_NO_CPU_FALLBACK") or "") != "1":
            prev_dev = _active_device
            _forced_cpu = True
            _fallback_from = f"{prev_dev} runtime error ({str(run_err)[:160]})"
            stop_owned_server()
            ensure_server(180.0, force_cpu=True)
            cpu_max_s = max(60.0, min(180.0, req_max_s * 6.0))
            res = _run_predict_once(img, instruction, vp_w, vp_h, cx, cy, cpu_max_s)
            res["elapsedMs"] = round((time.perf_counter() - t0) * 1000)
            return res
        return {
            "ok": False,
            "device": _active_device or "unknown",
            **({"fallbackFrom": _fallback_from} if _fallback_from else {}),
            "error": str(run_err),
        }


def main() -> int:
    sys.stdout.write(json.dumps({"ready": True, "url": LOCAL_URL, "hasDexterWin": HAS_DEXTER_WIN}) + "\n")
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
                    "serverReachable": port_open(),
                    "device": _active_device or det_dev,
                    **({"fallbackFrom": _fallback_from or det_reason} if (_fallback_from or det_reason) else {}),
                }
            elif op == "warm":
                ensure_server(float(req.get("serverTimeoutS") or 120.0), force_cpu=bool(req.get("forceCpu")))
                res = {"ok": True, "serverReachable": True, "device": _active_device, **({"fallbackFrom": _fallback_from} if _fallback_from else {})}
            elif op == "predict":
                res = handle_predict(req)
            elif op == "close":
                stop_owned_server()
                sys.stdout.write(json.dumps({"id": req_id, "ok": True, "closed": True}) + "\n")
                sys.stdout.flush()
                return 0
            else:
                res = {"ok": False, "error": f"Unknown op: {op}"}
        except Exception as exc:
            res = {"ok": False, "error": str(exc)}
        sys.stdout.write(json.dumps({"id": req_id, **res}) + "\n")
        sys.stdout.flush()
    stop_owned_server()
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    finally:
        stop_owned_server()
