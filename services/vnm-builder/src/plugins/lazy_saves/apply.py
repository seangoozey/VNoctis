"""Lazy-save plugin hooks (overlay adapter + shell capability marker)."""

import zipfile

from lazy_saves import HOOK_NAME, build_marker, match_host_sdk_files, prepare_lazy_saves


def check(ctx):
    """Pre-web_build host fingerprint gate (read-only, fast)."""
    if match_host_sdk_files(ctx.read_host_sdk_bytes) is None:
        return False, "host-fingerprint-mismatch"
    return True, None


def apply_overlay(ctx):
    ok = ctx.apply_overlay_wrapper(prepare_lazy_saves, ctx.host_sdk_path)
    ctx.shared["lazy_applied"] = bool(ok)
    if ok:
        profile = match_host_sdk_files(ctx.read_host_sdk_bytes)
        ctx.shared["lazy_engine"] = profile["engine"] if profile else "8.5.2.26010301"
    if not ok:
        return {"status": "skipped", "reason": "host-fingerprint-mismatch"}
    return {"status": "applied", "reason": None}


def apply_shell(ctx):
    if not ctx.shared.get("lazy_applied"):
        return {"status": "skipped", "reason": "overlay-not-applied"}
    try:
        with zipfile.ZipFile(ctx.output_dir / "game.zip") as archive:
            if archive.getinfo("game/" + HOOK_NAME.replace(".rpy", ".rpyc")).file_size <= 0:
                return {"status": "skipped", "reason": "lazy-rpyc-not-in-archive"}
    except (OSError, KeyError, zipfile.BadZipFile):
        return {"status": "skipped", "reason": "lazy-rpyc-not-in-archive"}
    ctx.inject_shell_hook("VNM_SHELL_HEAD", build_marker(ctx.shared.get("lazy_engine") or "8.5.2.26010301"))
    return {"status": "applied", "reason": None}
