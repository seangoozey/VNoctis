"""In-container native game launcher + WebRTC (H.264 video / Opus audio) server.

Runs Xvfb (Mesa/llvmpipe OpenGL), Openbox, PulseAudio (48 kHz null sink), and the
game's native Linux binary. Exposes a health endpoint and an authenticated WS
signaling endpoint (non-trickle SDP offer/answer, XTest input fallback, live
tuning settings). Input also arrives over WebRTC DataChannels (unreliable/unordered
fast channel for mousemove; ordered reliable for clicks/keys/wheel).

Video: ffmpeg x11grab (yuv420p, non-blocking pipe drained to NEWEST frame each
send) -> hardware NVENC (h264_nvenc, zero internal lookahead buffer) with auto
(REMB-clamped) or manual bitrate; libx264 ultrafast CRF fallback if no NVENC.
Audio: PulseAudio monitor -> music-mode Opus (application=audio, 160 kbps VBR).
Custom styled cursor shape + hotspot streamed from XFixes when it changes so the
browser can draw the game's own cursor art at local pointer speed.

Only ONE peer connection is served at a time per container.
"""

from __future__ import annotations

import asyncio
import base64
import ctypes
from fractions import Fraction
import fractions
import glob
import json
import logging
import os
from pathlib import Path
import re
import signal
import subprocess
import time

import av
from aiohttp import web
import aiortc.codecs as aiortc_codecs
import aiortc.codecs.h264 as h264_codec
import aiortc.codecs.opus as opus_codec
from aiortc import (
    RTCConfiguration,
    RTCPeerConnection,
    RTCRtpSender,
    RTCSessionDescription,
)
from aiortc.mediastreams import MediaStreamError, MediaStreamTrack
import numpy as np

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s vnm-webrtc %(message)s")
logger = logging.getLogger("vnm-webrtc")

VIDEO_BITRATE = int(os.environ.get("VNM_VIDEO_BITRATE", "12000000"))
MAX_AUTO_BITRATE = int(os.environ.get("VNM_VIDEO_MAX_BITRATE", "20000000"))
MIN_AUTO_BITRATE = int(os.environ.get("VNM_VIDEO_MIN_BITRATE", "4000000"))

# Zero internal frame holdback: verified 10 input frames -> 10 packets immediately.
NVENC_OPTIONS = {
    "preset": "p1",
    "tune": "ull",
    "zerolatency": "1",
    "rc": "vbr",
    "delay": "0",
    "rc-lookahead": "0",
    "bf": "0",
    "spatial-aq": "1",
}


def _preload_gpu_libs() -> None:
    candidates: list[str] = []
    for pattern in (
        "/usr/lib/wsl/lib/libcuda.so.1",
        "/usr/lib/wsl/lib/libnvcuvid.so.1",
        "/usr/lib/wsl/lib/libnvidia-encode.so.1",
    ):
        candidates.extend(sorted(glob.glob(pattern)))
    for path in candidates:
        try:
            ctypes.CDLL(path, mode=ctypes.RTLD_GLOBAL)
        except OSError as exc:
            logger.debug("GPU lib preload skipped (%s): %s", path, exc)


def _probe_nvenc() -> bool:
    if os.environ.get("VNM_DISABLE_NVENC", "0") in ("1", "true"):
        return False
    _preload_gpu_libs()
    try:
        codec = av.CodecContext.create("h264_nvenc", "w")
        codec.width, codec.height = 320, 180
        codec.pix_fmt = "yuv420p"
        codec.bit_rate = VIDEO_BITRATE
        codec.framerate = fractions.Fraction(30, 1)
        codec.time_base = fractions.Fraction(1, 30)
        codec.options = dict(NVENC_OPTIONS)
        codec.open()
        codec.encode(av.VideoFrame.from_ndarray(np.zeros((270, 320), dtype=np.uint8), format="yuv420p"))
        return True
    except Exception as exc:
        logger.info("NVENC unavailable, falling back to libx264: %s", exc)
        return False


USE_NVENC = _probe_nvenc()
logger.info("Video encoder selected: %s", "h264_nvenc (GPU)" if USE_NVENC else "libx264 (CPU)")


class CrispH264Encoder(h264_codec.H264Encoder):
    """Low-latency H.264 encoder with live bitrate control (rebuild on big changes)."""

    def __init__(self):
        super().__init__()
        self._applied_bitrate = 0
        self._last_reconfig = 0.0

    def _desired_bitrate(self, target_bitrate: int) -> int:
        s = session_state
        if s.auto_bitrate and isinstance(target_bitrate, int) and target_bitrate >= 2_000_000:
            return max(MIN_AUTO_BITRATE, min(MAX_AUTO_BITRATE, int(target_bitrate)))
        return max(2_000_000, min(40_000_000, int(s.bitrate_bps)))

    def _encode_frame(self, frame, *, force_keyframe, target_bitrate):
        desired = self._desired_bitrate(target_bitrate)
        if self.codec and (frame.width != self.codec.width or frame.height != self.codec.height):
            self.reset()
        if self.codec and USE_NVENC:
            gap = abs(desired - self._applied_bitrate) / max(1, self._applied_bitrate)
            throttle = 0.25 if not session_state.auto_bitrate else 1.5
            if (not session_state.auto_bitrate and gap > 0.02 or gap > 0.25) and (time.monotonic() - self._last_reconfig) >= throttle:
                logger.info("Reconfiguring H.264 target bitrate %s -> %s bps", self._applied_bitrate, desired)
                self.reset()
        if self.codec is None:
            force_keyframe = True  # never emit P-frames from a fresh encoder context
        frame.pict_type = av.video.frame.PictureType.I if force_keyframe else av.video.frame.PictureType.NONE
        if self.codec is None:
            self.codec = av.CodecContext.create("h264_nvenc" if USE_NVENC else "libx264", "w")
            self.codec.width = frame.width
            self.codec.height = frame.height
            self.codec.pix_fmt = "yuv420p"
            self.codec.framerate = fractions.Fraction(h264_codec.MAX_FRAME_RATE, 1)
            self.codec.time_base = fractions.Fraction(1, h264_codec.MAX_FRAME_RATE)
            if USE_NVENC:
                self.codec.bit_rate = desired
                self.codec.profile = "High"
                self.codec.options = dict(NVENC_OPTIONS)
            else:
                self.codec.options = {"preset": "ultrafast", "tune": "zerolatency", "crf": "20"}
            self._applied_bitrate = desired
            self._last_reconfig = time.monotonic()
        data_to_send = b""
        for package in self.codec.encode(frame):
            data_to_send += bytes(package)
        if data_to_send:
            yield from self._split_bitstream(data_to_send)


class MusicOpusEncoder(opus_codec.OpusEncoder):
    """Opus configured for music (not speech/voip) at 160 kbps stereo VBR."""

    def encode(self, frame, *, config, force_keyframe: bool = False):
        assert isinstance(frame, av.AudioFrame)
        assert frame.format.name == "s16"
        assert frame.layout.name in ("mono", "stereo")

        if self.codec is None:
            self.application = "audio"
            self.codec = av.CodecContext.create("libopus", "w")
            self.codec.bit_rate = 160_000
            self.codec.format = "s16"
            self.codec.layout = "stereo"
            self.codec.options = {"application": "audio", "vbr": "on", "compression_level": "10"}
            self.codec.sample_rate = opus_codec.SAMPLE_RATE
            self.codec.time_base = opus_codec.TIME_BASE

        packets: list = []
        for f in self.resampler.resample(frame):
            packets += self.codec.encode(f)

        if self.first_packet_pts is None and packets:
            self.first_packet_pts = packets[0].pts
        if packets:
            return [bytes(p) for p in packets], packets[0].pts - self.first_packet_pts
        return [], None


# aiortc's get_encoder resolves H264Encoder / OpusEncoder from its module globals.
for namespace in (aiortc_codecs.get_encoder.__globals__, aiortc_codecs.__dict__, h264_codec.__dict__):
    namespace["H264Encoder"] = CrispH264Encoder
for namespace in (aiortc_codecs.get_encoder.__globals__, aiortc_codecs.__dict__, opus_codec.__dict__):
    namespace["OpusEncoder"] = MusicOpusEncoder


def parse_resolution(value: str) -> tuple[int, int]:
    m = re.fullmatch(r"(\d{3,4})x(\d{3,4})", value or "")
    if not m:
        return 1280, 720
    w, h = int(m.group(1)), int(m.group(2))
    w = max(640, min(3840, w))
    h = max(480, min(2160, h))
    return w - (w % 2), h - (h % 2)


def _kill_proc(proc: subprocess.Popen) -> None:
    try:
        if proc.stdout:
            proc.stdout.close()
    except Exception:
        pass
    try:
        proc.kill()
    except Exception:
        pass
    try:
        proc.wait(timeout=2)
    except Exception:
        pass


class RawVideoTrack(MediaStreamTrack):
    """Non-blocking x11grab track that always encodes the newest captured frame.

    aiortc's RTP sender loop calls track.recv() as fast as packets drain (it does
    not pace itself). We pace here to live capture_fps and drop stale pipe frames
    so backlog can never accumulate. pts uses wall clock so FPS changes stay on time.
    Buffer start is ALWAYS frame-aligned: we only consume whole frame multiples.
    """

    kind = "video"

    def __init__(self, width: int, height: int, max_capture_fps: int):
        super().__init__()
        self.width = width
        self.height = height
        self.max_capture_fps = max(30, max_capture_fps)
        self.frame_bytes = width * height * 3 // 2
        self._closed = False
        self._buf = bytearray()
        self._last_arr = np.full((self.height * 3 // 2, self.width), 16, dtype=np.uint8)
        self._last_arr[self.height:] = 128  # neutral black U/V
        self._t0 = time.monotonic()
        self._last_pts = 0
        self._next_send: float | None = None
        self.proc = subprocess.Popen(
            [
                "ffmpeg", "-loglevel", "error",
                "-threads", "1", "-filter_threads", "1",
                "-f", "x11grab", "-draw_mouse", "0",
                "-video_size", f"{width}x{height}", "-framerate", str(self.max_capture_fps),
                "-i", ":1.0",
                "-pix_fmt", "yuv420p", "-f", "rawvideo", "pipe:1",
            ],
            stdout=subprocess.PIPE,
            bufsize=self.frame_bytes * 4,
        )
        try:
            os.set_blocking(self.proc.stdout.fileno(), False)
        except (ValueError, OSError):
            pass

    def _drain(self) -> bool:
        if self._closed or self.proc.stdout is None:
            return False
        try:
            fd = self.proc.stdout.fileno()
        except (ValueError, OSError):
            return False
        while True:
            try:
                chunk = os.read(fd, 1 << 20)
            except BlockingIOError:
                break
            except (OSError, ValueError):
                return False
            if not chunk:
                return False
            self._buf.extend(chunk)
        # Bound backlog to at most 2 whole frames (keeping front alignment).
        if len(self._buf) > self.frame_bytes * 2:
            keep_full = self.frame_bytes
            tail_partial = len(self._buf) % self.frame_bytes
            drop = len(self._buf) - keep_full - tail_partial
            if drop > 0:
                del self._buf[:drop]
        return True

    async def recv(self):
        if self._closed:
            raise MediaStreamError("Video track closed")
        fps = max(15, min(60, int(session_state.capture_fps)))
        interval = 1.0 / fps
        now = time.monotonic()
        if self._next_send is None or self._next_send < now - 0.1:
            self._next_send = now
        wait = self._next_send - now
        if wait > 0:
            await asyncio.sleep(wait)
        self._next_send += interval

        if self._closed or not self._drain():
            raise MediaStreamError("Video stream ended")

        for _ in range(8):
            if len(self._buf) >= self.frame_bytes or self._closed:
                break
            await asyncio.sleep(0.001)
            if self._closed or not self._drain():
                raise MediaStreamError("Video stream ended")

        if self._closed:
            raise MediaStreamError("Video track closed")
        if len(self._buf) >= self.frame_bytes:
            n_frames = len(self._buf) // self.frame_bytes
            start = (n_frames - 1) * self.frame_bytes
            raw = bytes(self._buf[start:start + self.frame_bytes])
            del self._buf[:start + self.frame_bytes]
            self._last_arr = np.frombuffer(raw, dtype=np.uint8).reshape(self._height_shape())

        pts = int((time.monotonic() - self._t0) * 90000)
        if pts <= self._last_pts:
            pts = self._last_pts + 1
        self._last_pts = pts
        frame = av.VideoFrame.from_ndarray(self._last_arr, format="yuv420p")
        frame.pts = pts
        frame.time_base = Fraction(1, 90000)
        return frame

    def _height_shape(self):
        return (self.height * 3 // 2, self.width)

    def stop(self):
        if not self._closed:
            self._closed = True
            _kill_proc(self.proc)
        super().stop()


class PulseAudioTrack(MediaStreamTrack):
    kind = "audio"

    def __init__(self):
        super().__init__()
        self._pts = 0
        self._closed = False
        self.bytes_per_frame = int(48000 * 0.02) * 4
        self.proc = subprocess.Popen(
            [
                "ffmpeg", "-loglevel", "error",
                "-threads", "1", "-filter_threads", "1",
                "-f", "pulse",
                "-sample_rate", "48000", "-channels", "2", "-i", "vnm_sink.monitor",
                "-f", "s16le", "pipe:1",
            ],
            stdout=subprocess.PIPE,
            bufsize=self.bytes_per_frame * 8,
        )

    async def recv(self):
        if self._closed:
            raise MediaStreamError("Audio track closed")
        loop = asyncio.get_running_loop()
        raw = await loop.run_in_executor(None, self._read_exact, self.bytes_per_frame)
        if raw is None or self._closed:
            raise MediaStreamError("Audio stream ended")
        samples = np.frombuffer(raw, dtype=np.int16).reshape(1, -1)
        frame = av.AudioFrame.from_ndarray(samples, format="s16", layout="stereo")
        frame.sample_rate = 48000
        frame.pts = self._pts
        frame.time_base = Fraction(1, 48000)
        self._pts += self.bytes_per_frame // 4
        return frame

    def _read_exact(self, n: int):
        chunks = bytearray()
        while len(chunks) < n:
            try:
                part = self.proc.stdout.read(n - len(chunks))
            except (ValueError, OSError):
                return None
            if not part:
                return None
            chunks.extend(part)
        return bytes(chunks)

    def stop(self):
        if not self._closed:
            self._closed = True
            _kill_proc(self.proc)
        super().stop()


class XCursorWatcher:
    """Reads current X11 cursor image (ARGB32 via XFixes) when cursor_serial changes."""

    def __init__(self):
        self.x11 = ctypes.CDLL("libX11.so.6")
        self.xf = ctypes.CDLL("libXfixes.so.3")

        class CursorImage(ctypes.Structure):
            _fields_ = [
                ("x", ctypes.c_short), ("y", ctypes.c_short),
                ("width", ctypes.c_ushort), ("height", ctypes.c_ushort),
                ("xhot", ctypes.c_ushort), ("yhot", ctypes.c_ushort),
                ("cursor_serial", ctypes.c_ulong), ("pixels", ctypes.POINTER(ctypes.c_ulong)),
            ]

        self.struct = CursorImage
        self.x11.XOpenDisplay.argtypes = [ctypes.c_char_p]
        self.x11.XOpenDisplay.restype = ctypes.c_void_p
        self.xf.XFixesGetCursorImage.argtypes = [ctypes.c_void_p]
        self.xf.XFixesGetCursorImage.restype = ctypes.POINTER(self.struct)
        self.dpy = self.x11.XOpenDisplay(b":1")
        self._last_sig = None
        self._cached_rgba_b64 = ""

    def snapshot(self) -> dict | None:
        if not self.dpy:
            return None
        ptr = self.xf.XFixesGetCursorImage(self.dpy)
        if not ptr:
            return None
        ci = ptr.contents
        w, h, serial = int(ci.width), int(ci.height), int(ci.cursor_serial)
        sig = (serial, w, h, int(ci.xhot), int(ci.yhot))
        if sig != self._last_sig:
            count = max(1, min(65536, w * h))
            arr = np.ctypeslib.as_array(ci.pixels, shape=(count,)).astype(np.uint64) & 0xFFFFFFFF
            arr = arr[:w * h]
            r = ((arr >> 16) & 0xFF).astype(np.uint8)
            g = ((arr >> 8) & 0xFF).astype(np.uint8)
            b = (arr & 0xFF).astype(np.uint8)
            a = ((arr >> 24) & 0xFF).astype(np.uint8)
            rgba = np.stack([r, g, b, a], axis=-1).tobytes()
            self._cached_rgba_b64 = base64.b64encode(rgba).decode("ascii")
            self._last_sig = sig
        visible = True
        try:
            p = Path("/tmp/vnm-mouse-visible")
            if p.is_file():
                visible = p.read_text(encoding="ascii").strip() != "0"
        except OSError:
            pass
        return {
            "type": "cursor",
            "width": w,
            "height": h,
            "xhot": int(ci.xhot),
            "yhot": int(ci.yhot),
            "visible": visible,
            "rgba": self._cached_rgba_b64,
        }


class NativeSession:
    def __init__(self):
        self.width, self.height = parse_resolution(os.environ.get("GAME_RESOLUTION", "1280x720"))
        default_fps = int(os.environ.get("GAME_VIDEO_FPS", "30"))
        self.game_fps = default_fps
        self.capture_fps = int(os.environ.get("GAME_CAPTURE_FPS", str(default_fps)))
        self.bitrate_bps = VIDEO_BITRATE
        self.auto_bitrate = True
        self.save_dir = os.environ.get("GAME_SAVE_DIR", "/saves/default/game")
        self.launch_script = os.path.basename(os.environ.get("GAME_LAUNCH_SCRIPT", ""))
        self.signal_token = os.environ.get("SIGNAL_TOKEN", "")
        self.game_proc: asyncio.subprocess.Process | None = None
        self.ready = False
        self.children: list[asyncio.subprocess.Process] = []
        self.active_peer: dict | None = None
        self.input_queue: asyncio.Queue | None = None
        self.loop: asyncio.AbstractEventLoop | None = None

    def submit_input(self, event: dict) -> None:
        if self.input_queue is None or self.loop is None or not isinstance(event, dict):
            return
        try:
            if event.get("kind") == "mousemove" and self.input_queue.qsize() > 20:
                # Coalesce excess mousemoves under load; never drop clicks/keys.
                return
            self.loop.call_soon_threadsafe(self.input_queue.put_nowait, event)
        except Exception:
            pass

    async def run_input_consumer(self):
        while True:
            event = await self.input_queue.get()
            try:
                await input_injector.async_handle(event)
            except Exception as exc:
                logger.debug("Input consumer error: %s", exc)
            await asyncio.sleep(0)
        self.cursor_watcher: XCursorWatcher | None = None

    def write_frame_interval_file(self) -> None:
        tmp = "/tmp/vnm-frame-interval.tmp"
        target = "/tmp/vnm-frame-interval"
        try:
            Path(tmp).write_text(f"{1.0 / max(15, min(60, self.game_fps)):.6f}\n", encoding="ascii")
            os.replace(tmp, target)
        except OSError as exc:
            logger.warning("Could not write frame interval file: %s", exc)

    async def _run_cmd(self, args: list[str], env: dict | None = None) -> int:
        proc = await asyncio.create_subprocess_exec(
            *args, env=env or self._env(),
            stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
        )
        return await proc.wait()

    @staticmethod
    def _env() -> dict:
        return {
            **os.environ,
            "DISPLAY": ":1",
            "HOME": os.environ.get("HOME", "/home/gameuser"),
            "PULSE_RUNTIME_PATH": f"/tmp/pulse-{os.getuid()}",
        }

    async def start_stack(self):
        Path(self.save_dir).mkdir(parents=True, exist_ok=True)
        env = self._env()
        os.environ.update(env)

        # Shared tiny control files between overlay script, entry.py, and browser.
        for path in ("/tmp/vnm-external-links.log", "/tmp/vnm-mouse-visible"):
            if not Path(path).exists():
                Path(path).write_text("1" if path.endswith("mouse-visible") else "", encoding="ascii")
        self.write_frame_interval_file()

        # 1. Xvfb
        xvfb = await asyncio.create_subprocess_exec(
            "Xvfb", ":1", "-screen", "0", f"{self.width}x{self.height}x24",
            "+extension", "GLX", "+render", "-noreset",
            env=env, stdout=open("/tmp/xvfb.log", "ab"), stderr=asyncio.subprocess.STDOUT,
        )
        self.children.append(xvfb)
        for _ in range(60):
            if await self._run_cmd(["xdpyinfo", "-display", ":1"]) == 0:
                break
            await asyncio.sleep(0.25)
        else:
            raise RuntimeError("Xvfb did not become ready")

        # 2. PulseAudio at native 48 kHz
        pulse = await asyncio.create_subprocess_exec(
            "pulseaudio", "--daemonize=no", "--exit-idle-time=-1", "--disallow-exit",
            env=env, stdout=open("/tmp/pulse.log", "ab"), stderr=asyncio.subprocess.STDOUT,
        )
        self.children.append(pulse)
        for _ in range(60):
            if await self._run_cmd(["pactl", "info"], env) == 0:
                break
            await asyncio.sleep(0.25)
        await self._run_cmd([
            "pactl", "load-module", "module-null-sink",
            "sink_name=vnm_sink", "rate=48000", "channels=2",
        ], env)
        await self._run_cmd(["pactl", "set-default-sink", "vnm_sink"], env)
        await self._run_cmd(["pactl", "set-default-source", "vnm_sink.monitor"], env)

        # 3. Openbox without decorations
        Path("/tmp/openbox-vnm.xml").write_text(
            "<openbox_config><theme><name>Clearlooks</name></theme>"
            "<applications><application class='*'><decor>no</decor><position force='yes'><x>0</x><y>0</y></position></application></applications>"
            "</openbox_config>"
        )
        wm = await asyncio.create_subprocess_exec(
            "openbox", "--config-file", "/tmp/openbox-vnm.xml",
            env=env, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
        )
        self.children.append(wm)

        # 4. Game process
        script_path = Path("/game") / self.launch_script
        log_file = open("/tmp/vnm-game.log", "wb")
        game_env = {
            **env,
            "SDL_AUDIODRIVER": "pulseaudio",
            "PULSE_SINK": "vnm_sink",
            "PYTHONUNBUFFERED": "1",
            "SDL_VIDEO_CENTERED": "1",
            "LP_NUM_THREADS": os.environ.get("VNM_LP_THREADS", "4"),
            "RENPY_SEARCHPATH": os.environ.get("RENPY_SEARCHPATH", "/opt/vnm-config"),
        }
        if not script_path.is_file():
            log_file.write(f"Launch script missing: {script_path}\n".encode())
            log_file.close()
            Path("/tmp/vnm-game-exit-code").write_text("3")
        else:
            self.game_proc = await asyncio.create_subprocess_exec(
                str(script_path), "--savedir", self.save_dir,
                cwd="/game", env=game_env, stdout=log_file, stderr=asyncio.subprocess.STDOUT,
            )
            asyncio.create_task(self._watch_game(self.game_proc))
            asyncio.create_task(self._place_window())

        self.cursor_watcher = XCursorWatcher()
        self.ready = True
        logger.info("Native stack ready (%sx%s, script=%s)", self.width, self.height, self.launch_script)

    async def _watch_game(self, proc: asyncio.subprocess.Process):
        code = await proc.wait()
        Path("/tmp/vnm-game-exit-code").write_text(str(code))
        logger.info("Game process exited with code %s", code)

    async def _place_window(self):
        env = self._env()
        for _ in range(40):
            await asyncio.sleep(1)
            proc = await asyncio.create_subprocess_exec(
                "wmctrl", "-l", env=env,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
            )
            out, _ = await proc.communicate()
            for line in out.decode("utf-8", errors="replace").splitlines():
                parts = line.split(None, 3)
                if len(parts) >= 4 and parts[1] != "-1" and "openbox" not in parts[3].lower():
                    wid = parts[0]
                    await self._run_cmd(["wmctrl", "-i", "-r", wid, "-b", "remove,maximized_vert,maximized_horz"], env)
                    await self._run_cmd(["xdotool", "windowmove", wid, "0", "0", "windowactivate", wid], env)
                    return

    async def _cursor_loop(self, ws: web.WebSocketResponse):
        last_sent = None
        last_visible = None
        while not ws.closed:
            try:
                snap = self.cursor_watcher.snapshot() if self.cursor_watcher else None
                if snap is not None:
                    key = (snap["width"], snap["height"], snap["xhot"], snap["yhot"], snap["rgba"])
                    if key != last_sent or snap["visible"] != last_visible:
                        await ws.send_str(json.dumps(snap))
                        last_sent = key
                        last_visible = snap["visible"]
            except Exception:
                break
            await asyncio.sleep(0.04)

    async def _link_loop(self, ws: web.WebSocketResponse):
        path = Path("/tmp/vnm-external-links.log")
        try:
            pos = path.stat().st_size if path.exists() else 0
        except OSError:
            pos = 0
        while not ws.closed:
            try:
                size = path.stat().st_size if path.exists() else 0
                if size < pos:
                    pos = 0
                if size > pos:
                    with path.open("r", encoding="utf-8", errors="replace") as f:
                        f.seek(pos)
                        chunk = f.read()
                        pos = f.tell()
                    for line in chunk.splitlines():
                        url = line.strip()
                        if url.startswith(("http://", "https://")):
                            await ws.send_str(json.dumps({"type": "link", "url": url}))
            except Exception:
                pass
            await asyncio.sleep(0.4)

    def apply_tuning(self, msg: dict) -> dict:
        if "gameFps" in msg:
            try:
                self.game_fps = max(15, min(60, int(msg["gameFps"])))
            except Exception:
                pass
        if "captureFps" in msg:
            try:
                self.capture_fps = max(15, min(60, int(msg["captureFps"])))
            except Exception:
                pass
        if "autoBitrate" in msg:
            self.auto_bitrate = bool(msg["autoBitrate"])
        if "bitrateMbps" in msg:
            try:
                self.bitrate_bps = int(float(msg["bitrateMbps"]) * 1_000_000)
            except Exception:
                pass
        self.write_frame_interval_file()
        state = {
            "type": "tuning-ack",
            "gameFps": self.game_fps,
            "captureFps": self.capture_fps,
            "bitrateMbps": round(self.bitrate_bps / 1_000_000, 2),
            "autoBitrate": self.auto_bitrate,
        }
        return state

    async def handle_ws(self, request: web.Request) -> web.WebSocketResponse:
        token = request.query.get("token", "")
        if not self.signal_token or token != self.signal_token:
            ws = web.WebSocketResponse()
            await ws.prepare(request)
            await ws.close(code=4401, message=b"invalid token")
            return ws

        ws = web.WebSocketResponse(heartbeat=15, max_msg_size=16 * 1024 * 1024)
        await ws.prepare(request)

        if self.active_peer is not None:
            prev = self.active_peer
            try:
                await prev["ws"].close()
            except Exception:
                pass
            try:
                await prev["pc"].close()
            except Exception:
                pass
            await asyncio.sleep(0.2)
            self.active_peer = None

        pc = RTCPeerConnection(configuration=self._ice_config())
        max_cap_fps = max(60, session_state.capture_fps)
        video_track = RawVideoTrack(self.width, self.height, max_cap_fps)
        audio_track = PulseAudioTrack()
        audio_track.contentHint = "music"
        self.active_peer = {"ws": ws, "pc": pc}

        # DataChannel input (direct peer-to-peer, no supervisor WS relay for input).
        @pc.on("datachannel")
        def on_datachannel(channel):
            logger.info("DataChannel opened on server: %s", channel.label)
            @channel.on("message")
            def on_message(message):
                try:
                    data = json.loads(message.decode("utf-8") if isinstance(message, bytes) else message)
                    event = data.get("event") if data.get("type") == "input" else data
                    if isinstance(event, dict):
                        session_state.submit_input(event)
                except Exception as exc:
                    logger.debug("DataChannel input event error: %s", exc)

        caps = RTCRtpSender.getCapabilities("video").codecs
        h264_codecs = [c for c in caps if c.mimeType.lower() == "video/h264"]
        v_trans = pc.addTransceiver(video_track, direction="sendonly")
        if h264_codecs:
            v_trans.setCodecPreferences(h264_codecs)
        pc.addTransceiver(audio_track, direction="sendonly")

        async def on_closed_state():
            video_track.stop()
            audio_track.stop()
            try:
                await ws.close()
            except Exception:
                pass

        @pc.on("connectionstatechange")
        async def on_state_change():
            logger.info("Peer connection state: %s", pc.connectionState)
            if pc.connectionState in ("failed", "closed"):
                await on_closed_state()

        side_tasks = [
            asyncio.create_task(self._cursor_loop(ws)),
            asyncio.create_task(self._link_loop(ws)),
        ]
        try:
            async for msg in ws:
                if msg.type != web.WSMsgType.TEXT:
                    continue
                data = json.loads(msg.data)
                mtype = data.get("type")
                if mtype == "offer":
                    offer = RTCSessionDescription(sdp=data["sdp"], type="offer")
                    await pc.setRemoteDescription(offer)
                    answer = await pc.createAnswer()
                    await pc.setLocalDescription(answer)
                    await ws.send_str(json.dumps({"type": "answer", "sdp": pc.localDescription.sdp}))
                elif mtype == "tuning":
                    ack = self.apply_tuning(data)
                    await ws.send_str(json.dumps(ack))
                elif mtype == "input":
                    session_state.submit_input(data.get("event") or {})
        finally:
            for t in side_tasks:
                t.cancel()
            video_track.stop()
            audio_track.stop()
            try:
                await pc.close()
            except Exception:
                pass
            if self.active_peer and self.active_peer["pc"] is pc:
                self.active_peer = None
        return ws

    def _ice_config(self) -> RTCConfiguration:
        return RTCConfiguration(iceServers=[])


class XInputInjector:
    """X11 input injection via libX11/libXtst, serialized on one asyncio consumer."""

    KEY_ALIASES = {
        "ArrowUp": "Up", "ArrowDown": "Down", "ArrowLeft": "Left", "ArrowRight": "Right",
        "Control": "Control_L", "Shift": "Shift_L", "Alt": "Alt_L", "Meta": "Super_L",
        "Enter": "Return", " ": "space", "Esc": "Escape", "Backspace": "BackSpace",
        "CapsLock": "Caps_Lock", "PageUp": "Prior", "PageDown": "Next",
    }

    def __init__(self, width: int, height: int):
        self.x11 = ctypes.CDLL("libX11.so.6")
        self.x11.XInitThreads()
        self.xtst = ctypes.CDLL("libXtst.so.6")
        self.x11.XOpenDisplay.argtypes = [ctypes.c_char_p]
        self.x11.XOpenDisplay.restype = ctypes.c_void_p
        self.x11.XKeysymToKeycode.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
        self.x11.XKeysymToKeycode.restype = ctypes.c_ubyte
        self.x11.XStringToKeysym.argtypes = [ctypes.c_char_p]
        self.x11.XStringToKeysym.restype = ctypes.c_ulong
        self.x11.XFlush.argtypes = [ctypes.c_void_p]
        self.x11.XSync.argtypes = [ctypes.c_void_p, ctypes.c_int]
        self.x11.XCloseDisplay.argtypes = [ctypes.c_void_p]
        self.x11.XQueryPointer.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_uint)]
        self.x11.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
        self.x11.XDefaultRootWindow.restype = ctypes.c_ulong
        self.xtst.XTestFakeMotionEvent.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_ulong]
        self.xtst.XTestFakeButtonEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
        self.xtst.XTestFakeKeyEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
        self.dpy = None
        self.btn_dpy = None
        self.width = width
        self.height = height

    def ensure_dpy(self):
        if not self.dpy:
            self.dpy = self.x11.XOpenDisplay(os.environ.get("DISPLAY", ":1").encode())
        return self.dpy

    def _motion(self, nx: float, ny: float) -> None:
        nx = min(max(float(nx), 0.0), 1.0)
        ny = min(max(float(ny), 0.0), 1.0)
        self.xtst.XTestFakeMotionEvent(self.dpy, -1, int(nx * self.width), int(ny * self.height), 0)

    async def async_handle(self, event: dict):
        if not self.ensure_dpy():
            return
        kind = event.get("kind")
        if kind == "mousemove":
            if "nx" in event and "ny" in event:
                self._motion(event["nx"], event["ny"])
                self.x11.XFlush(self.dpy)
        elif kind in ("mousedown", "mouseup"):
            dpy = self.btn_dpy or self.dpy
            if kind == "mousedown":
                if self.btn_dpy:
                    self.x11.XCloseDisplay(self.btn_dpy)
                self.btn_dpy = self.x11.XOpenDisplay(os.environ.get("DISPLAY", ":1").encode())
                dpy = self.btn_dpy or self.dpy
            if "nx" in event and "ny" in event:
                nx = min(max(float(event.get("nx", 0.0)), 0.0), 1.0)
                ny = min(max(float(event.get("ny", 0.0)), 0.0), 1.0)
                self.xtst.XTestFakeMotionEvent(dpy, -1, int(nx * self.width), int(ny * self.height), 0)
                self.x11.XSync(dpy, 0)
                if kind == "mousedown":
                    await asyncio.sleep(0.01)
            btn = int(event.get("button", 1))
            if 1 <= btn <= 5:
                ret = self.xtst.XTestFakeButtonEvent(dpy, btn, 1 if kind == "mousedown" else 0, 0)
                self.x11.XSync(self.dpy, 0)
                root = self.x11.XDefaultRootWindow(self.dpy)
                rr = ctypes.c_ulong(); cr = ctypes.c_ulong(); rx = ctypes.c_int(); ry = ctypes.c_int(); wx = ctypes.c_int(); wy = ctypes.c_int(); mask = ctypes.c_uint()
                self.x11.XQueryPointer(dpy, root, ctypes.byref(rr), ctypes.byref(cr), ctypes.byref(rx), ctypes.byref(ry), ctypes.byref(wx), ctypes.byref(wy), ctypes.byref(mask))
                if kind == "mouseup":
                    self.x11.XSync(dpy, 0)
                    if self.btn_dpy:
                        self.x11.XCloseDisplay(self.btn_dpy)
                        self.btn_dpy = None
        elif kind == "wheel":
            delta = float(event.get("deltaY", 0))
            if delta:
                btn = 4 if delta < 0 else 5
                self.xtst.XTestFakeButtonEvent(self.dpy, btn, 1, 0)
                self.xtst.XTestFakeButtonEvent(self.dpy, btn, 0, 0)
                self.x11.XFlush(self.dpy)
        elif kind in ("keydown", "keyup"):
            key = str(event.get("key", ""))
            mapped = self.KEY_ALIASES.get(key, key)
            keysym = self.x11.XStringToKeysym(mapped.encode("utf-8", errors="ignore")) if mapped else 0
            if keysym:
                keycode = self.x11.XKeysymToKeycode(self.dpy, keysym)
                if keycode:
                    self.xtst.XTestFakeKeyEvent(self.dpy, int(keycode), 1 if kind == "keydown" else 0, 0)
                    self.x11.XFlush(self.dpy)


session_state = NativeSession()
input_injector = XInputInjector(session_state.width, session_state.height)


async def healthz(request: web.Request) -> web.Response:
    return web.json_response({
        "ok": session_state.ready,
        "resolution": f"{session_state.width}x{session_state.height}",
        "gameExitCode": Path("/tmp/vnm-game-exit-code").read_text().strip() if Path("/tmp/vnm-game-exit-code").exists() else None,
    })


async def main():
    app = web.Application()
    app.router.add_get("/healthz", healthz)
    app.router.add_get("/ws", session_state.handle_ws)
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "0.0.0.0", 8080)
    await site.start()

    await session_state.start_stack()
    session_state.loop = asyncio.get_running_loop()
    session_state.input_queue = asyncio.Queue(maxsize=2000)
    asyncio.create_task(session_state.run_input_consumer())

    stop_event = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            loop.add_signal_handler(sig, stop_event.set)
        except NotImplementedError:
            pass
    await stop_event.wait()
    await runner.cleanup()


ICE_UDP_PORT = int(os.environ.get("ICE_UDP_PORT", "10000"))
_orig_datagram_endpoint = asyncio.BaseEventLoop.create_datagram_endpoint


async def _fixed_datagram_endpoint(self, protocol_factory, local_addr=None, *args, **kwargs):
    if local_addr and local_addr[1] == 0 and local_addr[0] not in ("224.0.0.251", "ff02::fb"):
        try:
            return await _orig_datagram_endpoint(
                self, protocol_factory, local_addr=(local_addr[0], ICE_UDP_PORT), *args, **kwargs
            )
        except OSError:
            pass
    return await _orig_datagram_endpoint(self, protocol_factory, local_addr=local_addr, *args, **kwargs)


asyncio.BaseEventLoop.create_datagram_endpoint = _fixed_datagram_endpoint


if __name__ == "__main__":
    asyncio.run(main())
