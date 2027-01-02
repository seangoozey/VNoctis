"""Apply literal, guarded engine config defaults from bundled engine to host SDK."""

from config_profile import build_config_profile_shim

SHIM_REL = "game/_vnm_config_profile.rpy"


def apply_overlay(ctx):
    bundled = ctx.source_game_path / "renpy" / "config.py" if ctx.source_game_path else None
    host = ctx.host_sdk_path / "renpy" / "config.py"
    text, meta = build_config_profile_shim(
        bundled, host, init_priority=ctx.manifest.get("initPriority") or -950,
    )
    ctx.shared["config_meta"] = meta
    if not text:
        return {"status": "skipped", "reason": "no-config-default-differences"}
    ctx.write_overlay_file(SHIM_REL, text)
    return {"status": "applied", "reason": None}
