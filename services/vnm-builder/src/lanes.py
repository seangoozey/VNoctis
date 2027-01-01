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
PY2_PYAPP_HOST_RELEASE = "7.6.3"
FALLBACK_PY3_HOST_RELEASE = "8.5.2"
# py3-modern hosts with verified plugin fingerprints and web build support for
# per-game selection/fallback. Global PY3_MODERN_HOST_SDK env default still works.
SUPPORTED_PY3_HOST_RELEASES = ("8.5.2", "8.6.2")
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
                              explicit_lane: str | None = None,
                              host_override: str | None = None,
                              auto_host_release: str | None = None) -> tuple[str | None, str | None]:
    """Resolve target SDK override and effective lane for preflight / lint scans.

    In plugin lane mode, preflight and engine lint must inspect the resolved host
    SDK that a build on that lane will actually compile with. explicit_lane and
    optional host_override match Build Options lane/host overrides. In legacy
    mode, requested override is returned untouched.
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
    resolved = resolve_lane_and_host(
        explicit_lane, engine_version,
        host_override=host_override,
        lane_routing_enabled=env_flag("WEB_LANE_ROUTING", False),
        plugin_enabled=True,
        auto_host_release=auto_host_release,
    )
    return resolved["hostRelease"], resolved["lane"]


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


def validate_py3_host_release(value: str) -> str:
    """Validate an explicit py3-modern host release override (X.Y.Z in supported set)."""
    cleaned = str(value or "").strip()
    if not _RELEASE_RE.match(cleaned) or cleaned not in SUPPORTED_PY3_HOST_RELEASES:
        allowed = ", ".join(SUPPORTED_PY3_HOST_RELEASES)
        raise ValueError(f"py3-modern hostRelease must be one of: {allowed} (got {value!r})")
    return cleaned


def validate_resolved_py3_host_version(value: str, environ: dict | None = None) -> str:
    """Validate hostSdkVersion from job input (supported set or configured default)."""
    cleaned = str(value or "").strip()
    configured = py3_modern_host_release(environ)
    if cleaned in SUPPORTED_PY3_HOST_RELEASES or cleaned == configured:
        return cleaned
    raise ValueError(
        f"Unsupported py3-modern host SDK release {value!r}; supported per-game hosts: "
        f"{', '.join(SUPPORTED_PY3_HOST_RELEASES)} (or configured default {configured})"
    )


def resolve_lane_and_host(
    explicit_lane: str | None,
    engine_version: str | None,
    *,
    host_override: str | None = None,
    resolved_host: str | None = None,
    lane_routing_enabled: bool = False,
    plugin_enabled: bool = True,
    auto_host_release: str | None = None,
    environ: dict | None = None,
) -> dict:
    """Resolve lane and host SDK together so UI/preflight/build share one answer.

    Precedence for py3-modern: host_override (manual per-game choice) > resolved_host
    (host already resolved by API job input) > auto_host_release (preflight Auto)
    > lane-default (PY3_MODERN_HOST_SDK or 8.6.2).

    Returns {lane, hostRelease, source} with source in:
      lane-pin, override, job-resolved, preflight-auto, lane-default.
    """
    lane = resolve_lane(explicit_lane, engine_version, lane_routing_enabled, plugin_enabled)
    if lane == "py2-pyapp":
        for cand in (host_override, resolved_host):
            if cand not in (None, "", PY2_PYAPP_HOST_RELEASE):
                raise ValueError("py2-pyapp lane host SDK is fixed at 7.6.3 (hostRelease override not allowed)")
        return {"lane": lane, "hostRelease": PY2_PYAPP_HOST_RELEASE, "source": "lane-pin"}

    if host_override not in (None, ""):
        return {"lane": lane, "hostRelease": validate_py3_host_release(host_override), "source": "override"}
    if resolved_host not in (None, ""):
        return {
            "lane": lane,
            "hostRelease": validate_resolved_py3_host_version(resolved_host, environ),
            "source": "job-resolved",
        }
    if auto_host_release not in (None, ""):
        validated_auto = validate_py3_host_release(auto_host_release)
        if validated_auto != py3_modern_host_release(environ):
            return {"lane": lane, "hostRelease": validated_auto, "source": "preflight-auto"}
    return {
        "lane": lane,
        "hostRelease": py3_modern_host_release(environ),
        "source": "lane-default",
    }


def auto_py3_host_from_keyword_scan(
    *,
    default_host: str,
    keyword_speaker_count: int,
    game_version: str | None,
    fallback_host: str = FALLBACK_PY3_HOST_RELEASE,
) -> tuple[str, str, str | None]:
    """Compute Auto py3 host from preflight keyword-speaker scan.

    Returns (host_release, source_code, reason). Only switches away from
    default_host when keyword-speaker say syntax was actually found and the
    game engine release is allowed on fallback_host.
    """
    if keyword_speaker_count <= 0 or default_host == fallback_host:
        return default_host, "lane-default", None
    from rpyc_ast import game_engine_too_new_reason
    blocked = game_engine_too_new_reason(game_version, fallback_host, "py3-modern")
    if blocked:
        return default_host, "lane-default", None
    reason = (
        f"Found {keyword_speaker_count} .rpy say line(s) using a Python-keyword speaker name "
        f"(strict {default_host} expression precompile rejects keyword names like 'class'), so Auto "
        f"selected host SDK {fallback_host}, whose parser accepts them."
    )
    return fallback_host, "preflight-auto", reason
