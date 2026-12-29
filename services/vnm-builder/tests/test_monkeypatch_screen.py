"""Unit tests for static monkeypatch screening rules and false-positive guards."""

import sys
import unittest
from pathlib import Path

SRC = Path(__file__).resolve().parents[1] / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from monkeypatch_screen import screen_monkeypatches


def wrap_py(body: str) -> str:
    return "init python:\n" + "\n".join("    " + line for line in body.strip().splitlines()) + "\n"


class MonkeypatchRulesTests(unittest.TestCase):
    def assert_level(self, rpy: str, expected_level: str):
        res = screen_monkeypatches({"game/script.rpy": rpy})
        self.assertEqual(res["level"], expected_level, res)
        return res

    def test_engine_module_assignments_high_risk(self):
        cases = [
            "renpy.audio.audio.play = my_play",
            "renpy.loadsave.save = custom_save",
            "renpy.savelocation.FileLocation = HackLoc",
            "renpy.python.py_exec = evil_exec",
            "renpy.python.py_exec_bytecode = evil_bc",
            "renpy.core.interact = fake",
            "renpy.display.video.Movie.play = custom",
            "renpy.display.render.render = custom_render",
            "renpy.lexer.Lexer.text = fake",
        ]
        for stmt in cases:
            with self.subTest(stmt=stmt):
                self.assert_level(wrap_py(stmt), "high-risk")

    def test_setattr_engine_mutation(self):
        res = self.assert_level(wrap_py("import renpy.core\nsetattr(renpy.core, 'interact', fake)"), "high-risk")
        self.assertTrue(any(f["ruleId"] == "engine-module-mutation" for f in res["findings"]))

    def test_sys_meta_path_and_dunder_import(self):
        for stmt in (
            "import sys\nsys.meta_path.append(Hook)",
            "import sys\nsys.meta_path = [Hook]",
            "sys.path_hooks.insert(0, hook)",
            "__import__ = fake_import",
            "import builtins\nbuiltins.__import__ = fake_import",
        ):
            with self.subTest(stmt=stmt):
                res = self.assert_level(wrap_py(stmt), "high-risk")
                self.assertTrue(any(f["category"] == "import-hook" for f in res["findings"]))

    def test_emscripten_bridge_and_sys_modules(self):
        self.assert_level(wrap_py("import emscripten\nemscripten.run_script = fake"), "high-risk")
        self.assert_level(wrap_py("import sys\nsys.modules['renpy.audio.audio'].play = fake"), "high-risk")

    def test_python2_syntax_token_fallback(self):
        # Py2 `except Exception, e:` syntax forces SyntaxError in Python 3 ast.parse -> token fallback.
        py2_block = "init python:\n    try:\n        x = 1\n    except Exception, e:\n        print e\n    renpy.loadsave.save = my_save\n"
        res = screen_monkeypatches({"game/old.rpy": py2_block})
        self.assertEqual(res["level"], "high-risk", res)
        hit = [f for f in res["findings"] if f["ruleId"] == "engine-module-mutation"]
        self.assertTrue(hit)
        self.assertEqual(hit[0]["line"], 6)

    def test_native_library_and_process_level_native_only(self):
        for stmt in (
            "import ctypes\nlib = ctypes.CDLL('game/foo.dll')",
            "from ctypes import CDLL as Loader\nlib = Loader('native.pyd')",
            "import subprocess\nsubprocess.Popen(['calc.exe'])",
            "import os\nos.system('start foo.exe')",
        ):
            with self.subTest(stmt=stmt):
                res = self.assert_level(wrap_py(stmt), "native-only")
                self.assertTrue(res["nativeOnly"])

    def test_native_plugin_binary_count_sets_native_only(self):
        res = screen_monkeypatches({"game/script.rpy": "label start:\n    'hi'\n"}, native_plugin_count=2)
        self.assertEqual(res["level"], "native-only")
        self.assertTrue(res["nativeOnly"])
        self.assertTrue(res["highRisk"] is False)


class MonkeypatchFalsePositiveTests(unittest.TestCase):
    def test_config_gui_store_assignments_never_flagged(self):
        rpy = (
            "define config.name = 'Demo'\n"
            "default points = 0\n"
            "$ config.screen_width = 1920\n"
            "init -950 python:\n"
            "    config.search_prefixes = ['', 'images/']\n"
            "    gui.main_menu_background = None\n"
            "    import renpy.config as rc\n"
            "    rc.screen_width = 1920\n"
        )
        res = screen_monkeypatches({"game/script.rpy": rpy})
        self.assertEqual(res["level"], "none", res)
        self.assertEqual(res["findings"], [])

    def test_dialogue_strings_and_comments_not_flagged(self):
        rpy = (
            "label start:\n"
            "    'renpy.loadsave.save = custom_save'\n"
            "    # renpy.loadsave.save = custom_save\n"
            "    e 'sys.meta_path.append(Hook)'\n"
        )
        res = screen_monkeypatches({"game/script.rpy": rpy})
        self.assertEqual(res["level"], "none", res)

    def test_character_and_public_displayable_subclasses_not_high_risk(self):
        rpy = (
            "init python:\n"
            "    class MyChar(Character):\n"
            "        def foo(self):\n"
            "            return 1\n"
            "    class MyDisp(renpy.display.core.Displayable):\n"
            "        def render(self, width, height, st, at):\n"
            "            return renpy.Render(10, 10)\n"
            "        def event(self, ev, x, y, st):\n"
            "            return None\n"
        )
        res = screen_monkeypatches({"game/script.rpy": rpy})
        self.assertFalse(res["highRisk"], res)
        self.assertFalse(res["nativeOnly"], res)
        self.assertIn(res["level"], ("none", "review"))

    def test_custom_statement_is_review_with_statement_names(self):
        res = screen_monkeypatches({"game/script.rpy": wrap_py('renpy.register_statement("my_custom", ...)' )})
        # Ellipsis `...` is valid in py3; also check realistic register_statement call
        res = screen_monkeypatches({"game/script.rpy": wrap_py('renpy.register_statement("my_custom")')})
        self.assertEqual(res["level"], "review", res)
        self.assertIn("my_custom", res["statementNames"])
        self.assertFalse(res["highRisk"])

    def test_displayable_internal_override_is_review(self):
        rpy = (
            "init python:\n"
            "    class Fancy(renpy.display.core.Displayable):\n"
            "        def interact_core(self, *args, **kwargs):\n"
            "            return None\n"
        )
        res = screen_monkeypatches({"game/script.rpy": rpy})
        self.assertEqual(res["level"], "review", res)
        self.assertEqual(res["findings"][0]["ruleId"], "displayable-internal-override")


class MonkeypatchMetadataTests(unittest.TestCase):
    def test_line_numbers_inline_dollar_and_py_files(self):
        rpy = "label start:\n    'line1'\n    $ setattr(renpy.audio.audio, 'play', custom)\n"
        res = screen_monkeypatches({"game/a.rpy": rpy}, py_files={"game/hook.py": "import os\nos.system('echo hi')\n"})
        syms = {(f["file"], f["line"], f["category"]) for f in res["findings"]}
        self.assertIn(("game/a.rpy", 3, "engine-core"), syms)
        self.assertIn(("game/hook.py", 2, "os-process"), syms)

    def test_findings_bounded_with_total_counts(self):
        body = "\n".join(f"renpy.loadsave.save = f{i}" for i in range(250))
        res = screen_monkeypatches({"game/big.rpy": wrap_py(body)})
        self.assertEqual(len(res["findings"]), 200)
        self.assertTrue(res["truncated"])
        self.assertEqual(res["totalFindings"], 250)


if __name__ == "__main__":
    unittest.main()
