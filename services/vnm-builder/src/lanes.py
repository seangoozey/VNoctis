"""Web builder lane configuration registry."""

from __future__ import annotations

import os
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
        pinned_host_release="8.6.2",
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


DEFAULT_PY3_MODERN_HOST_RELEASE = "8.6.2"
PY3_MODERN_HOST_ENV = "PY3_MODERN_HOST_SDK"
_RELEASE_RE = re.compile(r"^\d+\.\d+\.\d+$")


def env_flag(name: str, default: bool = False, environ: dict | None = None) -> bool:
    env = os.environ if environ is None else environ
    raw = env.get(name)
    if raw is None or raw == "":
        return default
    return str(raw).strip().lower() in ("1", "true", "yes", "on")


def py3_modern_host_release(environ: dict | None = None) -> str:
    """Configured py3-modern host SDK release (one-flip cutover/rollback knob)."""
    env = os.environ if environ is None else environ
    raw = str(env.get(PY3_MODERN_HOST_ENV, "") or "").strip()
    if not raw:
        return DEFAULT_PY3_MODERN_HOST_RELEASE
    if not _RELEASE_RE.match(raw):
        raise ValueError(
            f"{PY3_MODERN_HOST_ENV} must be an exact major.minor.patch release (e.g. 8.6.2), got {raw!r}"
        )
    return raw


def lane_host_release(lane_id: str, environ: dict | None = None) -> str:
    """Pinned host release for a lane. py2-pyapp is fixed to its pyapp runtime release."""
    if lane_id == "py3-modern":
        return py3_modern_host_release(environ)
    if lane_id == "py2-pyapp":
        return LANES["py2-pyapp"].pinned_host_release
    raise ValueError(f"Unsupported build lane: {lane_id}")


def assert_coherent_web_flags(environ: dict | None = None) -> bool:
    """Template shell hooks and plugin registry are a matched pair.

    Mixing plugin-built overlays with legacy SDK-mutated index.html (or vice
    versa) produces shells missing VNoctis hooks or applying optimizations
    twice. Reject mismatched flag combinations instead of building bad shells.
    Returns effective plugin_mode when coherent.
    """
    env = os.environ if environ is None else environ
    plugin_mode = env_flag("WEB_PLUGIN_REGISTRY", False, env)
    shell_hooks = env_flag("WEB_TEMPLATE_SHELL_HOOKS", False, env)
    if plugin_mode != shell_hooks:
        raise ValueError(
            "WEB_PLUGIN_REGISTRY and WEB_TEMPLATE_SHELL_HOOKS must be enabled or disabled together "
            f"(got WEB_PLUGIN_REGISTRY={'true' if plugin_mode else 'false'}, "
            f"WEB_TEMPLATE_SHELL_HOOKS={'true' if shell_hooks else 'false'})"
        )
    return plugin_mode


def lane_scan_target_override(game_path: str, requested_override: str | None,
                              explicit_lane: str | None = None) -> tuple[str | None, str | None]:
    """Resolve target SDK override and effective lane for preflight / lint scans.

    In plugin lane mode, preflight and engine lint must inspect the same pinned
    lane host SDK that a build on that lane will actually compile with
    (not the game's legacy sdkTargetRelease dropdown). explicit_lane optionally
    overrides the lane default (matching a Build Options lane override). In
    legacy mode, requested override is returned untouched.
    """
    plugin_mode = env_flag("WEB_PLUGIN_REGISTRY", False)
    shell_hooks = env_flag("WEB_TEMPLATE_SHELL_HOOKS", False)
    if not plugin_mode and not shell_hooks:
        if explicit_lane is not None and explicit_lane != "":
            resolve_lane(explicit_lane, None, False, False)
        return requested_override, None
    assert_coherent_web_flags()
    from sdk_manager import detect_renpy_version
    engine_version = detect_renpy_version(game_path)
    lane = resolve_lane(explicit_lane, engine_version, env_flag("WEB_LANE_ROUTING", False), True)
    return lane_host_release(lane), lane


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
