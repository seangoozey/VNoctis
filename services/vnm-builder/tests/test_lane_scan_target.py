from __future__ import annotations

import asyncio
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from lanes import lane_scan_target_override  # noqa: E402
from lint_check import run_target_sdk_lint  # noqa: E402
from preflight import scan_game_preflight  # noqa: E402
from sdk_manager import SDKNotCachedError  # noqa: E402

PLUGIN_ENV = {
    "WEB_PLUGIN_REGISTRY": "true",
    "WEB_TEMPLATE_SHELL_HOOKS": "true",
    "WEB_LANE_ROUTING": "true",
    "PY3_MODERN_HOST_SDK": "",
}


class _SdkManagerStub:
    def cached(self, _release):
        return None

    def live2d_support_status(self):
        return {"web": False}


class _BuilderStub:
    def __init__(self, root: Path):
        self.sdk_path = str(root / "default-sdk")
        self.sdk_version = "9.9.9"
        self.patch_storage_path = root / "patches"
        self.sdk_manager = _SdkManagerStub()
        self.seen_targets = []

    def game_sdk_status(self, _game_path, target_override=None):
        self.seen_targets.append(target_override)
        target = target_override or "7.4.11"
        return {
            "targetRelease": target, "release": target, "policy": "game-override" if target_override else "series-pinned",
            "gameVersion": "7.4.6",
        }


class LaneScanTargetTests(unittest.TestCase):
    def test_lane_scan_target_override_modes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "renpy").mkdir()
            (root / "renpy" / "__init__.py").write_text('version = "7.4.6"\n', encoding="utf-8")
            with mock.patch.dict(os.environ, PLUGIN_ENV):
                self.assertEqual(lane_scan_target_override(str(root), "7.4.11"), ("7.6.3", "py2-pyapp"))
                self.assertEqual(
                    lane_scan_target_override(str(root), "7.4.11", explicit_lane="py3-modern"),
                    ("8.5.2", "py3-modern"),
                )
                with self.assertRaises(ValueError):
                    lane_scan_target_override(str(root), "7.4.11", explicit_lane="bogus-lane")
            with mock.patch.dict(os.environ, {**PLUGIN_ENV, "WEB_LANE_ROUTING": "false"}):
                self.assertEqual(lane_scan_target_override(str(root), "7.4.11"), ("8.5.2", "py3-modern"))
            with mock.patch.dict(os.environ, {"WEB_PLUGIN_REGISTRY": "false", "WEB_TEMPLATE_SHELL_HOOKS": "false"}):
                self.assertEqual(lane_scan_target_override(str(root), "7.4.11"), ("7.4.11", None))

    def test_preflight_video_stripping_uses_lane_host_not_game_target(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "renpy").mkdir()
            (root / "renpy" / "__init__.py").write_text('version = "7.4.6"\n', encoding="utf-8")
            (root / "game").mkdir()
            (root / "game" / "script.rpy").write_text("label start:\n    return\n", encoding="utf-8")
            (root / "game" / "intro.webm").write_bytes(b"fake-webm")

            # Legacy mode scans against 7.4.11 -> legacy web packaging strips video.
            builder = _BuilderStub(root)
            with mock.patch.dict(os.environ, {"WEB_PLUGIN_REGISTRY": "false", "WEB_TEMPLATE_SHELL_HOOKS": "false"}):
                legacy = scan_game_preflight(builder, str(root), target_override="7.4.11")
            self.assertEqual(legacy["targetRelease"], "7.4.11")
            self.assertEqual(legacy["checks"]["video"]["strippedCount"], 1)
            self.assertIsNone(legacy["buildLane"])

            # Plugin lane mode scans py2-pyapp host 7.6.3 -> web-capable runtime, no stripping.
            with mock.patch.dict(os.environ, PLUGIN_ENV):
                lane = scan_game_preflight(builder, str(root), target_override="7.4.11")
                self.assertEqual(builder.seen_targets[-1], "7.6.3")
                self.assertEqual(lane["targetRelease"], "7.6.3")
                self.assertEqual(lane["buildLane"], "py2-pyapp")
                self.assertEqual(lane["checks"]["video"]["strippedCount"], 0)
                self.assertEqual(lane["monkeypatchScreen"]["level"], "none")

                # Explicit lane override scans the overridden lane's host even when lane routing is on.
                modern = scan_game_preflight(builder, str(root), target_override="7.4.11", lane_override="py3-modern")
                self.assertEqual(builder.seen_targets[-1], "8.5.2")
                self.assertEqual(modern["targetRelease"], "8.5.2")
                self.assertEqual(modern["buildLane"], "py3-modern")

    def test_lint_resolves_lane_host_sdk_before_sdk_cache_lookup(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "renpy").mkdir()
            (root / "renpy" / "__init__.py").write_text('version = "7.4.6"\n', encoding="utf-8")
            (root / "game").mkdir()
            (root / "game" / "script.rpy").write_text("label start:\n    return\n", encoding="utf-8")
            builder = _BuilderStub(root)
            with mock.patch.dict(os.environ, PLUGIN_ENV):
                with self.assertRaises(SDKNotCachedError):
                    asyncio.run(run_target_sdk_lint(builder, "lintjob1", str(root), sdk_target="7.4.11"))
            self.assertEqual(builder.seen_targets, ["7.6.3"])


if __name__ == "__main__":
    unittest.main()
