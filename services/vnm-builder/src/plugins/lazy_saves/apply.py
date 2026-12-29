"""Lazy save hydration plugin — overlay adapter and verified index marker hook."""

import hashlib
import zipfile

from lazy_saves import FINGERPRINTS, HOOK_NAME, MARKER, prepare_lazy_saves


def check(ctx):
    """Pre-web_build host fingerprint gate (read-only, fast)."""
    for name, expected in FINGERPRINTS.items():
        data = ctx.read_host_sdk_bytes(f"renpy/{name}.py")
        if not data or hashlib.sha256(data).hexdigest() != expected:
            return False, "host-fingerprint-mismatch"
    return True, None


def apply_overlay(ctx):
    ok = ctx.apply_overlay_wrapper(prepare_lazy_saves, ctx.host_sdk_path)
    ctx.shared["lazy_applied"] = bool(ok)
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
    ctx.inject_shell_hook("VNM_SHELL_HEAD", MARKER)
    return {"status": "applied", "reason": None}
