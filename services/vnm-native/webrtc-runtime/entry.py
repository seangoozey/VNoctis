"""In-container native game launcher + WebRTC (H.264 video / Opus audio) server.

Runs Xvfb (software OpenGL via Mesa/llvmpipe), Openbox, PulseAudio (48 kHz null
sink), and the game's own Linux binary. Exposes an authenticated WebSocket
signaling endpoint (non-trickle SDP offer/answer + XTest input events) and a
health endpoint. Video is captured via ffmpeg x11grab as yuv420p and encoded with
hardware NVENC (h264_nvenc) when available, falling back to libx264 ultrafast.
Audio is captured from PulseAudio's null-sink monitor and encoded as music-mode
Opus in the same RTCPeerConnection for native browser A/V synchronization.

Only ONE peer connection is served at a time per container: a new peer closes the
previous one so capture/encode resources never stack across reconnects.
"""

from __future__ import annotations

import asyncio
import ctypes
import fractions
from fractions import Fraction
import glob
import json
import logging
import os
from pathlib import Path
import re
import signal
import subprocess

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


def _preload_gpu_libs() -> None:
    """Preload CUDA / NVENC shared libs (WSL2 mounts them outside default ld paths)."""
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
        codec.options = {"preset": "p1", "tune": "ll", "zerolatency": "1", "rc": "vbr"}
        codec.open()
        codec.encode(av.VideoFrame.from_ndarray(np.zeros((270, 320), dtype=np.uint8), format="yuv420p"))
        return True
    except Exception as exc:
        logger.info("NVENC unavailable, falling back to libx264: %s", exc)
        return False


USE_NVENC = _probe_nvenc()
logger.info("Video encoder selected: %s", "h264_nvenc (GPU)" if USE_NVENC else "libx264 (CPU)")


class CrispH264Encoder(h264_codec.H264Encoder):
    """H.264 encoder that avoids x264-medium default and never resets on REMB jitter."""

    def _encode_frame(self, frame, *, force_keyframe, target_bitrate):
        if self.codec and (frame.width != self.codec.width or frame.height != self.codec.height):
            self.reset()
        frame.pict_type = av.video.frame.PictureType.I if force_keyframe else av.video.frame.PictureType.NONE
        if self.codec is None:
            self.codec = av.CodecContext.create("h264_nvenc" if USE_NVENC else "libx264", "w")
            self.codec.width = frame.width
            self.codec.height = frame.height
            self.codec.pix_fmt = "yuv420p"
            self.codec.framerate = fractions.Fraction(h264_codec.MAX_FRAME_RATE, 1)
            self.codec.time_base = fractions.Fraction(1, h264_codec.MAX_FRAME_RATE)
            if USE_NVENC:
                self.codec.bit_rate = VIDEO_BITRATE
                self.codec.profile = "High"
                self.codec.options = {
                    "preset": "p1",
                    "tune": "ll",
                    "zerolatency": "1",
                    "rc": "vbr",
                }
            else:
                # Constant-quality ultrafast fallback (independent of REMB estimates).
                self.codec.options = {
                    "preset": "ultrafast",
                    "tune": "zerolatency",
                    "crf": "20",
                }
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
    """Hard-stop a capture subprocess and unblock any threads reading its pipe."""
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
    kind = "video"

    def __init__(self, width: int, height: int, fps: int):
        super().__init__()
        self.width = width
        self.height = height
        self.fps = fps
        self.frame_bytes = width * height * 3 // 2
        self._pts = 0
        self._pts_step = 90000 // fps
        self._closed = False
        self.proc = subprocess.Popen(
            [
                "ffmpeg", "-loglevel", "error",
                "-threads", "1", "-filter_threads", "1",
                "-f", "x11grab", "-draw_mouse", "0",
                "-video_size", f"{width}x{height}", "-framerate", str(fps),
                "-i", ":1.0",
                "-pix_fmt", "yuv420p", "-f", "rawvideo", "pipe:1",
            ],
            stdout=subprocess.PIPE,
            bufsize=self.frame_bytes * 4,
        )

    async def recv(self):
        if self._closed:
            raise MediaStreamError("Video track closed")
        loop = asyncio.get_running_loop()
        raw = await loop.run_in_executor(None, self._read_exact, self.frame_bytes)
        if raw is None or self._closed:
            raise MediaStreamError("Video stream ended")
        arr = np.frombuffer(raw, dtype=np.uint8).reshape((self.height * 3 // 2, self.width))
        frame = av.VideoFrame.from_ndarray(arr, format="yuv420p")
        frame.pts = self._pts
        frame.time_base = Fraction(1, 90000)
        self._pts += self._pts_step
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


class PulseAudioTrack(MediaStreamTrack):
    kind = "audio"

    def __init__(self):
        super().__init__()
        self._pts = 0
        self._closed = False
        self.bytes_per_frame = int(48000 * 0.02) * 4  # 20 ms stereo s16le @ 48 kHz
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


class NativeSession:
    def __init__(self):
        self.width, self.height = parse_resolution(os.environ.get("GAME_RESOLUTION", "1280x720"))
        self.fps = int(os.environ.get("GAME_VIDEO_FPS", "30"))
        self.save_dir = os.environ.get("GAME_SAVE_DIR", "/saves/default/game")
        self.launch_script = os.path.basename(os.environ.get("GAME_LAUNCH_SCRIPT", ""))
        self.signal_token = os.environ.get("SIGNAL_TOKEN", "")
        self.game_proc: asyncio.subprocess.Process | None = None
        self.ready = False
        self.children: list[asyncio.subprocess.Process] = []
        self.active_peer: dict | None = None

    async def _run_cmd(self, args: list[str], env: dict | None = None) -> int:
        proc = await asyncio.create_subprocess_exec(
            *args,
            env=env or self._env(),
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.DEVNULL,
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

        # 1. Xvfb with GLX (llvmpipe software OpenGL, bounded worker thread count).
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

        # 2. PulseAudio with explicit 48 kHz null sink + monitor (no double resampling).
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

        # 3. Window manager (Openbox, no decorations, windows placed at 0,0).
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

        # 4. Native game process.
        script_path = Path("/game") / self.launch_script
        log_file = open("/tmp/vnm-game.log", "wb")
        game_env = {
            **env,
            "SDL_AUDIODRIVER": "pulseaudio",
            "PULSE_SINK": "vnm_sink",
            "PYTHONUNBUFFERED": "1",
            "SDL_VIDEO_CENTERED": "1",
            "LP_NUM_THREADS": os.environ.get("VNM_LP_THREADS", "4"),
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

    def _ice_config(self) -> RTCConfiguration:
        return RTCConfiguration(iceServers=[])

    async def handle_ws(self, request: web.Request) -> web.WebSocketResponse:
        token = request.query.get("token", "")
        if not self.signal_token or token != self.signal_token:
            ws = web.WebSocketResponse()
            await ws.prepare(request)
            await ws.close(code=4401, message=b"invalid token")
            return ws

        ws = web.WebSocketResponse(heartbeat=15)
        await ws.prepare(request)

        # Single-peer policy: closing a new player replaces any stale capture session.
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
        video_track = RawVideoTrack(self.width, self.height, self.fps)
        audio_track = PulseAudioTrack()
        audio_track.contentHint = "music"
        self.active_peer = {"ws": ws, "pc": pc}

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

        try:
            async for msg in ws:
                if msg.type != web.WSMsgType.TEXT:
                    continue
                data = json.loads(msg.data)
                if data.get("type") == "offer":
                    offer = RTCSessionDescription(sdp=data["sdp"], type="offer")
                    await pc.setRemoteDescription(offer)
                    answer = await pc.createAnswer()
                    await pc.setLocalDescription(answer)
                    await ws.send_str(json.dumps({"type": "answer", "sdp": pc.localDescription.sdp}))
                elif data.get("type") == "input":
                    try:
                        input_injector.handle(data.get("event") or {})
                    except Exception as exc:
                        logger.warning("Input event failed: %s", exc)
        finally:
            video_track.stop()
            audio_track.stop()
            try:
                await pc.close()
            except Exception:
                pass
            if self.active_peer and self.active_peer["pc"] is pc:
                self.active_peer = None
        return ws


class XInputInjector:
    """Low-overhead X11 input injection via libX11/libXtst (no per-event subprocesses)."""

    KEY_ALIASES = {
        "ArrowUp": "Up", "ArrowDown": "Down", "ArrowLeft": "Left", "ArrowRight": "Right",
        "Control": "Control_L", "Shift": "Shift_L", "Alt": "Alt_L", "Meta": "Super_L",
        "Enter": "Return", " ": "space", "Esc": "Escape", "Backspace": "BackSpace",
        "CapsLock": "Caps_Lock", "PageUp": "Prior", "PageDown": "Next",
    }

    def __init__(self, width: int, height: int):
        self.ctypes = ctypes
        self.x11 = ctypes.CDLL("libX11.so.6")
        self.xtst = ctypes.CDLL("libXtst.so.6")
        self.x11.XOpenDisplay.argtypes = [ctypes.c_char_p]
        self.x11.XOpenDisplay.restype = ctypes.c_void_p
        self.x11.XKeysymToKeycode.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
        self.x11.XKeysymToKeycode.restype = ctypes.c_ubyte
        self.x11.XStringToKeysym.argtypes = [ctypes.c_char_p]
        self.x11.XStringToKeysym.restype = ctypes.c_ulong
        self.x11.XFlush.argtypes = [ctypes.c_void_p]
        self.xtst.XTestFakeMotionEvent.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_ulong]
        self.xtst.XTestFakeButtonEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
        self.xtst.XTestFakeKeyEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
        self.dpy = None
        self.width = width
        self.height = height

    def ensure_dpy(self):
        if not self.dpy:
            self.dpy = self.x11.XOpenDisplay(os.environ.get("DISPLAY", ":1").encode())
        return self.dpy

    def handle(self, event: dict):
        if not self.ensure_dpy():
            return
        kind = event.get("kind")
        if kind == "mousemove":
            nx = min(max(float(event.get("nx", 0.0)), 0.0), 1.0)
            ny = min(max(float(event.get("ny", 0.0)), 0.0), 1.0)
            self.xtst.XTestFakeMotionEvent(self.dpy, -1, int(nx * self.width), int(ny * self.height), 0)
        elif kind in ("mousedown", "mouseup"):
            btn = int(event.get("button", 1))
            if 1 <= btn <= 5:
                self.xtst.XTestFakeButtonEvent(self.dpy, btn, 1 if kind == "mousedown" else 0, 0)
        elif kind == "wheel":
            delta = float(event.get("deltaY", 0))
            if delta:
                btn = 4 if delta < 0 else 5
                self.xtst.XTestFakeButtonEvent(self.dpy, btn, 1, 0)
                self.xtst.XTestFakeButtonEvent(self.dpy, btn, 0, 0)
        elif kind in ("keydown", "keyup"):
            key = str(event.get("key", ""))
            mapped = self.KEY_ALIASES.get(key, key)
            keysym = self.x11.XStringToKeysym(mapped.encode("utf-8", errors="ignore")) if mapped else 0
            if keysym:
                keycode = self.x11.XKeysymToKeycode(self.dpy, keysym)
                if keycode:
                    self.xtst.XTestFakeKeyEvent(self.dpy, int(keycode), 1 if kind == "keydown" else 0, 0)
        else:
            return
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

    stop_event = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            loop.add_signal_handler(sig, stop_event.set)
        except NotImplementedError:
            pass
    await stop_event.wait()
    await runner.cleanup()


# Bind aiortc/aioice ICE UDP sockets to a fixed container port so supervisor can
# publish that exact UDP port on 127.0.0.1 and rewrite SDP host candidates.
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
