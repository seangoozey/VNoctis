"""Integration tests for monkeypatchScreen inside scan_game_preflight (requires unrpa)."""

import sys
import tempfile
import unittest
from pathlib import Path

SRC = Path(__file__).resolve().parents[1] / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from preflight import scan_game_preflight


class _FakeSDKManager:
    def cached(self, _release):
        return None

    def live2d_support_status(self):
        return {"web": False}


class _FakeBuilder:
    sdk_path = "/nonexistent-sdk"
    patch_storage_path = "/nonexistent-patches"
    web_builds_path = "/nonexistent-builds"
    sdk_manager = _FakeSDKManager()

    def game_sdk_status(self, _game_path, _override=None):
        return {"targetRelease": "8.5.2", "policy": "test"}


class PreflightMonkeypatchIntegrationTests(unittest.TestCase):
    def test_scan_preflight_includes_monkeypatch_screen_and_py_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            game = Path(tmp) / "DemoGame"
            (game / "game").mkdir(parents=True)
            (game / "game" / "script.rpy").write_text(
                "label start:\n"
                "    'Hello player'\n"
                "init python:\n"
                "    config.screen_width = 1920\n"
                "    renpy.loadsave.save = my_custom_save\n",
                encoding="utf-8",
            )
            (game / "game" / "native_hook.py").write_text(
                "import subprocess\nsubprocess.Popen(['calc'])\n",
                encoding="utf-8",
            )
            (game / "game" / "native_lib.pyd").write_bytes(b"MZfake")
            report = scan_game_preflight(_FakeBuilder(), str(game))
            self.assertEqual(report["schemaVersion"], 2)
            mp = report["monkeypatchScreen"]
            self.assertEqual(mp["level"], "native-only")
            self.assertTrue(mp["highRisk"])
            self.assertTrue(mp["nativeOnly"])
            files_with_findings = {f["file"] for f in mp["findings"]}
            self.assertIn("game/script.rpy", files_with_findings)
            self.assertIn("game/native_hook.py", files_with_findings)

    def test_clean_game_reports_none_and_no_monkeypatch_risk(self):
        with tempfile.TemporaryDirectory() as tmp:
            game = Path(tmp) / "CleanGame"
            (game / "game").mkdir(parents=True)
            (game / "game" / "script.rpy").write_text(
                "define config.name = 'Clean'\nlabel start:\n    'Hello'\n    return\n",
                encoding="utf-8",
            )
            report = scan_game_preflight(_FakeBuilder(), str(game))
            mp = report["monkeypatchScreen"]
            self.assertEqual(mp["level"], "none")
            self.assertFalse(mp["highRisk"])
            self.assertFalse(mp["nativeOnly"])


if __name__ == "__main__":
    unittest.main()
