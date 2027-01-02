from __future__ import annotations

import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from plugins import discover_plugins, execute_phase, select_and_plan  # noqa: E402
from plugins.py3_stdlib_compat.apply import OVERRIDE_RPY, OVERLAY_REL_PATH  # noqa: E402


def _extract_python_body(rpy_text: str, marker: str) -> str:
    lines = rpy_text.splitlines()
    start = next(i for i, l in enumerate(lines) if l.startswith(marker)) + 1
    return "\n".join(l[4:] if l.startswith("    ") else l for l in lines[start:]) + "\n"


def _run_overlay_with_modules(fake_sys, fake_random, renpy_random=None):
    body = _extract_python_body(OVERRIDE_RPY, "init -999 python hide:")
    fake_renpy = types.ModuleType("renpy")
    fake_renpy.random = renpy_random if renpy_random is not None else fake_random
    modules = {"sys": fake_sys, "random": fake_random, "renpy": fake_renpy}
    if renpy_random is not None:
        modules["renpy.random"] = renpy_random
    with mock.patch.dict(sys.modules, modules):
        exec(compile(body, OVERLAY_REL_PATH, "exec"), {"__builtins__": __builtins__}, {})


class _FakeRandomMod(types.ModuleType):
    def __init__(self):
        super().__init__("random")
        calls = []

        class FakeRng:
            def randrange(self, *args, **kwargs):
                calls.append(args)
                return 7

        self.Random = FakeRng
        self._inst = FakeRng()
        self.randrange = self._inst.randrange
        self.calls = calls


class Py3StdlibCompatPluginTests(unittest.TestCase):
    def test_manifest_discovery_and_lane_isolation(self):
        manifests = discover_plugins()
        self.assertIn("py3_stdlib_compat", manifests)
        m = manifests["py3_stdlib_compat"]
        self.assertEqual(m["supportedLanes"], ["py3-modern"])
        self.assertIsNone(m["initPriority"])
        self.assertIn("init -999 python hide:", OVERRIDE_RPY)
        self.assertFalse(m["modifiesExistingScripts"])
        self.assertEqual(m["ownsOverlayFiles"], [OVERLAY_REL_PATH])

        with tempfile.TemporaryDirectory() as tmp:
            py3 = select_and_plan(manifests, lane="py3-modern", host_version="8.6.2.26112614",
                                  host_sdk_path=tmp, overlay_dir=tmp)
            self.assertIn("py3_stdlib_compat", py3.ordered_ids)
            self.assertTrue(py3.entries["py3_stdlib_compat"]["selected"])

            py2 = select_and_plan(manifests, lane="py2-pyapp", host_version="7.6.3.23091805",
                                  host_sdk_path=tmp, overlay_dir=tmp)
            self.assertFalse(py2.entries["py3_stdlib_compat"]["selected"])
            self.assertEqual(py2.entries["py3_stdlib_compat"]["reason"], "lane-incompatible")

    def test_setdefaultencoding_shim_only_when_missing(self):
        fake_sys = types.ModuleType("sys")
        fake_r = _FakeRandomMod()
        _run_overlay_with_modules(fake_sys, fake_r)
        shim = fake_sys.setdefaultencoding
        self.assertTrue(callable(shim))
        self.assertIsNone(shim("utf-8"))
        self.assertIsNone(shim())

        sentinel = lambda encoding=None: encoding
        fake_sys2 = types.ModuleType("sys")
        fake_sys2.setdefaultencoding = sentinel
        _run_overlay_with_modules(fake_sys2, _FakeRandomMod())
        self.assertIs(fake_sys2.setdefaultencoding, sentinel)

    def test_randrange_coerces_integral_floats_only(self):
        fake_sys = types.ModuleType("sys")
        fake_r = _FakeRandomMod()
        fake_rr_mod = _FakeRandomMod()
        _run_overlay_with_modules(fake_sys, fake_r, fake_rr_mod)

        # Module-level random.randrange: ints untouched, integral floats -> int,
        # non-integral float stays float, kwargs forwarded.
        fake_r.randrange(10)
        fake_r.randrange(10.0, 20.0, 2)
        fake_r.randrange(10.5)
        self.assertEqual(fake_r.calls, [(10,), (10, 20, 2), (10.5,)])

        # Class method (renpy.random.Random) wrapped too.
        fake_rr_mod.Random().randrange(5.0, 9.0)
        self.assertEqual(fake_rr_mod.calls[-1], (5, 9))

        # Separate stdlib random module namespace wrapped once (idempotency guard).
        fake_std_r = _FakeRandomMod()
        fake_sys3 = types.ModuleType("sys")
        body = _extract_python_body(OVERRIDE_RPY, "init -999 python hide:")
        fake_renpy = types.ModuleType("renpy")
        fake_renpy.random = fake_r  # already wrapped in previous run? use fresh modules for clean check
        # Execute twice against fresh shared module objects to verify no double-wrapping.
        fresh_r = _FakeRandomMod()
        fresh_sys = types.ModuleType("sys")
        fresh_renpy = types.ModuleType("renpy")
        fresh_renpy.random = fresh_r
        with mock.patch.dict(sys.modules, {"sys": fresh_sys, "random": fresh_r, "renpy": fresh_renpy}):
            exec(compile(body, OVERLAY_REL_PATH, "exec"), {"__builtins__": __builtins__}, {})
            exec(compile(body, OVERLAY_REL_PATH, "exec"), {"__builtins__": __builtins__}, {})
        fresh_r.randrange(3.0)
        self.assertEqual(fresh_r.calls, [(3,)])

    def test_overlay_phase_writes_owned_file(self):
        manifests = discover_plugins()
        with tempfile.TemporaryDirectory() as tmp:
            overlay = Path(tmp) / "overlay"
            (overlay / "game").mkdir(parents=True)
            plan = select_and_plan(manifests, lane="py3-modern", host_version="8.6.2.26112614",
                                   host_sdk_path=tmp, overlay_dir=overlay)
            records = execute_phase(plan, "overlay", overlay_dir=overlay, host_sdk_path=tmp)
            ours = [r for r in records if r["id"] == "py3_stdlib_compat"]
            self.assertEqual(len(ours), 1)
            self.assertEqual(ours[0]["status"], "applied")
            target = overlay / OVERLAY_REL_PATH
            self.assertTrue(target.is_file())
            self.assertIn("setdefaultencoding", target.read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
