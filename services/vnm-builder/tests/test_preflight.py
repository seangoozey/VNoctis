import hashlib
import io
import os
import pickle
from pathlib import Path
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch
import zlib

from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

import main
from preflight import rpyc_string_bytes, scan_game_preflight
from progressive import (
    DEFAULT_PROGRESSIVE_RULES,
    filters_match,
    parse_progressive_rules,
    progressive_match,
)
from sdk_manager import RenPySDKManager, SDKNotCachedError


def write_rpa3(path: Path, entries: dict[str, bytes]) -> None:
    """Write a minimal valid RPA-3.0 archive for reader tests."""
    key = 0x1234ABCD
    blobs = []
    index = {}
    offset = 64
    chunks = bytearray(b"\x00" * 64)
    for name, raw in entries.items():
        index[name.encode("utf-8")] = [(offset ^ key, len(raw) ^ key, b"")]
        chunks.extend(raw)
        offset += len(raw)
    index_offset = len(chunks)
    chunks.extend(zlib.compress(pickle.dumps(index, protocol=2)))
    header = f"RPA-3.0 {index_offset:016x} {key:08x}\n".encode("ascii")
    chunks[:len(header)] = header
    path.write_bytes(bytes(chunks))


def make_builder(game_root: Path, default_sdk: Path, web_builds: Path, target: str = "7.4.11"):
    cache_root = default_sdk.parent / ".vnm-sdk-versions"
    manager = RenPySDKManager(default_sdk, "8.5.2.26010301")
    manager.cache_root = cache_root

    def game_sdk_status(_path, override=None):
        target_release = override or target
        return {
            "gameVersion": "7.4.4.123456",
            "targetRelease": target_release,
            "release": target_release,
            "policy": "series-pinned" if target_release == "7.4.11" else "game-override",
        }

    return SimpleNamespace(
        sdk_path=default_sdk,
        sdk_version="8.5.2.26010301",
        sdk_manager=manager,
        web_builds_path=web_builds,
        game_sdk_status=game_sdk_status,
        validate_game_path=lambda p: None if (Path(p) / "game").is_dir() else "No 'game/' subdirectory",
    )


class ProgressiveRulesTests(unittest.TestCase):
    def test_star_vs_double_star_and_case_insensitive(self):
        self.assertTrue(progressive_match("game/gui/hud/a.png", "game/gui/**"))
        self.assertFalse(progressive_match("game/images/a.png", "game/gui/**"))
        self.assertTrue(progressive_match("game/a.png", "game/*.png"))
        self.assertFalse(progressive_match("game/sub/a.png", "game/*.png"))
        self.assertTrue(progressive_match("GAME/SUB/A.PNG", "game/**"))
        self.assertTrue(progressive_match("game/a/b.png", "game/**/b.png"))

    def test_parse_rules_and_first_match_wins(self):
        rules, invalid = parse_progressive_rules(
            "# comment\n\n- image game/gui/**\n+ image game/**\nbogus line\n* music bad/**\n"
        )
        self.assertEqual(invalid, 2)
        self.assertFalse(filters_match(rules, "game/gui/a.png", "image"))
        self.assertTrue(filters_match(rules, "game/bg/a.png", "image"))
        self.assertFalse(filters_match(rules, "game/bg/a.png", "music"))

    def test_default_rules_externalize_non_gui_images(self):
        rules, invalid = parse_progressive_rules(DEFAULT_PROGRESSIVE_RULES)
        self.assertEqual(invalid, 0)
        self.assertTrue(filters_match(rules, "game/bg.png", "image"))
        self.assertFalse(filters_match(rules, "game/gui/button.png", "image"))


class RpycStringTests(unittest.TestCase):
    def test_decompresses_slots_and_ignores_bad_slot(self):
        payload = b"renpy.character.set_prefix_callback = 1"
        compressed = zlib.compress(payload)
        data_offset = 10 + 36
        header = bytearray(b"RENPY RPC2")
        header += (1).to_bytes(4, "little") + data_offset.to_bytes(4, "little") + len(compressed).to_bytes(4, "little")
        header += (2).to_bytes(4, "little") + (999999).to_bytes(4, "little") + (50).to_bytes(4, "little")
        header += b"\x00" * 12
        raw = bytes(header) + compressed
        self.assertIn(b"set_prefix_callback", rpyc_string_bytes(raw))


class StaticPreflightScanTests(unittest.TestCase):
    def setUp(self):
        # Default to non-plugin static-scan mode so ambient server env flags
        # (WEB_PLUGIN_REGISTRY / WEB_TEMPLATE_SHELL_HOOKS / WEB_LANE_ROUTING=true)
        # do not redirect scan target to lane host. Individual tests patch flags on.
        self._env_patch = patch.dict(os.environ, {
            "WEB_PLUGIN_REGISTRY": "false",
            "WEB_TEMPLATE_SHELL_HOOKS": "false",
            "WEB_LANE_ROUTING": "false",
        }, clear=False)
        self._env_patch.start()
        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name)
        self.game_root = base / "Game"
        (self.game_root / "game").mkdir(parents=True)
        (self.game_root / "lib" / "linux-x86_64").mkdir(parents=True)
        (self.game_root / "RunMe.sh").write_text("#!/bin/sh\n")
        self.default_sdk = base / "sdk-default"
        (self.default_sdk / "launcher" / "game").mkdir(parents=True)
        (self.default_sdk / "renpy.sh").write_text("#!/bin/sh\n")
        (self.default_sdk / "launcher" / "game" / "web.rpy").write_text('register_command("web_build")')
        self.web_builds = base / "web-builds"
        self.web_builds.mkdir()

    def tearDown(self):
        self.tmp.cleanup()
        self._env_patch.stop()

    def test_loose_and_rpa_scripts_images_patches_and_risk(self):
        (self.game_root / "game" / "native.pyd").write_bytes(b"MZ")
        (self.game_root / "game" / "intro.mp4").write_bytes(b"v" * 2048)
        write_rpa3(self.game_root / "game" / "archive.rpa", {
            "images/bg1.png": b"x" * 100,
            "gui/button.png": b"y" * 50,
            "scripts/compiled.rpyc": b"RENPY RPC2-not-valid-plain-ok",
            "videos/clip.webm": b"z" * 4096,
        })
        # .rpyc sibling of .rpy should not double-count scripts.
        (self.game_root / "game" / "mod.rpy").write_text("init python:\n    renpy.character.say = custom\n")
        (self.game_root / "game" / "mod.rpyc").write_bytes(b"fake")
        (self.game_root / "game" / "ffi.rpy").write_text("import ctypes\nx = Movie(duration=5)\n")

        builder = make_builder(self.game_root, self.default_sdk, self.web_builds, target="7.4.11")
        report = scan_game_preflight(builder, str(self.game_root))

        self.assertEqual(report["riskLevel"], "incompatible")
        self.assertEqual(report["counts"]["nativePlugins"], 1)
        self.assertEqual(report["counts"]["videos"], 2)  # 1 loose + 1 in RPA
        self.assertEqual(report["counts"]["images"], 2)
        self.assertEqual(report["counts"]["scripts"], 3)  # mod(.rpy dedup), ffi, compiled.rpyc
        self.assertEqual(report["checks"]["progressive"]["externalizedImageCount"], 1)
        self.assertEqual(report["checks"]["engineHooks"]["fileCount"], 1)
        self.assertEqual(report["checks"]["video"]["strippedCount"], 2)
        codes = {f["code"] for f in report["findings"]}
        self.assertIn("native-plugins", codes)
        self.assertIn("legacy-video-stripped", codes)
        self.assertTrue(report["nativeStream"]["suitableForNativeStream"])
        self.assertEqual(report["nativeStream"]["launchScript"], "RunMe.sh")

    def test_enabled_patches_are_scanned_and_missing_patch_file_flagged(self):
        patch_id = "11111111-1111-1111-1111-111111111111"
        game_id = "a" * 32
        pkg_files = self.web_builds / ".vnm-patches" / game_id / patch_id / "files"
        (pkg_files / "game").mkdir(parents=True)
        raw = b"import subprocess\nrenpy.ui.bar = 1\n"
        (pkg_files / "game" / "hook.rpy").write_bytes(raw)
        patches = [{
            "id": patch_id,
            "name": "hook.zip",
            "files": [{"source": "game/hook.rpy", "path": "game/hook.rpy", "size": len(raw), "hash": hashlib.sha256(raw).hexdigest()}],
        }]
        builder = make_builder(self.game_root, self.default_sdk, self.web_builds, target="7.4.11")
        report = scan_game_preflight(builder, str(self.game_root), None, patches, game_id)
        self.assertEqual(report["checks"]["engineHooks"]["fileCount"], 1)
        self.assertEqual(report["checks"]["nonBrowserApis"]["subprocess"]["count"], 1)
        self.assertEqual(report["checks"]["patches"]["appliedCount"], 1)

        patches[0]["files"][0]["size"] += 1
        report2 = scan_game_preflight(builder, str(self.game_root), None, patches, game_id)
        self.assertEqual(report2["riskLevel"], "high")
        self.assertIn("patch-files-invalid", {f["code"] for f in report2["findings"]})

    def test_cross_version_rpy_source_reparse_warning_is_non_blocking(self):
        (self.game_root / "game" / "script.rpy").write_text('label start:\n    "*Think*" "hi"\n    return\n')
        (self.game_root / "game" / "script.rpyc").write_bytes(b"fake-rpyc")
        (self.game_root / "game" / "only_compiled.rpyc").write_bytes(b"fake-rpyc2")

        same_host = make_builder(self.game_root, self.default_sdk, self.web_builds, target="7.4.4")
        r_same = scan_game_preflight(same_host, str(self.game_root))
        self.assertNotIn("cross-version-rpy-source-reparse", {f["code"] for f in r_same["findings"]})

        cross_host = make_builder(self.game_root, self.default_sdk, self.web_builds, target="8.6.2")
        r_cross = scan_game_preflight(cross_host, str(self.game_root))
        codes = {f["code"] for f in r_cross["findings"]}
        self.assertIn("cross-version-rpy-source-reparse", codes)
        self.assertFalse(r_cross["buildBlocked"])
        self.assertEqual(r_cross["buildBlockReasons"], [])
        self.assertEqual(r_cross["checks"]["rpycAst"]["rpySourceCount"], 1)
        self.assertIn(r_cross["riskLevel"], ("moderate", "high"))

    def test_reparse_warning_uses_exact_rpy_cache_salt_when_available(self):
        (self.game_root / "game" / "script.rpy").write_text('label start:\n    return\n', encoding="utf-8")
        (self.game_root / "game" / "script.rpyc").write_bytes(b"fake-rpyc")
        g_renpy = self.game_root / "renpy"
        g_renpy.mkdir(exist_ok=True)
        (g_renpy / "script.py").write_text('RPYC_MAGIC = b"_2025-07-06"\n', encoding="utf-8")
        (g_renpy / "__init__.py").write_text('script_version = 5010000\n', encoding="utf-8")

        host_sdk = self.default_sdk.parent / "host-same-salt-sdk"
        (host_sdk / "renpy").mkdir(parents=True)
        (host_sdk / "launcher" / "game").mkdir(parents=True)
        (host_sdk / "renpy.sh").write_text("#!/bin/sh\n", encoding="utf-8")
        (host_sdk / "launcher" / "game" / "web.rpy").write_text('register_command("web_build")', encoding="utf-8")
        (host_sdk / "renpy" / "script.py").write_text('RPYC_MAGIC = b"_2025-07-06"\n', encoding="utf-8")
        (host_sdk / "renpy" / "__init__.py").write_text('script_version = 5010000\n', encoding="utf-8")

        # Host release differs from game release, but cache salt + script_version match -> no reparse warning.
        same_salt_builder = make_builder(self.game_root, host_sdk, self.web_builds, target="8.5.2")
        r_same = scan_game_preflight(same_salt_builder, str(self.game_root))
        self.assertEqual(r_same["checks"]["rpycAst"]["reparseSaltMatch"], True)
        self.assertNotIn("cross-version-rpy-source-reparse", {f["code"] for f in r_same["findings"]})

        # Host salt changes (8.6.2 style) -> exact reparse condition triggers warning, non-blocking.
        (host_sdk / "renpy" / "script.py").write_text('RPYC_MAGIC = b"_2026-08-05"\n', encoding="utf-8")
        r_diff = scan_game_preflight(same_salt_builder, str(self.game_root))
        self.assertEqual(r_diff["checks"]["rpycAst"]["reparseSaltMatch"], False)
        self.assertIn("cross-version-rpy-source-reparse", {f["code"] for f in r_diff["findings"]})
        self.assertFalse(r_diff["buildBlocked"])

    def test_keyword_speaker_preflight_auto_host_and_manual_override(self):
        import os
        from unittest.mock import patch
        (self.game_root / "game" / "script.rpy").write_text(
            'define class = Character("Class")\nlabel start:\n    class "*Breathe in*"\n    return\n'
        )
        env = {
            "WEB_PLUGIN_REGISTRY": "true",
            "WEB_TEMPLATE_SHELL_HOOKS": "true",
            "WEB_LANE_ROUTING": "true",
            "PY3_MODERN_HOST_SDK": "8.6.2",
        }
        with patch.dict(os.environ, env, clear=False):
            builder = make_builder(self.game_root, self.default_sdk, self.web_builds, target="8.6.2")
            auto_rep = scan_game_preflight(builder, str(self.game_root), None, None, None, "py3-modern")
            self.assertEqual(auto_rep["buildLane"], "py3-modern")
            self.assertEqual(auto_rep["targetRelease"], "8.5.2")
            self.assertIsNone(auto_rep["hostOverride"])
            self.assertEqual(auto_rep["laneResolution"]["source"], "preflight-auto")
            self.assertEqual(auto_rep["laneResolution"]["autoHostRelease"], "8.5.2")
            self.assertEqual(auto_rep["laneResolution"]["keywordSpeakerCount"], 1)
            self.assertIn("keyword-speaker-auto-host", {f["code"] for f in auto_rep["findings"]})
            self.assertFalse(auto_rep["buildBlocked"])

            ov_rep = scan_game_preflight(builder, str(self.game_root), None, None, None, "py3-modern", host_override="8.6.2")
            self.assertEqual(ov_rep["targetRelease"], "8.6.2")
            self.assertEqual(ov_rep["hostOverride"], "8.6.2")
            self.assertEqual(ov_rep["laneResolution"]["source"], "override")
            self.assertIn("keyword-speaker-strict-host-risk", {f["code"] for f in ov_rep["findings"]})
            self.assertFalse(ov_rep["buildBlocked"])

            # Clean source (no keyword speaker) stays on default host 8.6.2 in Auto.
            (self.game_root / "game" / "script.rpy").write_text('define s = Character("S")\nlabel start:\n    s "hi"\n    return\n')
            clean_rep = scan_game_preflight(builder, str(self.game_root), None, None, None, "py3-modern")
            self.assertEqual(clean_rep["targetRelease"], "8.6.2")
            self.assertEqual(clean_rep["laneResolution"]["source"], "lane-default")


class PreflightRouteTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name)
        (base / "game").mkdir()
        self.previous_builder = main.builder
        main.builder = SimpleNamespace(
            validate_game_path=lambda p: None if (Path(p) / "game").is_dir() else f"No 'game/' subdirectory found in {p}",
        )
        self.client = TestClient(main.app)

    def tearDown(self):
        self.client.close()
        main.builder = self.previous_builder
        self.tmp.cleanup()

    def test_preflight_validation(self):
        bad_path = self.client.post("/preflight", json={"gamePath": "/nonexistent"})
        self.assertEqual(bad_path.status_code, 400)
        bad_target = self.client.post("/preflight", json={"gamePath": self.tmp.name, "sdkTarget": "8.5"})
        self.assertEqual(bad_target.status_code, 400)

    def test_lint_routes_handle_409_and_cancel(self):
        async def fake_lint(*args, **kwargs):
            return {"status": "completed", "issueCount": 0}

        async def missing_sdk(*args, **kwargs):
            raise SDKNotCachedError("Ren'Py SDK 7.4.11 is not cached.")

        path = self.tmp.name
        with patch.object(main, "run_target_sdk_lint", fake_lint):
            ok = self.client.post("/preflight/lint", json={"jobId": "j1", "gamePath": path})
            self.assertEqual(ok.status_code, 200, ok.text)
            self.assertEqual(ok.json()["issueCount"], 0)

        with patch.object(main, "run_target_sdk_lint", missing_sdk):
            conflict = self.client.post("/preflight/lint", json={"jobId": "j1", "gamePath": path})
            self.assertEqual(conflict.status_code, 409)

        bad_job = self.client.post("/preflight/lint", json={"jobId": "../bad", "gamePath": path})
        self.assertEqual(bad_job.status_code, 400)
        missing_cancel = self.client.delete("/preflight/lint/never-running")
        self.assertEqual(missing_cancel.status_code, 404)


if __name__ == "__main__":
    unittest.main()
