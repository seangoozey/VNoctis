"""Rewrite standalone `from urllib2 import urlopen` in owned overlay scripts."""

from compatibility import adapt_legacy_urlopen_imports


def apply_overlay(ctx):
    changed = ctx.apply_overlay_wrapper(adapt_legacy_urlopen_imports, ctx.host_version)
    ctx.shared["adapted_imports"] = list(changed or [])
    if not changed:
        return {"status": "skipped", "reason": "no-legacy-urlopen-imports"}
    return {"status": "applied", "reason": None}
