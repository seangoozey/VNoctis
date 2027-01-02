"""Multi-host fingerprint profiles and adapter generation for 8.5.2 and 8.6.2 hosts."""

from __future__ import annotations

import ast
import hashlib
import os
import sys
import tempfile
import textwrap
import types
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

import lazy_saves  # noqa: E402
import startup  # noqa: E402
import startup_web  # noqa: E402
from plugins.lazy_saves import apply as lazy_apply  # noqa: E402
from plugins.modern_startup_scheduler import apply as startup_apply  # noqa: E402

LOCAL_SDK_852 = Path(os.environ.get("VNM_TEST_SDK_852") or (
    ROOT.parents[1] / ".web-compat-research" / "tmp" / "sdk852" / "renpy-8.5.2-sdk"
))
LOCAL_SDK_862 = Path(os.environ.get("VNM_TEST_SDK_862") or (
    ROOT.parents[1] / ".startup-profile" / "runtime" / "renpy-sdk" / ".vnm-sdk-versions" / "8.6.2"
))


def _sha(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


class MultiHostProfileUnitTests(unittest.TestCase):
    def test_profiles_keep_852_and_add_862(self):
        self.assertEqual(set(lazy_saves.HOST_PROFILES), {"8.5.2", "8.6.2"})
        self.assertEqual(set(startup_web.HOST_PROFILES), {"8.5.2", "8.6.2"})
        self.assertEqual(lazy_saves.HOST_PROFILES["8.5.2"]["versionTuple"], (8, 5, 2, 26010301))
        self.assertEqual(lazy_saves.HOST_PROFILES["8.6.2"]["versionTuple"], (8, 6, 2, 26112614))
        self.assertEqual(lazy_saves.build_marker("8.5.2.26010301"), lazy_saves.MARKER)
        self.assertIn('engine:"8.6.2.26112614"', lazy_saves.build_marker("8.6.2.26112614"))
        self.assertNotEqual(startup_web.HOST_PROFILES["8.5.2"]["fingerprints"], startup_web.HOST_PROFILES["8.6.2"]["fingerprints"])

    def test_plugin_checks_accept_all_profiles_and_skip_unknown(self):
        lazy_profiles = {}
        lazy_files = {}
        for rel, key in (("renpy/loadsave.py", "loadsave"), ("renpy/savelocation.py", "savelocation")):
            lazy_files[rel] = (f"# {key} source").encode()
        lazy_hashes = {k: _sha(v) for k, v in (("loadsave", lazy_files["renpy/loadsave.py"]), ("savelocation", lazy_files["renpy/savelocation.py"]))}
        lazy_profiles["8.5.2"] = {"engine": "8.5.2.26010301", "versionTuple": (8, 5, 2, 26010301), "fingerprints": lazy_hashes}

        start_profiles = {
            "8.6.2": {
                "screenSha256": _sha(b"screen862"),
                "fingerprints": {"renpy.js": _sha(b"js862"), "renpy-pre.js": _sha(b"pre862")},
            },
            "8.5.2": {
                "screenSha256": _sha(b"screen852"),
                "fingerprints": {"renpy.js": _sha(b"js852"), "renpy-pre.js": _sha(b"pre852")},
            },
        }
        start_files = {
            "renpy/display/screen.py": b"screen862",
            "web/renpy.js": b"js862",
            "web/renpy-pre.js": b"pre862",
        }

        with mock.patch.object(lazy_saves, "HOST_PROFILES", lazy_profiles), \
                mock.patch.object(startup_web, "HOST_PROFILES", start_profiles):
            ctx_lazy_ok = types.SimpleNamespace(read_host_sdk_bytes=lambda rel: lazy_files.get(rel))
            self.assertEqual(lazy_apply.check(ctx_lazy_ok), (True, None))

            ctx_lazy_bad = types.SimpleNamespace(read_host_sdk_bytes=lambda rel: b"tampered")
            self.assertEqual(lazy_apply.check(ctx_lazy_bad), (False, "host-fingerprint-mismatch"))

            ctx_start_862 = types.SimpleNamespace(read_host_sdk_bytes=lambda rel: start_files.get(rel))
            self.assertEqual(startup_apply.check(ctx_start_862), (True, None))

            start_files_852 = dict(start_files, **{"renpy/display/screen.py": b"screen852", "web/renpy.js": b"js852", "web/renpy-pre.js": b"pre852"})
            ctx_start_852 = types.SimpleNamespace(read_host_sdk_bytes=lambda rel: start_files_852.get(rel))
            self.assertEqual(startup_apply.check(ctx_start_852), (True, None))

            ctx_start_bad = types.SimpleNamespace(read_host_sdk_bytes=lambda rel: (start_files.get(rel) or b"") + b"x" if "renpy.js" in rel else start_files.get(rel))
            self.assertEqual(startup_apply.check(ctx_start_bad), (False, "host-fingerprint-mismatch"))

    def test_lazy_adapter_runtime_gate_and_cancel_boundary_for_862(self):
        fake_loadsave_src = (
            "def load(filename):\n"
            "    log_data, signature = location.load(filename)\n"
            "    return (log_data, signature)\n"
            "def get_save_data(filename):\n"
            "    log_data, signature = location.load(filename)\n"
            "    return {'slot': filename}\n"
        ).encode()
        saveloc_src = b"# synthetic savelocation for fingerprint test\n"
        custom_profiles = {
            "8.6.2": {
                "engine": "8.6.2.26112614",
                "versionTuple": (8, 6, 2, 26112614),
                "fingerprints": {"loadsave": _sha(fake_loadsave_src), "savelocation": _sha(saveloc_src)},
            }
        }
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(lazy_saves, "HOST_PROFILES", custom_profiles), \
                mock.patch.object(lazy_saves, "FINGERPRINTS", {"loadsave": "nomatch", "savelocation": "nomatch"}):
            sdk = Path(tmp) / "sdk" / "renpy"
            sdk.mkdir(parents=True)
            (sdk / "loadsave.py").write_bytes(fake_loadsave_src)
            (sdk / "savelocation.py").write_bytes(saveloc_src)
            self.assertTrue(lazy_saves.prepare_lazy_saves(Path(tmp) / "overlay", Path(tmp) / "sdk"))
            hook = Path(tmp) / "overlay" / "game" / lazy_saves.HOOK_NAME
            raw = hook.read_text(encoding="utf-8")
            tree = ast.parse(textwrap.dedent(raw[len("python early:\n"):]))
            exec_calls = [n for n in ast.walk(tree) if isinstance(n, ast.Expr) and isinstance(n.value, ast.Call) and isinstance(n.value.func, ast.Name) and n.value.func.id == "exec"]
            adapter_src = ast.literal_eval(exec_calls[0].value.args[0])

            def run_adapter(version_tuple):
                class BaseLocation:
                    def __init__(self, d): self.directory = d
                    def list(self): return []
                    def mtime(self, s): return 0
                    def json(self, s): return {}
                    def screenshot(self, s): return None
                    def load(self, slot):
                        raise RuntimeError("use vnmSaves path")  # replaced by subclass resident branch in test
                    def unlink(self, s): pass
                    def rename(self, a, b): pass
                    def copy(self, a, b): pass

                renpy_mod = types.ModuleType("renpy")
                renpy_mod.emscripten = True
                renpy_mod.version_tuple = version_tuple + (0,) * max(0, 5 - len(version_tuple))
                renpy_mod.savegame_suffix = "-LT1.save"
                renpy_mod.config = types.SimpleNamespace()
                renpy_mod.savelocation = types.SimpleNamespace(FileLocation=BaseLocation)
                ls_mod = types.ModuleType("renpy.loadsave")
                exec(fake_loadsave_src.decode(), ls_mod.__dict__)
                renpy_mod.loadsave = ls_mod

                def fake_call(expr):
                    if "window.vnmSaves && window.vnmSaves.active" in expr:
                        return "yes"
                    return "{}"

                em_mod = types.ModuleType("emscripten")
                em_mod.run_script_string = fake_call
                em_mod.run_script = lambda s: None
                em_mod.run_script_int = lambda s: 0
                em_mod.sleep = lambda s: None

                scope = {}
                with mock.patch.dict(sys.modules, {"renpy": renpy_mod, "emscripten": em_mod}):
                    exec(adapter_src, scope)
                    scope["install"]()
                return renpy_mod, BaseLocation

            r862, base_cls = run_adapter((8, 6, 2, 26112614))
            self.assertIsNot(r862.savelocation.FileLocation, base_cls, "8.6.2 tuple installs SaveLocation")
            self.assertTrue(issubclass(r862.savelocation.FileLocation, base_cls))
            self.assertIsNotNone(r862.loadsave._vnm_save_cancelled)

            # Cancel boundary: a location.load raising _vnm_save_cancelled returns None instead of raising.
            cancelled_exc = r862.loadsave._vnm_save_cancelled

            class CancelLocation:
                directory = "/tmp"
                def load(self, slot):
                    raise cancelled_exc("cancel")

            r862.loadsave.location = CancelLocation()
            self.assertIsNone(r862.loadsave.load("1-1"))
            self.assertIsNone(r862.loadsave.get_save_data("1-1"))

            r_unknown, base2 = run_adapter((8, 6, 3, 999))
            self.assertIs(r_unknown.savelocation.FileLocation, base2, "non-matching runtime tuple must not install adapter")


@unittest.skipUnless(
    (LOCAL_SDK_852 / "renpy" / "loadsave.py").is_file() and (LOCAL_SDK_862 / "renpy" / "loadsave.py").is_file(),
    "Local research SDK copies (8.5.2 and 8.6.2) not available",
)
class RealSdkProfileTests(unittest.TestCase):
    def test_real_sdk_trees_match_expected_profiles(self):
        for sdk, rel in ((LOCAL_SDK_852, "8.5.2"), (LOCAL_SDK_862, "8.6.2")):
            read_b = lambda p, root=sdk: (root / p).read_bytes() if (root / p).is_file() else None
            lp = lazy_saves.match_host_sdk_files(read_b)
            sp = startup_web.match_full_host_profile(read_b)
            self.assertIsNotNone(lp, f"lazy profile matched on {rel}")
            self.assertIsNotNone(sp, f"startup profile matched on {rel}")
            self.assertEqual(lp["engine"], startup_web.HOST_PROFILES[rel]["engine"])
            self.assertEqual(sp["versionTuple"], lp["versionTuple"])

    def test_publish_startup_scheduler_on_real_runtime_files(self):
        cases = [
            (LOCAL_SDK_852, "safeSetTimeout(wakeUp,ms)"),
            (LOCAL_SDK_862, "window.vnmStartupYield(resolve)"),
        ]
        for sdk, needle in cases:
            with tempfile.TemporaryDirectory() as tmp:
                out = Path(tmp)
                for name in ("renpy.js", "renpy-pre.js"):
                    (out / name).write_bytes((sdk / "web" / name).read_bytes())
                self.assertTrue(startup_web.publish_startup_scheduler(out))
                js = (out / "renpy.js").read_text(encoding="utf-8")
                pre = (out / "renpy-pre.js").read_text(encoding="utf-8")
                self.assertIn("window.vnmStartupYield", js)
                self.assertIn(needle, js)
                self.assertIn("vnmStartupLoading = false", pre)
                # Atomic refusal on already-published runtime
                self.assertFalse(startup_web.publish_startup_scheduler(out))

    def test_prepare_adapters_on_real_862_sdk_embeds_862_version_tuple(self):
        with tempfile.TemporaryDirectory() as tmp:
            overlay = Path(tmp) / "overlay"
            self.assertTrue(lazy_saves.prepare_lazy_saves(overlay, LOCAL_SDK_862))
            self.assertTrue(startup.prepare_startup(overlay, LOCAL_SDK_862))
            lazy_hook = (overlay / "game" / lazy_saves.HOOK_NAME).read_text(encoding="utf-8")
            start_hook = (overlay / "game" / startup.HOOK_NAME).read_text(encoding="utf-8")
            self.assertIn("_vnm_expected_version_tuple = (8, 6, 2, 26112614)", lazy_hook)
            self.assertIn("_vnm_expected_version_tuple = (8, 6, 2, 26112614)", start_hook)


if __name__ == "__main__":
    unittest.main()
