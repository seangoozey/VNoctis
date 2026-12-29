import io
import os
from pathlib import Path
import sys
import tarfile
import tempfile
import threading
import unittest
from unittest.mock import patch
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from builder import RenPyBuilder
from sdk_manager import (
    Live2DSupportError,
    RenPySDKManager,
    SDKInUseError,
    SDKNotCachedError,
    SDKPreparationCancelled,
    detect_renpy_version,
    game_uses_live2d,
    release_version,
)


def write_version(root, version):
    engine = root / "renpy"
    engine.mkdir(parents=True, exist_ok=True)
    (engine / "__init__.py").write_text(f'version = "{version}"\n', encoding="utf-8")


def make_usable_sdk(root, version):
    (root / "web").mkdir(parents=True, exist_ok=True)
    (root / "web/index.html").write_text("web", encoding="utf-8")
    if version.startswith("7."):
        (root / "web/index.js").write_text("// pyapp", encoding="utf-8")
        (root / "web/index.wasm").write_bytes(b"\x00asm")
        (root / "web/hash.txt").write_text("abc123", encoding="utf-8")
    (root / "renpy.sh").write_text("#!/bin/sh\n", encoding="utf-8")
    write_version(root, version)


def make_sdk_archive(path, release):
    files = {
        "renpy.sh": b"#!/bin/sh\n",
        "renpy/__init__.py": f'version = "{release}.26112614"\n'.encode(),
        "launcher/game/web.rpy": b"# launcher\n",
    }
    with tarfile.open(path, "w:bz2") as archive:
        for name, data in files.items():
            info = tarfile.TarInfo(f"renpy-{release}-sdk/{name}")
            info.size = len(data)
            info.mode = 0o755 if name == "renpy.sh" else 0o644
            archive.addfile(info, io.BytesIO(data))


def make_web_archive(path, release):
    legacy = release.startswith("7")
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr(f"renpy-{release}-web/index.html", "legacy index" if legacy else "original")
        if legacy:
            archive.writestr(f"renpy-{release}-web/index.js", "runtime")
            archive.writestr(f"renpy-{release}-web/index.wasm", b"\x00asm")
            archive.writestr(f"renpy-{release}-web/hash.txt", "abc123")
        else:
            archive.writestr(f"renpy-{release}-web/renpy.js", "runtime")


def make_live2d_archive(path, kind, marker):
    with zipfile.ZipFile(path, "w") as archive:
        if kind == "web":
            archive.writestr(f"CubismSdkForWeb-5-test/Core/live2dcubismcore.js", f"web {marker}")
        else:
            archive.writestr("CubismSdkForNative-5-test/Core/dll/linux/x86_64/libLive2DCubismCore.so", f"linux {marker}")
            archive.writestr("CubismSdkForNative-5-test/Core/dll/windows/x86_64/Live2DCubismCore.dll", f"windows {marker}")


class VersionDetectionTests(unittest.TestCase):
    def test_display_version_and_release(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            write_version(root, "8.6.2.26112614")
            self.assertEqual(detect_renpy_version(root), "8.6.2.26112614")
            self.assertEqual(release_version(detect_renpy_version(root)), "8.6.2")

    def test_tuple_and_vc_version_fallbacks(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            engine = root / "renpy"
            engine.mkdir()
            (engine / "__init__.py").write_text("version_tuple = (7, 8, 1, 25010101)\n")
            self.assertEqual(detect_renpy_version(root), "7.8.1.25010101")
            (engine / "__init__.py").unlink()
            (engine / "vc_version.py").write_text("vc_version = 8020000\n")
            self.assertEqual(detect_renpy_version(root), "8.2.0")
            self.assertEqual(release_version("unknown"), None)


class SDKCacheTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.default = self.root / "default"
        make_usable_sdk(self.default, "8.5.2.26010301")
        (self.default / "web/index.html").write_text("custom index")
        (self.default / "web/web-presplash.webp").write_bytes(b"custom image")
        (self.default / "lib/web").mkdir(parents=True)
        (self.default / "lib/web/live2dcubismcore.js").write_text("web live2d")
        (self.default / "lib/py3-linux-x86_64").mkdir(parents=True)
        (self.default / "lib/py3-linux-x86_64/libLive2DCubismCore.so").write_bytes(b"default native")
        self.manager = RenPySDKManager(self.default, "8.5.2.26010301")

    def tearDown(self):
        self.temporary.cleanup()

    def fake_download(self, downloads):
        def download(url, destination, cancel_event=None):
            downloads.append(url)
            release = url.rsplit("/", 1)[0].rsplit("/", 1)[-1]
            if url.endswith("-sdk.tar.bz2"):
                make_sdk_archive(destination, release)
            else:
                make_web_archive(destination, release)
        return download

    def test_install_is_complete_cached_and_uses_custom_web_shell(self):
        downloads = []
        with patch.object(self.manager, "_download", side_effect=self.fake_download(downloads)):
            installed = self.manager.ensure("8.6.2")
            self.assertEqual(installed, self.default / ".vnm-sdk-versions/8.6.2")
            if os.name != "nt":
                self.assertTrue((installed / "renpy.sh").stat().st_mode & 0o111)
            self.assertEqual((installed / "web/index.html").read_text(), "custom index")
            self.assertEqual((installed / "web/renpy.js").read_text(), "runtime")
            self.assertEqual((installed / "lib/web/live2dcubismcore.js").read_text(), "web live2d")
            self.assertEqual(
                (installed / "lib/py3-linux-x86_64/libLive2DCubismCore.so").read_bytes(),
                b"default native",
            )
            self.assertEqual(detect_renpy_version(installed), "8.6.2.26112614")
            self.assertEqual(self.manager.ensure("8.6.2"), installed)
        self.assertEqual(len(downloads), 2)
        self.assertFalse((installed / "sdk.tar.bz2").exists())
        self.assertFalse((installed / "web.zip").exists())

    def test_live2d_preflight_uses_bundled_native_and_preserves_configured_files(self):
        with patch.object(self.manager, "_download", side_effect=self.fake_download([])):
            installed = self.manager.ensure("8.6.2")
        game = self.root / "game"
        native = game / "lib/py3-windows-x86_64/Live2DCubismCore.dll"
        native.parent.mkdir(parents=True)
        native.write_bytes(b"bundled native")
        bundled_linux = game / "lib/py3-linux-x86_64/libLive2DCubismCore.so"
        bundled_linux.parent.mkdir(parents=True)
        bundled_linux.write_bytes(b"do not replace configured native")
        model = game / "game/images/model.model3.json"
        model.parent.mkdir(parents=True)
        model.write_text("{}")

        copied = self.manager.prepare_live2d_support(installed, game, game)

        self.assertEqual(copied, ["lib/py3-windows-x86_64/Live2DCubismCore.dll"])
        self.assertEqual((installed / "lib/py3-windows-x86_64/Live2DCubismCore.dll").read_bytes(), b"bundled native")
        self.assertEqual(
            (installed / "lib/py3-linux-x86_64/libLive2DCubismCore.so").read_bytes(),
            b"default native",
        )
        self.assertEqual((installed / "lib/web/live2dcubismcore.js").read_text(), "web live2d")
        self.assertEqual(self.manager.prepare_live2d_support(installed, game, game), [])

    def test_live2d_preflight_rejects_missing_browser_runtime(self):
        (self.default / "lib/web/live2dcubismcore.js").unlink()
        with patch.object(self.manager, "_download", side_effect=self.fake_download([])):
            installed = self.manager.ensure("8.6.2")
        game = self.root / "game"
        model = game / "game/images/model.model3.json"
        model.parent.mkdir(parents=True)
        model.write_text("{}")

        with self.assertRaisesRegex(Live2DSupportError, "browser Cubism runtime"):
            self.manager.prepare_live2d_support(installed, game, game)

    def test_live2d_detection_ignores_games_without_models(self):
        game = self.root / "game"
        (game / "game").mkdir(parents=True)
        self.assertFalse(game_uses_live2d(game))
        self.assertEqual(self.manager.prepare_live2d_support(self.default, game, game), [])

    def test_live2d_archive_persists_and_updates_cached_and_new_sdks(self):
        with patch.object(self.manager, "_download", side_effect=self.fake_download([])):
            installed = self.manager.ensure("8.6.2")
        archive = self.root / "CubismSdkForWeb-5-r1.zip"
        make_live2d_archive(archive, "web", "first")

        result = self.manager.install_live2d_archive("web", archive)
        self.assertTrue(result["support"]["web"])
        self.assertTrue((self.manager.support_archive_dir / "web.zip").is_file())
        self.assertEqual((installed / "lib/web/live2dcubismcore.js").read_text(), "web first")

        replacement = self.root / "replacement.zip"
        make_live2d_archive(replacement, "web", "second")
        self.manager.install_live2d_archive("web", replacement)
        self.assertEqual((installed / "lib/web/live2dcubismcore.js").read_text(), "web second")

        (self.default / "lib/web/live2dcubismcore.js").unlink()
        restarted = RenPySDKManager(self.default, "8.5.2.26010301")
        restarted.install_persistent_live2d_support()
        self.assertEqual((self.default / "lib/web/live2dcubismcore.js").read_text(), "web second")

        with patch.object(restarted, "_download", side_effect=self.fake_download([])):
            newer = restarted.ensure("8.6.3")
        self.assertEqual((newer / "lib/web/live2dcubismcore.js").read_text(), "web second")

    def test_native_zip_and_legacy_web_zip_are_installed_automatically(self):
        native = self.root / "native.zip"
        make_live2d_archive(native, "native", "native")
        self.manager.install_live2d_archive("native", native)
        self.assertEqual(
            (self.default / "lib/py3-linux-x86_64/libLive2DCubismCore.so").read_text(),
            "linux native",
        )

        legacy = self.default / "CubismSdkForWeb-5-r2.zip"
        make_live2d_archive(legacy, "web", "legacy")
        (self.default / "lib/web/live2dcubismcore.js").unlink()
        self.manager.install_persistent_live2d_support()
        self.assertEqual((self.default / "lib/web/live2dcubismcore.js").read_text(), "web legacy")

    def test_invalid_live2d_zip_is_not_persisted_or_applied(self):
        archive = self.root / "invalid.zip"
        archive.write_bytes(b"not a zip")
        with self.assertRaisesRegex(ValueError, "not a valid zip"):
            self.manager.install_live2d_archive("web", archive)
        self.assertFalse((self.manager.support_archive_dir / "web.zip").exists())
        self.assertEqual((self.default / "lib/web/live2dcubismcore.js").read_text(), "web live2d")

        missing_web = self.root / "missing-web.zip"
        with zipfile.ZipFile(missing_web, "w") as output:
            output.writestr("README.txt", "wrong archive")
        with self.assertRaisesRegex(ValueError, "Core/live2dcubismcore.js"):
            self.manager.install_live2d_archive("web", missing_web)

    def test_legacy_web_shell_is_not_overwritten_and_wrong_cached_shell_is_repaired(self):
        with patch.object(self.manager, "_download", side_effect=self.fake_download([])):
            installed = self.manager.ensure("7.4.4")
        self.assertEqual((installed / "web/index.html").read_text(), "legacy index")
        self.assertTrue((installed / "web/index.js").is_file())
        self.assertIsNotNone(self.manager.cached("7.4.4"))

        (installed / "web/index.html").write_text('<script src="renpy.js"></script>')
        self.assertIsNone(self.manager.cached("7.4.4"))
        with patch.object(self.manager, "_download", side_effect=self.fake_download([])):
            repaired = self.manager.ensure("7.4.4")
        self.assertEqual(repaired, installed)
        self.assertEqual((installed / "web/index.html").read_text(), "legacy index")
        self.assertIsNotNone(self.manager.cached("7.4.4"))

    def test_failed_install_leaves_no_apparent_cache(self):
        with patch.object(self.manager, "_download", side_effect=OSError("offline")):
            with self.assertRaisesRegex(RuntimeError, "8.6.2.*offline"):
                self.manager.ensure("8.6.2")
        self.assertFalse((self.manager.cache_root / "8.6.2").exists())
        self.assertEqual(list(self.manager.cache_root.glob(".8.6.2-*")), [])
        self.assertFalse(self.manager.in_use("8.6.2"))

    def test_invalid_release_cannot_escape_cache(self):
        with self.assertRaises(ValueError):
            self.manager.ensure("../8.6.2")

    def test_cache_listing_reports_versions_and_disk_usage(self):
        default_size = self.manager.list_cached()[0]["sizeBytes"]
        with patch.object(self.manager, "_download", side_effect=self.fake_download([])):
            installed = self.manager.ensure("8.6.2")
        entries = self.manager.list_cached()
        self.assertEqual([entry["release"] for entry in entries], ["8.5.2", "8.6.2"])
        self.assertEqual(entries[0]["version"], "8.5.2.26010301")
        self.assertEqual(entries[0]["sizeBytes"], default_size)
        self.assertTrue(entries[0]["isDefault"])
        self.assertFalse(entries[0]["removable"])
        self.assertEqual(entries[1]["version"], "8.6.2.26112614")
        self.assertEqual(entries[1]["path"], str(installed))
        self.assertGreater(entries[1]["sizeBytes"], 0)
        self.assertTrue(entries[1]["removable"])

    def test_removal_protects_default_and_acquired_sdk(self):
        with patch.object(self.manager, "_download", side_effect=self.fake_download([])):
            installed = self.manager.ensure("8.6.2")
        with self.assertRaises(SDKInUseError):
            self.manager.remove("8.5.2")
        self.manager.acquire(installed)
        with self.assertRaises(SDKInUseError):
            self.manager.remove("8.6.2")
        self.assertTrue(self.manager.in_use("8.6.2"))
        self.manager.release(installed)
        self.assertFalse(self.manager.in_use("8.6.2"))
        self.assertTrue(self.manager.remove("8.6.2"))
        self.assertIsNone(self.manager.cached("8.6.2"))
        self.assertFalse(self.manager.remove("8.6.2"))

    def test_active_download_is_protected_from_removal(self):
        started = threading.Event()
        proceed = threading.Event()
        fake = self.fake_download([])

        def blocking_download(url, destination, cancel_event=None):
            started.set()
            self.assertTrue(proceed.wait(5))
            fake(url, destination, cancel_event)

        errors = []
        def prepare():
            try:
                with patch.object(self.manager, "_download", side_effect=blocking_download):
                    self.manager.ensure("8.6.2")
            except Exception as exc:  # Propagate thread failures to the test.
                errors.append(exc)

        thread = threading.Thread(target=prepare)
        thread.start()
        self.assertTrue(started.wait(5))
        with self.assertRaises(SDKInUseError):
            self.manager.remove("8.6.2")
        proceed.set()
        thread.join(5)
        self.assertFalse(thread.is_alive())
        self.assertEqual(errors, [])
        self.assertIsNotNone(self.manager.cached("8.6.2"))

    def test_cancellation_cleans_temporary_files_and_usage(self):
        cancel = threading.Event()
        cancel.set()
        with self.assertRaises(SDKPreparationCancelled):
            self.manager.ensure("8.6.2", cancel)
        self.assertFalse(self.manager.in_use("8.6.2"))
        self.assertFalse((self.manager.cache_root / "8.6.2").exists())
        self.assertEqual(list(self.manager.cache_root.glob(".8.6.2-*")), [])


class SDKSelectionTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.default = self.root / "default"
        make_usable_sdk(self.default, "8.5.2.26010301")
        self.builder = RenPyBuilder(self.default, self.root / "games", self.root / "builds", "http://unused")
        self.game = self.root / "games/game"
        (self.game / "game").mkdir(parents=True)
        self.lines = []

    async def asyncTearDown(self):
        self.temporary.cleanup()

    async def log(self, line):
        self.lines.append(line)

    async def test_newer_game_uses_matching_cached_sdk(self):
        write_version(self.game, "8.6.2.26112614")
        matching = self.default / ".vnm-sdk-versions/8.6.2"
        make_usable_sdk(matching, "8.6.2.26112614")
        with patch.object(self.builder.sdk_manager, "ensure") as ensure:
            path, version = await self.builder._select_sdk(str(self.game), self.log)
        ensure.assert_not_called()
        self.assertEqual(path, matching)
        self.assertEqual(version, "8.6.2.26112614")
        self.assertTrue(any("Using cached policy target" in line for line in self.lines))
        self.assertEqual(self.builder.game_sdk_status(str(self.game))["status"], "cached")

    async def test_newer_game_without_cache_fails_instead_of_downloading(self):
        write_version(self.game, "8.6.2.26112614")
        with patch.object(self.builder.sdk_manager, "ensure") as ensure:
            with self.assertRaisesRegex(SDKNotCachedError, "8.6.2 is not cached"):
                await self.builder._select_sdk(str(self.game), self.log)
        ensure.assert_not_called()
        status = self.builder.game_sdk_status(str(self.game))
        self.assertEqual(status["gameVersion"], "8.6.2.26112614")
        self.assertEqual(status["release"], "8.6.2")
        self.assertEqual(status["status"], "missing")
        self.assertFalse(status["cached"])

    async def test_same_release_keeps_configured_sdk(self):
        write_version(self.game, "8.5.2.99999999")
        with patch.object(self.builder.sdk_manager, "ensure") as ensure:
            path, version = await self.builder._select_sdk(str(self.game), self.log)
        ensure.assert_not_called()
        self.assertEqual((path, version), (self.default, "8.5.2.26010301"))
        self.assertEqual(self.builder.game_sdk_status(str(self.game))["status"], "configured")

    async def test_pinned_74_series_policy_uses_target_for_status_and_selection(self):
        write_version(self.game, "7.4.4")
        status = self.builder.game_sdk_status(str(self.game))
        self.assertEqual(status["gameVersion"], "7.4.4")
        self.assertEqual(status["targetRelease"], "7.4.11")
        self.assertEqual(status["policy"], "series-pinned")
        self.assertEqual(status["status"], "missing")

        target = self.default / ".vnm-sdk-versions/7.4.11"
        make_usable_sdk(target, "7.4.11.2266")
        path, version = await self.builder._select_sdk(str(self.game), self.log)
        self.assertEqual(path, target)
        self.assertEqual(version, "7.4.11.2266")
        self.assertEqual(self.builder.game_sdk_status(str(self.game))["status"], "cached")

        original = self.default / ".vnm-sdk-versions/7.4.4"
        make_usable_sdk(original, "7.4.4")
        path, _ = await self.builder._select_sdk(str(self.game), self.log, "7.4.4")
        self.assertEqual(path, original)
        self.assertEqual(self.builder.game_sdk_status(str(self.game), "7.4.4")["policy"], "game-override")

    async def test_unversioned_game_uses_configured_fallback(self):
        with patch.object(self.builder.sdk_manager, "ensure") as ensure:
            path, version = await self.builder._select_sdk(str(self.game), self.log)
        ensure.assert_not_called()
        self.assertEqual((path, version), (self.default, "8.5.2.26010301"))
        self.assertTrue(any("not detected" in line for line in self.lines))


if __name__ == "__main__":
    unittest.main()
