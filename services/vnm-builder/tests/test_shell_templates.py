"""Phase 3 base shell template and hook slot tests."""

from __future__ import annotations

import html
import json
import sys
import tempfile
import unittest
import zipfile
from html.parser import HTMLParser
from pathlib import Path

SRC = Path(__file__).resolve().parents[1] / "src"
sys.path.insert(0, str(SRC))

from plugins import discover_plugins, execute_phase, select_and_plan

MODERN_DOM_IDS = (
    "ContextButton", "ContextContainer", "ContextMenu", "canvas", "inputDiv",
    "inputForm", "inputPrompt", "inputText", "overlayDiv", "presplash",
    "statusDiv", "statusProgress", "statusTextDiv",
)


class _IdCollector(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.ids: list[str] = []

    def handle_starttag(self, tag, attrs):
        for k, v in attrs:
            if k == "id" and v:
                self.ids.append(v)


class ModernShellTemplateTests(unittest.TestCase):
    def setUp(self):
        self.template_path = SRC / "plugins" / "modern_shell" / "index_template.html"
        self.template = self.template_path.read_text(encoding="utf-8")

    def test_all_13_modern_dom_ids_present_and_zero_duplicate_ids(self):
        parser = _IdCollector()
        parser.feed(self.template)
        for dom_id in MODERN_DOM_IDS:
            self.assertEqual(parser.ids.count(dom_id), 1, f"expected exactly one #{dom_id}")
        self.assertEqual(len(parser.ids), len(set(parser.ids)), f"duplicate DOM IDs: {parser.ids}")
        # pyapp IDs must NOT be mixed into the modern shell template.
        self.assertNotIn("statusbar_container", parser.ids)
        self.assertNotIn("spinner", parser.ids)

    def test_slot_and_script_load_order_exact(self):
        order_tokens = [
            "<!-- VNM_SHELL_HEAD_HOOKS -->",
            '<script src="renpy-pre.js"></script>',
            "<!-- VNM_SHELL_AFTER_PREJS_HOOKS -->",
            '<script async type="text/javascript" src="renpy.js"></script>',
            "<!-- VNM_SHELL_END_HOOKS -->",
            "</body>",
        ]
        positions = [self.template.index(tok) for tok in order_tokens]
        self.assertEqual(positions, sorted(positions), "script and marker order must be exact")
        self.assertEqual(self.template.count("<head>"), 1, "exact <head> literal for nginx sub_filter")
        self.assertIn("__VNM_GAME_TITLE__", self.template)
        self.assertIn('id="vnm-shell-config"', self.template)

    def test_modern_shell_and_lazy_and_offline_compose_cleanly(self):
        from plugins.context import PluginContext
        import importlib

        manifests = discover_plugins()
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            (out / "index.html").write_text("<html><head><title>Test &amp; Game</title></head><body></body></html>", encoding="utf-8")
            (out / "renpy.js").write_text("console.log('r');\n", encoding="utf-8")
            (out / "renpy-pre.js").write_text("window.presplashEnd = () => {};\n", encoding="utf-8")
            with zipfile.ZipFile(out / "game.zip", "w") as z:
                z.writestr("game/_vnm_lazy_saves.rpyc", b"compiled-bytes")

            plan = select_and_plan(manifests, lane="py3-modern", host_version="8.5.2.26010301",
                                   host_release="8.5.2", host_sdk_path=tmp, overlay_dir=tmp,
                                   game_facts={"gameId": "g" * 32, "offlineSupported": True})
            self.assertEqual(plan.ordered_ids[0], "modern_shell", "base shell plugin must run first in shell phase")

            # Verify declared priority order then run the 3 composing shell entrypoints directly.
            shell_ids = ["modern_shell", "lazy_saves", "modern_offline_manifest"]
            self.assertEqual([manifests[p]["priority"] for p in shell_ids], [0, 40, 200])
            shared = {}
            for pid in shell_ids:
                m = manifests[pid]
                ctx = PluginContext(manifest=m, lane="py3-modern", host_version="8.5.2.26010301",
                                    host_release="8.5.2", host_sdk_path=tmp, overlay_dir=tmp,
                                    output_dir=out, game_facts={"gameId": "g" * 32, "offlineSupported": True},
                                    shared=shared)
                if pid == "lazy_saves":
                    shared["lazy_applied"] = True
                mod = importlib.import_module(f"plugins.{pid}.apply")
                mod.apply_shell(ctx)

            final_html = (out / "index.html").read_text(encoding="utf-8")
            self.assertIn("<title>Test &amp; Game</title>", final_html)
            self.assertNotIn("Test &amp;amp; Game", final_html)
            self.assertEqual(final_html.count("window.__VNM_SAVE_ADAPTER__"), 1)
            self.assertTrue(final_html.index("__VNM_SAVE_ADAPTER__") < final_html.index('<script src="renpy-pre.js"></script>'),
                            "lazy adapter marker must load before renpy-pre.js")
            for marker in ("<!-- VNM_SHELL_HEAD_HOOKS -->", "<!-- VNM_SHELL_AFTER_PREJS_HOOKS -->", "<!-- VNM_SHELL_END_HOOKS -->"):
                self.assertEqual(final_html.count(marker), 1)

            parser = _IdCollector()
            parser.feed(final_html)
            self.assertEqual(len(parser.ids), len(set(parser.ids)), "composed index.html must have no duplicate IDs")

            self.assertTrue((out / "web-presplash.webp").is_file() and (out / "web-presplash.webp").stat().st_size > 0)
            self.assertTrue((out / ".vnm-offline-manifest.json").is_file())

            # Parse embedded JSON config blob from the HTML string.
            import re
            m = re.search(r'<script type="application/json" id="vnm-shell-config">(.*?)</script>', final_html, re.S)
            self.assertIsNotNone(m)
            cfg = json.loads(m.group(1))
            self.assertEqual(cfg["lane"], "py3-modern")
            self.assertEqual(cfg["shellFamily"], "modern")
            self.assertEqual(cfg["gameId"], "g" * 32)
            self.assertTrue(cfg["offlineSupported"])

    def test_html_escaping_title_and_script_safe_json(self):
        from plugins.modern_shell.apply import render_modern_shell

        tpl = (SRC / "plugins" / "modern_shell" / "index_template.html").read_text(encoding="utf-8")
        rendered = render_modern_shell(tpl, title="Bad </title><script>x</script>",
                                       config={"lane": "py3-modern", "note": "</script>"})
        self.assertNotIn("<script>x</script>", rendered)
        self.assertIn("\\u003c/script>", rendered)


if __name__ == "__main__":
    unittest.main()
