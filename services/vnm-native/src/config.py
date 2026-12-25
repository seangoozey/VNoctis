"""Configuration helpers for the local-only vnm-native prototype."""

from __future__ import annotations

import json
import os
import re
from pathlib import Path

DEFAULT_CATALOG = [
    {
        "id": "another-chance",
        "title": "Another Chance",
        "launchScript": "AnotherChance.sh",
        "volume": "vnm-native-game-ac",
        "sourceDir": "/library/another-chance",
    }
]

_SAFE_GAME_ID = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")


def int_env(name: str, default: int, minimum: int, maximum: int) -> int:
    try:
        value = int(os.getenv(name, str(default)))
    except ValueError:
        return default
    return max(minimum, min(maximum, value))


def validate_catalog(entries: list[dict]) -> list[dict]:
    """Validate and normalize game catalog entries; reject unsafe mount specs."""
    cleaned: list[dict] = []
    seen: set[str] = set()
    for item in entries:
        game_id = str(item.get("id", ""))
        if not _SAFE_GAME_ID.match(game_id) or game_id in seen:
            continue
        launch_script = Path(str(item.get("launchScript", ""))).name
        if not launch_script.endswith(".sh") or launch_script != item.get("launchScript"):
            continue
        volume = str(item.get("volume", ""))
        if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{1,127}", volume):
            continue
        source_dir = str(item.get("sourceDir", ""))
        if not source_dir.startswith("/library"):
            continue
        seen.add(game_id)
        cleaned.append({
            "id": game_id,
            "title": str(item.get("title") or game_id)[:120],
            "launchScript": launch_script,
            "volume": volume,
            "sourceDir": source_dir,
        })
    return cleaned


def settings_from_env(env: dict[str, str] | None = None) -> dict:
    source = env if env is not None else dict(os.environ)
    token = source.get("VNM_NATIVE_LOCAL_TOKEN", "vnm-native-local-dev")
    if len(token) < 8:
        token = "vnm-native-local-dev"
    raw_catalog = source.get("VNM_NATIVE_GAMES_JSON")
    catalog = DEFAULT_CATALOG
    if raw_catalog:
        try:
            parsed = json.loads(raw_catalog)
            if isinstance(parsed, list):
                catalog = parsed
        except json.JSONDecodeError:
            pass
    default_mode = source.get("VNM_NATIVE_STREAM_MODE", "webrtc")
    if default_mode not in ("vnc", "webrtc"):
        default_mode = "webrtc"

    bind_ip = source.get("VNM_NATIVE_BIND", "127.0.0.1") or "127.0.0.1"
    ice_bind_ip = source.get("VNM_NATIVE_ICE_BIND_IP") or bind_ip
    advertise_ip = (source.get("VNM_NATIVE_ADVERTISE_IP") or "").strip()
    ice_servers = []
    raw_ice = source.get("VNM_NATIVE_ICE_SERVERS", "")
    if raw_ice.strip():
        try:
            parsed_ice = json.loads(raw_ice)
            if isinstance(parsed_ice, list):
                ice_servers = parsed_ice
        except json.JSONDecodeError:
            pass

    return {
        "bind_ip": bind_ip,
        "ice_bind_ip": ice_bind_ip,
        "advertise_ip": advertise_ip,
        "ice_servers": ice_servers,
        "token": token,
        "runtime_image": source.get("VNM_NATIVE_RUNTIME_IMAGE", "vnm-native-runtime:local"),
        "webrtc_runtime_image": source.get("VNM_NATIVE_WEBRTC_IMAGE", "vnm-native-webrtc:local"),
        "default_mode": default_mode,
        "gpu_enabled": source.get("VNM_NATIVE_GPU", "0").lower() in ("1", "true", "yes"),
        "wsl_gpu_libs": source.get("VNM_NATIVE_WSL_GPU_LIBS", "0").lower() in ("1", "true", "yes"),
        "nvidia_driver_capabilities": source.get("VNM_NATIVE_NVIDIA_DRIVER_CAPABILITIES", "compute,utility,graphics"),
        "network_name": source.get("VNM_NATIVE_NETWORK", "vnm-native-ingress"),
        "project_label": source.get("VNM_NATIVE_PROJECT", "vnm-native-local"),
        "saves_volume": source.get("VNM_NATIVE_SAVES_VOLUME", "vnm-native-saves"),
        "config_volume": source.get("VNM_NATIVE_CONFIG_VOLUME", "vnm-native-config"),
        "game_fps": max(15, min(60, int(source.get("VNM_NATIVE_GAME_FPS", "30")) if str(source.get("VNM_NATIVE_GAME_FPS", "30")).isdigit() else 30)),
        "max_sessions": max(1, min(16, int(source.get("VNM_NATIVE_MAX_SESSIONS", "2")))
            if str(source.get("VNM_NATIVE_MAX_SESSIONS", "2")).lstrip("-").isdigit() else 2),
        "idle_timeout_seconds": max(30, int(source.get("VNM_NATIVE_IDLE_TIMEOUT_SECONDS", "900"))
            if str(source.get("VNM_NATIVE_IDLE_TIMEOUT_SECONDS", "900")).isdigit() else 900),
        "mem_limit": source.get("VNM_NATIVE_MEM_LIMIT", "4g"),
        "cpus": float(source.get("VNM_NATIVE_CPUS", "4"))
            if str(source.get("VNM_NATIVE_CPUS", "4")).replace(".", "", 1).isdigit() else 4.0,
        "default_resolution": source.get("VNM_NATIVE_RESOLUTION", "1280x720"),
        "catalog": validate_catalog(catalog),
    }
