"""Per-session read-only patch overlay via symlink forest.

Builds a writable overlay directory inside the game container from:
  - base_dir: read-only base game mount (/game) — NEVER modified (also kernel ro mount).
  - patch_dir: read-only per-session merged patch bundle (/patches) containing
    .manifest.json and game/... files written by vnm-api from verified GamePatch rows.

Design notes:
- Non-touched files/directories are symlinked into the overlay in O(1) (no multi-GB copy).
- Root-level *.sh and *.py launchers are copied as REAL files so `readlink` in .sh wrappers
  resolves basedir to the overlay root instead of base_dir.
- Any directory containing patch paths is materialized as a REAL directory; patches are
  real copied files, and stale .rpy/.rpyc counterparts are unlinked in the overlay only.
- Verifies sha256 + size of every patch file against .manifest.json before applying.
"""
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import shutil

_RESERVED_PARTS = {"saves", "cache", "tokens", "renpy", "lib", "__pycache__"}


def clean_target_rel(value: str) -> str:
    if (
        not isinstance(value, str)
        or not value
        or "\\" in value
        or ":" in value
        or value.startswith("/")
        or any(ord(c) < 32 for c in value)
        or any(p in ("", ".", "..") for p in value.split("/"))
    ):
        raise ValueError(f"Invalid overlay target path: {value!r}")
    if not value.startswith("game/"):
        raise ValueError(f"Overlay target outside game/: {value!r}")
    parts = PurePosixPath(value).parts
    if any(p.startswith(".") or p.lower().startswith("_vnm") or p.lower() in _RESERVED_PARTS for p in parts):
        raise ValueError(f"Reserved overlay path: {value!r}")
    return value


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def build_overlay_game_root(
    base_dir: str,
    patch_dir: str = "/patches",
    overlay_dir: str = "/tmp/vnm-game-overlay",
    manifest_name: str = ".manifest.json",
) -> tuple[str, dict]:
    """Return (game_root_dir, info_dict). Raises ValueError/RuntimeError on bad bundle."""
    base_abs = Path(os.path.abspath(base_dir))
    patch_abs = Path(os.path.abspath(patch_dir))
    overlay_abs = Path(os.path.abspath(overlay_dir))
    if not base_abs.is_dir():
        raise ValueError(f"Base game directory missing: {base_abs}")
    manifest_path = patch_abs / manifest_name
    if not manifest_path.is_file():
        raise RuntimeError(f"Patch bundle manifest missing at {manifest_path}; refusing to launch.")

    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    raw_files = manifest.get("files") if isinstance(manifest, dict) else None
    if not isinstance(raw_files, list):
        raise ValueError("Invalid patch bundle manifest files list.")

    # Validate & hash-check all patch files BEFORE touching overlay.
    patch_sources: dict[str, Path] = {}
    patch_real_root = os.path.realpath(str(patch_abs))
    for item in raw_files:
        if not isinstance(item, dict):
            raise ValueError("Invalid entry in patch manifest.")
        rel = clean_target_rel(item.get("path"))
        size = item.get("size")
        digest = item.get("sha256")
        if not isinstance(size, int) or size < 0 or not isinstance(digest, str) or len(digest) != 64:
            raise ValueError(f"Invalid size/hash metadata for {rel}")
        src = patch_abs / PurePosixPath(rel)
        if src.is_symlink() or not src.is_file():
            raise ValueError(f"Patch bundle file missing or symlinked: {rel}")
        real_src = os.path.realpath(str(src))
        if not real_src.startswith(patch_real_root + os.sep):
            raise ValueError(f"Patch bundle file escapes bundle root: {rel}")
        if src.stat().st_size != size or _sha256_file(src) != digest:
            raise ValueError(f"Patch bundle checksum/size mismatch: {rel}")
        patch_sources[rel] = src

    if not patch_sources:
        return str(base_abs), {"count": 0, "files": []}

    dir_prefixes = {""}
    for rel in patch_sources:
        parts = rel.split("/")
        for i in range(1, len(parts)):
            dir_prefixes.add("/".join(parts[:i]))
            if len(dir_prefixes) > 100000:
                raise ValueError("Patch bundle directory tree too large.")

    if os.path.lexists(str(overlay_abs)):
        if overlay_abs.is_symlink() or overlay_abs.is_file():
            os.unlink(str(overlay_abs))
        else:
            shutil.rmtree(str(overlay_abs))
    os.makedirs(str(overlay_abs), exist_ok=True)
    real_overlay_root = os.path.realpath(str(overlay_abs))

    def fill(src_dir: Path, dst_dir: Path, rel_dir: str) -> None:
        for entry in os.scandir(str(src_dir)):
            child_rel = f"{rel_dir}{entry.name}"
            dst = Path(dst_dir) / entry.name
            is_dir_real = entry.is_dir(follow_symlinks=False)
            if is_dir_real and child_rel in dir_prefixes:
                os.makedirs(str(dst), exist_ok=True)
                fill(Path(entry.path), dst, child_rel + "/")
            elif child_rel in patch_sources:
                # Real patch file written in second pass.
                continue
            elif rel_dir == "" and entry.is_file(follow_symlinks=False) and entry.name.lower().endswith((".sh", ".py")):
                # Real launcher script so `readlink` in .sh stays inside overlay root.
                shutil.copy2(entry.path, str(dst))
                os.chmod(str(dst), 0o755 if entry.name.lower().endswith(".sh") else 0o644)
            else:
                os.symlink(entry.path, str(dst))

    fill(base_abs, overlay_abs, "")

    # Ensure any brand-new patch subdirectories missing from base exist as real dirs.
    for drel in sorted(d for d in dir_prefixes if d):
        dpath = Path(overlay_abs) / drel
        if os.path.islink(str(dpath)):
            # Should not happen for a dir_prefix, but never write through a symlink.
            raise ValueError(f"Overlay directory prefix resolved to a symlink: {drel}")
        os.makedirs(str(dpath), exist_ok=True)

    for rel in sorted(patch_sources):
        src = patch_sources[rel]
        dst = Path(overlay_abs) / PurePosixPath(rel)
        parent_real = os.path.realpath(str(dst.parent))
        if not (parent_real == real_overlay_root or parent_real.startswith(real_overlay_root + os.sep)):
            raise ValueError(f"Patch destination parent escapes overlay: {rel}")
        if dst.is_dir() and not dst.is_symlink():
            raise ValueError(f"Patch file conflicts with overlay directory: {rel}")
        if os.path.lexists(str(dst)):
            os.unlink(str(dst))
        shutil.copyfile(str(src), str(dst))
        os.chmod(str(dst), 0o644)

        name = dst.name.lower()
        counterpart = None
        if name.endswith((".rpy", ".rpym")):
            counterpart = dst.with_name(dst.name + "c")
        elif name.endswith((".rpyc", ".rpymc")):
            counterpart = dst.with_name(dst.name[:-1])
        if counterpart is not None and (os.path.islink(str(counterpart)) or os.path.isfile(str(counterpart))):
            os.unlink(str(counterpart))

    info = {"count": len(patch_sources), "files": sorted(patch_sources.keys())}
    try:
        Path("/tmp/vnm-applied-patches.json").write_text(json.dumps(info), encoding="utf-8")
    except OSError:
        pass
    return str(overlay_abs), info
