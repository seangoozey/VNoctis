import hashlib
import json
import os
from pathlib import Path
import stat
import tempfile
import unittest

from overlay import build_overlay_game_root, clean_target_rel


def sha256_bytes(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


class OverlayTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.base = root / "game-base"
        self.bundle = root / "patches"
        (self.base / "game" / "images").mkdir(parents=True)
        (self.base / "lib" / "linux-x86_64").mkdir(parents=True)
        (self.bundle / "game" / "images").mkdir(parents=True)

        # Base files
        (self.base / "Game.sh").write_text("#!/bin/sh\ncd \"$(dirname \"$0\")\"\nexec lib/linux-x86_64/Game \"$@\"\n")
        os.chmod(self.base / "Game.sh", 0o755)
        (self.base / "game" / "script.rpy").write_text("# base script\nlabel start:\n")
        (self.base / "game" / "old.rpyc").write_bytes(b"COMPILED_OLD")
        (self.base / "game" / "images" / "bg.png").write_bytes(b"BASE_PNG_BYTES" * 100)
        (self.base / "game" / "extra.rpyc").write_bytes(b"COMPILED_BASE")

        # Patch bundle: replace script.rpy (same path), replace old.rpyc via old.rpy source, override extra.rpyc
        files_spec = {
            "game/script.rpy": b"# PATCHED script\nlabel start:\n    pass\n",
            "game/old.rpy": b"# source replacement for old.rpyc\n",
            "game/extra.rpyc": b"PATCHED_RPYC",
            "game/brand_new.rpy": b"label bonus:\n",
        }
        manifest_files = []
        for rel, data in files_spec.items():
            dst = self.bundle / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            dst.write_bytes(data)
            manifest_files.append({"path": rel, "size": len(data), "sha256": sha256_bytes(data)})
        (self.bundle / ".manifest.json").write_text(json.dumps({"files": manifest_files}))
        self.overlay = root / "overlay"

        # Snapshot base file hashes before
        self.before = {
            str(p.relative_to(self.base)): sha256_bytes(p.read_bytes())
            for p in self.base.rglob("*") if p.is_file() and not p.is_symlink()
        }

    def tearDown(self):
        self.tmp.cleanup()

    def test_overlay_applies_patches_without_touching_base(self):
        game_dir, info = build_overlay_game_root(str(self.base), str(self.bundle), str(self.overlay))
        self.assertEqual(Path(game_dir), self.overlay)
        self.assertEqual(info["count"], 4)

        # Patched contents present in overlay
        self.assertEqual((self.overlay / "game/script.rpy").read_bytes(), b"# PATCHED script\nlabel start:\n    pass\n")
        self.assertEqual((self.overlay / "game/old.rpy").read_bytes(), b"# source replacement for old.rpyc\n")
        # Stale .rpyc removed for patched .rpy; .rpy removed for patched .rpyc
        self.assertFalse((self.overlay / "game/old.rpyc").exists())
        self.assertFalse(os.path.lexists(str(self.overlay / "game/old.rpyc")))
        self.assertFalse(os.path.lexists(str(self.overlay / "game/extra.rpy")))
        self.assertEqual((self.overlay / "game/extra.rpyc").read_bytes(), b"PATCHED_RPYC")
        self.assertTrue((self.overlay / "game/brand_new.rpy").is_file())

        # Launch script is a real file (not symlink) and executable
        self.assertFalse(os.path.islink(str(self.overlay / "Game.sh")))
        self.assertTrue(os.access(str(self.overlay / "Game.sh"), os.X_OK))

        # Untouched entries symlinked to base (large images not copied)
        self.assertTrue(os.path.islink(str(self.overlay / "game/images")))
        self.assertEqual((self.overlay / "game/images" / "bg.png").read_bytes(), b"BASE_PNG_BYTES" * 100)
        self.assertTrue(os.path.islink(str(self.overlay / "lib")))

        # Base directory untouched byte-for-byte (including removed counterpart .rpyc files)
        after = {
            str(p.relative_to(self.base)): sha256_bytes(p.read_bytes())
            for p in self.base.rglob("*") if p.is_file() and not p.is_symlink()
        }
        self.assertEqual(after, self.before)

    def test_corrupt_hash_or_bad_path_refused(self):
        manifest_path = self.bundle / ".manifest.json"
        original = manifest_path.read_text()
        # Tamper patch content after manifest written
        (self.bundle / "game/script.rpy").write_text("tampered")
        with self.assertRaises(ValueError):
            build_overlay_game_root(str(self.base), str(self.bundle), str(self.overlay))
        self.assertFalse(self.overlay.exists())

        manifest_path.write_text(original)
        # Path traversal target in manifest rejected by clean_target_rel
        for bad in ("../escape.rpy", "game/../../x", "/game/x.rpy", "game/saves/x.rpy", "game/_vnm_x.rpy", "renpy/evil.py"):
            with self.assertRaises(ValueError):
                clean_target_rel(bad)

    def test_missing_manifest_refused(self):
        (self.bundle / ".manifest.json").unlink()
        with self.assertRaises(RuntimeError):
            build_overlay_game_root(str(self.base), str(self.bundle), str(self.overlay))


if __name__ == "__main__":
    unittest.main()
