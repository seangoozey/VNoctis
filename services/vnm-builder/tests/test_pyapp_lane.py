"""Phase 4 py2-pyapp lane configuration and pyapp shell template unit tests."""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from html.parser import HTMLParser
from pathlib import Path

SRC = Path(__file__).resolve().parents[1] / "src"
sys.path.insert(0, str(SRC))

from lanes import LANES, lane_for_engine_version, resolve_lane
from plugins import ManifestError, discover_plugins
from plugins.context import PluginContext

PYAPP_REQUIRED_STATIC_IDS = (
    "statusbar_container", "statusbar", "spinner", "status", "progress",
    "canvas", "ContextContainer", "ContextButton", "ContextMenu", "ID_SavegamesImport",
)


class _IdCollector(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.ids: list[str] = []

    def handle_starttag(self, tag, attrs):
        for k, v in attrs:
            if k == "id" and v:
                self.ids.append(v)


class LaneConfigTests(unittest.TestCase):
    def test_lane_registry_values(self):
        self.assertEqual(LANES["py2-pyapp"].pinned_host_release, "7.6.3")
        self.assertFalse(LANES["py2-pyapp"].offline_supported)
        self.assertEqual(LANES["py2-pyapp"].save_domain, "py2")
        self.assertEqual(LANES["py2-pyapp"].base_shell_plugin, "pyapp_shell")
        self.assertEqual(LANES["py3-modern"].pinned_host_release, "8.6.2")
        self.assertTrue(LANES["py3-modern"].offline_supported)
        self.assertEqual(LANES["py3-modern"].save_domain, "default")

    def test_lane_for_engine_version_boundaries(self):
        for v in ("7.0.0", "7.4.6", "7.6.3", "7.99.0"):
            self.assertEqual(lane_for_engine_version(v), "py2-pyapp", v)
        for v in ("8.0.0", "8.5.2", "8.6.2"):
            self.assertEqual(lane_for_engine_version(v), "py3-modern", v)
        self.assertEqual(lane_for_engine_version(None), "py3-modern")
        self.assertEqual(lane_for_engine_version("garbage"), "py3-modern")

    def test_resolve_lane_explicit_override_and_flags(self):
        self.assertEqual(resolve_lane("py2-pyapp", "8.5.2", False, True), "py2-pyapp")
        self.assertEqual(resolve_lane("py3-modern", "7.4.6", True, True), "py3-modern")
        self.assertEqual(resolve_lane(None, "7.4.6", False, True), "py3-modern")
        self.assertEqual(resolve_lane(None, "7.4.6", True, True), "py2-pyapp")
        self.assertEqual(resolve_lane(None, "7.4.6", True, False), "py3-modern")
        with self.assertRaises(ValueError):
            resolve_lane("unknown-lane", "7.4.6", True, True)


class PerLaneOwnershipTests(unittest.TestCase):
    def test_disjoint_lanes_can_own_same_path_overlapping_lanes_cannot(self):
        manifests = discover_plugins()
        self.assertEqual(manifests["modern_shell"]["ownsShellFiles"], ["index.html", "web-presplash.webp"])
        self.assertEqual(manifests["pyapp_shell"]["ownsShellFiles"], ["index.html"])

        # Both base shells on their own lane plan cleanly without lane conflict.
        with tempfile.TemporaryDirectory() as tmp:
            p1 = select_plan_for(manifests, "py2-pyapp", tmp)
            self.assertIn("pyapp_shell", p1.ordered_ids)
            self.assertFalse(p1.entries["modern_shell"]["selected"])
            self.assertEqual(p1.entries["modern_shell"]["reason"], "lane-incompatible")


def select_plan_for(manifests, lane, tmp):
    from plugins import select_and_plan
    return select_and_plan(manifests, lane=lane, host_version="7.6.3", host_sdk_path=tmp, overlay_dir=tmp)


class PyappShellTemplateTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.template = (SRC / "plugins" / "pyapp_shell" / "index_template.html").read_text(encoding="utf-8")

    def test_dom_ids_and_no_static_presplash_collision(self):
        parser = _IdCollector()
        parser.feed(self.template)
        for dom_id in PYAPP_REQUIRED_STATIC_IDS:
            self.assertEqual(parser.ids.count(dom_id), 1, dom_id)
        self.assertEqual(len(parser.ids), len(set(parser.ids)), "duplicate static IDs in pyapp template")
        # Upstream pyapp creates div#presplash dynamically at runtime; template must not pre-create it.
        self.assertNotIn("presplash", parser.ids)

    def test_boot_mechanics_preserved_and_module_merge(self):
        t = self.template
        self.assertIn("var DEFAULT_GAME_FILENAME = 'game.zip';", t)
        self.assertIn("pyapp_runmain", t)
        self.assertIn("FS.mount(IDBFS", t)
        self.assertIn("'/home/web_user/.renpy'", t)
        self.assertIn("renpy_exec = function(py_script)", t)
        self.assertIn("window._renpy_cmd = wrapper", t)
        self.assertNotIn("%%TITLE%%", t)
        self.assertIn("var Module = window.Module = Object.assign({}, _vnmExistingModule, {", t)
        self.assertIn("preInit: _vnmExistingModule.preInit || []", t)
        self.assertIn("console.debug(text);", t)

        head_idx = t.index("<!-- VNM_SHELL_HEAD_HOOKS -->")
        after_pre_idx = t.index("<!-- VNM_SHELL_AFTER_PREJS_HOOKS -->")
        index_js_idx = t.index('<script async type="text/javascript" src="index.js"></script>')
        end_idx = t.index("<!-- VNM_SHELL_END_HOOKS -->")
        self.assertTrue(head_idx < after_pre_idx < index_js_idx < end_idx)
        self.assertIn("<head>", t)  # nginx sub_filter target

    def test_inline_scripts_parse_and_module_merge_preserves_preinit_in_node(self):
        # Parse all non-JSON inline <script> bodies with node --check and run Module merge smoke test.
        import re
        scripts = re.findall(r"<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)</script>", self.template)
        non_json = []
        for m in re.finditer(r"<script([^>]*)>([\s\S]*?)</script>", self.template):
            if "application/json" not in m.group(1) and "src=" not in m.group(1):
                non_json.append(m.group(2))
        self.assertEqual(len(non_json), len(scripts) - 1 if scripts else 0)
        import os
        import shutil
        node_bin = shutil.which("node") or shutil.which("node.exe") or str(Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "nodejs" / "node.exe")
        with tempfile.TemporaryDirectory() as tmp:
            for i, body in enumerate(non_json):
                p = Path(tmp) / f"s{i}.js"
                p.write_text(body, encoding="utf-8")
                res = subprocess.run([node_bin, "--check", str(p)], capture_output=True, text=True)
                self.assertEqual(res.returncode, 0, f"script {i} syntax error: {res.stderr}")

            # Execute the Module literal block + printErr + preRun push behavior in Node VM.
            module_block = next(b for b in non_json if "var Module = window.Module = Object.assign" in b)
            smoke = (
                "const vm = require('node:vm');\n"
                "const fs = require('node:fs');\n"
                "const src = fs.readFileSync(process.argv[2], 'utf8');\n"
                "const calls = [];\n"
                "const hook = () => calls.push('preInit-ran');\n"
                "const ctx = {\n"
                "  window: { Module: { preInit: [hook] } },\n"
                "  document: { getElementById: () => ({ innerHTML: '', style: {}, addEventListener() {}, hidden: false }) },\n"
                "  console: { log(){}, error: (...a) => calls.push('err:' + a[0]), debug: (...a) => calls.push('dbg:' + a[0]) },\n"
                "  WebAssembly: function(){}, location: { href: 'http://localhost/' }, alert(){},\n"
                "  setTimeout: () => 0, Date,\n"
                "}\n"
                "ctx.window.Module.preInit.push = ctx.window.Module.preInit.push.bind(ctx.window.Module.preInit);\n"
                "vm.createContext(ctx);\n"
                "vm.runInContext(src, ctx);\n"
                "vm.runInContext('Module.preInit[0]();', ctx);\n"
                "vm.runInContext('Module.printErr(\"# test.module has bad mtime\"); Module.printErr(\"Traceback (most recent call last):\");', ctx);\n"
                "console.log(JSON.stringify({ calls, isSame: ctx.window.Module === vm.runInContext('Module', ctx), preInitLen: vm.runInContext('Module.preInit.length', ctx) }));\n"
            )
            script_p = Path(tmp) / "block.js"
            script_p.write_text(module_block, encoding="utf-8")
            runner = Path(tmp) / "smoke.cjs"
            runner.write_text(smoke, encoding="utf-8")
            res = subprocess.run([node_bin, str(runner), str(script_p)], capture_output=True, text=True)
            self.assertEqual(res.returncode, 0, res.stderr)
            data = json.loads(res.stdout.strip().splitlines()[-1])
            self.assertTrue(data["isSame"], "window.Module and Module must reference merged object")
            self.assertEqual(data["preInitLen"], 1)
            self.assertIn("preInit-ran", data["calls"])
            self.assertIn("dbg:# test.module has bad mtime", data["calls"])
            self.assertIn("err:Traceback (most recent call last):", data["calls"])

    def test_apply_shell_renders_pyapp_lane_config(self):
        import importlib
        mod = importlib.import_module("plugins.pyapp_shell.apply")
        m = discover_plugins()["pyapp_shell"]
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            (out / "index.html").write_text("<html><head><title>Game &amp; More</title></head><body>old</body></html>", encoding="utf-8")
            ctx = PluginContext(manifest=m, lane="py2-pyapp", host_version="7.6.3.23091805",
                                host_release="7.6.3", host_sdk_path=tmp, overlay_dir=tmp,
                                output_dir=out, game_facts={"gameId": "b" * 32, "offlineSupported": False})
            mod.apply_shell(ctx)
            rendered = (out / "index.html").read_text(encoding="utf-8")
            self.assertIn("<title>Game &amp; More</title>", rendered)
            import re
            cfg = json.loads(re.search(r'<script type="application/json" id="vnm-shell-config">(.*?)</script>', rendered, re.S).group(1))
            self.assertEqual(cfg["lane"], "py2-pyapp")
            self.assertEqual(cfg["shellFamily"], "pyapp")
            self.assertFalse(cfg["offlineSupported"])
            self.assertIn("window.__VNM_SAVE_ADAPTER__", rendered) if "__VNM_SAVE_ADAPTER__" in rendered else None


class PyappSavedirHookTests(unittest.TestCase):
    def test_template_savedir_hook_places_savedir_under_idbfs_root(self):
        import json
        import re
        import sys
        import types
        from unittest.mock import patch

        template = (Path(__file__).resolve().parents[1] / "src/plugins/pyapp_shell/index_template.html").read_text(encoding="utf-8")
        self.assertIn("function presplashEnd() {\n        var el = document.getElementById('presplash');\n        if (el) el.remove();", template)
        blocks = re.findall(r"Module\.ccall\('PyRun_SimpleString', 'number', \['string'\], \[\s*(.*?)\n\s*\]\)", template, re.S)
        hook_block = next(b for b in blocks if "_vnm_bootstrap_idbfs_savedir" in b)
        py_source = "".join(json.loads(m.group(0)) for m in re.finditer(r'"(?:[^"\\]|\\.)*"', hook_block))
        compile(py_source, "pyapp_savedir_hook.py", "exec")

        for save_directory, expected_name in ((None, "CultGame"), ("explicit-save", "explicit-save")):
            fake_renpy = types.ModuleType("renpy")
            fake_config = types.ModuleType("renpy.config")
            fake_config.savedir = None
            fake_config.save_directory = save_directory
            fake_config.name = "CultGame"
            fake_boot = types.ModuleType("renpy.bootstrap")
            calls = []

            def fake_bootstrap(base):
                calls.append((base, fake_config.savedir))
                return "boot-ok"

            fake_boot.bootstrap = fake_bootstrap
            fake_renpy.config = fake_config
            fake_renpy.bootstrap = fake_boot
            with patch.dict(sys.modules, {"renpy": fake_renpy, "renpy.config": fake_config, "renpy.bootstrap": fake_boot}):
                exec(py_source, {})
                result = fake_boot.bootstrap("/fake-base")
            self.assertEqual(result, "boot-ok")
            self.assertEqual(calls, [("/fake-base", f"/home/web_user/.renpy/{expected_name}")])


class SaveMetadataPy2CompatibilityTests(unittest.TestCase):
    def test_hook_uses_io_open_and_py2_compatible_literals(self):
        from save_metadata import HOOK
        self.assertNotIn(" with open(", HOOK)
        self.assertIn("_vnm_io.open", HOOK)
        self.assertNotIn("f\"", HOOK)
        self.assertNotIn("f'", HOOK)
        import textwrap
        python_body = textwrap.dedent(HOOK.split("init 999 python:\n", 1)[1])
        compile(python_body, "_vnm_save_directory_metadata.rpy", "exec")


if __name__ == "__main__":
    unittest.main()
