"""Write default progressive_download.txt rules only when game/patches have none."""

from progressive import DEFAULT_PROGRESSIVE_RULES

REL = "progressive_download.txt"


def apply_overlay(ctx):
    target = ctx.overlay_dir / REL
    if target.exists() or target.is_symlink():
        return {"status": "skipped", "reason": "existing-rules-present"}
    ctx.write_overlay_file(REL, DEFAULT_PROGRESSIVE_RULES)
    return {"status": "applied", "reason": None}
