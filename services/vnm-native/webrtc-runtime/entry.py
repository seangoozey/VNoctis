"""In-container native game launcher + WebRTC (H.264 video / Opus audio) server.

Runs Xvfb (Mesa/llvmpipe OpenGL, or VirtualGL EGL GPU rendering composited into
Xvfb when VNM_GL_MODE=vgl), Openbox, PulseAudio (48 kHz null sink), and the game's
native Linux binary. Exposes a health endpoint and an authenticated WS signaling
endpoint (non-trickle SDP offer/answer, XTest input on the ordered WS channel, and
safe live render-FPS tuning via an interval file).

Video: direct X11 XGetSubImage capture by default (VNM_VIDEO_CAPTURE=direct, with
ffmpeg x11grab fallback/option) -> hardware NVENC (h264_nvenc, zero lookahead buffer,
forced-idr so PLI/context-start keyframes are true IDRs with in-band SPS/PPS).
Bitrate is FIXED for the lifetime of an encoder context: never rebuilt on REMB
estimates (resetting NVENC without IDR was the root cause of 8-12 s decoder freezes).
Audio: PulseAudio monitor -> music-mode Opus (application=audio, 160 kbps VBR).
Custom styled cursor shape + hotspot streamed from XFixes when it changes so the
browser can draw the game's own cursor art at local pointer speed.

Only ONE peer connection is served at a time per container: a new peer closes the
previous one so capture/encode resources never stack across reconnects.
"""

from __future__ import annotations

import asyncio
import base64
from concurrent.futures import ThreadPoolExecutor
import ctypes
from fractions import Fraction
import fractions
import glob
import json
import logging
import os
from pathlib import Path
import random
import re
import shutil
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
VIDEO_FPS = max(15, min(60, int(os.environ.get("GAME_VIDEO_FPS", "30"))))

# Zero internal frame holdback (1 input frame -> 1 packet immediately), and
# forced-idr makes PictureType.I emit NAL type 5 (IDR) + SPS/PPS instead of an
# open-GOP non-IDR I-slice that references wiped decoder state.
NVENC_OPTIONS = {
    "preset": "p1",
    "tune": "ull",
    "zerolatency": "1",
    "rc": "vbr",
    "delay": "0",
    "rc-lookahead": "0",
    "bf": "0",
    "forced-idr": "1",
    "spatial-aq": "1",
}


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
    """Low-latency H.264 encoder: fixed bitrate per context, true IDR on request.

    Never rebuilds the NVENC context on REMB target_bitrate changes — doing so
    invalidated Chrome's reference frames mid-stream and froze playback until the
    next periodic keyframe. PLI keyframe requests now emit genuine IDRs.
    """

    def _encode_frame(self, frame, *, force_keyframe, target_bitrate):
        if self.codec and (frame.width != self.codec.width or frame.height != self.codec.height):
            self.reset()
            force_keyframe = True
        if self.codec is None:
            force_keyframe = True  # first frame from a fresh context is always IDR
        frame.pict_type = av.video.frame.PictureType.I if force_keyframe else av.video.frame.PictureType.NONE
        if self.codec is None:
            self.codec = av.CodecContext.create("h264_nvenc" if USE_NVENC else "libx264", "w")
            self.codec.width = frame.width
            self.codec.height = frame.height
            self.codec.pix_fmt = "yuv420p"
            self.codec.framerate = fractions.Fraction(VIDEO_FPS, 1)
            # 90 kHz codec time_base matches RTP clock 1:1 so real capture-time PTS
            # (variable micro/millisecond deltas) are never rounded to whole frame ticks.
            self.codec.time_base = fractions.Fraction(1, 90000)
            self.codec.gop_size = 2 * VIDEO_FPS  # 2s periodic IDR backstop at any fps
            if USE_NVENC:
                self.codec.bit_rate = VIDEO_BITRATE
                self.codec.profile = "High"
                self.codec.options = dict(NVENC_OPTIONS)
            else:
                self.codec.options = {"preset": "ultrafast", "tune": "zerolatency", "crf": "20"}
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
        proc.kill()
    except Exception:
        pass
    try:
        if proc.stdout:
            proc.stdout.close()
    except Exception:
        pass
    try:
        proc.wait(timeout=2)
    except Exception:
        pass


class RawVideoTrack(MediaStreamTrack):
    """Pipe-paced x11grab track (proven 54938ee design).

    Blocking reads on ffmpeg's -framerate output self-clock aiortc's sender loop
    with exact fixed-pt steps; no non-blocking drain loop or wall-clock pts jitter.
    """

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


class DirectX11VideoTrack(MediaStreamTrack):
    """In-process X11 XGetSubImage capture (no ffmpeg subprocess, no pipe backlog).

    Paces delivery to target FPS in recv(), sleeps until the frame's target slot,
    then captures the freshest Xvfb root pixels on demand via XGetSubImage into a
    preallocated buffer and converts BGRA -> yuv420p via PyAV/libswscale (same
    BT.601 color matrix as ffmpeg -pix_fmt yuv420p). Dedicated single-worker
    executor runs X calls on one consistent thread, off the asyncio loop.
    """

    kind = "video"

    class _XImage(ctypes.Structure):
        _fields_ = [
            ("width", ctypes.c_int), ("height", ctypes.c_int),
            ("xoffset", ctypes.c_int), ("format", ctypes.c_int),
            ("data", ctypes.c_void_p),
            ("byte_order", ctypes.c_int), ("bitmap_unit", ctypes.c_int),
            ("bitmap_bit_order", ctypes.c_int), ("bitmap_pad", ctypes.c_int),
            ("depth", ctypes.c_int), ("bytes_per_line", ctypes.c_int),
            ("bits_per_pixel", ctypes.c_int),
            ("red_mask", ctypes.c_ulong), ("green_mask", ctypes.c_ulong), ("blue_mask", ctypes.c_ulong),
            ("obdata", ctypes.c_void_p),
        ]

    def __init__(self, width: int, height: int, fps: int):
        super().__init__()
        self.width = width
        self.height = height
        self.fps = fps
        self._interval = 1.0 / max(1, fps)
        self._next_deadline: float | None = None
        self._t_origin: float | None = None
        self._last_pts = -1
        self._closed = False
        self._frames_done = 0
        self._cap_acc_ms = 0.0
        self._cap_max_ms = 0.0

        self.x11 = ctypes.CDLL("libX11.so.6")
        self.libc = ctypes.CDLL("libc.so.6")
        x11 = self.x11
        x11.XOpenDisplay.argtypes = [ctypes.c_char_p]
        x11.XOpenDisplay.restype = ctypes.c_void_p
        x11.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
        x11.XDefaultRootWindow.restype = ctypes.c_ulong
        x11.XDefaultScreen.argtypes = [ctypes.c_void_p]
        x11.XDefaultScreen.restype = ctypes.c_int
        x11.XDefaultVisual.argtypes = [ctypes.c_void_p, ctypes.c_int]
        x11.XDefaultVisual.restype = ctypes.c_void_p
        x11.XDefaultDepth.argtypes = [ctypes.c_void_p, ctypes.c_int]
        x11.XDefaultDepth.restype = ctypes.c_int
        x11.XSync.argtypes = [ctypes.c_void_p, ctypes.c_int]
        x11.XCreateImage.argtypes = [
            ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint, ctypes.c_int,
            ctypes.c_int, ctypes.c_char_p, ctypes.c_uint, ctypes.c_uint, ctypes.c_int, ctypes.c_int,
        ]
        x11.XCreateImage.restype = ctypes.POINTER(self._XImage)
        x11.XGetSubImage.argtypes = [
            ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_int,
            ctypes.c_uint, ctypes.c_uint, ctypes.c_ulong, ctypes.c_int,
            ctypes.POINTER(self._XImage), ctypes.c_int, ctypes.c_int,
        ]
        x11.XGetSubImage.restype = ctypes.POINTER(self._XImage)
        x11.XFree.argtypes = [ctypes.c_void_p]
        x11.XCloseDisplay.argtypes = [ctypes.c_void_p]
        self.libc.malloc.argtypes = [ctypes.c_size_t]
        self.libc.malloc.restype = ctypes.c_void_p
        self.libc.free.argtypes = [ctypes.c_void_p]

        self.dpy = x11.XOpenDisplay(b":1")
        if not self.dpy:
            raise RuntimeError("DirectX11VideoTrack: could not open X display :1")
        root = x11.XDefaultRootWindow(self.dpy)
        self.root = root
        visual = x11.XDefaultVisual(self.dpy, x11.XDefaultScreen(self.dpy))
        depth = x11.XDefaultDepth(self.dpy, x11.XDefaultScreen(self.dpy))
        self.ximg = x11.XCreateImage(self.dpy, visual, depth, 2, 0, None, width, height, 32, 0)
        if not self.ximg:
            x11.XCloseDisplay(self.dpy)
            raise RuntimeError("DirectX11VideoTrack: XCreateImage failed")
        self.bpl = int(self.ximg.contents.bytes_per_line)
        self.buf_size = self.bpl * height
        self.buf_ptr = self.libc.malloc(self.buf_size)
        if not self.buf_ptr:
            raise RuntimeError("DirectX11VideoTrack: buffer allocation failed")
        self.ximg.contents.data = self.buf_ptr
        self._executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="x11cap")
        logger.info("DirectX11VideoTrack started %dx%d @ %d fps (in-process XGetSubImage, zero pipe backlog)", width, height, fps)

    def _capture_and_convert(self):
        import time
        x11 = self.x11
        t0 = time.perf_counter()
        res = x11.XGetSubImage(self.dpy, self.root, 0, 0, self.width, self.height, 0xFFFFFFFFFFFFFFFF, 2, self.ximg, 0, 0)
        x11.XSync(self.dpy, 0)
        t_snap = time.perf_counter()  # pixels snapshot complete on X server
        if not res:
            raise RuntimeError("XGetSubImage failed")
        raw = np.ctypeslib.as_array((ctypes.c_uint8 * self.buf_size).from_address(self.buf_ptr)).reshape(self.height, self.bpl)[:, :self.width * 4].reshape(self.height, self.width, 4)
        yuv = av.VideoFrame.from_ndarray(np.ascontiguousarray(raw), format="bgra").reformat(format="yuv420p")
        t1 = time.perf_counter()
        return yuv, (t1 - t0) * 1000.0, t_snap

    async def recv(self):
        import time
        if self._closed:
            raise MediaStreamError("Video track closed")
        # Fixed-rate delivery schedule; skip missed slots rather than burst-catch-up.
        now = time.monotonic()
        if self._next_deadline is None:
            self._next_deadline = now + self._interval
            target = now
        else:
            target = self._next_deadline
            self._next_deadline += self._interval
            if now > self._next_deadline + self._interval:
                self._next_deadline = now + self._interval
                target = now
        wait = target - time.monotonic()
        if wait > 0:
            await asyncio.sleep(wait)
        if self._closed:
            raise MediaStreamError("Video track closed")

        loop = asyncio.get_running_loop()
        yuv, cap_ms, t_snap = await loop.run_in_executor(self._executor, self._capture_and_convert)
        # RTP timestamps must track REAL capture wall-clock time, not emitted-frame count.
        # aiortc maps RTP timestamps directly from frame.pts while RTCP SRs use real time;
        # a rigid counter lies on skipped slots/sleep overshoot and makes Chrome's playout
        # estimator inflate its target buffer depth by whole frame periods.
        if self._t_origin is None:
            self._t_origin = t_snap
        pts = int(round((t_snap - self._t_origin) * 90000.0))
        if pts <= self._last_pts:
            pts = self._last_pts + 1
        self._last_pts = pts
        yuv.pts = pts
        yuv.time_base = Fraction(1, 90000)

        self._frames_done += 1
        self._cap_acc_ms += cap_ms
        if cap_ms > self._cap_max_ms:
            self._cap_max_ms = cap_ms
        if self._frames_done >= 150:
            logger.info(
                "DirectX11VideoTrack window=150 capture+convert avg=%.2f ms max=%.2f ms",
                self._cap_acc_ms / self._frames_done, self._cap_max_ms,
            )
            self._frames_done = 0
            self._cap_acc_ms = 0.0
            self._cap_max_ms = 0.0
        return yuv

    def stop(self):
        if self._closed:
            return
        self._closed = True
        super().stop()
        try:
            # Wait for any in-flight X call on our dedicated thread to finish before
            # touching XImage / closing display (safe teardown, runs once on close).
            self._executor.shutdown(wait=True, cancel_futures=True)
        except Exception:
            pass
        try:
            if self.ximg:
                self.ximg.contents.data = None
                self.x11.XFree(self.ximg)
                self.ximg = None
            if self.buf_ptr:
                self.libc.free(self.buf_ptr)
                self.buf_ptr = None
            if self.dpy:
                self.x11.XCloseDisplay(self.dpy)
                self.dpy = None
        except Exception:
            pass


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


class ResponsivenessProbe:
    """Tiny override-redirect topmost X window (48x48 at 0,0) toggled white/black.

    Mapped only during an active benchmark and unmapped on stop/disconnect, so it
    never permanently covers game pixels. Toggling pure white/black luma is easy
    for the browser to detect via VideoFrame sampling of the <video> element, giving
    a game-agnostic, client-clock-measured glass-to-glass latency without needing
    clock synchronization between server and browser.
    """

    SIZE = 48
    CW_OVERRIDE_REDIRECT = 1 << 9
    CW_EVENT_MASK = 1 << 11

    def __init__(self):
        self.x11 = ctypes.CDLL("libX11.so.6")

        class XSetWindowAttributes(ctypes.Structure):
            _fields_ = [
                ("background_pixmap", ctypes.c_ulong),
                ("background_pixel", ctypes.c_ulong),
                ("border_pixmap", ctypes.c_ulong),
                ("border_pixel", ctypes.c_ulong),
                ("bit_gravity", ctypes.c_int),
                ("win_gravity", ctypes.c_int),
                ("backing_store", ctypes.c_int),
                ("backing_planes", ctypes.c_ulong),
                ("backing_pixel", ctypes.c_ulong),
                ("save_under", ctypes.c_int),
                ("event_mask", ctypes.c_long),
                ("do_not_propagate_mask", ctypes.c_long),
                ("override_redirect", ctypes.c_int),
                ("colormap", ctypes.c_ulong),
                ("cursor", ctypes.c_ulong),
            ]

        self.attr_struct = XSetWindowAttributes
        self.x11.XOpenDisplay.argtypes = [ctypes.c_char_p]
        self.x11.XOpenDisplay.restype = ctypes.c_void_p
        self.x11.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
        self.x11.XDefaultRootWindow.restype = ctypes.c_ulong
        self.x11.XCreateSimpleWindow.argtypes = [
            ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_int,
            ctypes.c_uint, ctypes.c_uint, ctypes.c_uint, ctypes.c_ulong, ctypes.c_ulong,
        ]
        self.x11.XCreateSimpleWindow.restype = ctypes.c_ulong
        self.x11.XChangeWindowAttributes.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_void_p]
        self.x11.XSetWindowBackground.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong]
        self.x11.XClearWindow.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
        self.x11.XMapRaised.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
        self.x11.XUnmapWindow.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
        self.x11.XFlush.argtypes = [ctypes.c_void_p]

        self.dpy = self.x11.XOpenDisplay(b":1")
        self.win = None
        self.mapped = False
        self._last_want = 1

    def _ensure_window(self):
        if self.win or not self.dpy:
            return
        root = self.x11.XDefaultRootWindow(self.dpy)
        self.win = self.x11.XCreateSimpleWindow(self.dpy, root, 0, 0, self.SIZE, self.SIZE, 0, 0xFFFFFF, 0xFFFFFF)
        attrs = self.attr_struct()
        attrs.override_redirect = 1
        attrs.event_mask = 0
        self.x11.XChangeWindowAttributes(
            self.dpy, self.win, self.CW_OVERRIDE_REDIRECT | self.CW_EVENT_MASK, ctypes.byref(attrs)
        )

    def set_level(self, want: int) -> float:
        """Paint probe window white (want=1) or black (want=0); return draw+flush ms."""
        import time
        self._ensure_window()
        if not self.dpy or not self.win:
            return 0.0
        self._last_want = 1 if want else 0
        t0 = time.perf_counter()
        pixel = 0xFFFFFF if self._last_want else 0x000000
        self.x11.XSetWindowBackground(self.dpy, self.win, pixel)
        self.x11.XClearWindow(self.dpy, self.win)
        if not self.mapped:
            self.x11.XMapRaised(self.dpy, self.win)
            self.mapped = True
        self.x11.XFlush(self.dpy)
        t1 = time.perf_counter()
        return (t1 - t0) * 1000.0

    def hide(self) -> None:
        if self.dpy and self.win and self.mapped:
            try:
                self.x11.XUnmapWindow(self.dpy, self.win)
                self.x11.XFlush(self.dpy)
            except Exception:
                pass
            self.mapped = False


class NativeSession:
    def __init__(self):
        self.width, self.height = parse_resolution(os.environ.get("GAME_RESOLUTION", "1280x720"))
        self.game_fps = int(os.environ.get("GAME_VIDEO_FPS", "30"))
        self.capture_mode = os.environ.get("VNM_VIDEO_CAPTURE", "direct")
        self.gl_mode = os.environ.get("VNM_GL_MODE", "cpu").strip().lower()
        if self.gl_mode not in ("cpu", "vgl"):
            self.gl_mode = "cpu"
        self.vgl_display = os.environ.get("VNM_VGL_DISPLAY", "egl0").strip() or "egl0"
        self.vgl_compress = os.environ.get("VNM_VGL_COMPRESS", "proxy").strip() or "proxy"
        self.gl_renderer: str | None = None
        self.gl_detail = ""
        try:
            self.bench_test_lag_ms = max(0.0, float(os.environ.get("VNM_BENCH_TEST_LAG_MS", "0") or 0))
        except ValueError:
            self.bench_test_lag_ms = 0.0
        try:
            self.bench_test_drop_pct = max(0.0, min(100.0, float(os.environ.get("VNM_BENCH_TEST_DROP_PCT", "0") or 0)))
        except ValueError:
            self.bench_test_drop_pct = 0.0
        self.save_dir = os.environ.get("GAME_SAVE_DIR", "/saves/default/game")
        self.game_dir = os.environ.get("GAME_DIR", "/game") or "/game"
        self.launch_script = os.path.basename(os.environ.get("GAME_LAUNCH_SCRIPT", ""))
        self.patch_count = 0
        self.signal_token = os.environ.get("SIGNAL_TOKEN", "")
        self.game_proc: asyncio.subprocess.Process | None = None
        self.ready = False
        self.children: list[asyncio.subprocess.Process] = []
        self.active_peer: dict | None = None
        self.stop_event: asyncio.Event | None = None
        self.cursor_watcher: XCursorWatcher | None = None
        self.probe: ResponsivenessProbe | None = None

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

    def _vgl_env(self, base_env: dict) -> dict:
        venv = {
            **base_env,
            "__GLX_VENDOR_LIBRARY_NAME": "nvidia",
            "VGL_LOGO": "0",
            "VGL_COMPRESS": self.vgl_compress,
        }
        nvidia_egl = "/usr/share/glvnd/egl_vendor.d/10_nvidia.json"
        if os.path.exists(nvidia_egl):
            venv["__EGL_VENDOR_LIBRARY_FILENAMES"] = nvidia_egl
        return venv

    async def _glx_renderer_for_env(self, gl_env: dict, timeout: float = 15.0) -> tuple[int, str, str]:
        proc = await asyncio.create_subprocess_exec(
            "glxinfo", "-B", env=gl_env,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT,
        )
        try:
            out, _ = await asyncio.wait_for(proc.communicate(), timeout=timeout)
        except asyncio.TimeoutError:
            proc.kill()
            await proc.communicate()
            return -1, "", "glxinfo timed out"
        text = out.decode("utf-8", errors="replace")
        m = re.search(r"OpenGL renderer string:\s*(.+)", text)
        renderer = m.group(1).strip() if m else ""
        tail = " | ".join(line.strip() for line in text.splitlines() if line.strip())[-500:]
        return (proc.returncode or 0), renderer, tail

    async def _probe_gpu_gl(self) -> bool:
        vglrun = "/opt/VirtualGL/bin/vglrun"
        if not os.path.isfile(vglrun):
            vglrun = shutil.which("vglrun") or ""
        if not vglrun:
            self.gl_detail = "vglrun not installed in image; using CPU OpenGL"
            logger.warning("GL mode vgl requested but %s", self.gl_detail)
            return False
        venv = self._vgl_env(self._env())
        try:
            proc = await asyncio.create_subprocess_exec(
                vglrun, "-d", self.vgl_display, "-c", self.vgl_compress, "glxinfo", "-B",
                env=venv, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT,
            )
            try:
                out, _ = await asyncio.wait_for(proc.communicate(), timeout=20)
            except asyncio.TimeoutError:
                proc.kill()
                await proc.communicate()
                self.gl_detail = f"vglrun glxinfo timed out after 20s (-d {self.vgl_display}); using CPU OpenGL"
                logger.warning("GPU OpenGL probe timed out (-d %s)", self.vgl_display)
                return False
            text = out.decode("utf-8", errors="replace")
            m = re.search(r"OpenGL renderer string:\s*(.+)", text)
            renderer = m.group(1).strip() if m else ""
            sw = ("llvmpipe", "softpipe", "swrast", "software rasterizer")
            if proc.returncode == 0 and renderer and not any(s in renderer.lower() for s in sw):
                self.gl_renderer = renderer
                self.gl_detail = f"VirtualGL -d {self.vgl_display} -c {self.vgl_compress}"
                logger.info("GPU OpenGL active via VirtualGL: renderer=%s display=%s", renderer, self.vgl_display)
                return True
            tail = " | ".join(line.strip() for line in text.splitlines() if line.strip())[-700:]
            self.gl_detail = f"CPU OpenGL fallback (vglrun -d {self.vgl_display} probe rc={proc.returncode}, renderer={renderer or 'none'})"
            logger.warning("GPU OpenGL probe not usable, falling back to CPU OpenGL: %s || %s", self.gl_detail, tail)
            return False
        except Exception as exc:
            self.gl_detail = f"GPU GL probe exception, using CPU OpenGL: {exc}"
            logger.warning("GPU OpenGL probe failed (%s), falling back to CPU OpenGL", exc)
            return False

    async def start_stack(self):
        Path(self.save_dir).mkdir(parents=True, exist_ok=True)
        env = self._env()
        os.environ.update(env)

        for path in ("/tmp/vnm-external-links.log", "/tmp/vnm-mouse-visible"):
            if not Path(path).exists():
                Path(path).write_text("1" if path.endswith("mouse-visible") else "", encoding="ascii")
        self.write_frame_interval_file()

        # 1. Xvfb with GLX (llvmpipe software OpenGL).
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

        # 2. PulseAudio with explicit 48 kHz null sink + monitor.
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

        # 4. OpenGL renderer selection (GPU via VirtualGL EGL backend, else CPU llvmpipe).
        use_vgl = False
        if self.gl_mode == "vgl":
            use_vgl = await self._probe_gpu_gl()
        if not use_vgl:
            try:
                _rc, cpu_renderer, _tail = await self._glx_renderer_for_env(env, timeout=10)
                self.gl_renderer = cpu_renderer or "unknown (CPU)"
            except Exception:
                self.gl_renderer = "unknown (CPU)"
            if self.gl_mode == "cpu":
                self.gl_detail = "CPU OpenGL (gl_mode=cpu)"

        # 5. Native game process (build per-session patch overlay if bundle mounted).
        patch_bundle_dir = os.environ.get("PATCH_BUNDLE_DIR", "").strip()
        if patch_bundle_dir:
            from overlay import build_overlay_game_root
            try:
                self.game_dir, patch_info = build_overlay_game_root(
                    self.game_dir, patch_dir=patch_bundle_dir,
                )
                self.patch_count = int(patch_info.get("count", 0))
                logger.info("Applied ephemeral patch overlay: %s files in %s (base mount untouched)", self.patch_count, self.game_dir)
            except Exception as exc:
                logger.error("PATCH OVERLAY ERROR: %s", exc)
                raise
        script_path = Path(self.game_dir) / self.launch_script
        log_file = open("/tmp/vnm-game.log", "wb")
        game_env = {
            **env,
            "SDL_AUDIODRIVER": "pulseaudio",
            "PULSE_SINK": "vnm_sink",
            "PYTHONUNBUFFERED": "1",
            "SDL_VIDEO_CENTERED": "1",
            "LP_NUM_THREADS": os.environ.get("VNM_LP_THREADS", "4"),
        }
        # Only set RENPY_SEARCHPATH when an overlay dir with .rpy files is present —
        # pointing Ren'Py at a missing dir crashes os.listdir() in renpy/main.py.
        search_path = os.environ.get("RENPY_SEARCHPATH", "/opt/vnm-config")
        try:
            if search_path and os.path.isdir(search_path) and any(n.endswith(".rpy") for n in os.listdir(search_path)):
                game_env["RENPY_SEARCHPATH"] = search_path
        except OSError:
            pass
        if not script_path.is_file():
            log_file.write(f"Launch script missing: {script_path}\n".encode())
            log_file.close()
            Path("/tmp/vnm-game-exit-code").write_text("3")
            if self.stop_event is not None:
                self.stop_event.set()
        else:
            game_cmd = [str(script_path), "--savedir", self.save_dir]
            if use_vgl:
                vglrun = "/opt/VirtualGL/bin/vglrun"
                if not os.path.isfile(vglrun):
                    vglrun = shutil.which("vglrun") or vglrun
                game_env = self._vgl_env(game_env)
                game_cmd = [vglrun, "-d", self.vgl_display, "-c", self.vgl_compress, *game_cmd]
            self.game_proc = await asyncio.create_subprocess_exec(
                *game_cmd,
                cwd=self.game_dir, env=game_env, stdout=log_file, stderr=asyncio.subprocess.STDOUT,
            )
            asyncio.create_task(self._watch_game(self.game_proc))
            asyncio.create_task(self._place_window())

        self.cursor_watcher = XCursorWatcher()
        self.ready = True
        logger.info("Native stack ready (%sx%s, script=%s)", self.width, self.height, self.launch_script)

    async def _watch_game(self, proc: asyncio.subprocess.Process):
        code = await proc.wait()
        Path("/tmp/vnm-game-exit-code").write_text(str(code))
        logger.info("Game process exited with code %s; shutting down native stack", code)
        # Notify connected player(s) immediately so the browser can return to the
        # library instead of staring at a blank Xvfb desktop, then exit entry.py so
        # Docker stops the game container (supervisor marks session exited).
        peer = self.active_peer
        if peer is not None:
            try:
                ws = peer["ws"]
                if not ws.closed:
                    await asyncio.wait_for(
                        ws.send_str(json.dumps({"type": "game-exit", "code": code})),
                        timeout=2,
                    )
            except Exception:
                pass
            await asyncio.sleep(0.3)
        if self.stop_event is not None:
            self.stop_event.set()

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

    async def _cursor_loop(self, ws: web.WebSocketResponse, send_lock: asyncio.Lock):
        last_sent = None
        last_visible = None
        while not ws.closed:
            try:
                snap = self.cursor_watcher.snapshot() if self.cursor_watcher else None
                if snap is not None:
                    key = (snap["width"], snap["height"], snap["xhot"], snap["yhot"], snap["rgba"])
                    if key != last_sent or snap["visible"] != last_visible:
                        async with send_lock:
                            if not ws.closed:
                                await ws.send_str(json.dumps(snap))
                        last_sent = key
                        last_visible = snap["visible"]
            except Exception:
                break
            await asyncio.sleep(0.04)

    async def _link_loop(self, ws: web.WebSocketResponse, send_lock: asyncio.Lock):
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
                        if url.startswith(("http://", "https://")) and not ws.closed:
                            async with send_lock:
                                if not ws.closed:
                                    await ws.send_str(json.dumps({"type": "link", "url": url}))
            except Exception:
                pass
            await asyncio.sleep(0.4)

    def apply_tuning(self, msg: dict) -> dict:
        """Apply only non-destructive live settings (game render FPS interval file).

        Bitrate, capture FPS, and resolution intentionally never mutate a live
        encoder/pipeline — bitrate and resolution apply on next session/restart.
        """
        if "gameFps" in msg:
            try:
                self.game_fps = max(15, min(60, int(msg["gameFps"])))
            except Exception:
                pass
        self.write_frame_interval_file()
        return {"type": "tuning-ack", "gameFps": self.game_fps}

    async def handle_ws(self, request: web.Request) -> web.WebSocketResponse:
        token = request.query.get("token", "")
        if not self.signal_token or token != self.signal_token:
            ws = web.WebSocketResponse()
            await ws.prepare(request)
            await ws.close(code=4401, message=b"invalid token")
            return ws

        ws = web.WebSocketResponse(heartbeat=15)
        await ws.prepare(request)
        send_lock = asyncio.Lock()

        # Single-peer policy: a new player replaces the previous capture session.
        # Tell the previous browser explicitly (message + close code 4420) so it
        # shows a "logged in on another device" notice instead of a generic drop.
        if self.active_peer is not None:
            prev = self.active_peer
            try:
                if not prev["ws"].closed:
                    await prev["ws"].send_str(json.dumps({"type": "session-takeover"}))
                    await asyncio.sleep(0.15)
                    await prev["ws"].close(code=4420, message=b"Session opened on another device")
            except Exception:
                pass
            try:
                await prev["pc"].close()
            except Exception:
                pass
            await asyncio.sleep(0.2)
            self.active_peer = None

        pc = RTCPeerConnection(configuration=self._ice_config())
        if self.capture_mode == "direct":
            try:
                video_track = DirectX11VideoTrack(self.width, self.height, self.game_fps)
            except Exception as exc:
                logger.warning("DirectX11 capture init failed (%s), falling back to ffmpeg x11grab", exc)
                video_track = RawVideoTrack(self.width, self.height, self.game_fps)
        else:
            video_track = RawVideoTrack(self.width, self.height, self.game_fps)
        audio_enabled = os.environ.get("GAME_AUDIO", "1") != "0"
        audio_track = PulseAudioTrack() if audio_enabled else None
        if audio_track is not None:
            audio_track.contentHint = "music"
        self.active_peer = {"ws": ws, "pc": pc}

        caps = RTCRtpSender.getCapabilities("video").codecs
        h264_codecs = [c for c in caps if c.mimeType.lower() == "video/h264"]
        v_trans = pc.addTransceiver(video_track, direction="sendonly")
        if h264_codecs:
            v_trans.setCodecPreferences(h264_codecs)
        if audio_track is not None:
            pc.addTransceiver(audio_track, direction="sendonly")

        async def on_closed_state():
            video_track.stop()
            if audio_track is not None:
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
            asyncio.create_task(self._cursor_loop(ws, send_lock)),
            asyncio.create_task(self._link_loop(ws, send_lock)),
        ]
        try:
            async with send_lock:
                if not ws.closed:
                    await ws.send_str(json.dumps({
                        "type": "hello",
                        "encoder": "h264_nvenc" if USE_NVENC else "libx264",
                        "width": self.width,
                        "height": self.height,
                        "fps": self.game_fps,
                        "captureMode": self.capture_mode,
                        "glRenderer": self.gl_renderer,
                        "glDetail": self.gl_detail,
                        "bitrateMbps": round(VIDEO_BITRATE / 1_000_000, 2),
                        "patchCount": self.patch_count,
                    }))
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
                    async with send_lock:
                        if not ws.closed:
                            await ws.send_str(json.dumps({"type": "answer", "sdp": pc.localDescription.sdp}))
                elif mtype == "ping":
                    # Bench suite lightweight WS round-trip probe: no X paint, immediate echo.
                    drop_pct = self.bench_test_drop_pct
                    if drop_pct > 0 and random.random() * 100.0 < drop_pct:
                        continue
                    lag_ms = self.bench_test_lag_ms
                    if lag_ms > 0:
                        await asyncio.sleep(lag_ms / 1000.0)
                    async with send_lock:
                        if not ws.closed:
                            await ws.send_str(json.dumps({
                                "type": "pong", "runToken": data.get("runToken"), "seq": data.get("seq"),
                            }))
                elif mtype == "tuning":
                    ack = self.apply_tuning(data)
                    async with send_lock:
                        if not ws.closed:
                            await ws.send_str(json.dumps(ack))
                elif mtype == "bench-start":
                    if self.probe is None:
                        self.probe = ResponsivenessProbe()
                    draw_ms = self.probe.set_level(1)
                    async with send_lock:
                        if not ws.closed:
                            await ws.send_str(json.dumps({"type": "bench-ack", "stage": "start", "want": 1, "drawMs": draw_ms}))
                elif mtype == "bench-ping":
                    if self.probe is None:
                        self.probe = ResponsivenessProbe()
                    want = 1 if data.get("want", 1) else 0
                    seq = int(data.get("seq", 0))
                    draw_ms = self.probe.set_level(want)
                    async with send_lock:
                        if not ws.closed:
                            await ws.send_str(json.dumps({
                                "type": "bench-ack", "stage": "ping", "seq": seq, "want": want, "drawMs": draw_ms,
                            }))
                elif mtype == "bench-stop":
                    if self.probe is not None:
                        self.probe.hide()
                    async with send_lock:
                        if not ws.closed:
                            await ws.send_str(json.dumps({"type": "bench-ack", "stage": "stop"}))
                elif mtype == "input":
                    # Direct, ordered, single-threaded XTest injection (54938ee path):
                    # no cross-thread queue, no per-click XOpenDisplay/XSync.
                    try:
                        input_injector.handle(data.get("event") or {})
                    except Exception as exc:
                        logger.debug("Input event failed: %s", exc)
        finally:
            for t in side_tasks:
                t.cancel()
            if self.probe is not None:
                self.probe.hide()
            video_track.stop()
            if audio_track is not None:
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
    """Low-overhead X11 input injection via libX11/libXtst (one persistent display)."""

    KEY_ALIASES = {
        "ArrowUp": "Up", "ArrowDown": "Down", "ArrowLeft": "Left", "ArrowRight": "Right",
        "Control": "Control_L", "Shift": "Shift_L", "Alt": "Alt_L", "Meta": "Super_L",
        "Enter": "Return", " ": "space", "Esc": "Escape", "Backspace": "BackSpace",
        "CapsLock": "Caps_Lock", "PageUp": "Prior", "PageDown": "Next",
    }

    def __init__(self, width: int, height: int):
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
            # Position first on the SAME connection, then button, one XFlush: clicks
            # never race ahead of motion across separate channels or displays.
            if "nx" in event and "ny" in event:
                nx = min(max(float(event.get("nx", 0.0)), 0.0), 1.0)
                ny = min(max(float(event.get("ny", 0.0)), 0.0), 1.0)
                self.xtst.XTestFakeMotionEvent(self.dpy, -1, int(nx * self.width), int(ny * self.height), 0)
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
        "glRenderer": session_state.gl_renderer,
        "glDetail": session_state.gl_detail,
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

    stop_event = asyncio.Event()
    session_state.stop_event = stop_event
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            loop.add_signal_handler(sig, stop_event.set)
        except NotImplementedError:
            pass

    try:
        await session_state.start_stack()
        await stop_event.wait()
    finally:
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
