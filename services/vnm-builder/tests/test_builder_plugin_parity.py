"""Phase 2 builder parity tests: flag-off legacy hooks vs flag-on plugin registry."""

from __future__ import annotations

import asyncio
import json
import os
import shutil
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
sys.path.insert(0, str(SRC))

# Managed Windows host Python lacks httpx; stub it so builder.py imports.
# _notify_api_status is monkeypatched on every builder instance below, so no HTTP occurs.
if "httpx" not in sys.modules:
    try:
        import httpx  # noqa: F401
    except ModuleNotFoundError:
        fake_httpx = types.ModuleType("httpx")
        class _DummyAsyncClient:
            def __init__(self, *args, **kwargs):
                pass
            async def __aenter__(self):
                return self
            async def __aexit__(self, *args):
                return False
            async def post(self, *args, **kwargs):
                raise RuntimeError("Unexpected HTTP in unit test")
        fake_httpx.AsyncClient = _DummyAsyncClient
        sys.modules["httpx"] = fake_httpx

LOCAL_SDK_852 = Path(os.environ.get("VNM_TEST_SDK_852") or (
    ROOT.parents[1] / ".web-compat-research" / "tmp" / "sdk852" / "renpy-8.5.2-sdk"
))
LOCAL_SDK_862 = Path(os.environ.get("VNM_TEST_SDK_862") or (
    ROOT.parents[1] / ".startup-profile" / "runtime" / "renpy-sdk" / ".vnm-sdk-versions" / "8.6.2"
))

SIM_WEB_BUILD_SCRIPT = r"""
import json
import os
import sys
import zipfile
from pathlib import Path

src = Path(sys.argv[1])
dest = Path(sys.argv[2])
fail = os.environ.get("SIM_FORCE_FAIL") == "1"
if fail:
    (src / "errors.txt").write_text(
        "I'm sorry, but an uncaught exception occurred.\n"
        "While running game code:\n"
        "  File \"game/script.rpy\", line 7: 'end' expected.\n"
        "SyntaxError: invalid syntax\n",
        encoding="utf-8",
    )
    sys.stdout.write("sim web_build failing as instructed\n")
    sys.exit(1)

snap = Path(os.environ["SIM_SNAPSHOT_DIR"])
snap.mkdir(parents=True, exist_ok=True)
game_src = src / "game"
for p in sorted(game_src.rglob("*")):
    if p.is_file():
        rel = p.relative_to(src)
        out = snap / "game-overlay" / rel
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_bytes(p.read_bytes())
pd = src / "progressive_download.txt"
if pd.is_file():
    (snap / "progressive_download.txt").write_bytes(pd.read_bytes())

if (game_src / "_vnm_save_directory_metadata.rpy").is_file():
    (src / "vnm-save-directory.json").write_text(
        json.dumps({"version": 1, "directory": "SimGameSaves"}), encoding="utf-8"
    )

dest.mkdir(parents=True, exist_ok=True)
(dest / "index.html").write_text(
    '<html><head><meta charset="utf-8"></head><body>'
    '<script src="renpy-pre.js"></script><script src="renpy.js"></script>'
    '</body></html>',
    encoding="utf-8",
)
web_src = Path(os.environ["SIM_SDK_WEB_DIR"])
for name in ("renpy.js", "renpy-pre.js"):
    (dest / name).write_bytes((web_src / name).read_bytes())
with zipfile.ZipFile(dest / "game.zip", "w") as z:
    for arcname, payload in (
        ("game/script.rpyc", b"compiled-script"),
        ("game/_vnm_lazy_saves.rpyc", b"compiled-lazy"),
        ("game/_vnm_startup.rpyc", b"compiled-startup"),
    ):
        info = zipfile.ZipInfo(arcname, date_time=(2020, 1, 1, 0, 0, 0))
        z.writestr(info, payload)
dest.with_suffix(".zip").write_bytes(b"redundant sibling zip")
sys.stdout.write("sim web_build complete\n")
"""


def copy_overlay_for_test(source, overlay):
    # Windows host Python lacks symlink privilege; real copies exercise the same
    # overlay logic without link privileges and never write back to source.
    shutil.copytree(str(source), str(overlay), dirs_exist_ok=True, copy_function=shutil.copy2)


@unittest.skipUnless(
    (LOCAL_SDK_852 / "renpy" / "loadsave.py").is_file()
    and (LOCAL_SDK_852 / "web" / "renpy.js").is_file(),
    "Local pinned SDK 8.5.2 research copy not available",
)
class BuilderPluginParityTests(unittest.TestCase):
    def setUp(self):
        self.tmp_ctx = tempfile.TemporaryDirectory()
        self.tmp = Path(self.tmp_ctx.name)
        self.sim_script = self.tmp / "sim_web_build.py"
        self.sim_script.write_text(SIM_WEB_BUILD_SCRIPT, encoding="utf-8")
        self.log_dir = self.tmp / "logs"
        self.log_dir.mkdir()

    def tearDown(self):
        self.tmp_ctx.cleanup()

    def _make_sdk(self, name="sdk", mutate_web=False, base_sdk=None) -> Path:
        base = Path(base_sdk) if base_sdk is not None else LOCAL_SDK_852
        sdk = self.tmp / name
        (sdk / "renpy" / "display").mkdir(parents=True)
        (sdk / "web").mkdir()
        (sdk / "launcher" / "game").mkdir(parents=True)
        for rel in ("renpy/loadsave.py", "renpy/savelocation.py", "renpy/display/screen.py",
                    "renpy/config.py", "renpy/__init__.py"):
            shutil.copy2(base / rel, sdk / rel)
        for rel in ("web/renpy.js", "web/renpy-pre.js", "web/index.html"):
            shutil.copy2(base / rel, sdk / rel)
        if mutate_web:
            (sdk / "web" / "renpy.js").write_bytes((sdk / "web" / "renpy.js").read_bytes() + b"\n// unverified build\n")
        (sdk / "renpy.sh").write_text("#!/bin/sh\n", encoding="utf-8")
        (sdk / "launcher" / "game" / "web.rpy").write_text('register_command("web_build")\n', encoding="utf-8")
        return sdk

    def _make_game(self, name="SynthGame", speaker_missing_space=False) -> Path:
        game_root = self.tmp / name
        (game_root / "game").mkdir(parents=True)
        (game_root / "renpy").mkdir()
        speaker_line = '    e"Hello without space"\n' if speaker_missing_space else '    e "Hello with space"\n'
        script = (
            'define e = Character("E")\n'
            'label start:\n'
            + speaker_line +
            '    return\n'
            '\n'
            'init python:\n'
            '    from urllib2 import urlopen\n'
        )
        (game_root / "game" / "script.rpy").write_text(script, encoding="utf-8")
        (game_root / "renpy" / "config.py").write_text('search_prefixes = ["", "images/"]\n', encoding="utf-8")
        return game_root

    def _run_build(self, sdk: Path, game: Path, *, plugin_mode: bool, job_id: str,
                   force_fail: bool = False, sdk_version: str = "8.5.2.26010301") -> tuple[dict, dict, Path]:
        import builder as builder_mod

        games_dir = self.tmp / f"games-{job_id}"
        builds_dir = self.tmp / f"builds-{job_id}"
        games_dir.mkdir()
        builds_dir.mkdir()
        snapshot_dir = self.tmp / f"snap-{job_id}"

        instance = builder_mod.RenPyBuilder(str(sdk), str(games_dir), str(builds_dir), "http://api.invalid")
        callbacks = []

        async def fake_notify(job_id_arg, status, **kwargs):
            callbacks.append({"status": status, **kwargs, **(kwargs.get("extra") or {})})

        async def fake_select(game_path, log_fn, target_release=None):
            return sdk, sdk_version

        instance._notify_api_status = fake_notify
        instance._select_sdk = fake_select

        orig_exec = asyncio.create_subprocess_exec

        async def fake_exec(*cmd, **kwargs):
            # cmd = [launcher, launcher_basedir, 'web_build', build_source, '--destination', dest]
            dest = cmd[-1]
            build_source = cmd[3]
            env = dict(kwargs.get("env") or os.environ)
            env["SIM_SNAPSHOT_DIR"] = str(snapshot_dir)
            env["SIM_SDK_WEB_DIR"] = str(sdk / "web")
            if force_fail:
                env["SIM_FORCE_FAIL"] = "1"
            else:
                env.pop("SIM_FORCE_FAIL", None)
            return await orig_exec(sys.executable, str(self.sim_script), build_source, str(dest), env=env,
                                   stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT)

        env_flag = "true" if plugin_mode else "false"
        with mock.patch.dict(os.environ, {"WEB_PLUGIN_REGISTRY": env_flag, "WEB_TEMPLATE_SHELL_HOOKS": env_flag}):
            with mock.patch("asyncio.create_subprocess_exec", side_effect=fake_exec), \
                    mock.patch("builder.create_source_overlay", side_effect=copy_overlay_for_test):
                result = asyncio.run(instance.build_game(
                    job_id=job_id, game_id="c" * 32, game_path=str(game),
                    log_callback=lambda line: asyncio.sleep(0),
                    compress_assets=False, sdk_target=None,
                ))
        done_cb = next(c for c in callbacks if c["status"] == "done") if not force_fail else next(c for c in callbacks if c["status"] == "failed")
        return result, {"done_or_failed": done_cb, "callbacks": callbacks}, snapshot_dir / "game-overlay"

    @staticmethod
    def _read_tree(root: Path) -> dict[str, bytes]:
        out = {}
        for p in sorted(root.rglob("*")):
            if p.is_file():
                out[p.relative_to(root).as_posix()] = p.read_bytes()
        return out

    def test_flag_off_and_flag_on_parity_on_pinned_8_5_2_host(self):
        sdk = self._make_sdk()
        game = self._make_game()

        legacy_res, legacy_cb, legacy_overlay = self._run_build(sdk, game, plugin_mode=False, job_id="leg")
        plugin_res, plugin_cb, plugin_overlay = self._run_build(sdk, game, plugin_mode=True, job_id="plg")

        self.assertEqual(legacy_res["saveDirectory"], "SimGameSaves")
        self.assertEqual(plugin_res["saveDirectory"], "SimGameSaves")
        self.assertEqual(legacy_cb["done_or_failed"]["status"], "done")
        self.assertEqual(plugin_cb["done_or_failed"]["status"], "done")

        # 1. Overlay comparison: identical except documented config and stdlib shims.
        legacy_tree = self._read_tree(legacy_overlay)
        plugin_tree = self._read_tree(plugin_overlay)
        self.assertEqual(legacy_tree.keys() - plugin_tree.keys(), {"game/_vnm_legacy_search_prefixes.rpy"})
        self.assertEqual(plugin_tree.keys() - legacy_tree.keys(), {"game/_vnm_config_profile.rpy", "game/_vnm_stdlib_compat.rpy"})
        for rel in legacy_tree.keys() & plugin_tree.keys():
            self.assertEqual(legacy_tree[rel], plugin_tree[rel], f"Overlay mismatch on {rel}")
        self.assertIn(b"config.search_prefixes = ['', 'images/']", plugin_tree["game/_vnm_config_profile.rpy"])
        self.assertIn(b"if config.search_prefixes == ['']:", plugin_tree["game/_vnm_config_profile.rpy"])

        # Imported source game must be untouched by both paths (no shim, no urllib rewrite).
        source_script = (game / "game" / "script.rpy").read_text(encoding="utf-8")
        self.assertIn("from urllib2 import urlopen", source_script)
        self.assertFalse((game / "game" / "_vnm_lazy_saves.rpy").exists())
        self.assertFalse((game / "game" / "_vnm_config_profile.rpy").exists())

        # 2. Published shell output: engine runtime JS and game.zip byte-identical.
        # index.html and .vnm-offline-manifest.json differ intentionally by design
        # (staged branded template vs upstream SDK-copied index); verify index.html
        # has the expected shell config and lazy marker, and offline manifest matches it.
        leg_pub = self._read_tree(self.tmp / "builds-leg" / game.name)
        plg_pub = self._read_tree(self.tmp / "builds-plg" / game.name)
        self.assertEqual(set(leg_pub), set(plg_pub) - {"web-presplash.webp"},
                         "modern_shell adds owned web-presplash.webp; all legacy files present")
        self.assertTrue(len(plg_pub["web-presplash.webp"]) > 0)
        for rel in set(leg_pub) - {".vnm-build.json", "index.html", ".vnm-offline-manifest.json"}:
            self.assertEqual(leg_pub[rel], plg_pub[rel], f"Published output mismatch on {rel}")
        plg_index = plg_pub["index.html"].decode("utf-8")
        self.assertIn("__VNM_SAVE_ADAPTER__", plg_index)
        self.assertIn('id="vnm-shell-config"', plg_index)
        self.assertIn("<!-- VNM_SHELL_HEAD_HOOKS -->", plg_index)
        self.assertIn("vnmStartupLoading", plg_pub["renpy-pre.js"].decode("utf-8"))
        self.assertFalse((self.tmp / "builds-plg" / f"{game.name}.zip").exists(), "sibling zip cleaned up")

        leg_manifest = json.loads(leg_pub[".vnm-offline-manifest.json"].decode("utf-8"))
        plg_manifest = json.loads(plg_pub[".vnm-offline-manifest.json"].decode("utf-8"))
        leg_non_index = [f for f in leg_manifest["files"] if f["path"] not in ("index.html", "web-presplash.webp")]
        plg_non_index = [f for f in plg_manifest["files"] if f["path"] not in ("index.html", "web-presplash.webp")]
        self.assertEqual(leg_non_index, plg_non_index, "offline inventory hashes of runtime files match")
        import hashlib
        plg_index_entry = next(f for f in plg_manifest["files"] if f["path"] == "index.html")
        self.assertEqual(plg_index_entry["hash"], hashlib.sha256(plg_pub["index.html"]).hexdigest())

        # 3. Plugin summary reports expected modern plugins applied and py2-only plugins skipped.
        summary = {item["id"]: item["status"] for item in plugin_cb["done_or_failed"]["pluginSummary"]}
        self.assertEqual(summary, {
            "config_profile": "applied",
            "lazy_saves": "applied",
            "legacy_urlopen": "applied",
            "modern_offline_manifest": "applied",
            "modern_shell": "applied",
            "modern_startup_scheduler": "applied",
            "progressive_policy": "applied",
            "save_metadata": "applied",
            "py2_httplib_compat": "skipped",
            "py2_gl2_video": "skipped",
            "pyapp_shell": "skipped",
            "py3_stdlib_compat": "applied",
        })
        self.assertEqual(plugin_cb["done_or_failed"]["lane"], "py3-modern")
        self.assertEqual(plugin_cb["done_or_failed"]["hostSdkVersion"], "8.5.2.26010301")
        self.assertTrue(plugin_cb["done_or_failed"]["offlineSupported"])
        marker = json.loads(plg_pub[".vnm-build.json"].decode("utf-8"))
        self.assertEqual(marker["lane"], "py3-modern")

    def test_8_6_2_host_applies_ported_fingerprint_plugins(self):
        if not ((LOCAL_SDK_862 / "renpy" / "loadsave.py").is_file()
                and (LOCAL_SDK_862 / "web" / "renpy.js").is_file()):
            self.skipTest("Local SDK 8.6.2 research copy not available")
        sdk = self._make_sdk("sdk-862", base_sdk=LOCAL_SDK_862)
        game = self._make_game("Modern862Game")
        # Build host pin is PY3_MODERN_HOST_SDK default 8.6.2; keep it explicit for the parity run.
        with mock.patch.dict(os.environ, {"PY3_MODERN_HOST_SDK": "8.6.2"}):
            result, cb, overlay = self._run_build(sdk, game, plugin_mode=True, job_id="h862", sdk_version="8.6.2.26112614")
        self.assertEqual(cb["done_or_failed"]["status"], "done")
        summary = {item["id"]: item["status"] for item in cb["done_or_failed"]["pluginSummary"]}
        self.assertEqual(summary["lazy_saves"], "applied")
        self.assertEqual(summary["modern_startup_scheduler"], "applied")
        self.assertTrue((overlay / "game" / "_vnm_lazy_saves.rpy").exists())
        self.assertTrue((overlay / "game" / "_vnm_startup.rpy").exists())
        pub = self._read_tree(self.tmp / "builds-h862" / game.name)
        plg_index = pub["index.html"].decode("utf-8")
        self.assertIn('engine:"8.6.2.26112614"', plg_index)
        self.assertIn("vnmStartupYield(resolve)", pub["renpy.js"].decode("utf-8"))
        self.assertIn("vnmStartupLoading = false", pub["renpy-pre.js"].decode("utf-8"))

    def test_non_8_5_2_host_skips_fingerprint_plugins_before_web_build(self):
        sdk = self._make_sdk("sdk-unverified", mutate_web=True)
        game = self._make_game("UnverifiedHostGame")
        result, cb, overlay = self._run_build(sdk, game, plugin_mode=True, job_id="unv")
        done = cb["done_or_failed"]
        self.assertEqual(done["status"], "done")
        summary = {item["id"]: item for item in done["pluginSummary"]}
        self.assertEqual(summary["modern_startup_scheduler"]["status"], "skipped")
        self.assertEqual(summary["modern_startup_scheduler"]["reason"], "host-fingerprint-mismatch")
        self.assertEqual(summary["lazy_saves"]["status"], "applied")  # loadsave hashes still match
        self.assertFalse((overlay / "game/_vnm_startup.rpy").exists())
        pub = self._read_tree(self.tmp / "builds-unv" / game.name)
        self.assertNotIn("vnmStartupLoading", pub["renpy-pre.js"].decode("utf-8"))

    def test_normalizer_runs_on_plugin_lane_without_touching_source(self):
        sdk = self._make_sdk("sdk-norm")
        game = self._make_game("NormGame", speaker_missing_space=True)
        source_before = (game / "game" / "script.rpy").read_bytes()
        result, cb, overlay = self._run_build(sdk, game, plugin_mode=True, job_id="norm")
        self.assertEqual(cb["done_or_failed"]["status"], "done")
        normalized = (overlay / "game" / "script.rpy").read_text(encoding="utf-8")
        self.assertIn('e "Hello without space"', normalized)
        self.assertEqual((game / "game" / "script.rpy").read_bytes(), source_before)
        self.assertEqual(result["normalizerSummary"]["totalRewrites"], 1)

    def test_web_build_failure_reports_errors_txt_and_exit_code(self):
        sdk = self._make_sdk("sdk-fail")
        game = self._make_game("FailGame")
        import builder as builder_mod

        games_dir = self.tmp / "fgames"; builds_dir = self.tmp / "fbuilds"
        games_dir.mkdir(); builds_dir.mkdir()
        instance = builder_mod.RenPyBuilder(str(sdk), str(games_dir), str(builds_dir), "http://api.invalid")
        callbacks = []

        async def fake_notify(job_id_arg, status, **kwargs):
            callbacks.append({"status": status, **kwargs, **(kwargs.get("extra") or {})})

        async def fake_select(game_path, log_fn, target_release=None):
            return sdk, "8.5.2.26010301"

        instance._notify_api_status = fake_notify
        instance._select_sdk = fake_select
        orig_exec = asyncio.create_subprocess_exec

        async def fake_exec(*cmd, **kwargs):
            dest = cmd[-1]
            build_source = cmd[3]
            env = dict(kwargs.get("env") or os.environ)
            env["SIM_SNAPSHOT_DIR"] = str(self.tmp / "fail-snap")
            env["SIM_SDK_WEB_DIR"] = str(sdk / "web")
            env["SIM_FORCE_FAIL"] = "1"
            return await orig_exec(sys.executable, str(self.sim_script), build_source, str(dest), env=env,
                                   stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT)

        with mock.patch.dict(os.environ, {"WEB_PLUGIN_REGISTRY": "true", "WEB_TEMPLATE_SHELL_HOOKS": "true"}):
            with mock.patch("asyncio.create_subprocess_exec", side_effect=fake_exec), \
                    mock.patch("builder.create_source_overlay", side_effect=copy_overlay_for_test):
                with self.assertRaises(RuntimeError) as ctx:
                    asyncio.run(instance.build_game(
                        job_id="failjob", game_id="c" * 32, game_path=str(game),
                        log_callback=lambda line: asyncio.sleep(0), compress_assets=False,
                    ))
        self.assertIn("exit code 1", str(ctx.exception))
        self.assertIn("script.rpy", str(ctx.exception))
        failed_cb = next(c for c in callbacks if c["status"] == "failed")
        self.assertEqual(failed_cb["exitCode"], 1)
        self.assertIn("script.rpy", failed_cb["error"])


if __name__ == "__main__":
    unittest.main()
