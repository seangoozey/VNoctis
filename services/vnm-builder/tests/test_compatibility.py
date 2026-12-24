import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from compatibility import (
    create_uncompressed_overlay, needs_legacy_image_lookup, prepare_build_overlay,
    adapt_legacy_urlopen_imports, supports_web_build_command,
    prepare_legacy_web_launcher, _LEGACY_WEB_BUILD_SHIM,
)


class CompatibilityTests(unittest.TestCase):
    def test_web_build_command_detection_and_legacy_overlay_shim(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            sdk = root / "sdk"
            game = sdk / "launcher/game"
            game.mkdir(parents=True)
            script = game / "web.rpy"
            script.write_text("label web_build:\n    pass\n")
            self.assertFalse(supports_web_build_command(sdk))

            script.write_text('init python:\n    renpy.arguments.register_command("web_build", command)\n')
            self.assertTrue(supports_web_build_command(sdk))
            script.write_text("label web_build:\n    pass\n")

            overlay = prepare_legacy_web_launcher(sdk, root / "overlay")
            self.assertTrue((overlay / "game/zz_vnm_legacy_web_build.rpy").is_file())
            shim = (overlay / "game/zz_vnm_legacy_web_build.rpy").read_text()
            self.assertIn('register_command("web_build"', shim)
            self.assertIn("build_web(p=p, gui=False)", shim)
            self.assertIn('globals()["get_web_destination"] = original_get_web_destination', shim)
            early_block = shim.split("python early:\n", 1)[1].split("\ninit python:", 1)[0]
            body = "\n".join(line[4:] for line in early_block.splitlines() if line.strip())
            namespace = {}
            exec(body, namespace)
            import sys
            self.assertIn("webserver", sys.modules)
            self.assertIsNone(sys.modules["webserver"].start("/tmp/preview"))
            self.assertIsNone(sys.modules["webserver"].run())
            sys.modules.pop("webserver", None)
            self.assertEqual(script.read_text(), "label web_build:\n    pass\n")
            self.assertEqual(_LEGACY_WEB_BUILD_SHIM, shim)

    def test_engine_default_detection(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.assertFalse(needs_legacy_image_lookup(directory))
            (root / "renpy").mkdir()
            config = root / "renpy/config.py"
            for value, expected in [
                ('[ "", "images/" ]', True),
                ('[\n "",\n "images/",\n]', True),
                ('[""]', False),
                ('["", "custom/", "images/"]', False),
                ('[get_prefix(), "images/"]', False),
            ]:
                with self.subTest(value=value):
                    config.write_text('print "Python 2 module"\nsearch_prefixes = ' + value + '\n')
                    self.assertEqual(needs_legacy_image_lookup(directory), expected)

    def test_no_imported_code_execution(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "renpy").mkdir()
            (root / "renpy/config.py").write_text(
                'search_prefixes = __import__("os").system("exit 1")\n'
            )
            self.assertFalse(needs_legacy_image_lookup(directory))

    def test_overlay_keeps_compiler_writes_out_of_source(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "source"
            (source / "game/images").mkdir(parents=True)
            (source / "game/script.rpy").write_text("original script")
            (source / "game/script.rpyc").write_bytes(b"original compiled")
            (source / "game/images/movie.webm").write_bytes(b"video")
            (source / "progressive_download.txt").write_text("original rules")
            overlay = Path(directory) / "overlay"
            create_uncompressed_overlay(str(source), str(overlay))
            prepare_build_overlay(str(overlay), True)
            (overlay / "game/script.rpy").write_text("compiled changes")
            (overlay / "game/script.rpyc").write_bytes(b"new compiled")
            (overlay / "progressive_download.txt").write_text("changed rules")
            self.assertEqual((source / "game/script.rpy").read_text(), "original script")
            self.assertEqual((source / "game/script.rpyc").read_bytes(), b"original compiled")
            self.assertEqual((source / "progressive_download.txt").read_text(), "original rules")
            self.assertTrue((overlay / "game/images/movie.webm").is_symlink())
            self.assertFalse((source / "game/_vnm_legacy_search_prefixes.rpy").exists())

    def test_urlopen_adaptation_preserves_original_and_forces_recompilation(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "source"
            (source / "game").mkdir(parents=True)
            script = source / "game/apo.rpy"
            original = (b"\xef\xbb\xbfinit python:\r\n"
                        b"    from urllib2 import urlopen # legacy\r\n"
                        b"    def check_pass():\r\n        return False\r\n")
            script.write_bytes(original)
            compiled = script.with_suffix(".rpyc")
            compiled.write_bytes(b"old bytecode")
            overlay = Path(directory) / "overlay"
            create_uncompressed_overlay(str(source), str(overlay))
            self.assertEqual(adapt_legacy_urlopen_imports(str(overlay), "8.5.2"), ["game/apo.rpy"])
            self.assertEqual(script.read_bytes(), original)
            self.assertEqual(compiled.read_bytes(), b"old bytecode")
            self.assertEqual((overlay / "game/apo.rpy").read_bytes(),
                             original.replace(b"urllib2", b"urllib.request"))
            self.assertFalse((overlay / "game/apo.rpyc").exists())
            self.assertEqual(adapt_legacy_urlopen_imports(str(overlay), "8.5.2"), [])

    def test_urlopen_adaptation_leaves_python2_and_unknown_sdks_alone(self):
        with tempfile.TemporaryDirectory() as directory:
            script = Path(directory) / "game/apo.rpy"
            script.parent.mkdir()
            original = "init python:\n    from urllib2 import urlopen\n"
            script.write_text(original)
            for version in ("7.5.1", "unknown"):
                self.assertEqual(adapt_legacy_urlopen_imports(directory, version), [])
                self.assertEqual(script.read_text(), original)

    def test_urlopen_adaptation_ignores_text_and_other_import_forms(self):
        with tempfile.TemporaryDirectory() as directory:
            game = Path(directory) / "game"
            game.mkdir()
            script = game / "script.rpy"
            original = ("init python:\n"
                        "    # from urllib2 import urlopen\n"
                        "    message = \"\"\"\n    from urllib2 import urlopen\n    \"\"\"\n"
                        "    from urllib2 import urlopen, Request\n"
                        "    from urllib2 import urlopen as fetch\n"
                        "    from urllib.request import urlopen\n")
            script.write_text(original)
            self.assertEqual(adapt_legacy_urlopen_imports(directory, "8.5.2"), [])
            self.assertEqual(script.read_text(), original)

    def test_existing_compressed_assets_are_preserved(self):
        with tempfile.TemporaryDirectory() as directory:
            game = Path(directory) / "game"
            game.mkdir()
            image = game / "compressed.png"
            image.write_bytes(b"compressed")
            prepare_build_overlay(directory, False)
            self.assertEqual(image.read_bytes(), b"compressed")
            self.assertFalse((game / "_vnm_legacy_search_prefixes.rpy").exists())

    def test_shim_preserves_explicit_settings(self):
        with tempfile.TemporaryDirectory() as directory:
            prepare_build_overlay(directory, True)
            shim = (Path(directory) / "game/_vnm_legacy_search_prefixes.rpy").read_text()
            body = '\n'.join(line[4:] for line in shim.splitlines() if line.startswith('    '))
            for initial, expected in [
                ([""], ["", "images/"]),
                (["", "custom/"], ["", "custom/"]),
                (["", "images/"], ["", "images/"]),
            ]:
                config = SimpleNamespace(search_prefixes=initial)
                exec(body, {"config": config})
                self.assertEqual(config.search_prefixes, expected)

    def test_reserved_name_collision_fails_without_overwriting(self):
        with tempfile.TemporaryDirectory() as directory:
            game = Path(directory) / "game"
            game.mkdir()
            existing = game / "_vnm_legacy_search_prefixes.rpy"
            existing.write_text("game content")
            with self.assertRaises(RuntimeError):
                prepare_build_overlay(directory, True)
            self.assertEqual(existing.read_text(), "game content")


if __name__ == "__main__":
    unittest.main()
