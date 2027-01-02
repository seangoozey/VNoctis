import os
from pathlib import Path
import pickle
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch
import zlib

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from config_profile import build_config_profile_shim, evaluate_search_prefixes
from preflight import scan_game_preflight
from sdk_manager import RenPySDKManager
from static_lookup import (
    analyze_movie_literals,
    build_host_symbol_index,
    cross_check_renpy_symbols,
    extract_movie_play_literals,
    extract_script_search_prefixes,
)


def write_rpa3(path: Path, entries: dict[str, bytes]) -> None:
    key = 0x1234ABCD
    index = {}
    offset = 64
    chunks = bytearray(b"\x00" * 64)
    for name, raw in entries.items():
        index[name.encode("utf-8")] = [(offset ^ key, len(raw) ^ key, b"")]
        chunks.extend(raw)
        offset += len(raw)
    index_offset = len(chunks)
    chunks.extend(zlib.compress(pickle.dumps(index, protocol=2)))
    header = f"RPA-3.0 {index_offset:016x} {key:08x}\n".encode("ascii")
    chunks[:len(header)] = header
    path.write_bytes(bytes(chunks))


class SearchPrefixesCollisionGuardTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.bundled_cfg = self.root / "bundled" / "config.py"
        self.host_cfg = self.root / "host" / "config.py"
        self.bundled_cfg.parent.mkdir(parents=True)
        self.host_cfg.parent.mkdir(parents=True)
        self.host_cfg.write_text('search_prefixes = [""]\n', encoding="utf-8")

    def tearDown(self):
        self.tmp.cleanup()

    def test_shadowing_order_skips_auto_but_allows_on(self):
        self.bundled_cfg.write_text('search_prefixes = ["images/", ""]\n', encoding="utf-8")
        files = [
            "game/main_menu.webm",
            "game/images/main_menu.webm",
            "game/images/only_images.webm",
        ]
        auto = evaluate_search_prefixes(self.bundled_cfg, self.host_cfg, mode="auto", game_files=files)
        self.assertFalse(auto["shouldApply"])
        self.assertEqual(auto["reason"], "collision-skipped")
        self.assertEqual(auto["collisionCount"], 1)
        self.assertEqual(auto["collisions"][0]["kind"], "shadowed")
        self.assertEqual(auto["effectivePrefixes"], [""])

        forced = evaluate_search_prefixes(self.bundled_cfg, self.host_cfg, mode="on", game_files=files)
        self.assertTrue(forced["shouldApply"])
        self.assertEqual(forced["reason"], "mode-on-applied")
        self.assertEqual(forced["valueToApply"], ["images/", ""])

        off = evaluate_search_prefixes(self.bundled_cfg, self.host_cfg, mode="off", game_files=files)
        self.assertFalse(off["shouldApply"])
        self.assertEqual(off["reason"], "disabled-by-mode")

    def test_root_first_order_is_not_shadowing_and_gains_resolution(self):
        self.bundled_cfg.write_text('search_prefixes = ["", "images/"]\n', encoding="utf-8")
        files = ["game/main_menu.webm", "game/images/main_menu.webm", "game/images/new_only.webm"]
        auto = evaluate_search_prefixes(self.bundled_cfg, self.host_cfg, mode="auto", game_files=files)
        self.assertTrue(auto["shouldApply"])
        self.assertEqual(auto["collisionCount"], 0)
        self.assertGreaterEqual(auto["newlyResolvedCount"], 1)
        self.assertGreaterEqual(auto["ambiguousCount"], 1)

    def test_unresolved_regression_counts_as_collision(self):
        self.host_cfg.write_text('search_prefixes = ["images/"]\n', encoding="utf-8")
        self.bundled_cfg.write_text('search_prefixes = [""]\n', encoding="utf-8")
        files = ["game/images/intro.webm"]
        auto = evaluate_search_prefixes(self.bundled_cfg, self.host_cfg, mode="auto", game_files=files)
        self.assertFalse(auto["shouldApply"])
        self.assertEqual(auto["reason"], "collision-skipped")
        self.assertEqual(auto["collisions"][0]["kind"], "unresolved")

    def test_build_shim_respects_mode_and_collision(self):
        self.bundled_cfg.write_text('search_prefixes = ["images/", ""]\n', encoding="utf-8")
        files = ["game/a.webm", "game/images/a.webm"]
        text, meta = build_config_profile_shim(
            self.bundled_cfg, self.host_cfg, legacy_image_lookup="auto", game_files=files,
        )
        self.assertEqual(text, "")
        self.assertEqual(meta["changes"], {})
        self.assertEqual(meta["searchPrefixes"]["reason"], "collision-skipped")

        text_on, meta_on = build_config_profile_shim(
            self.bundled_cfg, self.host_cfg, legacy_image_lookup="on", game_files=files,
        )
        self.assertIn("config.search_prefixes = ['images/', '']", text_on)
        self.assertIn("if config.search_prefixes == ['']:", text_on)
        self.assertEqual(meta_on["changes"]["search_prefixes"]["bundled"], ["images/", ""])


class MovieAndSymbolStaticTests(unittest.TestCase):
    def test_movie_literal_extraction_resolution_and_comment_filtering(self):
        scripts = {
            "game/script.rpy": (
                'label start:\n'
                '    $ Movie(\n        play="clips/intro.webm", loop=False\n    )\n'
                '    # Movie(play="commented_out_missing.webm")\n'
                '    $ renpy.movie_cutscene("cutscene.ogv")\n'
                '    $ Movie(play="https://example.invalid/remote.webm")\n'
                '    $ Movie(play="clips/[chapter].webm")\n'
                '    $ Movie(play=dynamic_path)\n'
                '    $ config.search_prefixes = ["", "assets/"]  # explicit game override\n'
            ),
        }
        lits = extract_movie_play_literals(scripts)
        values = sorted(item["value"] for item in lits)
        self.assertEqual(values, [
            "clips/[chapter].webm",
            "clips/intro.webm",
            "cutscene.ogv",
            "https://example.invalid/remote.webm",
        ])  # bare variable play=dynamic_path is not a string literal -> not extracted
        intro = next(x for x in lits if x["value"] == "clips/intro.webm")
        self.assertEqual(intro["line"], 2)

        # dynamic_path is a variable name (static-looking literal from Movie positional? here kw arg is bare name so excluded above)
        lits2 = list(lits)
        res = analyze_movie_literals(lits2, ["", "images/"], {"game/clips/intro.webm", "game/images/cutscene.ogv"})
        self.assertEqual(res["resolvedCount"], 2)
        self.assertEqual(res["dynamicSkippedCount"], 2)  # URL + [chapter] interpolation
        self.assertEqual(res["unresolvedCount"], 0)

        res_missing = analyze_movie_literals(lits2, [""], {"game/clips/intro.webm"})
        self.assertEqual(res_missing["resolvedCount"], 1)
        self.assertEqual(res_missing["unresolvedCount"], 1)  # clips/intro.webm resolves; cutscene.ogv in images/ misses under [""]

        sp = extract_script_search_prefixes(scripts)
        self.assertEqual(sp["prefixes"], ["", "assets/"])
        self.assertIn("game/script.rpy:", sp["origin"])

    def test_positional_movie_filename_argument(self):
        lits = extract_movie_play_literals({"game/a.rpy": 'Movie("videos/pos.mp4", loop=True)\n'})
        self.assertEqual(len(lits), 1)
        self.assertEqual(lits[0]["value"], "videos/pos.mp4")

    def test_host_symbol_cross_check_precision(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        renpy = Path(tmp.name) / "renpy"
        (renpy / "display").mkdir(parents=True)
        (renpy / "pygame").mkdir(parents=True)
        filler = "\n".join(f"v{i} = {i}" for i in range(20))
        (renpy / "__init__.py").write_text("version = '8.6.2.26112614'\nfrom renpy.exports import *\n", encoding="utf-8")
        (renpy / "exports.py").write_text("from renpy.display.behavior import dismiss\n" + filler, encoding="utf-8")
        (renpy / "display" / "__init__.py").write_text("", encoding="utf-8")
        (renpy / "display" / "behavior.py").write_text("def dismiss():\n    return True\n" + filler, encoding="utf-8")
        (renpy / "execution.py").write_text("class RestartContext(Exception):\n    pass\n" + filler, encoding="utf-8")
        (renpy / "game.py").write_text("import renpy.execution\n" + filler, encoding="utf-8")
        (renpy / "config.py").write_text('NAME = "Game"\n', encoding="utf-8")
        (renpy / "pygame" / "__init__.py").write_text("from pygame_sdl2 import *\n", encoding="utf-8")
        (renpy / "pygame_sdl2.so").write_bytes(b"\x7fELF-fake")
        (renpy / "py2only.py").write_text("print 'hello'\n", encoding="utf-8")

        idx = build_host_symbol_index(renpy)
        self.assertIn("renpy.pygame", idx["opaque"])
        self.assertIn("renpy.py2only", idx["unparsed"])

        scripts = {
            "game/script.rpy": (
                'init python:\n'
                '    x = renpy.display.behavior.dismiss()\n'
                '    y = renpy.game.RestartContext\n'  # moved module symbol -> flagged
                '    z = renpy.config.custom_game_flag\n'  # dynamic config bag -> skipped
                '    w = renpy.pygame.KEYDOWN\n'  # opaque C-ext wildcard module -> skipped
                '    u = renpy.py2only.legacy_fn\n'  # unparsed Py2 module -> skipped
                '    url = "https://www.renpy.org/doc"\n'  # URL host -> not a symbol ref
                '    # renpy.game.AnotherMissingInComment\n'  # comment -> stripped
            ),
        }
        res = cross_check_renpy_symbols(scripts, idx)
        self.assertEqual(res["status"], "checked")
        self.assertEqual(res["missingSymbolCount"], 1)
        self.assertEqual(res["examples"][0]["missingPrefix"], "renpy.game.RestartContext")
        self.assertEqual(res["examples"][0]["confidence"], "high")


class EndToEndPreflightModelTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.host_sdk = self.root / "sdk-host"
        (self.host_sdk / "renpy").mkdir(parents=True)
        (self.host_sdk / "renpy" / "__init__.py").write_text('version = "8.6.2.26112614"\n', encoding="utf-8")
        (self.host_sdk / "renpy" / "config.py").write_text('search_prefixes = [""]\n', encoding="utf-8")
        self.web_builds = self.root / "web-builds"
        self.web_builds.mkdir()

    def tearDown(self):
        self.tmp.cleanup()

    def make_game(self, name="GameX"):
        root = self.root / name
        (root / "game" / "images").mkdir(parents=True)
        (root / "renpy").mkdir()
        (root / "renpy" / "__init__.py").write_text('version = "8.6.2.26112614"\n', encoding="utf-8")
        (root / "renpy" / "config.py").write_text('search_prefixes = ["", "images/"]\n', encoding="utf-8")
        # Colliding shadow pair: game/intro.webm vs game/images/intro.webm under images-first order,
        # plus a clean bare literal resolved via images/.
        (root / "game" / "intro.webm").write_bytes(b"root-video")
        (root / "game" / "images" / "intro.webm").write_bytes(b"image-video")
        write_rpa3(root / "game" / "assets.rpa", {"images/menu_bg.webm": b"archive-video"})
        (root / "game" / "script.rpy").write_text(
            'label start:\n'
            '    $ m = Movie(play="menu_bg.webm")\n'
            '    $ m2 = Movie(play="images/missing_clip.webm")\n'
            '    $ r = renpy.game.RestartContext\n',
            encoding="utf-8",
        )
        return root

    def make_builder(self):
        manager = RenPySDKManager(self.host_sdk, "8.6.2.26112614")
        return SimpleNamespace(
            sdk_path=self.host_sdk,
            sdk_version="8.6.2.26112614",
            sdk_manager=manager,
            web_builds_path=self.web_builds,
            patch_storage_path=self.web_builds / ".vnm-patches",
            game_sdk_status=lambda _p, _o=None: {
                "gameVersion": "8.6.2.26112614",
                "targetRelease": "8.6.2",
                "release": "8.6.2",
                "policy": "game-override",
            },
        )

    def test_preflight_includes_modeled_static_checks_and_recipe_metadata(self):
        game_root = self.make_game("GameE2E")
        # Make native prefixes images-first so auto skips on shadowing of game/intro.webm.
        (game_root / "renpy" / "config.py").write_text('search_prefixes = ["images/", ""]\n', encoding="utf-8")
        builder = self.make_builder()
        recipe = {"version": 1, "legacyImageLookup": "auto"}
        with patch.dict(os.environ, {"WEB_PLUGIN_REGISTRY": "false", "WEB_TEMPLATE_SHELL_HOOKS": "false"}):
            report = scan_game_preflight(
                builder, str(game_root), target_override="8.6.2",
                legacy_image_lookup="auto", compress_assets=False,
                build_recipe=recipe, recipe_hash="b" * 64,
            )
        codes = {f["code"] for f in report["findings"]}
        self.assertIn("search-prefixes-collision-skip", codes)
        self.assertFalse(report["buildBlocked"])
        self.assertFalse(report["checks"]["searchPrefixes"]["shouldApply"])
        # Script assignment not present -> modeled host prefixes; archive video found by bare name? Without images/ prefix it misses, so verify collision model didn't apply shim.
        self.assertEqual(report["checks"]["searchPrefixes"]["modeledEffectivePrefixes"], [""])
        self.assertEqual(report["recipeHash"], "b" * 64)
        self.assertEqual(report["buildRecipe"], recipe)
        self.assertFalse(report["compressAssets"])
        self.assertEqual(report["checks"]["moviePaths"]["unresolvedCount"], 2)  # both literals miss under [""] without images/
        self.assertEqual(report["checks"]["renpySymbols"]["status"], "checked")
        self.assertFalse(report["checks"]["overlayParity"]["normalizerAppliedInBuild"])
        self.assertEqual(report["checks"]["overlayParity"]["mode"], "source-scripts-unpatched-normalizer")

        # With mode="off" -> no collision-skip finding (intentionally off), still non-blocking.
        with patch.dict(os.environ, {"WEB_PLUGIN_REGISTRY": "false", "WEB_TEMPLATE_SHELL_HOOKS": "false"}):
            off_report = scan_game_preflight(
                builder, str(game_root), target_override="8.6.2", legacy_image_lookup="off",
            )
        self.assertNotIn("search-prefixes-collision-skip", {f["code"] for f in off_report["findings"]})
        self.assertEqual(off_report["legacyImageLookup"], "off")

    def test_unresolved_movie_finding_lists_literal_paths(self):
        game_root = self.make_game("GameM")
        builder = self.make_builder()
        with patch.dict(os.environ, {"WEB_PLUGIN_REGISTRY": "false", "WEB_TEMPLATE_SHELL_HOOKS": "false"}):
            report = scan_game_preflight(
                builder, str(game_root), target_override="8.6.2", legacy_image_lookup="on",
            )
        # mode=on forces images-first prefixes: menu_bg resolves from .rpa under images/, intro collision forced, missing_clip still missing.
        mp = report["checks"]["moviePaths"]
        self.assertEqual(mp["effectivePrefixes"], ["", "images/"])
        unresolved_vals = [e["value"] for e in mp["unresolvedExamples"]]
        self.assertIn("images/missing_clip.webm", unresolved_vals)
        self.assertNotIn("menu_bg.webm", unresolved_vals)


class PreflightRouteTests(unittest.TestCase):
    def test_http_preflight_route_forwards_lookup_and_recipe_options(self):
        import main as builder_main
        from fastapi.testclient import TestClient

        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / "game").mkdir()
            prev_builder = builder_main.builder
            builder_main.builder = SimpleNamespace(validate_game_path=lambda p: None)
            captured = {}

            def fake_scan(*args, **kwargs):
                captured["args"] = args
                captured["kwargs"] = kwargs
                return {"ok": True}

            try:
                with patch.object(builder_main, "scan_game_preflight", fake_scan):
                    with TestClient(builder_main.app) as client:
                        res = client.post("/preflight", json={
                            "gamePath": tmp,
                            "legacyImageLookup": "off",
                            "compressAssets": False,
                            "recipeHash": "c" * 64,
                        })
                        self.assertEqual(res.status_code, 200, res.text)
                        self.assertEqual(res.json(), {"ok": True})
                        self.assertEqual(captured["kwargs"]["legacy_image_lookup"], "off")
                        self.assertIs(captured["kwargs"]["compress_assets"], False)
                        self.assertEqual(captured["kwargs"]["recipe_hash"], "c" * 64)

                        bad_lookup = client.post("/preflight", json={"gamePath": tmp, "legacyImageLookup": "bogus"})
                        self.assertEqual(bad_lookup.status_code, 400)
                        bad_hash = client.post("/preflight", json={"gamePath": tmp, "recipeHash": "nope"})
                        self.assertEqual(bad_hash.status_code, 400)
            finally:
                builder_main.builder = prev_builder


if __name__ == "__main__":
    unittest.main()
