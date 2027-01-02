import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from config_profile import (
    build_config_profile_shim,
    read_literal_config_assignments,
)


class LiteralConfigReaderTests(unittest.TestCase):
    def test_reads_py2_and_multiline_literals_without_executing(self):
        text = '''# engine config (Python 2 module)
print "do not execute"
search_prefixes = [ "", "images/" ]
context_clear_layers = [
    'screens',
    'top',  # comment inside list
]
color_val = "#ff0000"  # color hash with hex must survive
dynamic_value = compute_prefixes()
none_val = None
rtl = False
'''
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "config.py"
            p.write_text(text, encoding="utf-8")
            values = read_literal_config_assignments(p)
        self.assertEqual(values["search_prefixes"], ["", "images/"])
        self.assertEqual(values["context_clear_layers"], ["screens", "top"])
        self.assertEqual(values["color_val"], "#ff0000")
        self.assertIsNone(values["none_val"])
        self.assertIs(values["rtl"], False)
        self.assertNotIn("dynamic_value", values)

    def test_malformed_and_syntax_python2_lines_skipped(self):
        text = 'search_prefixes = [get_path(), "images/"]\nother = 1 + foo\n'
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "config.py"
            p.write_text(text, encoding="utf-8")
            values = read_literal_config_assignments(p)
        self.assertNotIn("search_prefixes", values)
        self.assertNotIn("other", values)


class ConfigShimBuilderTests(unittest.TestCase):
    def test_guarded_shim_for_search_prefixes_and_noop_when_equal(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            b = root / "b.py"
            h = root / "h.py"
            b.write_text('search_prefixes = ["", "images/"]\n', encoding="utf-8")
            h.write_text('search_prefixes = [""]\n', encoding="utf-8")
            shim, meta = build_config_profile_shim(b, h)
            self.assertIn("init -900 python:", shim)
            self.assertIn("if config.search_prefixes == ['']:", shim)
            self.assertIn("config.search_prefixes = ['', 'images/']", shim)
            self.assertEqual(meta["changes"]["search_prefixes"]["bundled"], ["", "images/"])

            # Python 2 and Python 3 syntax compatibility of emitted shim body
            lines = shim.splitlines()
            body = "\n".join(line[4:] for line in lines if line.startswith("    "))
            cfg = {"search_prefixes": [""]}

            class C:
                pass
            c = C()
            c.search_prefixes = [""]
            exec(body, {"config": c})
            self.assertEqual(c.search_prefixes, ["", "images/"])

            # When host equals bundled -> no shim
            h.write_text('search_prefixes = ["", "images/"]\n', encoding="utf-8")
            shim2, meta2 = build_config_profile_shim(b, h)
            self.assertEqual(shim2, "")
            self.assertEqual(meta2["changes"], {})

            # Missing files -> no shim, no exception
            shim3, _ = build_config_profile_shim(root / "missing.py", h)
            self.assertEqual(shim3, "")


if __name__ == "__main__":
    unittest.main()
