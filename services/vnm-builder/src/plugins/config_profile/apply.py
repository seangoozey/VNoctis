"""Apply literal, guarded engine config defaults from bundled engine to host SDK."""

from config_profile import build_config_profile_shim, list_overlay_game_files, normalize_image_lookup_mode

SHIM_REL = "game/_vnm_config_profile.rpy"


def apply_overlay(ctx):
    bundled = ctx.source_game_path / "renpy" / "config.py" if ctx.source_game_path else None
    host = ctx.host_sdk_path / "renpy" / "config.py"
    facts = ctx.game_facts or {}
    params = ctx.params or {}
    mode = normalize_image_lookup_mode(
        params.get("legacyImageLookup", facts.get("legacyImageLookup", "auto"))
    )
    text, meta = build_config_profile_shim(
        bundled, host, init_priority=ctx.manifest.get("initPriority") or -950,
        legacy_image_lookup=mode,
        game_files=list_overlay_game_files(ctx.overlay_dir) if ctx.overlay_dir else None,
    )
    ctx.shared["config_meta"] = meta
    if not text:
        return {"status": "skipped", "reason": "no-config-default-differences"}
    ctx.write_overlay_file(SHIM_REL, text)
    return {"status": "applied", "reason": None}
