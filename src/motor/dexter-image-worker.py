"""Persistent stdio image-inference worker for Agate <-> Dexter-1 0.8B.

Runs Dexter-1 0.8B strictly on an in-memory browser tab or window screenshot (never touches the
user's OS mouse, keyboard, or live desktop BitBlt), returning scaled click/drag coordinates
over newline-delimited JSON stdio. Auto-starts `dexter_win.serve` once if not already listening
and terminates it cleanly on exit so GPU VRAM is released.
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

import dexter_win

dexter_win.use_install_folder()
dexter_win.install_mac_stubs()

from vla_client.screen import MouseCommand, ScreenPoint  # noqa: E402
from vla_client.session import FixedEndpoint, Phase, ThinSession  # noqa: E402
from vla_protocol import Platform, Rect  # noqa: E402

ARROW = ((0, 0), (0, 17), (4, 13), (7, 20), (10, 19), (7, 12), (12, 12))
_server_proc = None
_server_log_path = None
_server_log_fh = None


def port_open(host: str = dexter_win.HOST, port: int = dexter_win.PORT) -> bool:
    with socket.socket() as sock:
        sock.settimeout(0.35)
        return sock.connect_ex((host, port)) == 0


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


def ensure_server(timeout_s: float = 120.0) -> None:
    global _server_proc, _server_log_path, _server_log_fh
    if port_open():
        return
    if _server_proc is None or _server_proc.poll() is not None:
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        log_dir = dexter_win.home() / "logs"
        log_dir.mkdir(parents=True, exist_ok=True)
        _server_log_path = log_dir / f"agate-image-server-{os.getpid()}.log"
        # Redirect stderr to a file (NEVER subprocess.PIPE!) so verbose INFO logging
        # from dexter_win.serve can never fill Windows' 4 KB pipe buffer and deadlock.
        _server_log_fh = open(_server_log_path, "wb")
        _server_proc = subprocess.Popen(
            [sys.executable, "-I", "-m", "dexter_win.serve", "--idle-exit-s", "0"],
            cwd=str(dexter_win.home()),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=_server_log_fh,
            creationflags=flags,
        )
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if port_open():
            return
        if _server_proc is not None and _server_proc.poll() is not None:
            err = ""
            try:
                if _server_log_path and _server_log_path.exists():
                    err = _server_log_path.read_text(encoding="utf-8", errors="replace")[-600:]
            except Exception:
                pass
            raise RuntimeError(f"dexter_win.serve exited early (code {_server_proc.returncode}): {err}")
        time.sleep(0.2)
    raise RuntimeError(f"Timed out waiting for Dexter model server on {dexter_win.LOCAL_URL}")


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


def handle_predict(req: dict) -> dict:
    t0 = time.perf_counter()
    ensure_server(float(req.get("serverTimeoutS") or 120.0))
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
    max_s = max(2.0, min(30.0, float(req.get("maxSeconds") or 15.0)))

    screen = StaticImageScreen(img, cx, cy)
    sess = ThinSession(FixedEndpoint(dexter_win.LOCAL_URL, None), screen, screen, Platform.LINUX, "0.1.0")
    sess.open()
    try:
        deadline = time.monotonic() + 90.0
        while sess.state().phase is not Phase.READY:
            if sess.state().phase in (Phase.FAILED, Phase.CLOSED) or time.monotonic() > deadline:
                return {"ok": False, "error": f"Dexter session failed: {sess.state().shown()}"}
            time.sleep(0.05)
        end = sess.play_pointer(instruction, None, max_s, threading.Event())
        screen.finalize()
        actions = scale_actions(screen.actions, img_w, img_h, vp_w, vp_h)
        if not actions:
            actions = scale_actions([{"type": "move", "x": screen.point.x, "y": screen.point.y}], img_w, img_h, vp_w, vp_h)
        return {
            "ok": True,
            "model": "Dexter-1-0.8B",
            "how": end.how.value,
            "inferenceSeconds": round(end.seconds, 3),
            "elapsedMs": round((time.perf_counter() - t0) * 1000),
            "actions": actions,
            "imageSize": {"width": img_w, "height": img_h},
            "viewport": {"width": round(vp_w), "height": round(vp_h)},
        }
    finally:
        sess.close()


def main() -> int:
    sys.stdout.write(json.dumps({"ready": True, "url": dexter_win.LOCAL_URL}) + "\n")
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
                res = {"ok": True, "serverReachable": port_open()}
            elif op == "warm":
                ensure_server(float(req.get("serverTimeoutS") or 120.0))
                res = {"ok": True, "serverReachable": True}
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
