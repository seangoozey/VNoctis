"""Fingerprint-gated startup scheduler overlay and post-build web runtime hook."""

import hashlib

from startup import SCREEN_SHA256, prepare_startup
from startup_web import FINGERPRINTS, publish_startup_scheduler


def check(ctx):
    """Verify screen.py, renpy.js and renpy-pre.js fingerprints before web_build."""
    screen_data = ctx.read_host_sdk_bytes("renpy/display/screen.py")
    if not screen_data or hashlib.sha256(screen_data).hexdigest() != SCREEN_SHA256:
        return False, "host-fingerprint-mismatch"
    for name, expected in FINGERPRINTS.items():
        data = ctx.read_host_sdk_bytes(f"web/{name}")
        if not data or hashlib.sha256(data).hexdigest() != expected:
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
