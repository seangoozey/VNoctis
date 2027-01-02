"""Phase 2 plugin registry, manifest, boundary, and isolation tests."""

from __future__ import annotations

import itertools
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from plugins import (
    ManifestError,
    PluginCompatibilityError,
    PluginExecutionError,
    PluginViolation,
    discover_plugins,
    execute_phase,
    load_init_bands,
    plugin_summary,
    select_and_plan,
    validate_manifest,
)
from plugins.base_shell import inject_shell_hook, marker_comment
from plugins.context import PluginContext
from plugins.registry import PluginPlan


def base_manifest(pid: str, **overrides) -> dict:
    raw = {
        "id": pid,
        "version": "1.0.0",
        "apiVersion": 1,
        "title": pid,
        "phases": ["overlay"],
        "supportedLanes": ["py3-modern"],
        "priority": 100,
        "ownsOverlayFiles": [],
        "ownsShellFiles": [],
    }
    raw.update(overrides)
    return validate_manifest(raw)


class ManifestAndDiscoveryTests(unittest.TestCase):
    def test_strict_manifest_rules(self):
        with self.assertRaises(ManifestError):
            base_manifest("Bad-Id")
        with self.assertRaises(ManifestError):
            base_manifest("ok_id", supportedLanes=["py4-future"])
        with self.assertRaises(ManifestError):
            base_manifest("ok_id", apiVersion=2)
        with self.assertRaises(ManifestError):
            base_manifest("ok_id", phases=["banana"])
        with self.assertRaises(ManifestError):
            base_manifest("ok_id", ownsOverlayFiles=["game/../../escape.rpy"])
        with self.assertRaises(ManifestError):
            base_manifest("ok_id", ownsOverlayFiles=["C:\\evil.rpy"])
        with self.assertRaises(ManifestError):
            base_manifest("ok_id", version="latest")
        with self.assertRaises(ManifestError):
            validate_manifest(base_manifest("dir_name"), directory_name="other_dir")

    def test_discovery_ownership_and_band_conflicts_fail_fast(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "init_bands.json").write_text(json.dumps({"a_plug": [-950, -940], "b_plug": [-945, -920]}), encoding="utf-8")
            with self.assertRaises(ManifestError):
                load_init_bands(root)

            (root / "init_bands.json").write_text(json.dumps({"a_plug": [-950, -940]}), encoding="utf-8")
            for name, files in (("a_plug", ["game/shared.rpy"]), ("b_plug", ["game/shared.rpy"])):
                d = root / name
                d.mkdir()
                (d / "apply.py").write_text("def apply_overlay(ctx):\n    return None\n", encoding="utf-8")
                (d / "plugin.json").write_text(json.dumps({
                    "id": name, "version": "1.0.0", "apiVersion": 1,
                    "phases": ["overlay"], "supportedLanes": ["py3-modern"],
                    "ownsOverlayFiles": files,
                }), encoding="utf-8")
            with self.assertRaises(ManifestError) as ctx:
                discover_plugins(root)
            self.assertIn("Overlay ownership conflict", str(ctx.exception))

            # Shell ownership conflict too.
            (root / "a_plug" / "plugin.json").write_text(json.dumps({
                "id": "a_plug", "version": "1.0.0", "apiVersion": 1,
                "phases": ["shell"], "supportedLanes": ["py3-modern"], "ownsShellFiles": ["index.html"],
            }), encoding="utf-8")
            (root / "b_plug" / "plugin.json").write_text(json.dumps({
                "id": "b_plug", "version": "1.0.0", "apiVersion": 1,
                "phases": ["shell"], "supportedLanes": ["py3-modern"], "ownsShellFiles": ["index.html"],
            }), encoding="utf-8")
            with self.assertRaises(ManifestError) as ctx:
                discover_plugins(root)
            self.assertIn("Shell ownership conflict", str(ctx.exception))

    def test_bundled_registry_discovers_cleanly_with_valid_bands(self):
        manifests = discover_plugins()
        self.assertIn("lazy_saves", manifests)
        self.assertIn("modern_startup_scheduler", manifests)
        self.assertIn("config_profile", manifests)


class PlanningAndOrderingTests(unittest.TestCase):
    def test_topological_order_independent_of_input_permutation(self):
        m_a = base_manifest("alpha_a", priority=50)
        m_b = base_manifest("bravo_b", priority=10, requires=["alpha_a"])
        m_c = base_manifest("charlie_c", priority=1, requires=["bravo_b"])
        m_d = base_manifest("delta_d", priority=20)
        expected = ["delta_d", "alpha_a", "bravo_b", "charlie_c"]  # priority heap on frontier
        # delta_d(20) vs alpha_a(50): delta_d runs first, then alpha_a, bravo_b, charlie_c.
        with tempfile.TemporaryDirectory() as tmp:
            overlay = Path(tmp)
            for perm in itertools.permutations([m_a, m_b, m_c, m_d]):
                plan = select_and_plan(perm, lane="py3-modern", host_version="8.5.2.26010301",
                                       host_sdk_path=tmp, overlay_dir=overlay)
                self.assertEqual(plan.ordered_ids, expected, perm)

    def test_skip_on_lane_and_host_and_dependency_propagation(self):
        manifests = discover_plugins()
        with tempfile.TemporaryDirectory() as tmp:
            extra = base_manifest("depends_on_lazy", supportedLanes=["py3-modern", "py2-pyapp"], requires=["lazy_saves"])
            all_m = list(manifests.values()) + [extra]
            plan = select_and_plan(all_m, lane="py2-pyapp", host_version="7.6.3.23100902",
                                   host_release="7.6.3", host_sdk_path=tmp, overlay_dir=tmp)
            self.assertFalse(plan.entries["lazy_saves"]["selected"])
            self.assertEqual(plan.entries["lazy_saves"]["reason"], "lane-incompatible")
            self.assertFalse(plan.entries["depends_on_lazy"]["selected"])
            self.assertEqual(plan.entries["depends_on_lazy"]["reason"], "dependency-skipped: lazy_saves")
            self.assertTrue(plan.entries["config_profile"]["selected"])
            self.assertTrue(plan.entries["progressive_policy"]["selected"])
            summary = {s["id"]: s for s in plugin_summary(plan)}
            self.assertEqual(summary["lazy_saves"]["status"], "skipped")

    def test_required_incompatible_aborts_before_build_and_symmetric_conflicts(self):
        # Required on its target lane but host version mismatch -> abort before web_build.
        req = base_manifest("required_modern", required=True, supportedLanes=["py3-modern"],
                            supportedHostVersions=["8.5.2.26010301"])
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(PluginCompatibilityError) as ctx:
                select_and_plan([req], lane="py3-modern", host_version="8.6.2.1",
                                host_sdk_path=tmp, overlay_dir=tmp)
            self.assertEqual(ctx.exception.failure_stage, "plugin-compatibility")
            # Same plugin on a different lane is simply skipped (other lane owns its own shell).
            plan_other = select_and_plan([req], lane="py2-pyapp", host_version="7.6.3.1",
                                         host_sdk_path=tmp, overlay_dir=tmp)
            self.assertEqual(plan_other.entries["required_modern"]["reason"], "lane-incompatible")

        # Only plugin A declares conflictsWith B — symmetric closure must still catch it.
        m_a = base_manifest("plug_a", conflictsWith=["plug_b"])
        m_b = base_manifest("plug_b")
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(PluginCompatibilityError) as ctx:
                select_and_plan([m_a, m_b], lane="py3-modern", host_version="8.5.2.26010301",
                                host_sdk_path=tmp, overlay_dir=tmp)
            self.assertIn("plug_b", str(ctx.exception))


class ContextBoundaryTests(unittest.TestCase):
    def _ctx(self, tmp, **manifest_overrides):
        overlay = Path(tmp) / "overlay"
        out = Path(tmp) / "out"
        (overlay / "game").mkdir(parents=True)
        out.mkdir()
        m = base_manifest("writer_plugin", phases=["overlay", "shell"],
                          ownsOverlayFiles=["game/owned.rpy"], ownsShellFiles=["owned.html"],
                          **manifest_overrides)
        prov = {}
        return PluginContext(manifest=m, lane="py3-modern", host_version="8.5.2.26010301",
                             host_release="8.5.2", host_sdk_path=tmp, overlay_dir=overlay,
                             output_dir=out, provenance=prov), overlay, out

    def test_undeclared_and_traversal_writes_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            ctx, overlay, out = self._ctx(tmp)
            with self.assertRaises(PluginViolation):
                ctx.write_overlay_file("game/not_owned.rpy", "bad")
            with self.assertRaises(PluginViolation):
                ctx.write_overlay_file("game/../../outside.rpy", "bad")
            with self.assertRaises(PluginViolation):
                ctx.write_overlay_file("game\\evil.rpy", "bad")
            with self.assertRaises(PluginViolation):
                ctx.write_shell_file("index.html", "bad")
            ctx.write_overlay_file("game/owned.rpy", "label owned:\n    return\n")
            self.assertTrue((overlay / "game/owned.rpy").is_file())
            self.assertIn("game/owned.rpy", ctx.provenance)

    def test_atomic_write_replaces_link_without_touching_source(self):
        with tempfile.TemporaryDirectory() as tmp:
            ctx, overlay, _ = self._ctx(tmp)
            outside = Path(tmp) / "outside.rpy"
            outside.write_text("ORIGINAL SOURCE\n", encoding="utf-8")
            target = overlay / "game/owned.rpy"
            target.hardlink_to(outside)
            self.assertGreaterEqual(target.stat().st_nlink, 2)
            ctx.write_overlay_file("game/owned.rpy", "OVERWRITTEN BY PLUGIN\n")
            self.assertEqual(outside.read_text(encoding="utf-8"), "ORIGINAL SOURCE\n")
            self.assertEqual(target.read_text(encoding="utf-8"), "OVERWRITTEN BY PLUGIN\n")

    def test_wrapper_rejects_undeclared_new_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            ctx, overlay, _ = self._ctx(tmp)

            def rogue_wrapper(overlay_path):
                (Path(overlay_path) / "game" / "rogue.rpy").write_text("rogue", encoding="utf-8")

            with self.assertRaises(PluginViolation):
                ctx.apply_overlay_wrapper(rogue_wrapper)

    def test_failing_selected_plugin_stops_later_plugins_and_records_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            # Register synthetic apply modules in sys.modules for fault injection.
            import types

            calls = []
            mod_a = types.ModuleType("plugins.crash_a.apply")
            def bad_apply(ctx):
                calls.append("A")
                raise RuntimeError("boom in A")
            mod_a.apply_overlay = bad_apply

            mod_b = types.ModuleType("plugins.never_b.apply")
            def b_apply(ctx):
                calls.append("B")
            mod_b.apply_overlay = b_apply

            pkg_a = types.ModuleType("plugins.crash_a"); pkg_a.__path__ = []
            pkg_b = types.ModuleType("plugins.never_b"); pkg_b.__path__ = []
            for name, mod in (("plugins.crash_a", pkg_a), ("plugins.crash_a.apply", mod_a),
                              ("plugins.never_b", pkg_b), ("plugins.never_b.apply", mod_b)):
                self._patch_sys_module(name, mod)

            m_a = base_manifest("crash_a", priority=10)
            m_b = base_manifest("never_b", priority=20)
            try:
                plan = select_and_plan([m_a, m_b], lane="py3-modern", host_version="8.5.2.26010301",
                                       host_sdk_path=root, overlay_dir=root)
                with self.assertRaises(PluginExecutionError) as ctx:
                    execute_phase(plan, "overlay", overlay_dir=root, host_sdk_path=root)
                self.assertEqual(ctx.exception.plugin_id, "crash_a")
                self.assertEqual(calls, ["A"], "plugin B after failing plugin A must never run")
                self.assertEqual(plan.entries["crash_a"]["phase_results"]["overlay"]["status"], "failed")
                self.assertNotIn("overlay", plan.entries["never_b"]["phase_results"])
            finally:
                for name in ("plugins.crash_a.apply", "plugins.crash_a", "plugins.never_b.apply", "plugins.never_b"):
                    sys.modules.pop(name, None)

    _original_sys_modules = {}

    def _patch_sys_module(self, name, mod):
        sys.modules[name] = mod

    def test_shell_hook_marker_injection_exactness(self):
        tag = marker_comment("startup")
        self.assertEqual(inject_shell_hook(f"<body>{tag}</body>", "startup", "<script>x</script>"),
                         "<body><script>x</script></body>")
        with self.assertRaises(RuntimeError):
            inject_shell_hook("<body>none</body>", "startup", "x")
        with self.assertRaises(RuntimeError):
            inject_shell_hook(f"{tag}{tag}", "startup", "x")


class Non8HostSkipTests(unittest.TestCase):
    def test_fingerprint_mismatch_skips_without_overlay_or_shell_execution(self):
        manifests = discover_plugins()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            sdk = root / "sdk"
            (sdk / "renpy").mkdir(parents=True)
            (sdk / "web").mkdir()
            (sdk / "renpy/loadsave.py").write_bytes(b"unverified host")
            (sdk / "renpy/savelocation.py").write_bytes(b"unverified host")
            (sdk / "renpy/config.py").write_text('search_prefixes = [""]\n', encoding="utf-8")
            overlay = root / "overlay"
            (overlay / "game").mkdir(parents=True)
            (overlay / "game/script.rpy").write_text('label start:\n    return\n', encoding="utf-8")

            plan = select_and_plan(manifests, lane="py3-modern", host_version="8.6.2.99999999",
                                   host_release="8.6.2", host_sdk_path=sdk, overlay_dir=overlay)
            self.assertFalse(plan.entries["lazy_saves"]["selected"])
            self.assertFalse(plan.entries["modern_startup_scheduler"]["selected"])

            execute_phase(plan, "overlay", overlay_dir=overlay, host_sdk_path=sdk)
            self.assertFalse((overlay / "game/_vnm_lazy_saves.rpy").exists())
            self.assertFalse((overlay / "game/_vnm_startup.rpy").exists())
            # Unaffected plugins on that host still run normally.
            self.assertTrue((overlay / "game/_vnm_save_directory_metadata.rpy").is_file())
            self.assertTrue((overlay / "progressive_download.txt").is_file())

            # Even if a shell phase runs, unapplied overlay plugins never touch index.html or renpy.js.
            out = root / "out"
            out.mkdir()
            (out / "index.html").write_text("<html><head></head></html>", encoding="utf-8")
            (out / "renpy.js").write_text("// runtime unchanged\n", encoding="utf-8")
            execute_phase(plan, "shell", overlay_dir=overlay, output_dir=out, host_sdk_path=sdk)
            # Base shell (modern_shell) writes template index.html, but skipped lazy/startup plugins touch nothing.
            rendered = (out / "index.html").read_text(encoding="utf-8")
            self.assertIn('id="vnm-shell-config"', rendered)
            self.assertNotIn("__VNM_SAVE_ADAPTER__", rendered)
            self.assertEqual((out / "renpy.js").read_text(encoding="utf-8"), "// runtime unchanged\n")
            summary = {s["id"]: s for s in plugin_summary(plan)}
            self.assertEqual(summary["lazy_saves"]["status"], "skipped")
            self.assertEqual(summary["modern_startup_scheduler"]["status"], "skipped")


if __name__ == "__main__":
    unittest.main()
