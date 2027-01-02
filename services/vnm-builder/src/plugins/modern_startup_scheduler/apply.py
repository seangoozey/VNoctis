"""Fingerprint-gated startup scheduler overlay and post-build web runtime hook."""

from startup import prepare_startup
from startup_web import match_full_host_profile, publish_startup_scheduler


def check(ctx):
    """Verify screen.py, renpy.js and renpy-pre.js fingerprints before web_build."""
    if match_full_host_profile(ctx.read_host_sdk_bytes) is None:
        return False, "host-fingerprint-mismatch"
    return True, None


def apply_overlay(ctx):
    ok = ctx.apply_overlay_wrapper(prepare_startup, ctx.host_sdk_path)
    ctx.shared["startup_applied"] = bool(ok)
    if not ok:
        raise RuntimeError("Startup adapter preflight matched but overlay preparation declined")
    return None


def apply_shell(ctx):
    if not ctx.shared.get("startup_applied"):
        return {"status": "skipped", "reason": "overlay-not-applied"}
    ok = ctx.apply_shell_wrapper(publish_startup_scheduler, ctx.output_dir)
    if not ok:
        raise RuntimeError("Web runtime changed after startup adapter verification")
    return None
