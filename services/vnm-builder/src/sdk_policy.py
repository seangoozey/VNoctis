"""Declared policy for choosing a build SDK target from a game's engine version."""

from __future__ import annotations

import re

from sdk_manager import release_version

POLICY_VERSION = 1

# Pinned targets are deliberate, reviewable choices rather than a moving upstream latest.
SERIES_TARGETS: dict[str, str] = {
    "7.4": "7.4.11",
}


def series_version(game_release: str | None) -> str | None:
    if not game_release:
        return None
    match = re.match(r"^(\d+\.\d+)\.\d+$", game_release)
    return match.group(1) if match else None


def resolve_sdk_target(
    game_version: str | None,
    configured_version: str,
    game_override: str | None = None,
) -> dict:
    """Resolve a target release without reading or changing the SDK cache."""
    configured_release = release_version(configured_version)
    if not configured_release:
        raise ValueError("Configured Ren'Py SDK version is not a valid release")

    game_release = release_version(game_version)
    series = series_version(game_release)
    if game_override is not None:
        if release_version(game_override) != game_override:
            raise ValueError("Per-game SDK override must be an exact major.minor.patch release")
        target = game_override
        policy = "game-override"
    elif not game_release:
        target = configured_release
        policy = "configured"
    elif series in SERIES_TARGETS:
        target = SERIES_TARGETS[series]
        policy = "series-pinned"
    else:
        target = game_release
        policy = "exact-fallback"

    return {
        "gameVersion": game_version,
        "series": series,
        "targetRelease": target,
        "policy": policy,
        "policyVersion": POLICY_VERSION,
    }
