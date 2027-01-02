"""Differential pre-parse normalizer tests against real Ren'Py SDK `compile`.

Opt-in: set VNM_TEST_SDK_PATHS to os.pathsep-separated SDK directories, e.g.
  Windows: set VNM_TEST_SDK_PATHS=C:\\sdk763;C:\\sdk852
  Linux:   VNM_TEST_SDK_PATHS=/sdk763:/sdk852 python -m unittest tests.test_sdk_differential_normalizer

Skips cleanly when env var is not set (normal unit runs do not require SDKs).
All projects are synthetic temporary fixtures; imported fixture sources are
hash-verified unchanged after builds.
"""

import hashlib
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from script_normalizer import normalize_game_overlay

SDK_PATHS = [
    Path(p) for p in os.environ.get("VNM_TEST_SDK_PATHS", "").split(os.pathsep) if p.strip()
]


def _sha256(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()


@unittest.skipUnless(SDK_PATHS, "VNM_TEST_SDK_PATHS not set (opt-in SDK differential tests)")
class SdkDifferentialTests(unittest.TestCase):
    def _compile(self, sdk: Path, project: Path) -> tuple[int, str, Path]:
        launcher = sdk / ("renpy.exe" if os.name == "nt" else "renpy.sh")
        self.assertTrue(launcher.is_file(), f"launcher missing: {launcher}")
        env = dict(os.environ)
        env.update({
            "SDL_VIDEODRIVER": "dummy",
            "SDL_AUDIODRIVER": "dummy",
            "RENPY_RENDERER": "sw",
        })
        proc = subprocess.run(
            [str(launcher), str(project), "compile"],
            cwd=str(sdk),
            env=env,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=180,
        )
        out = (proc.stdout or "") + "\n" + (proc.stderr or "")
        err_file = project / "errors.txt"
        return proc.returncode, out, err_file

    def _write_project(self, root: Path, script_text: str, config_search=None) -> Path:
        (root / "game").mkdir(parents=True, exist_ok=True)
        (root / "game" / "script.rpy").write_text(script_text, encoding="utf-8")
        if config_search is not None:
            (root / "renpy").mkdir(parents=True, exist_ok=True)
            (root / "renpy" / "config.py").write_text(
                f"search_prefixes = {config_search!r}\n", encoding="utf-8"
            )
        return root

    def test_speaker_and_colon_fault_lines_fixed_by_normalizer(self):
        script = """define ru = Character("Ru")
define fr = Character("Fr")
define f = Character("F")

label start:
    ru"First"
    fr'Second'
    f"Third"
    show placeholder_img:
    scene placeholder_bg:
        # comment only block
    "Speakerless line stays untouched."
    return
"""
        for sdk in SDK_PATHS:
            with self.subTest(sdk=sdk):
                with tempfile.TemporaryDirectory() as d:
                    base = Path(d)
                    raw_proj = self._write_project(base / "raw", script)
                    raw_before = _sha256(raw_proj / "game/script.rpy")

                    # Overlay copy (simulating disposable overlay, never editing source dir).
                    overlay = base / "overlay"
                    overlay.mkdir()
                    (overlay / "game").mkdir()
                    (overlay / "game/script.rpy").write_text(script, encoding="utf-8")

                    rc_raw, out_raw, err_raw = self._compile(sdk, raw_proj)
                    has_error_file = err_raw.is_file() and err_raw.read_text(errors="replace").strip()
                    raw_failed = (rc_raw != 0) or bool(has_error_file) or ("expected statement" in out_raw)
                    self.assertTrue(raw_failed, f"expected raw collisions to fail on {sdk}, rc={rc_raw}\n{out_raw[-1500:]}")
                    self.assertEqual(_sha256(raw_proj / "game/script.rpy"), raw_before)

                    manifest = normalize_game_overlay(overlay / "game")
                    self.assertGreaterEqual(manifest["byRule"].get("N1-SPEAKER-SEPARATION", 0), 3)

                    rc_norm, out_norm, err_norm = self._compile(sdk, overlay)
                    err_text = err_norm.read_text(errors="replace") if err_norm.exists() else ""
                    self.assertEqual(rc_norm, 0, f"normalized compile rc!=0 on {sdk}:\n{out_norm[-2000:]}\n{err_text[:2000]}")
                    self.assertEqual(err_text.strip(), "", f"normalized errors.txt non-empty: {err_text[:2000]}")

    def test_already_valid_script_semantics_preserved_and_idempotent(self):
        script = """define eileen = Character("Eileen")
label start:
    eileen "Normal line with space."
    show eileen happy
    "Plain dialogue line."
    return
"""
        for sdk in SDK_PATHS:
            with self.subTest(sdk=sdk):
                with tempfile.TemporaryDirectory() as d:
                    proj = self._write_project(Path(d), script)
                    rc1, out1, err1 = self._compile(sdk, proj)
                    self.assertEqual(rc1, 0)
                    self.assertEqual(err1.read_text(errors="replace").strip() if err1.exists() else "", "")

                    before = (proj / "game/script.rpy").read_text(encoding="utf-8")
                    m1 = normalize_game_overlay(proj / "game")
                    after = (proj / "game/script.rpy").read_text(encoding="utf-8")
                    self.assertEqual(before, after, "already-valid clean script should not be altered")

                    rc2, out2, err2 = self._compile(sdk, proj)
                    self.assertEqual(rc2, 0)
                    self.assertEqual(err2.read_text(errors="replace").strip() if err2.exists() else "", "")

    def test_emitted_config_profile_shim_compiles_on_all_lane_sdks(self):
        from config_profile import build_config_profile_shim

        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            b = root / "bundled_config.py"
            h = root / "host_config.py"
            b.write_text('search_prefixes = ["", "images/"]\n', encoding="utf-8")
            h.write_text('search_prefixes = [""]\n', encoding="utf-8")
            shim_text, meta = build_config_profile_shim(b, h)
            self.assertTrue(shim_text)
            self.assertIn("search_prefixes", meta["changes"])

            for sdk in SDK_PATHS:
                with self.subTest(sdk=sdk):
                    with tempfile.TemporaryDirectory() as td:
                        proj = self._write_project(Path(td), 'label start:\n    return\n')
                        (proj / "game/_vnm_plugin_config_profile.rpy").write_text(shim_text, encoding="utf-8")
                        rc, out, err = self._compile(sdk, proj)
                        err_txt = err.read_text(errors="replace") if err.exists() else ""
                        self.assertEqual(rc, 0, f"config shim failed compile on {sdk}:\n{out[-1500:]}\n{err_txt[:1500]}")
                        self.assertEqual(err_txt.strip(), "")


if __name__ == "__main__":
    unittest.main()
