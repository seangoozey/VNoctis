import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from script_normalizer import (
    NORMALIZER_VERSION,
    RULE_COLON,
    RULE_SPEAKER,
    discover_speakers_from_texts,
    normalize_game_overlay,
    normalize_script_text,
    source_profile_for_engine,
)
from script_blocks import extract_python_blocks


def assert_invariants(testcase, before: str, after: str):
    testcase.assertEqual(len(before.splitlines()), len(after.splitlines()),
                         "physical line count changed")
    before_lines = before.splitlines()
    after_lines = after.splitlines()
    for b, a in zip(before_lines, after_lines):
        b_ws = b[: len(b) - len(b.lstrip(" \t"))]
        a_ws = a[: len(a) - len(a.lstrip(" \t"))]
        testcase.assertEqual(b_ws, a_ws, f"indent changed: {b!r} -> {a!r}")


class SpeakerDiscoveryTests(unittest.TestCase):
    def test_discover_define_and_default_and_aliases_and_subclasses(self):
        text = """# define fake = Character("not code")
define ru = Character("Ru", color="#ff0000") # comment
default fr = renpy.Character("Fr")
define f = MyChar("F")
define alias_ru = ru
define notchar = "f"
class NotSpeaker:
    pass
init python:
    class MyChar(Character):
        pass
    py_char = Character("Py")
"""
        speakers = discover_speakers_from_texts({"script.rpy": text})
        for expected in ("ru", "fr", "f", "alias_ru", "py_char"):
            self.assertIn(expected, speakers)
        self.assertNotIn("notchar", speakers)
        self.assertNotIn("fake", speakers)
        self.assertNotIn("NotSpeaker", speakers)

    def test_python2_syntax_block_fallback_for_class_discovery(self):
        text = """init python:
    class Py2Char(Character):
        def __init__(self, name):
            print "hello", name
define ru = Py2Char("Ru")
"""
        speakers = discover_speakers_from_texts({"s.rpy": text})
        self.assertIn("ru", speakers)


class SpeakerSpacingRuleTests(unittest.TestCase):
    def test_n1_colliding_prefix_speakers(self):
        src = """define ru = Character("Ru")
define fr = Character("Fr")
define f = Character("F")
label start:
    ru"Hello world"
    fr'Bonjour'
    f"Oui"
"""
        speakers = discover_speakers_from_texts({"s.rpy": src})
        res = normalize_script_text(src, speakers)
        assert_invariants(self, src, res.text)
        self.assertIn('    ru "Hello world"', res.text)
        self.assertIn("    fr 'Bonjour'", res.text)
        self.assertIn('    f "Oui"', res.text)
        self.assertEqual(len(res.rewrites), 3)
        self.assertTrue(all(r.rule == RULE_SPEAKER for r in res.rewrites))

        # Idempotent
        res2 = normalize_script_text(res.text, speakers)
        self.assertEqual(res2.text, res.text)
        self.assertEqual(res2.rewrites, [])

    def test_n1_never_touches_bare_string_or_python_or_noncharacter(self):
        src = '''label start:
    f"not a speaker because f is just a store string"
    ru"quoted bare line where ru is not a Character"
    $ ru"python one liner"
    if x == "f\"":
        pass
    python:
        ru"python block raw string"
        f"another python string"
    $ value = f"python fstring"
'''
        # ru not Character here; f is plain string variable.
        src_with_vars = "define f = 'string var'\ndefine ru = 'plain store var'\n" + src
        speakers = discover_speakers_from_texts({"s.rpy": src_with_vars})
        self.assertEqual(len(speakers), 0)
        res = normalize_script_text(src_with_vars, speakers)
        self.assertEqual(res.text, src_with_vars)

    def test_n1_triple_quoted_speakers_and_multiline_script_strings(self):
        src = '''define ru = Character("Ru")
label start:
    ru"""triple opening
    continuation ru"inside multiline string
    end"""
    ru "already spaced"
'''
        speakers = discover_speakers_from_texts({"s.rpy": src})
        res = normalize_script_text(src, speakers)
        assert_invariants(self, src, res.text)
        self.assertIn('    ru """triple opening', res.text)
        self.assertIn('    continuation ru"inside multiline string', res.text)
        self.assertIn('    ru "already spaced"', res.text)
        self.assertEqual(len(res.rewrites), 1)

    def test_n1_crlf_and_bom_and_missing_final_newline_preserved(self):
        src = 'define ru = Character("Ru")\r\nlabel start:\r\n    ru"hello"\r\n    pass'
        speakers = discover_speakers_from_texts({"s.rpy": src})
        res = normalize_script_text(src, speakers)
        self.assertEqual(res.text, 'define ru = Character("Ru")\r\nlabel start:\r\n    ru "hello"\r\n    pass')
        self.assertFalse(res.text.endswith("\n"))

        with tempfile.TemporaryDirectory() as d:
            game = Path(d)
            f = game / "script.rpy"
            raw = b'\xef\xbb\xbf' + src.replace("\r\n", "\n").encode("utf-8")
            f.write_bytes(raw)
            manifest = normalize_game_overlay(game)
            self.assertEqual(manifest["normalizerVersion"], NORMALIZER_VERSION)
            self.assertEqual(manifest["byRule"][RULE_SPEAKER], 1)
            out = f.read_bytes()
            self.assertTrue(out.startswith(b"\xef\xbb\xbf"))
            self.assertIn(b'    ru "hello"\n', out)
            self.assertTrue(out.endswith(b"    pass"))
            # Manifest contains no raw dialogue text
            self.assertNotIn("hello", repr(manifest))


class EmptyColonRuleTests(unittest.TestCase):
    def test_n2_strips_only_empty_show_and_scene(self):
        src = """label start:
    show eileen happy:
    scene bg room:
        # comment-only block is still empty for expect_block
    show eileen happy  # trailing comment
    scene:
    show screen my_screen:
    show layer master:
    image bg pic:
    transform t1:
    if x:
    while y:
    python:
"""
        res = normalize_script_text(src, frozenset(), enable_colon_rule=True)
        assert_invariants(self, src, res.text)
        lines = res.text.splitlines()
        self.assertEqual(lines[1], "    show eileen happy")
        self.assertEqual(lines[2], "    scene bg room")
        self.assertEqual(lines[4], "    show eileen happy  # trailing comment")
        # Bare scene: with no spec, show screen, show layer, image, transform, if, while, python unchanged
        self.assertIn("    scene:", lines)
        self.assertIn("    show screen my_screen:", lines)
        self.assertIn("    show layer master:", lines)
        self.assertIn("    image bg pic:", lines)
        self.assertIn("    transform t1:", lines)
        self.assertIn("    if x:", lines)
        self.assertIn("    while y:", lines)
        self.assertIn("    python:", lines)

    def test_n2_preserves_nonempty_atl_blocks_and_trailing_comments(self):
        src = """label start:
    show eileen happy:
        ease 1.0 xalign 0.5
    scene bg room:  # comment after colon
    show eileen:
    # only comment line between colons
    show next_one
"""
        res = normalize_script_text(src, frozenset(), enable_colon_rule=True)
        lines = res.text.splitlines()
        self.assertEqual(lines[1], "    show eileen happy:")  # non-empty block kept
        self.assertEqual(lines[3], "    scene bg room  # comment after colon")  # empty block stripped, comment kept
        self.assertEqual(lines[4], "    show eileen")  # comment-only block is empty
        self.assertEqual(lines[6], "    show next_one")

    def test_n2_not_applied_to_python_block_content(self):
        src = """init python:
    s = '''
show foo:
'''
show bar:
"""
        res = normalize_script_text(src, frozenset())
        lines = res.text.splitlines()
        self.assertEqual(lines[2], "show foo:")  # inside Python triple string untouched
        self.assertEqual(lines[4], "show bar")   # real script show stripped


class SourceProfileAndOverlayTests(unittest.TestCase):
    def test_source_profile_mapping(self):
        cases = {
            "7.4.6": "py2-7.0-7.4",
            "7.3.5": "py2-7.0-7.4",
            "7.5.3": "py2-7.5",
            "7.6.3": "py2-7.6-7.8",
            "7.8.7": "py2-7.6-7.8",
            "8.5.2": "py3-8.x",
            "8.6.2.26112614": "py3-8.x",
            "garbage": "unknown",
            None: "unknown",
        }
        for ver, expected in cases.items():
            self.assertEqual(source_profile_for_engine(ver), expected)

    def test_overlay_never_modifies_hardlinked_or_symlinked_source(self):
        import os
        src_text = 'define ru = Character("Ru")\nlabel start:\n    ru"hi"\n'
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            src_dir = root / "src"
            src_dir.mkdir()
            src_file = src_dir / "s.rpy"
            src_file.write_text(src_text, encoding="utf-8")
            src_bytes_before = src_file.read_bytes()

            # 1. Hardlinked overlay entry (must not write through shared inode).
            game_h = root / "overlay_hardlink"
            game_h.mkdir()
            link_h = game_h / "s.rpy"
            os.link(src_file, link_h)
            rpyc = game_h / "s.rpyc"
            rpyc.write_bytes(b"stale")

            manifest = normalize_game_overlay(game_h, source_profile="py2-7.0-7.4")
            self.assertEqual(manifest["normalizerVersion"], NORMALIZER_VERSION)
            self.assertEqual(manifest["filesRewritten"], 1)
            self.assertFalse(rpyc.exists())
            self.assertEqual(src_file.read_bytes(), src_bytes_before, "hardlinked source modified!")
            self.assertIn('ru "hi"', link_h.read_text())

    def test_overlay_detaches_symlink_when_privilege_available(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            src_file = root / "src.rpy"
            src_file.write_text('define ru = Character("Ru")\nlabel start:\n    ru"hi"\n', encoding="utf-8")
            src_bytes_before = src_file.read_bytes()
            game_s = root / "overlay_symlink"
            game_s.mkdir()
            link_s = game_s / "s.rpy"
            try:
                link_s.symlink_to(src_file)
            except OSError as exc:
                self.skipTest(f"symlink privilege unavailable: {exc}")
            normalize_game_overlay(game_s)
            self.assertFalse(link_s.is_symlink())
            self.assertEqual(src_file.read_bytes(), src_bytes_before, "symlink target modified!")
            self.assertIn('ru "hi"', link_s.read_text())


class PythonBlockExtractionTests(unittest.TestCase):
    def test_extract_python_blocks_separates_script_lines(self):
        text = """define x = 1
init -2 python:
    a = 1
    b = 2

    c = 3
label start:
    pass
"""
        blocks = extract_python_blocks(text)
        self.assertEqual(len(blocks), 1)
        self.assertIn("a = 1", blocks[0])
        self.assertIn("c = 3", blocks[0])
        self.assertNotIn("label start:", blocks[0])


if __name__ == "__main__":
    unittest.main()
