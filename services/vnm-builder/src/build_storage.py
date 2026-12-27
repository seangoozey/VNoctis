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


def write_build_marker(output_dir, game_id, job_id, sdk_target=None, source="builder"):
    marker = {
        "version": 1,
        "gameId": game_id,
        "jobId": job_id,
        "builtAt": datetime.now(timezone.utc).isoformat(),
        "sdkTarget": sdk_target,
        "source": source,
    }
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


def publish_build(output, target, previous):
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
        if previous.exists():
            previous.rename(target)
        raise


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
