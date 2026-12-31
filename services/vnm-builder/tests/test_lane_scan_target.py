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
from preflight import scan_game_preflight, web_packaging_externalizes_videos  # noqa: E402
from compatibility import supports_web_build_command  # noqa: E402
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
                    ("8.6.2", "py3-modern"),
                )
                with self.assertRaises(ValueError):
                    lane_scan_target_override(str(root), "7.4.11", explicit_lane="bogus-lane")
            with mock.patch.dict(os.environ, {**PLUGIN_ENV, "WEB_LANE_ROUTING": "false"}):
                self.assertEqual(lane_scan_target_override(str(root), "7.4.11"), ("8.6.2", "py3-modern"))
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
                self.assertEqual(builder.seen_targets[-1], "8.6.2")
                self.assertEqual(modern["targetRelease"], "8.6.2")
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

    def test_763_web_rpy_without_cli_registration_externalizes_videos(self):
        """Real 7.6.3 web.rpy shape: label web_build + 'video -' rule, no register_command.

        supports_web_build_command is False (builder uses its build_web adapter),
        but videos are externalized, never stripped — preflight must report that.
        """
        self.assertFalse(web_packaging_externalizes_videos(None, "7.4.11"))
        self.assertTrue(web_packaging_externalizes_videos(None, "7.6.3"))
        self.assertTrue(web_packaging_externalizes_videos(None, "8.5.2"))

        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            sdk763 = base / "cached-763"
            (sdk763 / "launcher" / "game").mkdir(parents=True)
            (sdk763 / "launcher" / "game" / "web.rpy").write_text(
                'label web_build:\n    $ build_web()\n'
                "class ProgressiveFilter(object):\n"
                "    def filter(self, file, variant, format):\n"
                "        elif (ext.lower() in ('.ogv', '.webm', '.mp4', '.mkv', '.avi')):\n"
                "            self.remote_files[file.name[len('game/'):]] = 'video -'\n",
                encoding="utf-8",
            )
            self.assertFalse(supports_web_build_command(sdk763))
            self.assertTrue(web_packaging_externalizes_videos(sdk763, "7.6.3"))

            root = base / "game-src"
            (root / "renpy").mkdir(parents=True)
            (root / "renpy" / "__init__.py").write_text('version = "7.5.1"\n', encoding="utf-8")
            (root / "game").mkdir()
            (root / "game" / "d11.rpy").write_text("label start:\n    $ renpy.movie_cutscene('clip.webm')\n", encoding="utf-8")
            (root / "game" / "clip.webm").write_bytes(b"fake-webm")

            class Cached763Builder(_BuilderStub):
                def game_sdk_status(self, _p, target_override=None):
                    t = target_override or "7.5.1"
                    return {"targetRelease": t, "release": t, "policy": "test", "gameVersion": "7.5.1"}

            b = Cached763Builder(root)
            b.sdk_manager = type("SM", (), {
                "cached": lambda self, rel: sdk763 if rel == "7.6.3" else None,
                "live2d_support_status": lambda self: {"web": False},
            })()

            # Legacy mode explicit 7.6.3 target: must also not claim video stripping.
            with mock.patch.dict(os.environ, {"WEB_PLUGIN_REGISTRY": "false", "WEB_TEMPLATE_SHELL_HOOKS": "false"}):
                legacy763 = scan_game_preflight(b, str(root), target_override="7.6.3")
            self.assertFalse(legacy763["legacyWebPackaging"])
            self.assertEqual(legacy763["checks"]["video"]["strippedCount"], 0)
            self.assertNotIn("legacy-video-stripped", {f["code"] for f in legacy763["findings"]})

            # Lane mode py2-pyapp host 7.6.3: positive externalization finding, risk not raised for video.
            with mock.patch.dict(os.environ, PLUGIN_ENV):
                lane = scan_game_preflight(b, str(root), target_override="7.5.1")
            self.assertEqual(lane["targetRelease"], "7.6.3")
            self.assertFalse(lane["legacyWebPackaging"])
            self.assertEqual(lane["checks"]["video"]["strippedCount"], 0)
            codes = {f["code"] for f in lane["findings"]}
            self.assertNotIn("legacy-video-stripped", codes)
            self.assertIn("movie-playback-unverified", codes)
            ext_finding = next(f for f in lane["findings"] if f["code"] == "movie-playback-unverified")
            self.assertIn("externalized for browser streaming", ext_finding["title"])


if __name__ == "__main__":
    unittest.main()
