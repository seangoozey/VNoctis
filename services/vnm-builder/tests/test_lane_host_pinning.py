from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from lanes import (  # noqa: E402
    assert_coherent_web_flags, lane_host_release, py3_modern_host_release,
)
from plugins import discover_plugins, select_and_plan  # noqa: E402


class LaneHostPinningTests(unittest.TestCase):
    def test_py3_host_release_default_override_and_validation(self):
        self.assertEqual(py3_modern_host_release({}), "8.6.2")
        self.assertEqual(py3_modern_host_release({"PY3_MODERN_HOST_SDK": "8.6.2"}), "8.6.2")
        self.assertEqual(lane_host_release("py3-modern", {}), "8.6.2")
        self.assertEqual(lane_host_release("py3-modern", {"PY3_MODERN_HOST_SDK": "8.6.2"}), "8.6.2")
        self.assertEqual(lane_host_release("py2-pyapp", {"PY3_MODERN_HOST_SDK": "8.6.2"}), "7.6.3")
        with self.assertRaises(ValueError):
            py3_modern_host_release({"PY3_MODERN_HOST_SDK": "8.6"})
        with self.assertRaises(ValueError):
            lane_host_release("bogus-lane")

    def test_flag_coherence_guard(self):
        self.assertFalse(assert_coherent_web_flags({"WEB_PLUGIN_REGISTRY": "false", "WEB_TEMPLATE_SHELL_HOOKS": "false"}))
        self.assertTrue(assert_coherent_web_flags({"WEB_PLUGIN_REGISTRY": "true", "WEB_TEMPLATE_SHELL_HOOKS": "1"}))
        for env in (
            {"WEB_PLUGIN_REGISTRY": "true", "WEB_TEMPLATE_SHELL_HOOKS": "false"},
            {"WEB_PLUGIN_REGISTRY": "false", "WEB_TEMPLATE_SHELL_HOOKS": "true"},
        ):
            with self.assertRaises(ValueError) as ctx:
                assert_coherent_web_flags(env)
            self.assertIn("must be enabled or disabled together", str(ctx.exception))

    def test_unknown_host_skips_fingerprint_locked_plugins_cleanly(self):
        """On an unknown/modified host SDK, hash-locked plugins skip (never half-patch)."""
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            overlay = tmp_path / "overlay"
            (overlay / "game").mkdir(parents=True)
            sdk = tmp_path / "sdk"
            (sdk / "renpy").mkdir(parents=True)
            (sdk / "web").mkdir(parents=True)
            manifests = discover_plugins()
            plan = select_and_plan(
                manifests, lane="py3-modern", host_version="8.6.2.26112614",
                host_release="8.6.2", host_sdk_path=sdk, overlay_dir=overlay,
                source_game_path=tmp_path, game_facts={"engineVersion": "8.4.0"},
            )
            self.assertFalse(plan.entries["modern_startup_scheduler"]["selected"])
            self.assertEqual(plan.entries["modern_startup_scheduler"]["reason"], "host-fingerprint-mismatch")
            self.assertFalse(plan.entries["lazy_saves"]["selected"])
            self.assertEqual(plan.entries["lazy_saves"]["reason"], "host-fingerprint-mismatch")
            self.assertTrue(plan.entries["modern_shell"]["selected"])


if __name__ == "__main__":
    unittest.main()
