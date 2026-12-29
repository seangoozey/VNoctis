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
    concise_summary,
    count_externalized_videos,
    pick_probe_video,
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

    def test_pick_probe_video_none_without_webm(self):
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / "game").mkdir()
            (Path(tmp) / "game" / "only.mp4").write_bytes(b"x")
            self.assertIsNone(pick_probe_video(tmp))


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
