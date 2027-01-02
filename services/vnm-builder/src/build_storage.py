"""Build-owned staging and publication; never delete the playable build up front."""
import json
import os
import re
import shutil
from datetime import datetime, timezone
from pathlib import Path

_CANDIDATE_SUBDIR = re.compile(r"^\.vnm-candidates/[a-f0-9]{32}/[a-f0-9-]{36}$")
_ACTIVE_DIR_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._ -]{0,127}$")


def resolve_target_dir(web_builds, game_path, target_subdir=None):
    """Resolve a validated build target directory and its /web-builds-relative path."""
    root = Path(web_builds).resolve()
    if not target_subdir:
        rel = Path(game_path).name
    elif _CANDIDATE_SUBDIR.fullmatch(str(target_subdir)):
        rel = str(target_subdir)
    elif _ACTIVE_DIR_NAME.fullmatch(str(target_subdir)) and not str(target_subdir).startswith(".") and target_subdir != "logs":
        rel = str(target_subdir)
    else:
        raise ValueError("Invalid build targetSubdir")
    target = (root / rel).resolve()
    if target == root or not target.is_relative_to(root):
        raise ValueError("Build target escapes web-builds root")
    return target, Path(rel).as_posix()


def directory_size_bytes(path):
    total = 0
    for root, _, files in os.walk(path):
        for name in files:
            full = Path(root) / name
            if full.is_symlink():
                continue
            try:
                total += full.stat().st_size
            except OSError:
                pass
    return total


def write_build_marker(output_dir, game_id, job_id, sdk_target=None, source="builder", extra=None):
    marker = {
        "version": 1,
        "gameId": game_id,
        "jobId": job_id,
        "builtAt": datetime.now(timezone.utc).isoformat(),
        "sdkTarget": sdk_target,
        "source": source,
    }
    if extra:
        marker.update(extra)
    path = Path(output_dir) / ".vnm-build.json"
    path.write_text(json.dumps(marker), encoding="utf-8")


def create_source_overlay(source, overlay):
    source, overlay = Path(source).resolve(), Path(overlay)
    if overlay.exists():
        shutil.rmtree(overlay)
    for root, _, files in os.walk(source):
        destination = overlay / Path(root).relative_to(source)
        destination.mkdir(parents=True, exist_ok=True)
        for name in files:
            original = Path(root) / name
            target = destination / name
            if original.suffix.lower() in {".rpy", ".rpyc", ".rpym", ".rpymc"} or original == source / "progressive_download.txt":
                shutil.copy2(original, target)
            else:
                target.symlink_to(original)


def ensure_shared_dir(path):
    """Ensure a directory root (builder) and non-root API can both create/move in it."""
    try:
        p = Path(path)
        st = p.stat()
        os.chmod(p, st.st_mode & 0o777 | 0o777)
    except OSError:
        pass


def _shared_mode(current, is_dir):
    # Directories: keep existing bits plus rwx for everyone so non-root vnm-api
    # can rename/remove candidate folders across users; files: add rw for all
    # while preserving any execute bits.
    return (current | 0o777) if is_dir else (current | 0o666)


def make_shared_with_api(path, web_builds_root=None):
    """Builder runs as root while vnm-api runs as PUID:PGID.

    Normalize permissions on a published build tree (and candidate parent
    directories) so vnm-api can rename/promote/delete candidates built after
    API startup without EPERM errors.
    """
    path = Path(path)
    for root, _, files in os.walk(path):
        root_path = Path(root)
        try:
            os.chmod(root_path, _shared_mode(root_path.stat().st_mode & 0o777, True))
        except OSError:
            pass
        for name in files:
            fp = root_path / name
            try:
                if not fp.is_symlink():
                    os.chmod(fp, _shared_mode(fp.stat().st_mode & 0o777, False))
            except OSError:
                pass

    if web_builds_root:
        # Every intermediate directory between target and /web-builds root
        # (e.g. .vnm-candidates and .vnm-candidates/<gameId>) must be writable
        # by vnm-api, otherwise rename/rm of entries inside fails with EPERM.
        root_resolved = Path(web_builds_root).resolve()
        cur = path.resolve().parent
        while cur != root_resolved and root_resolved in cur.parents:
            try:
                os.chmod(cur, _shared_mode(cur.stat().st_mode & 0o777, True))
            except OSError:
                pass
            cur = cur.parent
        ensure_shared_dir(root_resolved / ".vnm-staging")


def publish_build(output, target, previous, web_builds_root=None):
    output, target, previous = Path(output), Path(target), Path(previous)
    if not (output / "index.html").is_file():
        raise RuntimeError("Build output has no index.html")
    if previous.exists():
        raise RuntimeError("Publication backup already exists")
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.exists():
        target.rename(previous)
    try:
        output.rename(target)
    except BaseException:
        if previous.exists() and not target.exists():
            previous.rename(target)
        raise
    make_shared_with_api(target, web_builds_root=web_builds_root)


def materialize_mutable_files(overlay):
    """SDK compilation must not follow script symlinks into the imported game."""
    for root, _, files in os.walk(overlay):
        for name in files:
            path = Path(root) / name
            if path.is_symlink() and (path.suffix.lower() in {".rpy", ".rpyc", ".rpym", ".rpymc"} or name == "progressive_download.txt"):
                original = path.resolve()
                path.unlink()
                shutil.copy2(original, path)


def recover_publication(web_builds, job_id, game_path, target_subdir=None):
    """Restore the old build if shutdown interrupted the two renames."""
    target, _ = resolve_target_dir(web_builds, game_path, target_subdir)
    staging = Path(web_builds) / ".vnm-staging" / job_id
    previous = staging / "previous"
    if previous.is_dir() and not target.exists():
        target.parent.mkdir(parents=True, exist_ok=True)
        previous.rename(target)
    if staging.exists():
        shutil.rmtree(staging)
