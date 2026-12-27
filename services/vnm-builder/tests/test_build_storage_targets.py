import json
import os
import tempfile
import unittest
from pathlib import Path

import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from build_storage import (
    resolve_target_dir,
    write_build_marker,
    publish_build,
    recover_publication,
)


class BuildStorageTargetTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.web_builds = self.root / "web-builds"
        self.web_builds.mkdir()
        self.game_path = self.root / "games" / "SampleGame"
        self.game_id = "a" * 32
        self.cand_id = "123e4567-e89b-12d3-a456-426614174000"

    def tearDown(self):
        self._tmp.cleanup()

    def test_default_and_active_dir_names(self):
        target, rel = resolve_target_dir(self.web_builds, self.game_path)
        self.assertEqual(target, (self.web_builds / "SampleGame").resolve())
        self.assertEqual(rel, "SampleGame")

        target2, rel2 = resolve_target_dir(self.web_builds, self.game_path, "CustomDir_1")
        self.assertEqual(rel2, "CustomDir_1")
        self.assertEqual(target2, (self.web_builds / "CustomDir_1").resolve())

    def test_candidate_target_path_accepted_and_rejects_traversal(self):
        good = f".vnm-candidates/{self.game_id}/{self.cand_id}"
        target, rel = resolve_target_dir(self.web_builds, self.game_path, good)
        self.assertEqual(rel, good)
        self.assertEqual(target, (self.web_builds / good).resolve())

        for bad in [
            "..", "../outside", "logs", ".hidden", ".vnm-staging/x",
            ".vnm-candidates/bad/id", f".vnm-candidates/{self.game_id}/not-uuid",
            f".vnm-candidates/{self.game_id}/{self.cand_id}/../..",
            "/abs/path", "dir\\with\\backslash", "", "dir/sub",
        ]:
            # Empty string means default -> skip "" here and assert default separately.
            if bad == "":
                continue
            with self.assertRaises(ValueError, msg=f"expected reject for {bad!r}"):
                resolve_target_dir(self.web_builds, self.game_path, bad)

    def test_publish_nested_candidate_and_marker(self):
        rel = f".vnm-candidates/{self.game_id}/{self.cand_id}"
        target, rel_norm = resolve_target_dir(self.web_builds, self.game_path, rel)
        out = self.root / "staging" / "out"
        out.mkdir(parents=True)
        (out / "index.html").write_text("<html><head></head><body>v1</body></html>", encoding="utf-8")
        previous = self.root / "staging" / "previous"

        publish_build(out, target, previous, web_builds_root=self.web_builds)
        self.assertTrue((target / "index.html").is_file())
        self.assertEqual(rel_norm, rel)

        if os.name == "posix":
            import stat as stat_mod
            for d in [
                target,
                self.web_builds / ".vnm-candidates",
                self.web_builds / ".vnm-candidates" / self.game_id,
            ]:
                mode = stat_mod.S_IMODE(d.stat().st_mode)
                self.assertTrue(mode & stat_mod.S_IWOTH, f"{d} writable by non-owner API (mode {oct(mode)})")

        write_build_marker(target, self.game_id, "job-1", sdk_target="7.4.11")
        marker = json.loads((target / ".vnm-build.json").read_text(encoding="utf-8"))
        self.assertEqual(marker["version"], 1)
        self.assertEqual(marker["gameId"], self.game_id)
        self.assertEqual(marker["jobId"], "job-1")
        self.assertEqual(marker["sdkTarget"], "7.4.11")
        self.assertEqual(marker["source"], "builder")

        # Rebuild same slot swaps previous aside atomically.
        out2 = self.root / "staging" / "out2"
        out2.mkdir(parents=True)
        (out2 / "index.html").write_text("<html><head></head><body>v2</body></html>", encoding="utf-8")
        publish_build(out2, target, previous)
        self.assertIn("v2", (target / "index.html").read_text(encoding="utf-8"))
        self.assertIn("v1", (previous / "index.html").read_text(encoding="utf-8"))

    def test_recover_publication_restores_previous_for_candidate_target(self):
        rel = f".vnm-candidates/{self.game_id}/{self.cand_id}"
        job_id = "job-recover"
        staging = self.web_builds / ".vnm-staging" / job_id
        prev = staging / "previous"
        prev.mkdir(parents=True)
        (prev / "index.html").write_text("old candidate", encoding="utf-8")

        recover_publication(self.web_builds, job_id, self.game_path, target_subdir=rel)
        target = self.web_builds / rel
        self.assertEqual((target / "index.html").read_text(encoding="utf-8"), "old candidate")
        self.assertFalse(staging.exists())


if __name__ == "__main__":
    unittest.main()
