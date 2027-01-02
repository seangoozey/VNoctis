"""Headless Chromium smoke verifier for staged candidate web builds.

Runs inside vnm-builder with local-only static serving (ephemeral 127.0.0.1 port,
byte-range support for video) and service workers blocked. Never uses a human
user's token or save domain; local saves are round-tripped only inside the
throwaway browser context. Results and screenshots are written to an evidence
directory outside the candidate build folder so promotion/retirement never moves
or deletes the evidence bundle.
"""

from __future__ import annotations

import json
import mimetypes
import os
import re
import threading
import time
import urllib.parse
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

VERIFIER_VERSION = 11
VIDEO_EXTENSIONS = (".webm", ".mp4", ".mkv", ".ogv")
MIN_CONCURRENCY_SEM_GUARD = threading.Lock()
_CONCURRENCY_SEMAPHORES: dict[int, threading.Semaphore] = {}

_EXTRA_MIME = {
    ".js": "application/javascript",
    ".wasm": "application/wasm",
    ".zip": "application/zip",
    ".webp": "image/webp",
    ".webm": "video/webm",
    ".mp4": "video/mp4",
    ".ogg": "audio/ogg",
    ".opus": "audio/ogg",
    ".mp3": "audio/mpeg",
    ".json": "application/json",
    ".txt": "text/plain; charset=utf-8",
    ".data": "application/octet-stream",
}

_PYAPP_VERBOSE_RE = re.compile(r"^(?:#|import [A-Za-z0-9_.]+ #)")


def _concurrency_semaphore() -> threading.Semaphore:
    try:
        limit = max(1, int(os.environ.get("PLAYWRIGHT_CONCURRENCY", "1")))
    except ValueError:
        limit = 1
    with MIN_CONCURRENCY_SEM_GUARD:
        sem = _CONCURRENCY_SEMAPHORES.get(limit)
        if sem is None:
            sem = threading.Semaphore(limit)
            _CONCURRENCY_SEMAPHORES[limit] = sem
        return sem


def build_movie_probe_script(probe_rel: str, channel_name: str = "_vnm_verify_mv") -> str:
    """Return Py2/Py3-safe Python to play probe_rel via RenPyWeb's synchronous video audio path.

    Runs inside a real function so locals are immune to py_exec globals/locals split.
    Drives audio.load + renpysound.set_video + renpysound.play directly inside our own
    try/except instead of relying on the background Channel.periodic thread (which
    silently drops exceptions when debug_sound is False, and turning debug_sound True
    there can abort other channels via the periodic-thread error queue).
    """
    ch_json = json.dumps(channel_name)
    probe_json = json.dumps(probe_rel)
    return (
        "import renpy, json\n"
        "def _vnm_probe_mv(_ch, _probe):\n"
        "    import traceback\n"
        "    _diag = {}\n"
        "    _diag['webaudioCfg'] = bool(getattr(renpy.config, 'webaudio', None))\n"
        "    try:\n"
        "        import renpy.audio.webaudio as _wa\n"
        "        _diag['webaudioVideoSupported'] = bool(_wa.video_supported())\n"
        "    except Exception:\n"
        "        _diag['webaudioVideoSupported'] = None\n"
        "    _diag['isWebaudio'] = bool(getattr(renpy.audio.renpysound, 'is_webaudio', False))\n"
        "    _diag['pcmOk'] = bool(getattr(renpy.audio.audio, 'pcm_ok', None))\n"
        "    _diag['webVideoBase'] = str(getattr(renpy.config, 'web_video_base', None))\n"
        "    _diag['audioCb'] = repr(getattr(renpy.config, 'audio_filename_callback', None))[:120]\n"
        "    _rf = getattr(renpy.loader, 'remote_files', {}) or {}\n"
        "    _ent = _rf.get(_probe)\n"
        "    if _ent:\n"
        "        _diag['remoteType'] = str(_ent.get('type'))\n"
        "        _diag['remoteSize'] = str(_ent.get('size'))\n"
        "    try:\n"
        "        _diag['loadablePlain'] = bool(renpy.loader.loadable(_probe))\n"
        "    except Exception as _loe:\n"
        "        _diag['loadableError'] = str(_loe)[:120]\n"
        "    _loaded = None\n"
        "    try:\n"
        "        _loaded = renpy.audio.audio.load(_probe)\n"
        "        _lt = _loaded.__class__.__name__\n"
        "        _diag['loadType'] = str(_lt)\n"
        "        if _lt in ('str', 'unicode'):\n"
        "            _diag['loadValue'] = str(_loaded)[:140]\n"
        "        else:\n"
        "            _diag['loadIsNotReady'] = bool(_loaded is renpy.audio.audio.AudioNotReady)\n"
        "    except Exception as _le:\n"
        "        _diag['loadError'] = type(_le).__name__ + ': ' + str(_le)[:200]\n"
        "    renpy.audio.music.register_channel(_ch, renpy.config.movie_mixer, loop=True, stop_on_mute=False, movie=True, framedrop=True, force=True)\n"
        "    try:\n"
        "        renpy.audio.music.stop(channel=_ch, fadeout=0)\n"
        "    except Exception:\n"
        "        pass\n"
        "    _c = renpy.audio.audio.get_channel(_ch)\n"
        "    _play_err = None\n"
        "    if _loaded is not None and not _diag.get('loadIsNotReady'):\n"
        "        try:\n"
        "            renpy.audio.renpysound.set_video(_c.number, _c.movie, True)\n"
        "            renpy.audio.renpysound.play(_c.number, _loaded, _probe)\n"
        "        except Exception as _pe:\n"
        "            _play_err = type(_pe).__name__ + ': ' + str(_pe)[:300]\n"
        "            _diag['playTraceback'] = traceback.format_exc()[-900:]\n"
        "    return {'channel': _ch, 'channelNum': _c.number, 'ok': _play_err is None and _loaded is not None, 'playError': _play_err, 'diag': _diag}\n"
        f"result = json.dumps(_vnm_probe_mv({ch_json}, {probe_json}))\n"
    )


_DIRECT_VIDEO_PROBE_JS = r"""async ({ rel, ms }) => {
  const url = './game/' + rel.split('/').map(encodeURIComponent).join('/');
  const v = document.createElement('video');
  v.muted = true; v.playsInline = true; v.preload = 'auto'; v.src = url; v.loop = true;
  v.style.display = 'none';
  document.body.appendChild(v);
  const samples = [];
  let playErr = null;
  try {
    try { await v.play(); } catch (e) { playErr = String((e && e.name) || e); }
    for (let i = 0; i < 4; i++) {
      await new Promise(r => setTimeout(r, Math.min(900, Math.max(250, ms / 5))));
      samples.push({ currentTime: v.currentTime || 0, readyState: v.readyState, videoWidth: v.videoWidth || 0, error: v.error ? v.error.code : null });
    }
  } finally {
    try { v.pause(); } catch (e) {}
    if (v.parentElement) v.parentElement.removeChild(v);
  }
  const times = samples.map(s => s.currentTime);
  return { src: v.currentSrc || v.src || url, samples, playError: playErr, delta: times.length ? Math.max.apply(null, times) - Math.min.apply(null, times) : 0 };
}"""


def pick_probe_video(output_dir: str | Path) -> str | None:
    """Return a browser-playable video path relative to game/ (webm > mp4 > ogv; images/ preferred within format)."""
    game_dir = Path(output_dir) / "game"
    if not game_dir.is_dir():
        return None
    ext_rank = {".webm": 0, ".mp4": 1, ".ogv": 2}
    ranked: list[tuple] = []
    for root, dirs, files in os.walk(game_dir):
        dirs.sort()
        for name in sorted(files):
            ext = os.path.splitext(name)[1].lower()
            if ext in ext_rank:
                rel = (Path(root) / name).relative_to(game_dir).as_posix()
                in_images = 0 if rel.lower().startswith("images/") else 1
                ranked.append(((ext_rank[ext], in_images, len(rel), rel), rel))
    if not ranked:
        return None
    return sorted(ranked, key=lambda item: item[0])[0][1]


def count_externalized_videos(output_dir: str | Path) -> int:
    """Count externalized video entries in renpyweb_remote_files.txt, else disk videos."""
    manifest = Path(output_dir) / "game" / "renpyweb_remote_files.txt"
    if manifest.is_file():
        count = 0
        try:
            lines = manifest.read_text(encoding="utf-8", errors="replace").splitlines()
        except OSError:
            lines = []
        for line in lines:
            stripped = line.strip().lower()
            if stripped.startswith("video ") or stripped in ("video -", "video"):
                count += 1
        if count:
            return count
    count = 0
    for root, _dirs, files in os.walk(Path(output_dir) / "game"):
        for name in files:
            if name.lower().endswith(VIDEO_EXTENSIONS):
                count += 1
    return count


def _is_ignored_console_error(text: str, url: str = "") -> bool:
    if "favicon.ico" in (url or "") or "favicon.ico" in text:
        return True
    if _PYAPP_VERBOSE_RE.match(text.strip()):
        return True
    # Benign Emscripten warning when engine save sync and verifier flush overlap;
    # real syncfs/IDBFS failures (Error syncing IDBFS, IndexedDB errors) are NOT ignored.
    if re.search(r"\b\d+\s+FS\.syncfs operations in flight at once\b", text or ""):
        return True
    return False


def _make_static_handler(root: Path):
    root_resolved = root.resolve()
    mime_map = dict(mimetypes.types_map)
    mime_map.update(_EXTRA_MIME)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):  # keep verifier quiet; report collects HTTP >=400
            return

        def _serve(self, head_only: bool):
            parsed = urllib.parse.urlsplit(self.path)
            rel = urllib.parse.unquote(parsed.path).lstrip("/") or "index.html"
            if rel == "favicon.ico":
                self.send_response(204)
                self.end_headers()
                return
            fp = (root_resolved / rel).resolve()
            if not str(fp).startswith(str(root_resolved) + os.sep) and fp != root_resolved:
                self.send_response(403)
                self.end_headers()
                return
            if fp.is_dir():
                fp = fp / "index.html"
            if not fp.is_file():
                self.send_response(404)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            size = fp.stat().st_size
            ctype = mime_map.get(fp.suffix.lower()) or "application/octet-stream"
            range_header = self.headers.get("Range")
            start, end = 0, size - 1
            status = 200
            if range_header and range_header.startswith("bytes="):
                m = re.match(r"bytes=(\d*)-(\d*)", range_header.strip())
                if m and (m.group(1) or m.group(2)):
                    if m.group(1):
                        start = int(m.group(1))
                        end = int(m.group(2)) if m.group(2) else size - 1
                    else:
                        suffix = int(m.group(2))
                        start = max(0, size - suffix)
                    end = min(end, size - 1)
                    if start > end or start >= size:
                        self.send_response(416)
                        self.send_header("Content-Range", f"bytes */{size}")
                        self.end_headers()
                        return
                    status = 206
            length = max(0, end - start + 1)
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Content-Length", str(length))
            self.send_header("Cache-Control", "no-store")
            if status == 206:
                self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
            self.end_headers()
            if head_only:
                return
            try:
                with fp.open("rb") as fh:
                    fh.seek(start)
                    remaining = length
                    while remaining > 0:
                        chunk = fh.read(min(1024 * 1024, remaining))
                        if not chunk:
                            break
                        self.wfile.write(chunk)
                        remaining -= len(chunk)
            except (BrokenPipeError, ConnectionResetError):
                pass

        def do_GET(self):
            self._serve(False)

        def do_HEAD(self):
            self._serve(True)

    return Handler


_REXEC_JS = r"""async ({ script, ms }) => {
  if (typeof window.renpy_exec !== 'function') return { ok: false, timeout: false, error: 'no-bridge' };
  let timer = null;
  try {
    const run = Promise.resolve().then(() => window.renpy_exec(script));
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('__vnm_verify_timeout__')), ms);
    });
    const value = await Promise.race([run, timeout]);
    return { ok: true, timeout: false, value: value === undefined ? null : value };
  } catch (err) {
    const msg = err && err.message ? String(err.message) : String(err);
    return {
      ok: false,
      timeout: msg.indexOf('__vnm_verify_timeout__') !== -1,
      error: msg.slice(0, 600),
      traceback: err && err.traceback ? String(err.traceback).slice(0, 1500) : null,
    };
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}"""


# Runs inside game Python (Py2 on py2-pyapp — no Py3-only syntax). Detects Ren'Py's
# modal exception screen (`screen _exception`), which still runs ui.interact() and
# would otherwise pass naive "python bridge responds" boot checks.
_EXCEPTION_PROBE_PY = (
    "import renpy, json\n"
    "_out = {'onExceptionScreen': False, 'tracebackText': '', 'scopeKeys': []}\n"
    "try:\n"
    "    _scr = renpy.exports.get_screen('_exception')\n"
    "    if _scr is not None:\n"
    "        _out['onExceptionScreen'] = True\n"
    "        _scope = getattr(_scr, 'scope', None) or {}\n"
    "        _out['scopeKeys'] = sorted([str(k) for k in _scope.keys() if not str(k).startswith('_')])[:30]\n"
    "        _exc_obj = _scope.get('traceback_exception')\n"
    "        _txt = ''\n"
    "        _fn = _scope.get('traceback_fn') or getattr(_exc_obj, 'traceback_fn', None)\n"
    "        for _cand in ([_fn] if _fn else []) + ['/traceback.txt', 'traceback.txt']:\n"
    "            try:\n"
    "                _fh = open(_cand, 'r')\n"
    "                _t = _fh.read()\n"
    "                _fh.close()\n"
    "                if _t:\n"
    "                    _txt = _t\n"
    "                    break\n"
    "            except Exception:\n"
    "                pass\n"
    "        if not _txt:\n"
    "            _txt = _scope.get('fmt_full') or _scope.get('fmt_short') or _scope.get('full') or _scope.get('short') or ''\n"
    "        if not _txt and isinstance(_exc_obj, BaseException):\n"
    "            try:\n"
    "                _txt = str(_exc_obj)\n"
    "            except Exception:\n"
    "                _txt = ''\n"
    "        try:\n"
    "            _ut = unicode\n"
    "        except NameError:\n"
    "            _ut = str\n"
    "        if not isinstance(_txt, (_ut, bytes)):\n"
    "            _txt = repr(_txt)\n"
    "        if isinstance(_txt, bytes) and not isinstance(_txt, _ut):\n"
    "            _txt = _txt.decode('utf-8', 'replace')\n"
    "        _out['tracebackText'] = _txt[-6000:]\n"
    "except Exception as _pe:\n"
    "    _out['probeError'] = str(_pe)[:200]\n"
    "result = json.dumps(_out)\n"
)


# Cheap JS-only boot diagnostics (never enters Python bridge). RenPyWeb's
# Module.quit() calls setStatus("Bye!") when bootstrap aborts before the interaction
# loop, and Python tracebacks are written to Emscripten MEMFS `/traceback.txt`
# (plus `/log.txt` `Full traceback:` section) rather than console.error — so without
# this check a crashed game burned the entire boot timeout and reported empty errors.
_FS_BOOT_DIAG_JS = r"""({ wantLog }) => {
  const out = { status: '', traceback: '' };
  try {
    const el = document.getElementById('status');
    if (el) out.status = String(el.textContent || '').slice(0, 200);
  } catch (e) {}
  try {
    const F = window.FS || (window.Module && window.Module.FS);
    if (F) {
      for (const p of ['/traceback.txt', 'traceback.txt']) {
        try { out.traceback = F.readFile(p, {encoding: 'utf8'}) || ''; if (out.traceback) break; } catch (e) {}
      }
      if (!out.traceback && wantLog) {
        let logTxt = '';
        for (const p of ['/log.txt', 'log.txt']) {
          try { logTxt = F.readFile(p, {encoding: 'utf8'}) || ''; if (logTxt) break; } catch (e) {}
        }
        if (logTxt) {
          const idx = logTxt.lastIndexOf('Full traceback:');
          if (idx !== -1) out.traceback = logTxt.slice(idx, idx + 8000);
        }
      }
      if (out.traceback && out.traceback.length > 4000) out.traceback = out.traceback.slice(-4000);
    }
  } catch (e) {}
  return out;
}"""


# Pure JS (never enters Python bridge, which stops answering once Module.quit runs).
# Reads shell exception bridge cache, FS traceback.txt, and engine status text.
_FS_RUNTIME_EXIT_JS = r"""() => {
  const out = { status: '', modLastStatus: '', traceback: '' };
  try {
    const el = document.getElementById('status');
    if (el) out.status = String(el.textContent || '').slice(0, 200);
    const ml = window.Module && window.Module.setStatus && window.Module.setStatus.last && window.Module.setStatus.last.text;
    if (ml) out.modLastStatus = String(ml).slice(0, 80);
    if (window.__vnmLastTraceback) out.traceback = String(window.__vnmLastTraceback);
    const F = window.FS || (window.Module && window.Module.FS);
    if (F && !out.traceback) {
      for (const p of ['/traceback.txt', 'traceback.txt']) {
        try { out.traceback = F.readFile(p, {encoding: 'utf8'}) || ''; if (out.traceback) break; } catch (e) {}
      }
    }
    if (out.traceback && out.traceback.length > 4000) out.traceback = out.traceback.slice(-4000);
  } catch (e) {}
  return out;
}"""


_EXCEPTION_LINE_RE = re.compile(r"^[A-Za-z_][\w.]*(?:Error|Exception)\b")
_RENPY_LINK_TAG_RE = re.compile(r"\{/?a(?:=[^}]*)?\}")
_ANSI_ESCAPE_RE = re.compile(r"\x1b\[[0-9;]*m")


def _strip_traceback_markup(text: str) -> str:
    return _ANSI_ESCAPE_RE.sub("", _RENPY_LINK_TAG_RE.sub("", text or ""))


def _last_nonempty_line(text: str) -> str:
    for line in reversed((text or "").splitlines()):
        stripped = line.strip()
        if stripped:
            return stripped[:200]
    return "exception screen active"


def _exception_summary_line(text: str) -> str:
    """Extract the real Python exception line from a Ren'Py traceback screen dump.

    Ren'Py's emscripten exception screen appends platform/engine/game/timestamp
    footer lines after the Python traceback, so the last non-empty line is often a
    timestamp rather than the exception itself. Screen text may also carry
    `{a=...}` hyperlink tags or ANSI color escapes — strip them before matching.
    """
    clean = _strip_traceback_markup(text)
    for line in reversed(clean.splitlines()):
        stripped = line.strip()
        if _EXCEPTION_LINE_RE.match(stripped):
            return stripped[:200]
    return _last_nonempty_line(clean)


def _js_runtime_exit_failure(d: dict) -> str | None:
    """Pure classifier for _FS_RUNTIME_EXIT_JS output: returns summary or None.

    Flags engine exit (Bye!) only — NOT tracebacks written while the native
    _exception screen is up, because its Ignore button resumes play and leaves
    traceback.txt on disk. Post-Ignore games stay in normal running status.
    """
    if not isinstance(d, dict):
        return None
    statuses = [
        str(d.get("status") or "").strip().lower(),
        str(d.get("modLastStatus") or "").strip().lower(),
    ]
    if any(s.startswith("bye!") for s in statuses):
        tb = str(d.get("traceback") or "").strip()
        if tb:
            return _exception_summary_line(tb)
        return "Engine exited with status Bye! (no Python traceback file)"
    return None


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


_SURROGATE_RE = re.compile(r"[\ud800-\udfff]")


def _clean_string(text: str) -> str:
    """Strip lone/surrogateescape code points so UTF-8 encode and DB JSON never fail.

    Linux os.listdir decodes non-UTF-8 filename bytes into \\udcXX surrogates; if left
    in metrics (e.g. sample filenames or probe paths) json.dumps(..., ensure_ascii=False)
    followed by .encode('utf-8') raises UnicodeEncodeError inside _finish.
    """
    if not _SURROGATE_RE.search(text):
        return text
    try:
        return text.encode("utf-8", errors="surrogateescape").decode("utf-8", errors="replace")
    except UnicodeEncodeError:
        return text.encode("utf-8", errors="replace").decode("utf-8", errors="replace")


def clean_surrogates_value(value):
    if isinstance(value, str):
        return _clean_string(value)
    if isinstance(value, (list, tuple)):
        return [clean_surrogates_value(v) for v in value]
    if isinstance(value, dict):
        return {(clean_surrogates_value(k) if isinstance(k, str) else k): clean_surrogates_value(v)
                for k, v in value.items()}
    return value


def _normalize_evidence_permissions(ev_dir: Path) -> None:
    try:
        from build_storage import ensure_shared_dir, make_shared_with_api
        make_shared_with_api(ev_dir)
        ensure_shared_dir(ev_dir)
        ensure_shared_dir(ev_dir.parent)
    except Exception:
        pass


def _save_json(path: Path, payload) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    # ensure_ascii=True is an additional guarantee against unencodable characters.
    tmp.write_text(json.dumps(clean_surrogates_value(payload), indent=2, ensure_ascii=True, default=str),
                   encoding="utf-8")
    tmp.replace(path)


def write_crash_report(evidence_dir: str | Path, message: str, lane: str = "unknown") -> dict:
    """Persist a minimal evidence report.json when the verifier crashes unexpectedly."""
    now = _utc_now_iso()
    ev_dir = Path(evidence_dir)
    report = {
        "status": "error",
        "lane": lane,
        "checks": {"boot": "not-run", "scriptEntry": "not-run", "videoSupported": "not-run",
                   "movieProbe": "not-run", "menuSmoke": "not-run"},
        "metrics": {},
        "consoleErrors": [],
        "tracebacks": [str(message)[:1500]],
        "httpFailures": [],
        "screenshots": [],
        "startedAt": now,
        "finishedAt": now,
        "durationMs": None,
        "verifierVersion": VERIFIER_VERSION,
        "fatalError": str(message)[:600],
    }
    report = clean_surrogates_value(report)
    _save_json(ev_dir / "report.json", report)
    _normalize_evidence_permissions(ev_dir)
    return report


def concise_summary(report: dict, evidence_rel_dir: str | None = None) -> dict:
    """Bounded DB-safe summary from a full verifier report."""
    metrics = report.get("metrics") or {}
    return {
        "status": report.get("status", "error"),
        "checks": report.get("checks") or {},
        "metrics": {
            "bootMs": metrics.get("bootMs"),
            "renderer": metrics.get("renderer"),
            "videoDimensions": metrics.get("videoDimensions"),
            "videoCurrentTimeDelta": metrics.get("videoCurrentTimeDelta"),
            "probeVideo": metrics.get("probeVideo"),
            "movieError": metrics.get("movieError"),
            "movieProbeDiag": metrics.get("movieProbeDiag"),
            "probeChannelPlaying": metrics.get("probeChannelPlaying"),
            "directVideoDelta": (metrics.get("directVideoProbe") or {}).get("delta") if isinstance(metrics.get("directVideoProbe"), dict) else None,
            "screenshotBytesDiffer": metrics.get("screenshotBytesDiffer"),
            "movieSkipReason": metrics.get("movieSkipReason"),
            "localSaveRoundtrip": metrics.get("localSaveRoundtrip"),
            "rendererVideoSupported": metrics.get("rendererVideoSupported"),
            "webgl2Available": metrics.get("webgl2Available"),
            "saveRoundtripDetail": metrics.get("saveRoundtripDetail"),
            "runtimeExceptionSummary": metrics.get("runtimeExceptionSummary"),
            "configGl2": metrics.get("configGl2"),
            "rendererPref": metrics.get("rendererPref"),
            "rendererEnv": metrics.get("rendererEnv"),
        },
        "consoleErrors": (report.get("consoleErrors") or [])[:10],
        "tracebacks": (report.get("tracebacks") or [])[:5],
        "httpFailures": (report.get("httpFailures") or [])[:10],
        "screenshots": report.get("screenshots") or [],
        "durationMs": report.get("durationMs"),
        "verifierVersion": VERIFIER_VERSION,
        "evidenceDir": evidence_rel_dir,
        "fatalError": report.get("fatalError"),
    }


def run_web_build_verification(
    output_dir: str | Path,
    evidence_dir: str | Path,
    *,
    lane: str = "py3-modern",
    boot_timeout_sec: int | None = None,
    expect_video: bool = True,
    keep_open: bool = False,
) -> dict:
    """Run Playwright verification synchronously (call via asyncio.to_thread)."""
    try:
        limit_timeout = int(boot_timeout_sec or os.environ.get("PLAYWRIGHT_BOOT_TIMEOUT_SEC", "180"))
    except ValueError:
        limit_timeout = 180

    out_dir = Path(output_dir)
    ev_dir = Path(evidence_dir)
    ev_dir.mkdir(parents=True, exist_ok=True)
    started_at = _utc_now_iso()
    t_start = time.monotonic()

    report = {
        "status": "error",
        "lane": lane,
        "checks": {
            "boot": "not-run",
            "scriptEntry": "not-run",
            "videoSupported": "not-run",
            "movieProbe": "not-run",
            "menuSmoke": "not-run",
        },
        "metrics": {},
        "consoleErrors": [],
        "tracebacks": [],
        "httpFailures": [],
        "screenshots": [],
        "startedAt": started_at,
        "finishedAt": None,
        "durationMs": None,
        "verifierVersion": VERIFIER_VERSION,
        "fatalError": None,
    }

    def _finish(status: str, fatal_error: str | None = None):
        report["status"] = status
        report["fatalError"] = fatal_error
        report["finishedAt"] = _utc_now_iso()
        report["durationMs"] = int((time.monotonic() - t_start) * 1000)
        cleaned = clean_surrogates_value(report)
        report.clear()
        report.update(cleaned)
        _save_json(ev_dir / "report.json", report)
        # Builder runs as root while vnm-api runs non-root: normalize shared
        # permissions on the evidence tree and parent dir so report + screenshots
        # are readable by the API instead of surfacing as false "missing" 404s.
        _normalize_evidence_permissions(ev_dir)
        return report

    if not (out_dir / "index.html").is_file():
        report["checks"]["boot"] = "failed"
        return _finish("failed", "index.html missing from staged build")

    with _concurrency_semaphore():
        from playwright.sync_api import sync_playwright  # lazy import: optional outside gate

        handler_cls = _make_static_handler(out_dir)
        server = ThreadingHTTPServer(("127.0.0.1", 0), handler_cls)
        server.daemon_threads = True
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        base_url = f"http://127.0.0.1:{server.server_address[1]}/index.html"
        browser = None
        context = None

        try:
            with sync_playwright() as p:
                launch_kwargs = {
                    "headless": True,
                    "args": [
                        "--no-sandbox",
                        "--disable-dev-shm-usage",
                        "--autoplay-policy=no-user-gesture-required",
                        "--use-gl=angle",
                        "--use-angle=swiftshader",
                        "--enable-webgl",
                    ],
                }
                exe_override = os.environ.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE")
                if exe_override:
                    launch_kwargs["executable_path"] = exe_override
                browser = p.chromium.launch(**launch_kwargs)
                context = browser.new_context(
                    service_workers="block",
                    viewport={"width": 1280, "height": 720},
                )
                page = context.new_page()

                def _on_console(msg):
                    try:
                        if msg.type != "error":
                            return
                        text = msg.text or ""
                        loc = (msg.location or {}).get("url", "") if isinstance(msg.location, dict) else ""
                    except Exception:
                        return
                    if not _is_ignored_console_error(text, loc):
                        report["consoleErrors"].append(text[:600])

                page.on("console", _on_console)
                page.on("pageerror", lambda err: report["tracebacks"].append(str(err)[:1000]))

                def _on_response(resp):
                    try:
                        if resp.status >= 400 and "favicon.ico" not in resp.url:
                            report["httpFailures"].append(f"{resp.status} {resp.url[-160:]}")
                    except Exception:
                        pass

                page.on("response", _on_response)

                def rexec(script: str, ms: int):
                    try:
                        return page.evaluate(_REXEC_JS, {"script": script, "ms": ms})
                    except Exception as exc:
                        return {"ok": False, "timeout": False, "error": str(exc)[:500], "traceback": None}

                def probe_runtime_exception():
                    r = rexec(_EXCEPTION_PROBE_PY, 8000)
                    out = {}
                    if r.get("ok") and isinstance(r.get("value"), str):
                        try:
                            out = json.loads(r["value"])
                        except Exception:
                            out = {}
                    if not r.get("ok"):
                        out["bridgeOk"] = False
                    if (not out.get("onExceptionScreen")) or (not out.get("tracebackText")) or (not r.get("ok")):
                        # Bridge may be dead (Module.quit already ran) or screen scope lacks text;
                        # read Emscripten FS traceback.txt and engine status purely via JS.
                        try:
                            d = page.evaluate(_FS_RUNTIME_EXIT_JS, {})
                            if isinstance(d, dict):
                                fs_tb = str(d.get("traceback") or "")
                                if fs_tb and not out.get("tracebackText"):
                                    out["tracebackText"] = fs_tb[:6000]
                                    out["tracebackFromFs"] = True
                                statuses = [
                                    str(d.get("status") or "").strip().lower(),
                                    str(d.get("modLastStatus") or "").strip().lower(),
                                ]
                                if any(s.startswith("bye!") for s in statuses):
                                    out["engineQuit"] = True
                        except Exception:
                            pass
                    return out

                def _record_fs_traceback(tb_text: str) -> str:
                    tb_text = (tb_text or "").strip()
                    if not tb_text:
                        return ""
                    summary = _exception_summary_line(tb_text)
                    report["metrics"]["runtimeException"] = tb_text[-3000:]
                    report["metrics"]["runtimeExceptionSummary"] = summary
                    if tb_text[-2000:] not in report["tracebacks"]:
                        report["tracebacks"].append(tb_text[-2000:])
                    return summary

                def check_early_runtime_exit(stage_label: str):
                    """Fail fast (pure JS, never blocks on dead bridge) if game quit/crashed post-boot."""
                    try:
                        d = page.evaluate(_FS_RUNTIME_EXIT_JS, {})
                    except Exception:
                        return None
                    summary = _js_runtime_exit_failure(d if isinstance(d, dict) else {})
                    if not summary:
                        return None
                    tb_text = str((d or {}).get("traceback") or "") if isinstance(d, dict) else ""
                    if tb_text:
                        report["metrics"]["runtimeException"] = tb_text[-3000:]
                        if tb_text[-2000:] not in report["tracebacks"]:
                            report["tracebacks"].append(tb_text[-2000:])
                    report["metrics"]["runtimeExceptionSummary"] = summary
                    report["metrics"]["engineExitStage"] = stage_label
                    report["checks"]["runtimeException"] = "failed"
                    try:
                        shot = ev_dir / "exception.png"
                        if shot.name not in report["screenshots"]:
                            page.screenshot(path=str(shot), timeout=10000)
                            report["screenshots"].append(shot.name)
                    except Exception:
                        pass
                    return _finish(
                        "failed",
                        f"Game exited or raised an unhandled exception after {stage_label} ({summary})",
                    )

                page.goto(base_url, wait_until="domcontentloaded", timeout=60000)
                t_boot = time.monotonic()
                ready = False
                boot_status_text = ""
                last_fs_diag: dict = {}
                while time.monotonic() - t_boot < limit_timeout:
                    fs_diag: dict = {}
                    try:
                        cand_diag = page.evaluate(_FS_BOOT_DIAG_JS, {"wantLog": False})
                        if isinstance(cand_diag, dict):
                            fs_diag = cand_diag
                            last_fs_diag = cand_diag
                    except Exception:
                        pass
                    st_txt = str(fs_diag.get("status") or "").strip()
                    if st_txt:
                        boot_status_text = st_txt[:200]
                    if st_txt.lower() == "bye!":
                        # Engine already quit (RenPyWeb Module.quit -> setStatus("Bye!")).
                        # Fail immediately with the FS traceback instead of burning timeout.
                        full_diag = page.evaluate(_FS_BOOT_DIAG_JS, {"wantLog": True})
                        tb_text = (full_diag.get("traceback") if isinstance(full_diag, dict) else "") or fs_diag.get("traceback") or ""
                        summary = _record_fs_traceback(str(tb_text))
                        report["metrics"]["bootExitStatus"] = st_txt[:80]
                        report["metrics"]["bootMs"] = int((time.monotonic() - t_boot) * 1000)
                        report["checks"]["boot"] = "failed"
                        try:
                            page.screenshot(path=str(ev_dir / "exception.png"), timeout=10000)
                            report["screenshots"].append("exception.png")
                        except Exception:
                            pass
                        return _finish(
                            "failed",
                            f"Game exited before reaching interaction loop (engine status: {st_txt}): "
                            + (summary or "engine quit without a Python traceback file (clean quit or runtime abort)"),
                        )
                    hb = rexec("result = 6 * 7", 5000)
                    if hb.get("ok") and hb.get("value") == 42:
                        exc_probe = probe_runtime_exception()
                        if exc_probe.get("onExceptionScreen"):
                            tb_text = exc_probe.get("tracebackText") or ""
                            report["metrics"]["runtimeException"] = (tb_text[-3000:] if tb_text else "") or _exception_summary_line(tb_text)
                            report["metrics"]["runtimeExceptionSummary"] = _exception_summary_line(tb_text)
                            report["checks"]["boot"] = "failed"
                            report["metrics"]["bootMs"] = int((time.monotonic() - t_boot) * 1000)
                            try:
                                page.screenshot(path=str(ev_dir / "exception.png"), timeout=10000)
                                report["screenshots"].append("exception.png")
                            except Exception:
                                pass
                            return _finish("failed", f"Game reached Ren'Py exception screen during boot: {_exception_summary_line(tb_text)}")
                        ready = True
                        break
                    try:
                        boot_status_text = page.evaluate(
                            "() => { const el = document.getElementById('status'); return el ? String(el.textContent || '').slice(0, 200) : ''; }"
                        )
                    except Exception:
                        pass
                    time.sleep(2)

                report["metrics"]["bootMs"] = int((time.monotonic() - t_boot) * 1000)
                if not ready:
                    report["checks"]["boot"] = "timeout"
                    report["metrics"]["bootStatusText"] = boot_status_text
                    try:
                        final_diag = page.evaluate(_FS_BOOT_DIAG_JS, {"wantLog": True})
                        if isinstance(final_diag, dict):
                            last_fs_diag = final_diag
                            if final_diag.get("status"):
                                report["metrics"]["bootStatusText"] = str(final_diag.get("status"))[:200]
                    except Exception:
                        pass
                    timeout_summary = _record_fs_traceback(str(last_fs_diag.get("traceback") or ""))
                    try:
                        before = ev_dir / "boot-timeout.png"
                        page.screenshot(path=str(before), timeout=10000)
                        report["screenshots"].append(before.name)
                    except Exception:
                        pass
                    timeout_msg = f"Game did not reach interaction loop within {limit_timeout}s"
                    if timeout_summary:
                        timeout_msg += f" — last Python error: {timeout_summary}"
                    return _finish("timeout", timeout_msg)

                report["checks"]["boot"] = "passed"
                try:
                    report["metrics"]["webgl2Available"] = bool(page.evaluate(
                        "() => { try { return !!document.createElement('canvas').getContext('webgl2'); } catch (e) { return false; } }"
                    ))
                except Exception:
                    report["metrics"]["webgl2Available"] = None
                try:
                    before_path = ev_dir / "before.png"
                    page.screenshot(path=str(before_path), timeout=15000)
                    report["screenshots"].append(before_path.name)
                except Exception:
                    before_path = None

                entry = rexec(
                    "import os, renpy, json\n"
                    "try:\n"
                    "    import renpy.audio.webaudio as _wa\n"
                    "    _vs = bool(_wa.video_supported())\n"
                    "except Exception:\n"
                    "    _vs = False\n"
                    "_log_hints = []\n"
                    "for _lp in (os.path.join(str(getattr(renpy.config, 'savedir', '') or ''), 'log.txt'),\n"
                    "            os.path.join(str(getattr(renpy.config, 'basedir', '') or ''), 'log.txt')):\n"
                    "    try:\n"
                    "        if os.path.isfile(_lp):\n"
                    "            _lines = open(_lp, 'r').read().splitlines()\n"
                    "            for _ln in _lines:\n"
                    "                _low = _ln.lower()\n"
                    "                if 'renderer' in _low or 'gles2' in _low or \"couldn't import\" in _low:\n"
                    "                    _log_hints.append(_ln[:240])\n"
                    "            break\n"
                    "    except Exception:\n"
                    "        pass\n"
                    "result = json.dumps({\n"
                    "    'renderer': str(renpy.session.get('renderer')),\n"
                    "    'videoSupported': _vs,\n"
                    "    'savedir': str(renpy.config.savedir),\n"
                    "    'laneCheck': True,\n"
                    "    'configGl2': bool(getattr(renpy.config, 'gl2', True)),\n"
                    "    'rendererPref': str(getattr(renpy.game.preferences, 'renderer', None)),\n"
                    "    'rendererEnv': str(os.environ.get('RENPY_RENDERER', '')),\n"
                    "    'rendererLogHints': _log_hints[-8:],\n"
                    "})",
                    15000,
                )
                entry_data = {}
                if entry.get("ok") and isinstance(entry.get("value"), str):
                    try:
                        entry_data = json.loads(entry["value"])
                    except Exception:
                        entry_data = {}
                if entry.get("ok"):
                    report["checks"]["scriptEntry"] = "passed"
                else:
                    report["checks"]["scriptEntry"] = "timeout" if entry.get("timeout") else "failed"
                    report["metrics"]["scriptEntryError"] = entry.get("error")
                report["metrics"]["renderer"] = entry_data.get("renderer")
                report["metrics"]["rendererVideoSupported"] = entry_data.get("videoSupported")
                report["metrics"]["configGl2"] = entry_data.get("configGl2")
                report["metrics"]["rendererPref"] = entry_data.get("rendererPref")
                report["metrics"]["rendererEnv"] = entry_data.get("rendererEnv")
                report["metrics"]["rendererLogHints"] = entry_data.get("rendererLogHints") or []

                if report["checks"]["scriptEntry"] == "passed":
                    renderer_ok = entry_data.get("renderer") in ("gl2", "gles2")
                    video_ok = bool(renderer_ok and entry_data.get("videoSupported"))
                    report["checks"]["videoSupported"] = "passed" if video_ok else ("failed" if expect_video else "skipped")

                early_exit = check_early_runtime_exit("post-scriptEntry")
                if early_exit is not None:
                    return early_exit

                # Movie probe with a local .webm relative to game/.
                probe_rel = pick_probe_video(out_dir) if expect_video else None
                report["metrics"]["probeVideo"] = probe_rel
                matched_video_delta = 0.0
                dimensions = None
                if not expect_video:
                    report["checks"]["movieProbe"] = "skipped"
                    report["metrics"]["movieSkipReason"] = "expect-video-false"
                elif not probe_rel:
                    report["checks"]["movieProbe"] = "skipped"
                    report["metrics"]["movieSkipReason"] = "no-video-assets"
                elif report["checks"]["scriptEntry"] != "passed":
                    report["checks"]["movieProbe"] = "not-run"
                else:
                    channel_name = "_vnm_verify_mv"
                    start_py = build_movie_probe_script(probe_rel, channel_name)
                    started_probe = rexec(start_py, 15000)
                    if not started_probe.get("ok"):
                        report["checks"]["movieProbe"] = "timeout" if started_probe.get("timeout") else "failed"
                        report["metrics"]["movieError"] = started_probe.get("error")
                        report["metrics"]["movieTraceback"] = started_probe.get("traceback")
                    else:
                        channel_info = {}
                        try:
                            channel_info = json.loads(started_probe.get("value") or "{}")
                        except Exception:
                            pass
                        channel_name = channel_info.get("channel") or channel_name
                        report["metrics"]["movieProbeDiag"] = channel_info.get("diag")
                        report["metrics"]["probeChannel"] = channel_name
                        if channel_info.get("playError"):
                            report["metrics"]["movieError"] = channel_info.get("playError")
                        report["metrics"]["probeChannelNum"] = channel_info.get("channelNum")
                        samples = []
                        for _ in range(6):
                            time.sleep(1.0)
                            snap = page.evaluate(
                                "() => Array.from(document.querySelectorAll('video')).map(v => ({"
                                "src: v.currentSrc || v.src || '', readyState: v.readyState, currentTime: v.currentTime || 0,"
                                " videoWidth: v.videoWidth || 0, videoHeight: v.videoHeight || 0,"
                                " error: v.error ? v.error.code : null}))"
                            )
                            samples.append(snap)
                        report["metrics"]["samples"] = samples
                        base_name = probe_rel.rsplit("/", 1)[-1]
                        matching = []
                        for snap in samples:
                            for v in snap:
                                decoded_src = urllib.parse.unquote(v.get("src") or "")
                                if probe_rel in decoded_src or decoded_src.endswith("/" + base_name):
                                    if v.get("error") is None:
                                        matching.append(v)
                        if matching:
                            times = [m["currentTime"] for m in matching]
                            matched_video_delta = max(times) - min(times)
                            dims = (matching[-1].get("videoWidth"), matching[-1].get("videoHeight"))
                            if dims[0]:
                                dimensions = [dims[0], dims[1]]
                        report["metrics"]["videoCurrentTimeDelta"] = matched_video_delta
                        report["metrics"]["videoDimensions"] = dimensions
                        # DOM <video> decode advancing is necessary but not sufficient: on the
                        # WebGL1 `gles` renderer webaudio's read_video()/video_ready() bail out
                        # early, so frames never reach a GL texture despite currentTime moving.
                        webaudio_vs = (channel_info.get("diag") or {}).get("webaudioVideoSupported")
                        ok_video = bool(dimensions and dimensions[0] > 0 and matched_video_delta > 0.5 and webaudio_vs is not False)
                        report["checks"]["movieProbe"] = "passed" if ok_video else "failed"
                        # Channel playing state right before cleanup (diagnostic only).
                        playing_res = rexec(
                            "import renpy, json\n"
                            f"result = json.dumps({{ 'playing': bool(renpy.audio.music.get_playing(channel={json.dumps(channel_name)})) }})\n",
                            5000,
                        )
                        if playing_res.get("ok") and isinstance(playing_res.get("value"), str):
                            try:
                                report["metrics"]["probeChannelPlaying"] = json.loads(playing_res["value"]).get("playing")
                            except Exception:
                                pass
                        if not ok_video:
                            # Non-scoring browser HTTP <video> diagnostic so a failure report
                            # distinguishes file/network decode issues from Ren'Py channel issues.
                            try:
                                report["metrics"]["directVideoProbe"] = page.evaluate(
                                    _DIRECT_VIDEO_PROBE_JS, {"rel": probe_rel, "ms": 4000}
                                )
                            except Exception as direct_exc:
                                report["metrics"]["directVideoProbe"] = {"error": str(direct_exc)[:200]}
                        try:
                            after_path = ev_dir / "movie.png"
                            page.screenshot(path=str(after_path), timeout=15000)
                            report["screenshots"].append(after_path.name)
                        except Exception:
                            after_path = None
                        if before_path and after_path and before_path.is_file() and after_path.is_file():
                            report["metrics"]["screenshotBytesDiffer"] = (
                                before_path.read_bytes() != after_path.read_bytes()
                            )
                        # Stop playback cleanly after sampling (both low-level channel num and channel name).
                        ch_num = report["metrics"].get("probeChannelNum")
                        rexec(
                            "import renpy\n"
                            "def _vnm_stop_mv():\n"
                            + (f"    try:\n        renpy.audio.renpysound.stop({int(ch_num)})\n    except Exception:\n        pass\n" if isinstance(ch_num, int) and not isinstance(ch_num, bool) else "    pass\n")
                            + f"    renpy.audio.music.stop(channel={json.dumps(channel_name)}, fadeout=0)\n"
                            "    return True\n"
                            "result = _vnm_stop_mv()\n",
                            8000,
                        )

                early_exit = check_early_runtime_exit("post-movieProbe")
                if early_exit is not None:
                    return early_exit

                # Non-destructive menu/loop smoke + local isolated save roundtrip.
                if report["checks"]["scriptEntry"] == "passed":
                    # Runs inside the game's Python (Py2 on py2-pyapp): no f-strings / Py3-only syntax.
                    save_py = (
                        "import renpy\n"
                        "def _vnm_save_probe():\n"
                        "    import os, json, time, renpy\n"
                        "    import renpy.loadsave as ls\n"
                        "    sd = str(renpy.config.savedir)\n"
                        "    target_name = '_vnm_verify_local'\n"
                        "    save_err = None\n"
                        "    try:\n"
                        "        ls.save(target_name)\n"
                        "    except Exception as e1:\n"
                        "        save_err = str(e1)[:180]\n"
                        "        target_name = '1-1'\n"
                        "        try:\n"
                        "            ls.save(target_name)\n"
                        "        except Exception as e2:\n"
                        "            save_err = (save_err + ' | fallback: ' + str(e2))[:320]\n"
                        "            target_name = None\n"
                        "    names = []\n"
                        "    for _i in range(15):\n"
                        "        names = sorted(os.listdir(sd)) if os.path.isdir(sd) else []\n"
                        "        if target_name and any(target_name in n for n in names):\n"
                        "            break\n"
                        "        time.sleep(0.2)\n"
                        "    found = bool(target_name) and any(target_name in n for n in names)\n"
                        "    return json.dumps({'savedir': sd, 'targetName': target_name, 'found': found, 'count': len(names), 'sample': names[:8], 'saveError': save_err})\n"
                        "result = _vnm_save_probe()\n"
                    )
                    s_res = rexec(save_py, 20000)
                    fs_flushed = False
                    sync_err = None
                    for _attempt in range(2):
                        try:
                            f_res = page.evaluate(
                                "() => new Promise(resolve => { const f = (window.Module && window.Module.FS) || window.FS;"
                                " if (!f || !f.syncfs) return resolve({ ok: false, error: 'FS.syncfs unavailable' });"
                                " f.syncfs(false, e => resolve({ ok: !e, error: e ? String(e.message || e) : null })); })"
                            )
                            if isinstance(f_res, dict):
                                fs_flushed = bool(f_res.get("ok"))
                                if not fs_flushed:
                                    sync_err = f_res.get("error")
                            else:
                                fs_flushed = bool(f_res)
                        except Exception as sync_exc:
                            fs_flushed = False
                            sync_err = str(sync_exc)[:200]
                        if fs_flushed:
                            break
                        time.sleep(1.0)
                    s_data = {}
                    if s_res.get("ok") and isinstance(s_res.get("value"), str):
                        try:
                            s_data = json.loads(s_res["value"])
                        except Exception:
                            s_data = {}
                    loadsave_ok = bool(s_res.get("ok") and s_data.get("found"))
                    method = "loadsave" if loadsave_ok else "savedir-file"
                    file_probe_ok = False
                    if not loadsave_ok:
                        # Outside a script rollback checkpoint ls.save can fail on self.current
                        # being None (main-menu loop). Verify save-dir persistence directly.
                        probe_py = (
                            "import os, json, renpy\n"
                            "sd = str(renpy.config.savedir)\n"
                            "p = os.path.join(sd, '_vnm_verify_io_probe.txt')\n"
                            "tok = 'vnm-io-probe-ok'\n"
                            "verified = False\n"
                            "err = None\n"
                            "try:\n"
                            "    f = open(p, 'w')\n"
                            "    f.write(tok)\n"
                            "    f.close()\n"
                            "    f = open(p, 'r')\n"
                            "    verified = (f.read() == tok)\n"
                            "    f.close()\n"
                            "except Exception as _pe:\n"
                            "    err = str(_pe)[:200]\n"
                            "result = json.dumps({'verified': verified, 'error': err, 'savedir': sd, 'exists': os.path.isfile(p)})\n"
                        )
                        f_pr = rexec(probe_py, 10000)
                        f_pd = {}
                        if f_pr.get("ok") and isinstance(f_pr.get("value"), str):
                            try:
                                f_pd = json.loads(f_pr["value"])
                            except Exception:
                                f_pd = {}
                        file_probe_ok = bool(f_pr.get("ok") and f_pd.get("verified"))
                        if not s_data.get("savedir"):
                            s_data["savedir"] = f_pd.get("savedir")
                        report["metrics"]["saveFileProbeError"] = f_pd.get("error") or (None if f_pr.get("ok") else str(f_pr.get("error") or "")[:200])
                    roundtrip_ok = bool((loadsave_ok or file_probe_ok) and fs_flushed)
                    report["metrics"]["localSaveRoundtrip"] = roundtrip_ok
                    report["metrics"]["saveRoundtripDetail"] = {
                        "method": method,
                        "loadsaveOk": loadsave_ok,
                        "fileProbeOk": file_probe_ok,
                        "fileProbeError": report["metrics"].get("saveFileProbeError"),
                        "saveOk": bool(s_res.get("ok")),
                        "found": bool(s_data.get("found")),
                        "fsFlushed": fs_flushed,
                        "saveError": (s_data.get("saveError") or (None if s_res.get("ok") else str(s_res.get("error") or "")[:200])),
                        "syncError": sync_err,
                        "savedir": s_data.get("savedir"),
                        "sample": s_data.get("sample") or [],
                    }
                    report["checks"]["menuSmoke"] = "passed" if roundtrip_ok else "failed"
                else:
                    report["checks"]["menuSmoke"] = "not-run"

                failed_checks = []
                timeout_checks = []
                late_exc = probe_runtime_exception()
                if (
                    late_exc.get("onExceptionScreen")
                    or late_exc.get("engineQuit")
                    or (late_exc.get("tracebackFromFs") and late_exc.get("tracebackText") and late_exc.get("bridgeOk") is False)
                ):
                    tb_text = late_exc.get("tracebackText") or ""
                    report["metrics"]["runtimeException"] = tb_text[-3000:]
                    if not tb_text and late_exc.get("scopeKeys"):
                        report["metrics"]["exceptionScopeKeys"] = late_exc.get("scopeKeys")
                    summary_line = _exception_summary_line(tb_text) if tb_text else None
                    if not summary_line and late_exc.get("engineQuit"):
                        summary_line = "Engine exited with status Bye! (no Python traceback file)"
                    if not summary_line and late_exc.get("scopeKeys"):
                        summary_line = "exception screen active (scope keys: " + ", ".join(late_exc["scopeKeys"][:15]) + ")"
                    summary_line = summary_line or "Exception detected after menuSmoke"
                    report["metrics"]["runtimeExceptionSummary"] = summary_line
                    failed_checks.append("runtimeException")
                    try:
                        late_shot = ev_dir / "late-exception.png"
                        page.screenshot(path=str(late_shot), timeout=10000)
                        report["screenshots"].append(late_shot.name)
                    except Exception:
                        pass
                else:
                    # Post-menu-smoke screenshot shows the rendered game/menu state rather
                    # than the shell loading bar captured in before.png during boot.
                    try:
                        menu_shot = ev_dir / "menu.png"
                        page.screenshot(path=str(menu_shot), timeout=10000)
                        if menu_shot.name not in report["screenshots"]:
                            report["screenshots"].append(menu_shot.name)
                    except Exception:
                        pass
                for key in ("boot", "scriptEntry", "menuSmoke"):
                    if report["checks"][key] == "failed":
                        failed_checks.append(key)
                    elif report["checks"][key] == "timeout":
                        timeout_checks.append(key)
                if expect_video:
                    if report["checks"]["videoSupported"] == "failed":
                        failed_checks.append("videoSupported")
                    if report["checks"]["movieProbe"] == "failed":
                        failed_checks.append("movieProbe")
                    elif report["checks"]["movieProbe"] == "timeout":
                        timeout_checks.append("movieProbe")

                if report["tracebacks"] or failed_checks:
                    if failed_checks:
                        detail = f" ({report['metrics']['runtimeExceptionSummary']})" if report["metrics"].get("runtimeExceptionSummary") else ""
                        return _finish("failed", "Failed checks: " + ", ".join(failed_checks) + detail)
                    return _finish("failed", "Unhandled page errors recorded")
                if timeout_checks:
                    return _finish("timeout", "Timeout in: " + ", ".join(timeout_checks))
                return _finish("passed")

        except Exception as exc:  # verifier infrastructure or Playwright failure
            report["tracebacks"].append(str(exc)[:1500])
            return _finish("error", f"Verifier exception: {str(exc)[:600]}")
        finally:
            try:
                if context is not None:
                    context.close()
            except Exception:
                pass
            try:
                if browser is not None:
                    browser.close()
            except Exception:
                pass
            server.shutdown()
            server.server_close()
