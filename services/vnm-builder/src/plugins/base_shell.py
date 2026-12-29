"""Shared shell marker helpers for lane base-shell templates (Phase 3+)."""

from __future__ import annotations


def marker_comment(hook_name: str) -> str:
    if not hook_name or not hook_name.islower() or not all(c.isalnum() or c in "-_" for c in hook_name):
        raise ValueError(f"Invalid shell hook name: {hook_name!r}")
    return f"<!-- vnm-shell-hook:{hook_name} -->"


def inject_shell_hook(document: str, hook_name: str, snippet: str) -> str:
    """Replace a unique base-shell hook marker with plugin HTML/JS.

    Refuses missing or duplicate markers so two shell plugins can never
    silently overwrite one another or depend on regex position guesses.
    """
    marker = marker_comment(hook_name)
    count = document.count(marker)
    if count != 1:
        raise RuntimeError(f"Expected exactly one shell marker {marker!r}, found {count}")
    return document.replace(marker, snippet, 1)
