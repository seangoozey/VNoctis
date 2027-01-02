from __future__ import annotations

import asyncio
import hashlib
import json
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from catalog_matrix import (  # noqa: E402
    analyze_sample, build_matrix_report, load_manifest, render_markdown, run_isolated_build,
)


def _hash_tree(root: Path) -> dict[str, str]:
    return {
        p.relative_to(root).as_posix(): hashlib.sha256(p.read_bytes()).hexdigest()
        for p in sorted(root.rglob("*")) if p.is_file()
    }


class _FakeSdkManager:
    def cached(self, _r):
        return None

    def live2d_support_status(self):
        return {"web": False}

    def acquire(self, _p):
        pass

    def release(self, _p):
        pass


class CatalogMatrixTests(unittest.TestCase):
    def test_static_matrix_is_read_only_and_codename_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            # Source folder name contains a title-like string that must NEVER leak into reports.
            game = tmp_path / "SecretTitleSourceFolder"
            (game / "game").mkdir(parents=True)
            (game / "game" / "script.rpy").write_text(
                'define e = Character("E")\nlabel start:\n    e"Hello world."\n    show bg\n    return\n',
                encoding="utf-8",
            )
            before = _hash_tree(game)
            work_root = tmp_path / "work"
            work_root.mkdir()

            builder = SimpleNamespace(
                sdk_path=str(tmp_path / "missing-sdk"),
                sdk_version="8.5.2.26010301",
                patch_storage_path=tmp_path / "patches",
                web_builds_path=tmp_path / "wb",
                game_sdk_status=lambda _p, _t=None: {"cached": False},
                sdk_manager=_FakeSdkManager(),
            )
            samples, _opts = load_manifest_from_dict({"samples": [{"path": str(game)}]})
            report = build_matrix_report(
                samples, builder=builder,
                options={"pluginRegistry": False, "laneRouting": False, "playwrightGate": False},
                do_build=False, keep_builds=False, work_root=work_root,
            )
            self.assertEqual(_hash_tree(game), before, "source folder must not be modified by static matrix")

            md = render_markdown(report)
            js = json.dumps(report)
            for blob in (md, js):
                self.assertNotIn("SecretTitleSourceFolder", blob)
                self.assertNotIn(str(game), blob)
                self.assertIn("sample-01", blob)

            static = report["samples"][0]["static"]
            self.assertEqual(static["label"], "sample-01")
            self.assertEqual(static["lane"], "py3-modern")
            self.assertEqual(static["monkeypatch"]["level"], "none")
            self.assertIn("normalizer", static)
            self.assertIn("plugins", static)

    def test_manifest_validation_and_labels(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "m.json"
            p.write_text(json.dumps({"samples": [{"path": tmp, "label": "Cult"}]}), encoding="utf-8")
            samples, opts = load_manifest(p)
            self.assertEqual(samples[0]["label"], "Cult")
            p.write_text(json.dumps({"samples": [{"path": tmp, "label": "Bad/Label"}]}), encoding="utf-8")
            with self.assertRaises(ValueError):
                load_manifest(p)
            p.write_text(json.dumps({"samples": []}), encoding="utf-8")
            with self.assertRaises(ValueError):
                load_manifest(p)

    def test_isolated_build_mode_stubs_api_and_sanitizes_errors(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            game = tmp_path / "PrivateGameFolderName"
            game.mkdir()
            fake_builder = SimpleNamespace(web_builds_path=tmp_path / "orig-wb", patch_storage_path=tmp_path / "orig-p")

            async def fake_build_game(**kwargs):
                # Simulate builder failure callback + raise containing private path.
                await fake_builder._notify_api_status(
                    kwargs["job_id"], "failed", error=f"web_build failed for {game}",
                    stage="web-build", extra={"exitCode": 1},
                )
                raise RuntimeError(f"web_build failed for {game}")

            fake_builder.build_game = fake_build_game
            sample = {"label": "Cult", "path": str(game)}
            analysis = {"lane": "py2-pyapp"}
            out = asyncio.run(run_isolated_build(
                fake_builder, sample, analysis, work_root=tmp_path / "work",
                compress_assets=False, keep_builds=False,
            ))
            self.assertEqual(out["status"], "failed-build")
            self.assertEqual(out["webBuildRc"], 1)
            self.assertEqual(out["failureStage"], "web-build")
            self.assertNotIn("PrivateGameFolderName", out["error"] or "")
            self.assertIn("<game-or-work-path>", out["error"] or "")
            self.assertEqual(fake_builder.web_builds_path, tmp_path / "orig-wb")


def load_manifest_from_dict(data):
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False, encoding="utf-8") as f:
        json.dump(data, f)
        name = f.name
    try:
        return load_manifest(name)
    finally:
        Path(name).unlink(missing_ok=True)


if __name__ == "__main__":
    unittest.main()
