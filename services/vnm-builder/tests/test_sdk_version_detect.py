"""Unit tests for literal Ren'Py version detection (including Python 2 unicode literals)."""

import sys
import tempfile
import unittest
from pathlib import Path

SRC = Path(__file__).resolve().parents[1] / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

try:
    import httpx  # noqa: F401
except ModuleNotFoundError:
    import types
    sys.modules.setdefault("httpx", types.ModuleType("httpx"))

from sdk_manager import detect_renpy_version


class DetectRenpyVersionTests(unittest.TestCase):
    def _detect_from_init(self, text: str):
        with tempfile.TemporaryDirectory() as tmp:
            renpy_dir = Path(tmp) / "renpy"
            renpy_dir.mkdir()
            (renpy_dir / "__init__.py").write_text(text, encoding="utf-8")
            return detect_renpy_version(tmp)

    def test_python2_unicode_literal(self):
        self.assertEqual(self._detect_from_init("version = u'7.6.3.23091805'\n"), "7.6.3.23091805")

    def test_python2_raw_unicode_literal(self):
        self.assertEqual(self._detect_from_init('version = ur"7.4.6.123456"\n'), "7.4.6.123456")

    def test_plain_and_raw_literals(self):
        self.assertEqual(self._detect_from_init('version = "8.5.2.26010301"\n'), "8.5.2.26010301")
        self.assertEqual(self._detect_from_init("version = r'7.4.11'\n"), "7.4.11")

    def test_version_tuple_fallback(self):
        self.assertEqual(self._detect_from_init("version_tuple = (8, 5, 2, 26010301)\n"), "8.5.2.26010301")

    def test_missing_version_returns_none(self):
        self.assertIsNone(self._detect_from_init("# no version here\n"))


if __name__ == "__main__":
    unittest.main()


class SDKWebRuntimeRepairTests(unittest.TestCase):
    def _make_web_zip(self, root: Path) -> Path:
        import zipfile
        zip_path = root / "fake-web.zip"
        with zipfile.ZipFile(zip_path, "w") as zf:
            base = "renpy-7.6.3-web"
            zf.writestr(f"{base}/index.html", "<html><title>%%TITLE%%</title></html>")
            zf.writestr(f"{base}/index.js", "// pyapp runtime")
            zf.writestr(f"{base}/index.wasm", b"\x00asm")
            zf.writestr(f"{base}/hash.txt", "abc123")
        return zip_path

    def test_ensure_repairs_partial_pyapp_web_in_place_without_sdk_tarball(self):
        from unittest.mock import patch
        from sdk_manager import RenPySDKManager

        with tempfile.TemporaryDirectory() as tmp:
            default = Path(tmp) / "sdk-default"
            default.mkdir()
            mgr = RenPySDKManager(default, "8.5.2.26010301")
            cached = mgr.cache_root / "7.6.3"
            (cached / "web").mkdir(parents=True)
            (cached / "renpy.py").write_text("# launcher", encoding="utf-8")
            (cached / "web" / "index.html").write_text("<html></html>", encoding="utf-8")
            (cached / "renpy").mkdir()
            self.assertTrue(mgr._usable(cached))
            self.assertFalse(mgr._web_complete(cached, "7.6.3"))

            web_zip = self._make_web_zip(Path(tmp))
            downloads = []

            def fake_download(url, dest, cancel_event=None):
                downloads.append(url)
                import shutil
                shutil.copy2(web_zip, dest)

            with patch.object(mgr, "_download", side_effect=fake_download), \
                 patch.object(mgr, "install_persistent_live2d_support", return_value=None):
                result = mgr.ensure("7.6.3")

            self.assertEqual(result, cached)
            self.assertEqual(downloads, ["https://www.renpy.org/dl/7.6.3/renpy-7.6.3-web.zip"])
            self.assertTrue(mgr._web_complete(cached, "7.6.3"))
            self.assertTrue((cached / "renpy" ).is_dir(), "existing SDK payload preserved")

            # Second ensure call is a no-op with zero downloads.
            with patch.object(mgr, "_download", side_effect=AssertionError("unexpected download")), \
                 patch.object(mgr, "install_persistent_live2d_support", return_value=None):
                self.assertEqual(mgr.ensure("7.6.3"), cached)
