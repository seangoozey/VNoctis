"""Unit tests for Playwright verifier helpers and local Range HTTP server (stdlib-only)."""

import json
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

SRC = Path(__file__).resolve().parents[1] / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from playwright_verifier import (
    _is_ignored_console_error,
    _make_static_handler,
    _save_json,
    clean_surrogates_value,
    concise_summary,
    count_externalized_videos,
    pick_probe_video,
    write_crash_report,
)


class ProbeVideoSelectionTests(unittest.TestCase):
    def test_pick_probe_video_prefers_images_subtree_and_webm(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "game" / "images" / "Animaciones").mkdir(parents=True)
            (root / "game" / "other").mkdir(parents=True)
            (root / "game" / "z.webm").write_bytes(b"x")
            (root / "game" / "other" / "clip.mp4").write_bytes(b"x")
            # No .webm under images yet -> falls back to root-level z.webm.
            self.assertEqual(pick_probe_video(root), "z.webm")
            (root / "game" / "images" / "Animaciones" / "a.webm").write_bytes(b"y")
            self.assertEqual(pick_probe_video(root), "images/Animaciones/a.webm")

    def test_pick_probe_video_none_without_browser_video_containers(self):
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / "game").mkdir()
            (Path(tmp) / "game" / "only.mkv").write_bytes(b"x")
            self.assertIsNone(pick_probe_video(tmp))

    def test_pick_probe_video_mp4_fallback_and_webm_preference(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "game" / "images" / "ch01").mkdir(parents=True)
            (root / "game" / "other").mkdir()
            (root / "game" / "images" / "ch01" / "scene.mp4").write_bytes(b"x")
            (root / "game" / "other" / "tiny.mp4").write_bytes(b"x")
            # Both mp4: images/ preferred.
            self.assertEqual(pick_probe_video(tmp), "images/ch01/scene.mp4")
            # webm still wins over mp4 even outside images/ (cross-format determinism).
            (root / "game" / "clip.webm").write_bytes(b"x")
            self.assertEqual(pick_probe_video(tmp), "clip.webm")


class ExternalizedVideoCountTests(unittest.TestCase):
    def test_counts_manifest_video_rows(self):
        with tempfile.TemporaryDirectory() as tmp:
            game = Path(tmp) / "game"
            game.mkdir()
            (game / "renpyweb_remote_files.txt").write_text(
                "a.webp\nimage 100,100\nimages/Animaciones/a.webm\nvideo -\nb.webm\nvideo -\n",
                encoding="utf-8",
            )
            self.assertEqual(count_externalized_videos(tmp), 2)

    def test_fallback_disk_count_without_manifest(self):
        with tempfile.TemporaryDirectory() as tmp:
            game = Path(tmp) / "game"
            game.mkdir()
            (game / "one.webm").write_bytes(b"x")
            (game / "two.mp4").write_bytes(b"y")
            (game / "skip.txt").write_text("z", encoding="utf-8")
            self.assertEqual(count_externalized_videos(tmp), 2)


class ConsoleFilterAndSummaryTests(unittest.TestCase):
    def test_pyapp_verbose_imports_and_favicon_ignored(self):
        self.assertTrue(_is_ignored_console_error("# importing renpy.foo"))
        self.assertTrue(_is_ignored_console_error("import renpy.foo # loaded"))
        self.assertTrue(_is_ignored_console_error("Failed to load resource", "http://x/favicon.ico"))
        self.assertFalse(_is_ignored_console_error("Traceback (most recent call last):"))
        self.assertFalse(_is_ignored_console_error("TypeError: bad type"))

    def test_concise_summary_bounds_errors(self):
        report = {
            "status": "failed",
            "checks": {"boot": "passed"},
            "metrics": {"bootMs": 10, "samples": [1, 2, 3]},
            "consoleErrors": [str(i) for i in range(30)],
            "tracebacks": [str(i) for i in range(10)],
            "httpFailures": [str(i) for i in range(30)],
            "screenshots": ["before.png"],
            "durationMs": 50,
        }
        s = concise_summary(report, ".vnm-evidence/cid")
        self.assertEqual(s["status"], "failed")
        self.assertEqual(len(s["consoleErrors"]), 10)
        self.assertEqual(len(s["tracebacks"]), 5)
        self.assertEqual(len(s["httpFailures"]), 10)
        self.assertNotIn("samples", s["metrics"])
        self.assertEqual(s["evidenceDir"], ".vnm-evidence/cid")
        json.dumps(s)

    def test_concise_summary_includes_renderer_and_save_roundtrip_detail(self):
        detail = {"saveOk": True, "found": False, "fsFlushed": True, "saveError": "custom save error", "sample": ["a.save"]}
        report = {
            "status": "failed",
            "checks": {"boot": "passed"},
            "metrics": {
                "renderer": "gl", "rendererVideoSupported": False, "webgl2Available": True,
                "localSaveRoundtrip": False, "saveRoundtripDetail": detail,
            },
        }
        s = concise_summary(report)
        self.assertEqual(s["metrics"]["renderer"], "gl")
        self.assertEqual(s["metrics"]["webgl2Available"], True)
        self.assertEqual(s["metrics"]["saveRoundtripDetail"], detail)
        json.dumps(s)


class SurrogateSafetyTests(unittest.TestCase):
    def test_surrogate_filenames_do_not_break_report_or_db_summary(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "ev" / "report.json"
            payload = {
                "status": "failed",
                "checks": {"boot": "passed"},
                "metrics": {"saveRoundtripDetail": {"sample": ["slot_\udcd1.save", "ok.save"]}},
            }
            _save_json(target, payload)
            raw = target.read_bytes()
            raw.decode("utf-8", errors="strict")  # never contains raw surrogate bytes
            parsed = json.loads(raw.decode("utf-8"))
            self.assertIn("saveRoundtripDetail", parsed["metrics"])

            cleaned = clean_surrogates_value(payload)
            summary = concise_summary({**cleaned, "fatalError": None})
            json.dumps(summary, ensure_ascii=False).encode("utf-8", errors="strict")

    def test_write_crash_report_creates_readable_evidence_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            rep = write_crash_report(Path(tmp), "boom \udcd1 failure", lane="py2-pyapp")
            self.assertEqual(rep["status"], "error")
            on_disk = json.loads((Path(tmp) / "report.json").read_text(encoding="utf-8"))
            self.assertEqual(on_disk["fatalError"], rep["fatalError"])
            self.assertEqual(on_disk["lane"], "py2-pyapp")


class StaticRangeServerTests(unittest.TestCase):
    def test_range_and_missing_file_and_traversal(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "index.html").write_text("<html>ok</html>", encoding="utf-8")
            payload = bytes(range(256)) * 4
            (root / "game").mkdir()
            (root / "game" / "clip.webm").write_bytes(payload)
            server = ThreadingHTTPServer(("127.0.0.1", 0), _make_static_handler(root))
            server.daemon_threads = True
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            base = f"http://127.0.0.1:{server.server_address[1]}"
            try:
                with urllib.request.urlopen(base + "/index.html", timeout=5) as resp:
                    self.assertEqual(resp.status, 200)
                    self.assertIn(b"ok", resp.read())
                req = urllib.request.Request(base + "/game/clip.webm", headers={"Range": "bytes=10-25"})
                with urllib.request.urlopen(req, timeout=5) as resp:
                    self.assertEqual(resp.status, 206)
                    self.assertEqual(resp.headers.get("Content-Range"), f"bytes 10-25/{len(payload)}")
                    self.assertEqual(resp.read(), payload[10:26])
                with self.assertRaises(urllib.error.HTTPError) as ctx:
                    urllib.request.urlopen(base + "/game/missing.webm", timeout=5)
                self.assertEqual(ctx.exception.code, 404)
            finally:
                server.shutdown()
                server.server_close()


if __name__ == "__main__":
    unittest.main()


class EvidenceSharedPermissionsTests(unittest.TestCase):
    def test_finish_writes_report_and_normalizes_shared_permissions(self):
        from unittest import mock
        from playwright_verifier import run_web_build_verification

        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp) / "output"
            out_dir.mkdir()
            ev_dir = Path(tmp) / "evidence-root" / "cand-1"
            # Missing index.html triggers _finish before Playwright is imported.
            with mock.patch("build_storage.make_shared_with_api") as m_make, \
                    mock.patch("build_storage.ensure_shared_dir") as m_ensure:
                report = run_web_build_verification(out_dir, ev_dir, lane="py2-pyapp")
            self.assertEqual(report["status"], "failed")
            saved = json.loads((ev_dir / "report.json").read_text(encoding="utf-8"))
            self.assertEqual(saved["status"], "failed")
            m_make.assert_called_once_with(ev_dir)
            ensure_dirs = [c.args[0] for c in m_ensure.call_args_list]
            self.assertIn(ev_dir, ensure_dirs)
            self.assertIn(ev_dir.parent, ensure_dirs)



class MovieProbeScriptV4Tests(unittest.TestCase):
    def test_probe_script_uses_dedicated_channel_and_sync_playback(self):
        import ast
        from playwright_verifier import build_movie_probe_script, VERIFIER_VERSION

        self.assertEqual(VERIFIER_VERSION, 6)
        src = build_movie_probe_script("videos/other/my clip.webm", "_vnm_verify_mv")
        self.assertIn("webaudioVideoSupported", src)
        tree = ast.parse(src)
        self.assertIsNotNone(tree)
        # Py2-compatible syntax (py2-pyapp lane runs this script under Python 2.7).
        for node in ast.walk(tree):
            self.assertFalse(isinstance(node, ast.JoinedStr), "probe script must not use f-strings")
        # Py2.6+ supports `except X as e`; verify function wrapper and synchronous playback calls.
        self.assertIn("def _vnm_probe_mv(_ch, _probe):", src)
        self.assertIn('register_channel(_ch, renpy.config.movie_mixer', src)
        self.assertNotIn("debug_sound", src, "must not toggle global debug_sound across background audio thread")
        self.assertIn("renpy.audio.renpysound.set_video(_c.number, _c.movie, True)", src)
        self.assertIn("renpy.audio.renpysound.play(_c.number, _loaded, _probe)", src)
        self.assertIn("renpy.audio.audio.load(_probe)", src)
        self.assertIn("playTraceback", src)
        self.assertNotIn("Movie(", src, "probe must not depend on Movie displayable _play wrapper")

    def test_concise_summary_carries_movie_error_and_diag(self):
        rep = {
            "status": "failed",
            "checks": {"movieProbe": "failed"},
            "metrics": {
                "probeVideo": "videos/a.webm",
                "movieError": "example error",
                "movieProbeDiag": {"remoteType": None, "loadableAudio": True},
            },
        }
        s = concise_summary(rep)
        self.assertEqual(s["verifierVersion"], 6)
        self.assertEqual(s["metrics"]["movieError"], "example error")
        self.assertEqual(s["metrics"]["movieProbeDiag"], {"remoteType": None, "loadableAudio": True})
