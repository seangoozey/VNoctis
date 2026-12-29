"""Web builder lane configuration registry."""

from __future__ import annotations

import re
from dataclasses import dataclass


@dataclass(frozen=True)
class LaneConfig:
    id: str
    pinned_host_release: str
    base_shell_plugin: str
    offline_supported: bool
    save_domain: str


LANES: dict[str, LaneConfig] = {
    "py3-modern": LaneConfig(
        id="py3-modern",
        pinned_host_release="8.5.2",
        base_shell_plugin="modern_shell",
        offline_supported=True,
        save_domain="default",
    ),
    "py2-pyapp": LaneConfig(
        id="py2-pyapp",
        pinned_host_release="7.6.3",
        base_shell_plugin="pyapp_shell",
        offline_supported=False,
        save_domain="py2",
    ),
}


def lane_for_engine_version(engine_version: str | None, default: str = "py3-modern") -> str:
    """Bundled engine < 8.0 (Python 2 generation) routes to py2-pyapp; >= 8.0 to py3-modern."""
    if not engine_version:
        return default
    match = re.match(r"\s*(\d+)", str(engine_version))
    if not match:
        return default
    major = int(match.group(1))
    return "py2-pyapp" if major < 8 else "py3-modern"


def resolve_lane(explicit_lane: str | None, engine_version: str | None,
                 lane_routing_enabled: bool, plugin_enabled: bool) -> str:
    """Resolve effective lane honoring explicit override and feature flags."""
    if explicit_lane is not None and explicit_lane != "":
        if explicit_lane not in LANES:
            raise ValueError(f"Unsupported build lane: {explicit_lane}")
        return explicit_lane
    if plugin_enabled and lane_routing_enabled:
        return lane_for_engine_version(engine_version)
    return "py3-modern"
