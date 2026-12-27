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


def _is_safe_volume(volume: str) -> bool:
    return bool(re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{1,127}", volume))


def validate_catalog(entries: list[dict], library_dir: str = "/library") -> list[dict]:
    """Validate and normalize game catalog entries; reject unsafe mount specs."""
    cleaned: list[dict] = []
    seen: set[str] = set()
    lib_root = library_dir.rstrip("/") or "/library"
    for item in entries:
        game_id = str(item.get("id", ""))
        if not _SAFE_GAME_ID.match(game_id) or game_id in seen:
            continue
        launch_script = Path(str(item.get("launchScript", ""))).name
        if not launch_script.endswith(".sh") or launch_script != item.get("launchScript"):
            continue
        source_dir = str(item.get("sourceDir", ""))
        if item.get("sourceMode") == "library":
            # Direct read-only mount from shared library root (no per-game staging volume).
            if source_dir != lib_root and not source_dir.startswith(lib_root + "/"):
                continue
            cleaned.append({
                "id": game_id,
                "title": str(item.get("title") or game_id)[:120],
                "launchScript": launch_script,
                "volume": "",
                "sourceDir": source_dir,
                "gameDir": source_dir,
                "sourceMode": "library",
            })
            seen.add(game_id)
            continue
        volume = str(item.get("volume", ""))
        if not _is_safe_volume(volume):
            continue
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


def _slugify_game_id(name: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")
    slug = slug[:56].strip("-")
    return slug if slug and _SAFE_GAME_ID.match(slug) else "game"


def _choose_launch_script(game_path: Path) -> str | None:
    scripts = sorted(p for p in game_path.glob("*.sh") if p.is_file() and not p.name.startswith("."))
    if not scripts:
        return None
    bin_dir = game_path / "lib" / "linux-x86_64"
    if bin_dir.is_dir():
        matching = [p for p in scripts if (bin_dir / p.stem).exists()]
        if matching:
            return sorted(matching, key=lambda p: len(p.name))[0].name
    norm_folder = re.sub(r"[^a-z0-9]+", "", game_path.name.lower())
    folder_match = [p for p in scripts if re.sub(r"[^a-z0-9]+", "", p.stem.lower()) == norm_folder]
    if folder_match:
        return folder_match[0].name
    return scripts[0].name


def discover_library_games(library_dir: Path) -> list[dict]:
    """Scan top-level subfolders of library_dir for Linux game launch scripts (*.sh).

    Returns direct-mount catalog entries rooted at library_dir; no file copying.
    """
    results: list[dict] = []
    if not library_dir.is_dir():
        return results
    candidates = sorted(
        (p for p in library_dir.iterdir() if p.is_dir() and not p.name.startswith(".")),
        key=lambda p: p.name.lower(),
    )
    used_ids: set[str] = set()
    for game_path in candidates:
        # Only folders that actually ship a Ren'Py Linux runtime (excludes Windows-only
        # PC builds and arbitrary helper/test script folders).
        has_linux_runtime = (
            (game_path / "renpy").is_dir()
            or any((game_path / "lib" / arch).is_dir() for arch in ("linux-x86_64", "linux-i686", "linux"))
        )
        if not has_linux_runtime:
            continue
        script = _choose_launch_script(game_path)
        if not script:
            continue
        base_id = _slugify_game_id(game_path.name)
        gid = base_id
        n = 2
        while gid in used_ids:
            suffix = f"-{n}"
            gid = base_id[: 56 - len(suffix)] + suffix
            n += 1
        used_ids.add(gid)
        sdir = str(game_path)
        results.append({
            "id": gid,
            "title": game_path.name[:120],
            "launchScript": script,
            "volume": "",
            "sourceDir": sdir,
            "gameDir": sdir,
            "sourceMode": "library",
            "hasLinuxLib": has_linux_runtime,
        })
    return results


def settings_from_env(env: dict[str, str] | None = None) -> dict:
    source = env if env is not None else dict(os.environ)
    token = source.get("VNM_NATIVE_LOCAL_TOKEN", "vnm-native-local-dev")
    if len(token) < 8:
        token = "vnm-native-local-dev"
    raw_catalog = source.get("VNM_NATIVE_GAMES_JSON")
    catalog = DEFAULT_CATALOG
    explicit_catalog = bool(raw_catalog and raw_catalog.strip())
    if raw_catalog:
        try:
            parsed = json.loads(raw_catalog)
            if isinstance(parsed, list):
                catalog = parsed
        except json.JSONDecodeError:
            pass
    library_dir = (source.get("VNM_NATIVE_LIBRARY_DIR") or "").strip()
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
        "lan_ip": (source.get("VNM_NATIVE_LAN_IP") or "").strip(),
        "internal_token": (source.get("NATIVE_INTERNAL_TOKEN") or "").strip(),
        "standalone_ui": source.get("VNM_NATIVE_STANDALONE_UI", "1").lower() not in ("0", "false", "no"),
        "network_internal": source.get("VNM_NATIVE_NETWORK_INTERNAL", "true").lower() in ("1", "true", "yes"),
        "user_max_sessions": max(1, min(16, int(source.get("VNM_NATIVE_USER_MAX_SESSIONS", "2")))
            if str(source.get("VNM_NATIVE_USER_MAX_SESSIONS", "2")).lstrip("-").isdigit() else 2),
        "auto_pull_runtime": source.get("VNM_NATIVE_AUTO_PULL_RUNTIME", "1").lower() not in ("0", "false", "no"),
        "auto_build_runtime": source.get("VNM_NATIVE_AUTO_BUILD_RUNTIME", "1").lower() not in ("0", "false", "no"),
        "runtime_auto_rebuild": source.get("VNM_NATIVE_RUNTIME_AUTO_REBUILD", "1").lower() not in ("0", "false", "no"),
        "runtime_build_context": (source.get("VNM_NATIVE_RUNTIME_BUILD_CONTEXT") or "/opt/webrtc-runtime-src").strip(),
        "public_ip_url": (source.get("VNM_NATIVE_PUBLIC_IP_URL") or "https://1.1.1.1/cdn-cgi/trace").strip(),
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
        "audio_enabled": source.get("VNM_NATIVE_AUDIO", "1").lower() not in ("0", "false", "no"),
        "video_capture": (lambda v: v if v in ("direct", "ffmpeg") else "direct")(source.get("VNM_VIDEO_CAPTURE", "direct").strip().lower()),
        "bench_max_runs": max(10, min(5000, int(source.get("VNM_NATIVE_BENCH_MAX_RUNS", "300")) if str(source.get("VNM_NATIVE_BENCH_MAX_RUNS", "300")).isdigit() else 300)),
        "udp_port_range": (lambda r: f"{r[0]}-{r[1]}" if r else "")(parse_udp_port_range(source.get("VNM_NATIVE_UDP_PORT_RANGE"))),
        "gl_mode": (lambda v: v if v in ("cpu", "vgl") else "cpu")(source.get("VNM_NATIVE_GL_MODE", "cpu").strip().lower()),
        "vgl_display": source.get("VNM_NATIVE_VGL_DISPLAY", "egl0").strip() or "egl0",
        "vgl_compress": source.get("VNM_VGL_COMPRESS", "proxy").strip() or "proxy",
        "lp_threads": max(1, min(64, int(source.get("VNM_NATIVE_LP_THREADS", "4")) if str(source.get("VNM_NATIVE_LP_THREADS", "4")).isdigit() else 4)),
        "max_sessions": max(1, min(16, int(source.get("VNM_NATIVE_MAX_SESSIONS", "2")))
            if str(source.get("VNM_NATIVE_MAX_SESSIONS", "2")).lstrip("-").isdigit() else 2),
        "idle_timeout_seconds": max(30, int(source.get("VNM_NATIVE_IDLE_TIMEOUT_SECONDS", "900"))
            if str(source.get("VNM_NATIVE_IDLE_TIMEOUT_SECONDS", "900")).isdigit() else 900),
        "mem_limit": source.get("VNM_NATIVE_MEM_LIMIT", "4g"),
        "cap_drop": [c.strip().upper() for c in source.get("VNM_NATIVE_CAP_DROP", "ALL").split(",") if c.strip()],
        "cpus": float(source.get("VNM_NATIVE_CPUS", "4"))
            if str(source.get("VNM_NATIVE_CPUS", "4")).replace(".", "", 1).isdigit() else 4.0,
        "default_resolution": source.get("VNM_NATIVE_RESOLUTION", "1280x720"),
        "library_dir": library_dir,
        "library_host_path": (source.get("VNM_NATIVE_LIBRARY_HOST_PATH") or "").strip(),
        "staging_host_path": (source.get("VNM_NATIVE_STAGING_HOST_PATH") or "").strip(),
        "library_volume": (source.get("VNM_NATIVE_LIBRARY_VOLUME") or "").strip(),
        "explicit_catalog": explicit_catalog,
        "catalog": validate_catalog(catalog, library_dir or "/library"),
    }


def parse_udp_port_range(value: str | None) -> tuple[int, int] | None:
    """Parse optional fixed host UDP port range 'lo-hi' (1024..65535, span <= 1024)."""
    text = (value or "").strip()
    if not text or "-" not in text:
        return None
    parts = text.split("-", 1)
    try:
        lo = int(parts[0].strip())
        hi = int(parts[1].strip())
    except ValueError:
        return None
    if not (1024 <= lo <= hi <= 65535):
        return None
    if hi - lo + 1 > 1024:
        return None
    return (lo, hi)
