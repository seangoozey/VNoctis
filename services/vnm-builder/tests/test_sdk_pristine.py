"""Phase 3 pristine SDK cache restoration tests."""

from __future__ import annotations

import io
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from sdk_pristine import ensure_pristine_web, is_vnm_custom_index

UPSTREAM_INDEX = b"<!doctype html><html><head><title>Ren'Py Web Game</title></head><body>upstream</body></html>"
CUSTOM_INDEX = "<html><head></head><body><p id=\"vnm-save-export-note\">custom</p><style>#statusRow{}</style></body></html>".encode("utf-8")


def fake_web_zip_blob() -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr("renpy-8.5.2-web/index.html", UPSTREAM_INDEX)
        z.writestr("renpy-8.5.2-web/web-presplash.webp", b"pristine-presplash")
        z.writestr("renpy-8.5.2-web/icons/icon-72x72.png", b"icon")
    return buf.getvalue()


class PristineSdkTests(unittest.TestCase):
    def test_repairs_custom_index_from_web_zip_then_idempotent_offline(self):
        with tempfile.TemporaryDirectory() as tmp:
            sdk = Path(tmp)
            (sdk / "web").mkdir()
            (sdk / "web" / "index.html").write_bytes(CUSTOM_INDEX)
            (sdk / "web" / "web-presplash.webp").write_bytes(b"old-presplash")
            versioned = sdk / ".vnm-sdk-versions" / "7.6.3" / "web"
            versioned.mkdir(parents=True)
            (versioned / "index.html").write_bytes(b"7.6.3 untouched")

            calls = []
            def downloader(rel):
                calls.append(rel)
                return fake_web_zip_blob()

            first = ensure_pristine_web(sdk, "8.5.2", downloader=downloader)
            self.assertTrue(first["changed"])
            self.assertEqual(first["source"], "web-zip")
            self.assertEqual((sdk / "web" / "index.html").read_bytes(), UPSTREAM_INDEX)
            self.assertEqual((sdk / "web" / "web-presplash.webp").read_bytes(), b"pristine-presplash")
            self.assertEqual(calls, ["8.5.2"])

            # Mutate again, then verify repair works with NO network (local backup).
            (sdk / "web" / "index.html").write_bytes(CUSTOM_INDEX)
            second = ensure_pristine_web(sdk, "8.5.2", downloader=lambda rel: (_ for _ in ()).throw(RuntimeError("no network")))
            self.assertTrue(second["changed"])
            self.assertEqual(second["source"], "local-backup")
            self.assertEqual((sdk / "web" / "index.html").read_bytes(), UPSTREAM_INDEX)

            # Third run is a no-op and does not rewrite mtime.
            mtime_before = (sdk / "web" / "index.html").stat().st_mtime_ns
            third = ensure_pristine_web(sdk, "8.5.2", downloader=lambda rel: self.fail("must not download"))
            self.assertFalse(third["changed"])
            self.assertEqual((sdk / "web" / "index.html").stat().st_mtime_ns, mtime_before)

            # Versioned SDK directories never touched.
            self.assertEqual((versioned / "index.html").read_bytes(), b"7.6.3 untouched")

    def test_offline_network_failure_is_non_fatal_and_preserves_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            sdk = Path(tmp)
            (sdk / "web").mkdir()
            (sdk / "web" / "index.html").write_bytes(CUSTOM_INDEX)
            result = ensure_pristine_web(sdk, "8.5.2", downloader=lambda rel: (_ for _ in ()).throw(OSError("offline")))
            self.assertFalse(result["changed"])
            self.assertIn("warning", result)
            self.assertEqual((sdk / "web" / "index.html").read_bytes(), CUSTOM_INDEX)

    def test_pristine_unmodified_index_recorded_without_network(self):
        with tempfile.TemporaryDirectory() as tmp:
            sdk = Path(tmp)
            (sdk / "web").mkdir()
            (sdk / "web" / "index.html").write_bytes(UPSTREAM_INDEX)
            result = ensure_pristine_web(sdk, "8.5.2", downloader=lambda rel: self.fail("no download needed"))
            self.assertFalse(result["changed"])
            self.assertTrue(is_vnm_custom_index(CUSTOM_INDEX.decode()))
            self.assertFalse(is_vnm_custom_index(UPSTREAM_INDEX.decode()))


if __name__ == "__main__":
    unittest.main()
