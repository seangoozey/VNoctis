from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from plugins import discover_plugins, execute_phase, select_and_plan  # noqa: E402
from plugins.py2_gl2_video.apply import OVERRIDE_RPY, OVERLAY_REL_PATH  # noqa: E402


class Py2Gl2VideoPluginTests(unittest.TestCase):
    def test_manifest_discovery_and_lane_isolation(self):
        manifests = discover_plugins()
        self.assertIn("py2_gl2_video", manifests)
        m = manifests["py2_gl2_video"]
        self.assertEqual(m["supportedLanes"], ["py2-pyapp"])
        self.assertIsNone(m["initPriority"])
        self.assertIn("init 1 python hide:", OVERRIDE_RPY)
        self.assertFalse(m["modifiesExistingScripts"])
        self.assertEqual(m["ownsOverlayFiles"], [OVERLAY_REL_PATH])

        with tempfile.TemporaryDirectory() as tmp:
            py2 = select_and_plan(manifests, lane="py2-pyapp", host_version="7.6.3.23091805",
                                  host_sdk_path=tmp, overlay_dir=tmp)
            self.assertIn("py2_gl2_video", py2.ordered_ids)
            self.assertTrue(py2.entries["py2_gl2_video"]["selected"])

            py3 = select_and_plan(manifests, lane="py3-modern", host_version="8.6.2.26112614",
                                  host_sdk_path=tmp, overlay_dir=tmp)
            self.assertFalse(py3.entries["py2_gl2_video"]["selected"])
            self.assertEqual(py3.entries["py2_gl2_video"]["reason"], "lane-incompatible")

    def test_overlay_sets_renpy_config_gl2_true(self):
        # Verify generated python block executes against a fake renpy module without
        # requiring bare store names (uses explicit renpy.config.gl2 attribute).
        import types
        fake_renpy = types.ModuleType("renpy")
        fake_renpy.config = SimpleNamespace(gl2=False)
        orig_renpy = sys.modules.get("renpy")
        sys.modules["renpy"] = fake_renpy
        try:
            lines = OVERRIDE_RPY.splitlines()
            start = next(i for i, l in enumerate(lines) if l.startswith("init 1 python hide:")) + 1
            body = "\n".join(l[4:] if l.startswith("    ") else l for l in lines[start:]) + "\n"
            exec(compile(body, OVERLAY_REL_PATH, "exec"), {"__builtins__": __builtins__}, {})
        finally:
            if orig_renpy is None:
                sys.modules.pop("renpy", None)
            else:
                sys.modules["renpy"] = orig_renpy
        self.assertTrue(fake_renpy.config.gl2)

    def test_overlay_phase_writes_owned_file(self):
        manifests = discover_plugins()
        with tempfile.TemporaryDirectory() as tmp:
            overlay = Path(tmp) / "overlay"
            (overlay / "game").mkdir(parents=True)
            plan = select_and_plan(manifests, lane="py2-pyapp", host_version="7.6.3.23091805",
                                   host_sdk_path=tmp, overlay_dir=overlay)
            records = execute_phase(plan, "overlay", overlay_dir=overlay, host_sdk_path=tmp)
            ours = [r for r in records if r["id"] == "py2_gl2_video"]
            self.assertEqual(len(ours), 1)
            self.assertEqual(ours[0]["status"], "applied")
            target = overlay / OVERLAY_REL_PATH
            self.assertTrue(target.is_file())
            self.assertIn("config.gl2 = True", target.read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
