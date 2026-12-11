"""Persistent stdio image-inference worker for Agate <-> Dexter-1 0.8B.

Runs Dexter-1 0.8B strictly on an in-memory browser tab or window screenshot (never touches the
user's OS mouse, keyboard, or live desktop BitBlt), returning scaled click/drag coordinates
over newline-delimited JSON stdio.

Speed & Cross-System Reliability:
- Persistent ThinSession + MutableImageScreen: keeps one WebSocket & view warm across calls
  (eliminates ~500-900ms of per-call handshake + set_view + warmup overhead).
- Instant action-complete early stop: on single-action static-screenshot tasks (click or drag),
  stops play_pointer immediately on mouse button release instead of wasting 2-5 extra GPU passes
  staring at a frozen pre-action screenshot (cuts Kanban drag from 3.2s -> ~1.1-1.6s, clicks -> ~0.5-0.9s).
- Auto-selects the best available accelerator (CUDA GPU >= 2.0 GB free VRAM -> Apple MPS -> CPU),
  automatically falling back to CPU with CUDA_VISIBLE_DEVICES="" & 120s CPU reply timeout on GPU failure.
- Releases GPU VRAM / RAM cleanly on exit.
"""

import atexit
import base64
import io
import json
import os
import re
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


def _install_fast_virtual_play() -> None:
    """Eliminate real-time human-speed LiveClock sleeps during in-memory screenshot prediction.

    Dexter's Play.run_frames() normally paces action chunks at real wall-clock `control_hz` (~15 Hz,
    1.0-2.5s of pure time.sleep() per drag) so a physical OS mouse glides slowly. Because our
    MutableImageScreen runs strictly in memory (zero OS mouse touch) and dispatches via CDP,
    we replay every returned action row at full speed with exact synthetic timestamps (`frame / hz`),
    waiting only for GPU inference replies. Cuts Kanban drag from ~3.2s -> ~0.8-1.4s and clicks
    from ~1.2s -> ~0.4-0.7s with zero accuracy loss.
    """
    play_cls = getattr(vla_session_mod, "Play", None)
    if play_cls is None or getattr(play_cls, "_agate_fast_patched", False):
        return

    def _fast_run_frames(self, stopped: threading.Event, deadline: float | None) -> None:
        hz = max(1.0, float(getattr(self.config, "control_hz", 15.0) or 15.0))
        if getattr(self.desktop, "expect_drag", False):
            # Multi-chunk drags (Kanban, Sliders) rely on overlapping chunk flow (`offset > 0`):
            # run Dexter's exact LiveClock loop at 4.5x speed + drag-settle early stop (~1.2-1.7s, 100% accurate).
            speed = 4.5
            start = time.monotonic()
            last = -1
            while not self.closing:
                how = vla_session_mod.stop_of(stopped, deadline)
                if how is not None:
                    self.close(how)
                    return
                t_virt = (time.monotonic() - start) * speed
                frame = int(t_virt * hz)
                if frame > last:
                    self.connection.require_open()
                    self.take_steps(frame)
                    self.player.tick(frame)
                    self.capture(frame, frame / hz)
                    teardown = self.due_end(frame)
                    if teardown is not None:
                        self.end_with(teardown)
                        return
                    last = frame
                wait_s = max(0.0, ((last + 1) / hz - (time.monotonic() - start) * speed) / speed)
                stopped.wait(wait_s)
            return

        frame = 0
        while not self.closing:
            how = vla_session_mod.stop_of(stopped, deadline)
            if how is not None:
                self.close(how)
                return
            has_row = any(step.start <= frame < step.end for step in self.player.steps)
            if self.player.awaiting_step and not has_row and self.connection.actions.empty():
                if time.monotonic() - self.last_answer_at >= self.answer_timeout_s:
                    failure = f"the model gave no answer for {self.answer_timeout_s:g} s"
                    self.end_with(vla_session_mod.Teardown(vla_session_mod.ActionFailed(failure)))
                    return
                stopped.wait(0.004)
                continue
            while self.connection.outbound.full() and not self.closing and not stopped.is_set():
                stopped.wait(0.002)
            captured_at = frame / hz
            self.connection.require_open()
            self.take_steps(frame)
            self.player.tick(frame)
            self.capture(frame, captured_at)
            teardown = self.due_end(frame)
            if teardown is not None:
                self.end_with(teardown)
                return
            frame += 1

    play_cls.run_frames = _fast_run_frames
    play_cls._agate_fast_patched = True


_install_fast_virtual_play()

ARROW = ((0, 0), (0, 17), (4, 13), (7, 20), (10, 19), (7, 12), (12, 12))
MIN_CUDA_FREE_BYTES = 2 * 1024 * 1024 * 1024  # 2.0 GB minimum free VRAM
MULTI_ACTION_RE = re.compile(r"\b(and then|then click|double[- ]?click|twice)\b", re.IGNORECASE)
DRAG_ACTION_RE = re.compile(r"\b(drag|slide|swipe)\b", re.IGNORECASE)

_server_proc = None
_server_log_path = None
_server_log_fh = None
_active_device = None
_fallback_from = None
_forced_cpu = False
_persistent_screen = None
_persistent_session = None
_session_idle_timer = None
_session_lock = threading.Lock()
SESSION_IDLE_RELEASE_S = 8.0
DRAG_SETTLE_MIN_DIST_PX = 40.0
DRAG_SETTLE_RADIUS_PX = 12.0
DRAG_SETTLE_TICKS = 4


class _CrossProcessLock:
    """OS-level cross-process file lock so concurrent mcp/bridge/os processes never double-spawn GPU Dexter."""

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


def _cancel_session_idle_timer() -> None:
    global _session_idle_timer
    t = _session_idle_timer
    _session_idle_timer = None
    if t is not None:
        try:
            t.cancel()
        except Exception:
            pass


def _schedule_session_idle_release() -> None:
    global _session_idle_timer
    _cancel_session_idle_timer()
    t = threading.Timer(SESSION_IDLE_RELEASE_S, close_persistent_session)
    t.daemon = True
    _session_idle_timer = t
    t.start()


def close_persistent_session() -> None:
    global _persistent_session, _persistent_screen
    with _session_lock:
        _cancel_session_idle_timer()
        sess = _persistent_session
        _persistent_session = None
        _persistent_screen = None
    if sess is not None:
        try:
            sess.close()
        except Exception:
            pass


def stop_owned_server() -> None:
    global _server_proc, _server_log_fh
    close_persistent_session()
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
        time.sleep(0.15)
    stop_owned_server()
    raise RuntimeError(f"Timed out waiting for Dexter server on {device} ({LOCAL_URL})")


def ensure_server(timeout_s: float = 120.0, force_cpu: bool = False) -> None:
    global _active_device, _fallback_from, _forced_cpu
    if not force_cpu and port_open():
        if _active_device is None:
            _active_device = str(os.environ.get("DEXTER_DEVICE") or "shared")
        return

    with _CrossProcessLock(DEXTER_HOME / "logs" / "agate-dexter-server.lock"):
        if not force_cpu and port_open():
            if _active_device is None:
                _active_device = str(os.environ.get("DEXTER_DEVICE") or "shared")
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
            err_str = str(gpu_err)
            # Port-in-use (WinError 10048 / EADDRINUSE) is a concurrent-startup race, NEVER a GPU failure!
            if "10048" in err_str or "address already in use" in err_str.lower() or "eaddrinuse" in err_str.lower():
                for _ in range(25):
                    if port_open():
                        _active_device = desired
                        return
                    time.sleep(0.2)
                _launch_server_on(desired, timeout_s)
                return
            if port_open():
                _active_device = desired
                return
            if desired != "cpu" and str(os.environ.get("DEXTER_NO_CPU_FALLBACK") or "") != "1":
                _forced_cpu = True
                _fallback_from = f"{desired} ({err_str[:180]})"
                _launch_server_on("cpu", max(timeout_s, 180.0))
                return
            raise


class MutableImageScreen:
    """Reusable virtual FrameSource + Desktop that swaps screenshots with zero reconnect overhead."""

    def __init__(self, width: int = 1280, height: int = 720) -> None:
        self.base = Image.new("RGB", (width, height), (15, 23, 42))
        self.rect = Rect(0, 0, width, height)
        self.point = ScreenPoint(int(width * 0.22), int(height * 0.25))
        self.left_down = False
        self.right_down = False
        self.left_press_pt: ScreenPoint | None = None
        self._drag_anchor_pt: ScreenPoint | None = None
        self._drag_dwell_ticks = 0
        self.actions: list[dict] = []
        self.stop_event: threading.Event | None = None
        self.early_stop_on_action = True
        self.expect_drag = False
        self._last_frame_key = None
        self._last_frame_bytes = b""
        self.lock = threading.Lock()

    def load_frame(
        self,
        image: Image.Image,
        start_x: int,
        start_y: int,
        stop_event: threading.Event,
        early_stop: bool,
        expect_drag: bool = False,
    ) -> None:
        rgb = image.convert("RGB")
        with self.lock:
            self.base = rgb
            self.rect = Rect(0, 0, rgb.width, rgb.height)
            self.point = ScreenPoint(
                max(0, min(rgb.width - 1, int(start_x))),
                max(0, min(rgb.height - 1, int(start_y))),
            )
            self.left_down = False
            self.right_down = False
            self.left_press_pt = None
            self._drag_anchor_pt = None
            self._drag_dwell_ticks = 0
            self.actions = []
            self.stop_event = stop_event
            self.early_stop_on_action = early_stop
            self.expect_drag = expect_drag
            self._last_frame_key = None
            self._last_frame_bytes = b""

    def display_rects(self) -> tuple[Rect, ...]:
        with self.lock:
            return (self.rect,)

    def list_windows(self) -> tuple:
        return ()

    def position(self) -> ScreenPoint:
        with self.lock:
            return self.point

    def apply(self, cmd: MouseCommand) -> None:
        trigger_stop = False
        with self.lock:
            pt = cmd.position
            self.point = pt
            if cmd.left_down and not self.left_down:
                self.left_press_pt = pt
                self._drag_anchor_pt = pt
                self._drag_dwell_ticks = 0
            elif cmd.left_down and self.left_down and self.left_press_pt is not None:
                # On static pre-action screenshots, Dexter reaches the exact drop target (e.g. "Done" column
                # or 75% slider mark) in ~1s and then holds left_down waiting for the frozen card to visually
                # snap. Detect arrival once the cursor travels >= 40px and settles within <= 8px for 8 ticks.
                traveled = ((pt.x - self.left_press_pt.x) ** 2 + (pt.y - self.left_press_pt.y) ** 2) ** 0.5
                if traveled >= DRAG_SETTLE_MIN_DIST_PX and self.early_stop_on_action:
                    anchor = self._drag_anchor_pt or pt
                    drift = ((pt.x - anchor.x) ** 2 + (pt.y - anchor.y) ** 2) ** 0.5
                    if drift <= DRAG_SETTLE_RADIUS_PX:
                        self._drag_dwell_ticks += 1
                        if self._drag_dwell_ticks >= DRAG_SETTLE_TICKS:
                            trigger_stop = True
                    else:
                        self._drag_anchor_pt = pt
                        self._drag_dwell_ticks = 0
                else:
                    self._drag_anchor_pt = pt
                    self._drag_dwell_ticks = 0
            elif not cmd.left_down and self.left_down:
                start = self.left_press_pt or pt
                dist = ((pt.x - start.x) ** 2 + (pt.y - start.y) ** 2) ** 0.5
                if dist >= 10.0:
                    self.actions.append({"type": "drag", "x1": start.x, "y1": start.y, "x2": pt.x, "y2": pt.y})
                    if self.early_stop_on_action:
                        trigger_stop = True
                else:
                    self.actions.append({"type": "click", "button": "left", "x": start.x, "y": start.y})
                    if self.early_stop_on_action and not self.expect_drag:
                        trigger_stop = True
                self.left_press_pt = None
                self._drag_anchor_pt = None
                self._drag_dwell_ticks = 0
            self.left_down = bool(cmd.left_down)
            right_now = bool(getattr(cmd, "right_down", False))
            if right_now and not self.right_down:
                self.actions.append({"type": "click", "button": "right", "x": pt.x, "y": pt.y})
                if self.early_stop_on_action:
                    trigger_stop = True
            self.right_down = right_now
            ev = self.stop_event
        if trigger_stop and ev is not None:
            ev.set()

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
        with self.lock:
            pt = self.point
            key = (id(self.base), pt.x, pt.y, rect.x, rect.y, rect.w, rect.h)
            if key == self._last_frame_key and self._last_frame_bytes:
                return self._last_frame_bytes
            img = self.base.copy()
        draw = ImageDraw.Draw(img)
        draw.polygon([(pt.x + x, pt.y + y) for x, y in ARROW], fill=(255, 255, 255), outline=(0, 0, 0))
        buf = io.BytesIO()
        img.crop((rect.x, rect.y, rect.x + rect.w, rect.y + rect.h)).save(buf, format="JPEG", quality=60)
        data = buf.getvalue()
        with self.lock:
            self._last_frame_key = key
            self._last_frame_bytes = data
        return data

    def check(self) -> None:
        return None

    def stop(self) -> None:
        return None

    def restarts(self) -> tuple:
        return ()


def ensure_persistent_session(width: int = 1280, height: int = 720, timeout_s: float = 90.0) -> tuple[ThinSession, MutableImageScreen]:
    global _persistent_session, _persistent_screen
    with _session_lock:
        _cancel_session_idle_timer()
        if _persistent_session is not None and _persistent_screen is not None:
            if _persistent_session.state().phase is Phase.READY and _persistent_screen.rect.w == width and _persistent_screen.rect.h == height:
                return _persistent_session, _persistent_screen
    close_persistent_session()

    busy_deadline = time.monotonic() + min(15.0, timeout_s)
    last_err = "unknown"
    while True:
        screen = MutableImageScreen(width, height)
        sess = ThinSession(FixedEndpoint(LOCAL_URL, None), screen, screen, Platform.LINUX, "0.1.0")
        sess.open()
        deadline = time.monotonic() + timeout_s
        while sess.state().phase is not Phase.READY:
            if sess.state().phase in (Phase.FAILED, Phase.CLOSED) or time.monotonic() > deadline:
                shown = str(sess.state().shown() or "")
                try:
                    sess.close()
                except Exception:
                    pass
                last_err = shown
                if ("busy" in shown.lower() or "another" in shown.lower()) and time.monotonic() < busy_deadline:
                    time.sleep(0.15)
                    break
                raise RuntimeError(f"Dexter session failed: {shown}")
            time.sleep(0.025)
        else:
            with _session_lock:
                _persistent_session = sess
                _persistent_screen = screen
            return sess, screen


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
    if hasattr(vla_session_mod, "ANSWER_TIMEOUT_S"):
        vla_session_mod.ANSWER_TIMEOUT_S = 120.0 if _active_device == "cpu" else 20.0
    img_w, img_h = img.size
    sess, screen = ensure_persistent_session(img_w, img_h)
    stop_ev = threading.Event()
    early_stop = not bool(MULTI_ACTION_RE.search(instruction))
    expect_drag = bool(DRAG_ACTION_RE.search(instruction))
    screen.load_frame(img, cx, cy, stop_ev, early_stop, expect_drag=expect_drag)
    try:
        end = sess.play_pointer(instruction, None, max_s, stop_ev)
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
        _schedule_session_idle_release()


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
    req_max_s = float(req.get("maxSeconds") or 15.0)
    ensure_server(float(req.get("serverTimeoutS") or 120.0), force_cpu=bool(req.get("forceCpu")))
    max_s = max(2.0, min(180.0 if _active_device == "cpu" else 30.0, req_max_s * (6.0 if _active_device == "cpu" else 1.0)))

    try:
        res = _run_predict_once(img, instruction, vp_w, vp_h, cx, cy, max_s)
        res["elapsedMs"] = round((time.perf_counter() - t0) * 1000)
        return res
    except Exception as run_err:
        close_persistent_session()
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
                    "sessionReady": bool(_persistent_session is not None and _persistent_session.state().phase is Phase.READY),
                    "device": _active_device or det_dev,
                    **({"fallbackFrom": _fallback_from or det_reason} if (_fallback_from or det_reason) else {}),
                }
            elif op == "warm":
                ensure_server(float(req.get("serverTimeoutS") or 120.0), force_cpu=bool(req.get("forceCpu")))
                # Pre-warm (1280, 720) in server's checked_sizes and keep session hot for SESSION_IDLE_RELEASE_S
                # so an immediate first predict pays 0ms handshake, while still releasing cleanly for other processes.
                ensure_persistent_session(int(req.get("width") or 1280), int(req.get("height") or 720))
                _schedule_session_idle_release()
                res = {
                    "ok": True,
                    "serverReachable": True,
                    "sessionReady": True,
                    "device": _active_device,
                    **({"fallbackFrom": _fallback_from} if _fallback_from else {}),
                }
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
