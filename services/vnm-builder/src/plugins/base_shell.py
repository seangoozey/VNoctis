"""Shared shell marker helpers for lane base-shell templates."""

from __future__ import annotations

SHELL_HOOK_MARKERS = {
    "VNM_SHELL_HEAD": "<!-- VNM_SHELL_HEAD_HOOKS -->",
    "VNM_SHELL_AFTER_PREJS": "<!-- VNM_SHELL_AFTER_PREJS_HOOKS -->",
    "VNM_SHELL_END": "<!-- VNM_SHELL_END_HOOKS -->",
}


def marker_comment(hook_name: str) -> str:
    if not hook_name or not hook_name.islower() or not all(c.isalnum() or c in "-_" for c in hook_name):
        raise ValueError(f"Invalid shell hook name: {hook_name!r}")
    return f"<!-- vnm-shell-hook:{hook_name} -->"


def inject_shell_hook(document: str, hook_name: str, snippet: str) -> str:
    """Replace a unique base-shell hook marker with plugin HTML/JS (legacy helper)."""
    marker = marker_comment(hook_name)
    count = document.count(marker)
    if count != 1:
        raise RuntimeError(f"Expected exactly one shell marker {marker!r}, found {count}")
    return document.replace(marker, snippet, 1)


def inject_html_marker(document: str, position: str, snippet: str) -> str:
    """Insert `snippet` at a named base-shell slot, retaining the marker for next plugins.

    Slots and script load order:
      VNM_SHELL_HEAD        -> before renpy-pre.js (Module.preInit hooks, adapters)
      VNM_SHELL_AFTER_PREJS -> after renpy-pre.js, before renpy.js (wrapping presplashEnd)
      VNM_SHELL_END         -> after renpy.js script tag, before </body>
    """
    marker = SHELL_HOOK_MARKERS.get(position, position if position.startswith("<!--") else None)
    if not marker:
        raise ValueError(f"Unknown shell hook position: {position!r}")
    count = document.count(marker)
    if count != 1:
        raise RuntimeError(f"Expected exactly one shell slot marker {marker!r}, found {count}")
    return document.replace(marker, f"{snippet}\n{marker}", 1)
