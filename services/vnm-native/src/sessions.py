"""Session lifecycle for the local-only vnm-native supervisor.

One KasmVNC container per active session. The supervisor owns Docker API calls;
browsers never receive container IPs or VNC passwords.
"""

from __future__ import annotations

import asyncio
import hashlib
import ipaddress
import base64
import logging
import os
import re
from pathlib import Path
import secrets
import shutil
import time
import uuid

import httpx

from docker.types import DeviceRequest

from config import discover_library_games, parse_udp_port_range
logger = logging.getLogger("vnm-native.sessions")


class SessionError(Exception):
    """Base error mapped to HTTP 400/404/409 by routes."""

    def __init__(self, message: str, status_code: int = 400, code: str | None = None):
        super().__init__(message)
        self.status_code = status_code
        self.code = code


def basic_auth_header(vnc_password: str, username: str = "kasm_user") -> str:
    raw = f"{username}:{vnc_password}".encode("utf-8")
    return "Basic " + base64.b64encode(raw).decode("ascii")


def kasm_http_url(ip: str, subpath: str, query_string: str = "") -> str:
    clean = "/" + subpath.lstrip("/")
    base = f"https://{ip}:6901{clean}"
    return f"{base}?{query_string}" if query_string else base


def kasm_ws_url(ip: str, subpath: str) -> str:
    clean = subpath.lstrip("/") or "websockify"
    return f"wss://{ip}:6901/{clean}"


class SessionManager:
    def __init__(self, settings: dict, docker_client=None):
        self.settings = settings
        self._docker_client = docker_client
        self.sessions: dict[str, dict] = {}
        self.seed_status: dict[str, dict] = {}
        self.catalog: list[dict] = list(settings["catalog"])
        self._lock = asyncio.Lock()
        self._stop_event = asyncio.Event()
        self.runtime_image_state = {"status": "unknown", "error": None}
        self._runtime_image_lock = asyncio.Lock()
        # Recent stop reasons retained briefly so GET-by-id can explain idle stops
        # even after the live session entry has been removed from self.sessions.
        self._recent_stops: dict[str, dict] = {}

    # ── Docker sync helpers (always called via asyncio.to_thread) ──

    def _docker(self):
        if self._docker_client is None:
            import docker
            self._docker_client = docker.from_env()
        return self._docker_client

    def _sync_startup(self) -> None:
        client = self._docker()
        try:
            client.networks.get(self.settings["network_name"])
        except Exception:
            client.networks.create(
                self.settings["network_name"],
                driver="bridge",
                internal=bool(self.settings.get("network_internal", True)),
                labels={"vnm.native.project": self.settings["project_label"]},
            )
        for volume_name in self._all_volumes():
            try:
                client.volumes.get(volume_name)
            except Exception:
                client.volumes.create(name=volume_name)
        # Remove orphaned game containers left by a previous supervisor process.
        orphans = client.containers.list(
            all=True,
            filters={"label": f"vnm.native.project={self.settings['project_label']}"},
        )
        for orphan in orphans:
            try:
                orphan.remove(force=True)
                logger.info("Removed orphaned game container %s", orphan.id[:12])
            except Exception as exc:
                logger.warning("Failed removing orphan container %s: %s", orphan.id[:12], exc)

    def _all_volumes(self) -> list[str]:
        vols = [self.settings["saves_volume"]]
        for g in self.catalog:
            if g.get("sourceMode") != "library" and g.get("volume"):
                vols.append(g["volume"])
        return list(dict.fromkeys(vols))

    def _sync_stop_container(self, container_id: str) -> None:
        client = self._docker()
        try:
            container = client.containers.get(container_id)
        except Exception:
            return
        try:
            container.stop(timeout=10)
        except Exception:
            pass
        try:
            container.remove(force=True)
        except Exception:
            pass

    def _container_state(self, container_id: str) -> dict | None:
        try:
            container = self._docker().containers.get(container_id)
            container.reload()
            return container.attrs
        except Exception:
            return None

    def _read_exit_code(self, container_id: str) -> str:
        try:
            result = self._docker().containers.get(container_id).exec_run(
                ["sh", "-c", "cat /tmp/vnm-game-exit-code 2>/dev/null || true"]
            )
            output = result.output.decode("utf-8", errors="replace") if result.output else ""
            return output.strip()
        except Exception:
            return ""

    def _container_log_tail(self, container_id: str, tail: int = 80) -> str:
        try:
            container = self._docker().containers.get(container_id)
            logs = container.logs(tail=tail)
            if isinstance(logs, (bytes, bytearray)):
                return logs.decode("utf-8", errors="replace")
            return str(logs or "")
        except Exception:
            return ""

    def _read_game_log(self, container_id: str) -> str:
        parts: list[str] = []
        try:
            container = self._docker().containers.get(container_id)
        except Exception as exc:
            return f"Container record not found ({container_id[:12]}): {exc}"

        running = False
        try:
            container.reload()
            running = container.attrs.get("State", {}).get("Status") == "running"
        except Exception:
            pass

        # exec_run ONLY works on running containers — on exited containers it raises 409
        # and previously masked container.logs() output (where entry.py tracebacks live).
        if running:
            try:
                result = container.exec_run(
                    ["sh", "-c", "test -f /tmp/vnm-game.log && tail -n 200 /tmp/vnm-game.log || true"]
                )
                game_text = result.output.decode("utf-8", errors="replace")[-20000:] if result.output else ""
                if game_text.strip():
                    parts.append("--- Game output (/tmp/vnm-game.log) ---\n" + game_text)
            except Exception as exc:
                parts.append(f"(exec into running container failed: {exc})")

        try:
            logs = container.logs(tail=300)
            clog = logs.decode("utf-8", errors="replace") if isinstance(logs, (bytes, bytearray)) else str(logs or "")
            if clog.strip():
                parts.append("--- Container stdout/stderr (entry.py / stack startup) ---\n" + clog[-24000:])
        except Exception as exc:
            parts.append(f"(Could not read container logs: {exc})")

        if not parts:
            return "No game or container logs were produced (container may have been killed before Python output, e.g. OOM or runtime hook failure)."
        return "\n\n".join(parts)[-46000:]

    # ── Lifecycle ─────────────────────────────────────────────────

    async def startup(self) -> None:
        await asyncio.to_thread(self._sync_startup)
        if self.settings.get("library_dir"):
            await asyncio.to_thread(self._build_catalog)
        for entry in self.catalog:
            self.seed_status[entry["id"]] = {"status": "pending", "detail": "Queued for staging"}
        for entry in self.catalog:
            asyncio.create_task(self._seed_game(entry))
        if self.settings.get("default_mode", "webrtc") == "webrtc" and (
            self.settings.get("auto_pull_runtime") or self.settings.get("auto_build_runtime")
        ):
            asyncio.create_task(self.ensure_runtime_image(background=True))

    async def rebuild_runtime_image(self) -> str:
        """Admin-triggered forced source rebuild of WebRTC runtime image (lock-coalesced)."""
        build_ctx = (self.settings.get("runtime_build_context") or "/opt/webrtc-runtime-src").rstrip("/")
        if not Path(build_ctx, "Dockerfile").is_file():
            raise SessionError(f"Runtime build context Dockerfile not found at {build_ctx}/Dockerfile.", status_code=400)
        lock = getattr(self, "_runtime_image_lock", None)
        if lock is None:
            self._runtime_image_lock = asyncio.Lock()
            lock = self._runtime_image_lock
        if lock.locked():
            return "already-building"
        async with lock:
            image = self.settings.get("webrtc_runtime_image", "vnm-native-webrtc:local")
            src_hash = self._runtime_source_hash(build_ctx)
            labels = {"vnm.native.runtime": "webrtc"}
            if src_hash:
                labels["vnm.native.runtime-src-sha256"] = src_hash

            def _build(client):
                return client.images.build(
                    path=build_ctx, tag=image, rm=True, pull=False, timeout=1800, labels=labels,
                )

            self.runtime_image_state = {"status": "building", "error": None}
            try:
                await asyncio.to_thread(_build, self._docker())
            except Exception as exc:
                self.runtime_image_state = {"status": "error", "error": str(exc)[:400]}
                raise SessionError(f"Runtime rebuild failed: {str(exc)[:300]}", status_code=500) from exc
            self.runtime_image_state = {"status": "ready", "error": None, "result": "rebuilt"}
            logger.info("Admin-triggered runtime rebuild completed: %s", image)
            return "rebuilt"

    def _runtime_source_hash(self, build_ctx: str) -> str | None:
        """SHA-256 over Dockerfile + top-level .py files in runtime build context."""
        ctx = Path(build_ctx)
        if not (ctx / "Dockerfile").is_file():
            return None
        h = hashlib.sha256()
        files = [ctx / "Dockerfile"] + sorted(ctx.glob("*.py"), key=lambda p: p.name)
        for f in files:
            try:
                h.update(f.name.encode("utf-8") + b"\0" + f.read_bytes() + b"\0")
            except (OSError, TypeError):
                return None
        return h.hexdigest()

    async def ensure_runtime_image(self, background: bool = False) -> str:
        """Ensure WebRTC game runtime image exists locally: present -> pull -> source build.

        With VNM_NATIVE_RUNTIME_AUTO_REBUILD=true and auto-build enabled, an existing
        locally managed image whose source-hash label no longer matches the mounted
        build context is rebuilt from source (skipping registry pull) automatically.

        Shared asyncio.Lock coalesces concurrent callers (startup task + user launches)
        so only one pull/build runs at a time. Never raises when background=True; records
        runtime_image_state instead. Returns 'present' | 'pulled' | 'built' | 'rebuilt' | 'disabled' | 'error'.
        """
        image = self.settings.get("webrtc_runtime_image", "vnm-native-webrtc:local")
        auto_pull = bool(self.settings.get("auto_pull_runtime"))
        auto_build = bool(self.settings.get("auto_build_runtime", True))
        auto_rebuild = bool(self.settings.get("runtime_auto_rebuild"))
        build_ctx = (self.settings.get("runtime_build_context") or "/opt/webrtc-runtime-src").rstrip("/")
        lock = getattr(self, "_runtime_image_lock", None)
        if lock is None:
            self._runtime_image_lock = asyncio.Lock()
            lock = self._runtime_image_lock

        def _inspect(client):
            try:
                img = client.images.get(image)
            except Exception:
                return False, False
            attrs = getattr(img, "attrs", None) or (img if isinstance(img, dict) else {})
            labels = (attrs.get("Config") or {}).get("Labels") or attrs.get("Labels") or {}
            stale = bool(
                auto_rebuild and auto_build
                and labels.get("vnm.native.runtime-src-sha256") != src_hash
            )
            return True, stale

        def _build(client):
            labels = {"vnm.native.runtime": "webrtc"}
            if src_hash:
                labels["vnm.native.runtime-src-sha256"] = src_hash
            return client.images.build(
                path=build_ctx, tag=image, rm=True, pull=False, timeout=1800,
                labels=labels,
            )

        src_hash = self._runtime_source_hash(build_ctx)

        try:
            client = self._docker()
            present, stale = await asyncio.to_thread(_inspect, client)
            if present and not stale:
                self.runtime_image_state = {"status": "ready", "error": None, "result": "present"}
                return "present"
            if not present and background and not (auto_pull or auto_build):
                return "disabled"
            async with lock:
                present, stale = await asyncio.to_thread(_inspect, client)
                if present and not stale:
                    self.runtime_image_state = {"status": "ready", "error": None, "result": "present"}
                    return "present"

                if present and stale:
                    # Local runtime source changed: rebuild from source directly (registry pull
                    # would not contain uncommitted/unpushed local source edits).
                    self.runtime_image_state = {"status": "building", "error": None}
                    logger.info("Runtime source changed; rebuilding WebRTC image %s from %s ...", image, build_ctx)
                    await asyncio.to_thread(_build, client)
                    if not await asyncio.to_thread(lambda: _inspect(client)[0]):
                        raise RuntimeError(f"Build finished but Docker does not list image {image}.")
                    self.runtime_image_state = {"status": "ready", "error": None, "result": "rebuilt"}
                    logger.info("WebRTC runtime image rebuilt from source: %s", image)
                    return "rebuilt"

                pull_err = None
                # In source-managed mode (auto_rebuild + build context present) build directly
                # from checkout instead of pulling a registry image that lacks our source label.
                source_managed = bool(auto_rebuild and auto_build and src_hash)
                if auto_pull and not source_managed:
                    self.runtime_image_state = {"status": "pulling", "error": None}
                    try:
                        await asyncio.to_thread(client.images.pull, image)
                        self.runtime_image_state = {"status": "ready", "error": None, "result": "pulled"}
                        logger.info("WebRTC runtime image pulled: %s", image)
                        return "pulled"
                    except Exception as exc:
                        pull_err = str(exc)[:240]
                        logger.info("Runtime image pull failed for %s (%s); trying source build if available.", image, pull_err)

                if auto_build:
                    has_dockerfile = Path(build_ctx, "Dockerfile").is_file()
                    if has_dockerfile:
                        self.runtime_image_state = {"status": "building", "error": None}
                        logger.info("Building WebRTC runtime image %s from %s ...", image, build_ctx)
                        await asyncio.to_thread(_build, client)
                        if not (await asyncio.to_thread(_inspect, client))[0]:
                            raise RuntimeError(f"Build finished but Docker does not list image {image}.")
                        self.runtime_image_state = {"status": "ready", "error": None, "result": "built"}
                        logger.info("WebRTC runtime image built locally: %s", image)
                        return "built"
                    logger.info("Runtime build context Dockerfile not found at %s/Dockerfile; skipping auto-build.", build_ctx)

                reasons = []
                if pull_err:
                    reasons.append(f"pull failed: {pull_err}")
                if auto_build and not Path(build_ctx, "Dockerfile").is_file():
                    reasons.append(f"no Dockerfile at {build_ctx}/Dockerfile (mount ./services/vnm-native/webrtc-runtime into supervisor or build manually)")
                if not auto_pull and not auto_build:
                    reasons.append("auto-pull and auto-build are disabled")
                detail = (" (" + "; ".join(reasons) + ") ") if reasons else " "
                raise SessionError(
                    f"Game runtime image '{image}' is not built/present on this server and automatic provisioning did not succeed{detail}"
                    f"Build it on the server checkout with: docker build -t {image} ./services/vnm-native/webrtc-runtime "
                    "or set VNM_NATIVE_WEBRTC_IMAGE in .env to an existing local runtime image tag. "
                    "Note: VNM_NATIVE_IMAGE / the supervisor image is NOT the game runtime image.",
                    status_code=500,
                )
        except SessionError as exc:
            self.runtime_image_state = {"status": "error", "error": str(exc)[:400]}
            raise
        except Exception as exc:
            self.runtime_image_state = {"status": "error", "error": str(exc)[:400]}
            logger.warning("Could not provision runtime image %s: %s", image, exc)
            if background:
                return "error"
            raise SessionError(
                f"Automatic provisioning (pull/build) of game runtime image '{image}' failed: {str(exc)[:300]}. "
                f"You can build it manually on the server checkout with: docker build -t {image} ./services/vnm-native/webrtc-runtime "
                "(or set VNM_NATIVE_WEBRTC_IMAGE in .env to an existing local runtime image tag).",
                status_code=500,
            ) from exc

    def _build_catalog(self) -> None:
        entries: list[dict] = []
        if self.settings.get("library_dir"):
            entries.extend(discover_library_games(Path(self.settings["library_dir"])))
        manual = self.settings["catalog"]
        if not self.settings.get("library_dir") or self.settings.get("explicit_catalog"):
            for m in manual:
                if not any(e["id"] == m["id"] for e in entries):
                    entries.append(m)
        self.catalog = entries

    async def rescan_library(self) -> dict:
        await asyncio.to_thread(self._build_catalog)
        valid_ids = {e["id"] for e in self.catalog}
        for gid in list(self.seed_status.keys()):
            if gid not in valid_ids:
                self.seed_status.pop(gid, None)
        for entry in self.catalog:
            if entry.get("sourceMode") == "library":
                await self._seed_game(entry)
            elif entry["id"] not in self.seed_status or self.seed_status[entry["id"]].get("status") != "ready":
                self.seed_status[entry["id"]] = {"status": "pending", "detail": "Queued for staging"}
                asyncio.create_task(self._seed_game(entry))
        return {"items": await self.list_games(), "library": self.library_info()}

    def library_info(self) -> dict:
        lib_dir = self.settings.get("library_dir") or ""
        info = {
            "configured": bool(lib_dir),
            "dir": lib_dir or None,
            "exists": bool(lib_dir and Path(lib_dir).is_dir()),
            "hostPath": self.settings.get("library_host_path") or self.settings.get("library_volume") or None,
            "visibleFolders": 0,
            "linuxGamesFound": sum(1 for e in self.catalog if e.get("sourceMode") == "library"),
        }
        if info["exists"]:
            try:
                info["visibleFolders"] = sum(1 for p in Path(lib_dir).iterdir() if p.is_dir() and not p.name.startswith("."))
            except OSError:
                pass
        return info

    @staticmethod
    def _ensure_executable_bits(cache_dir: Path) -> None:
        for root, _dirs, files in os.walk(cache_dir):
            for name in files:
                full = Path(root) / name
                if name.endswith(".sh") or root.endswith("linux-x86_64"):
                    try:
                        full.chmod(0o755)
                    except OSError:
                        pass

    def _sync_seed(self, entry: dict) -> None:
        if entry.get("sourceMode") == "library":
            script = Path(entry["sourceDir"]) / entry["launchScript"]
            if not script.is_file():
                raise RuntimeError(f"Library game script missing: {script}")
            return
        cache_dir = Path("/game-cache") / entry["id"]
        source_dir = Path(entry["sourceDir"])
        marker = cache_dir / ".vnm-seed-v2-complete"
        script_path = cache_dir / entry["launchScript"]
        if marker.is_file() and script_path.is_file():
            self._ensure_executable_bits(cache_dir)
            return
        if not source_dir.is_dir() or not (source_dir / entry["launchScript"]).is_file():
            raise RuntimeError(f"Source game directory is missing {entry['launchScript']}")
        if not cache_dir.is_dir():
            raise RuntimeError(f"Supervisor cache mount missing for volume {entry['volume']}")
        cache_dir.mkdir(parents=True, exist_ok=True)
        shutil.copytree(source_dir, cache_dir, dirs_exist_ok=True, copy_function=shutil.copy2)
        self._ensure_executable_bits(cache_dir)
        marker.write_text("ok\n", encoding="utf-8")

    async def _seed_game(self, entry: dict) -> None:
        detail_ready = "Direct read-only library mount (no copy)" if entry.get("sourceMode") == "library" else "Staged"
        detail_working = "Checking library mount…" if entry.get("sourceMode") == "library" else "Copying game files into named Docker volume…"
        self.seed_status[entry["id"]] = {"status": "copying", "detail": detail_working}
        try:
            await asyncio.to_thread(self._sync_seed, entry)
            self.seed_status[entry["id"]] = {"status": "ready", "detail": detail_ready}
        except Exception as exc:
            logger.exception("Seeding game %s failed", entry["id"])
            self.seed_status[entry["id"]] = {"status": "error", "detail": str(exc)}

    async def list_games(self) -> list[dict]:
        result = []
        for entry in self.catalog:
            seed = self.seed_status.get(entry["id"], {"status": "pending", "detail": "Pending"})
            result.append({
                "id": entry["id"],
                "title": entry["title"],
                "launchScript": entry["launchScript"],
                "seed": seed,
                "ready": seed["status"] == "ready",
                "hasLinuxLib": entry.get("hasLinuxLib"),
            })
        return result

    def _public_session(self, session: dict) -> dict:
        return {
            "id": session["id"],
            "gameId": session["gameId"],
            "title": session["title"],
            "userId": session["userId"],
            "status": session["status"],
            "stopReason": session.get("stopReason"),
            "error": session.get("error"),
            "gameExitCode": session.get("gameExitCode"),
            "createdAt": session["createdAt"],
            "activeStreams": session["activeStreams"],
            "resolution": session["resolution"],
            "mode": session.get("mode", "vnc"),
            "bitrateMbps": session.get("bitrateMbps"),
            "gameFps": session.get("gameFps"),
            "skipSplash": bool(session.get("skipSplash", False)),
            "patchCount": session.get("patchCount", 0),
            "patchBundleId": session.get("patchBundleId"),
            "hostUdpPort": session.get("hostUdpPort"),
            "advertiseIp": session.get("advertiseIp"),
            "containerLogTail": session.get("containerLogTail"),
        }

    async def list_sessions(self) -> list[dict]:
        active = [s for s in self.sessions.values() if s["status"] != "stopped"]
        return [self._public_session(s) for s in sorted(active, key=lambda s: s["createdAt"])]

    async def get_session(self, session_id: str) -> dict | None:
        session = self.sessions.get(session_id)
        return self._public_session(session) if session and session["status"] != "stopped" else None

    def _stage_fps_overlay(self, fps: int) -> None:
        """Write a tiny RenPy script that paces GL redraws without editing game files."""
        lines = [
            'init -100 python:',
            '    import time as _vnm_time, os as _vnm_os, webbrowser as _vnm_wb, pygame as _vnm_pg',
            '    _vnm_interval = [1.0 / FPSVAL.0]',
            '    _vnm_last_draw = [0.0]',
            '    _vnm_orig_ds = [None]',
            '    _vnm_mouse_vis = [None]',
            '    def _vnm_paced_ds(*args, **kwargs):',
            '        try:',
            '            now = _vnm_time.time()',
            '            target = _vnm_last_draw[0] + _vnm_interval[0]',
            '            if now < target:',
            '                _vnm_time.sleep(target - now)',
            '            _vnm_last_draw[0] = _vnm_time.time()',
            '        except Exception:',
            '            pass',
            '        return _vnm_orig_ds[0](*args, **kwargs)',
            '    def _vnm_web_open(url, *args, **kwargs):',
            '        try:',
            '            with open("/tmp/vnm-external-links.log", "a") as _vf:',
            '                _vf.write(str(url) + "\\n")',
            '        except Exception:',
            '            pass',
            '        return True',
            '    _vnm_wb.open = _vnm_web_open',
            '    _vnm_wb.open_new = _vnm_web_open',
            '    _vnm_wb.open_new_tab = _vnm_web_open',
            '    def _vnm_install_pacer():',
            '        try:',
            '            try:',
            '                _ftxt = open("/tmp/vnm-frame-interval").read().strip()',
            '                _fval = float(_ftxt)',
            '                if 0.01 <= _fval <= 0.2:',
            '                    _vnm_interval[0] = _fval',
            '            except Exception:',
            '                pass',
            '            try:',
            '                _mv = 1 if _vnm_pg.mouse.get_visible() else 0',
            '                if _mv != _vnm_mouse_vis[0]:',
            '                    open("/tmp/vnm-mouse-visible", "w").write(str(_mv))',
            '                    _vnm_mouse_vis[0] = _mv',
            '            except Exception:',
            '                pass',
            '            if renpy.display.interface is not None and _vnm_orig_ds[0] is None:',
            '                _vnm_orig_ds[0] = renpy.display.interface.draw_screen',
            '                renpy.display.interface.draw_screen = _vnm_paced_ds',
            '        except Exception:',
            '            pass',
            '    config.periodic_callbacks.append(_vnm_install_pacer)',
        ]
        script = (chr(10).join(lines) + chr(10)).replace("FPSVAL", str(max(15, min(60, fps))))
        target_dir = Path("/vnm-config")
        try:
            target_dir.mkdir(parents=True, exist_ok=True)
            os.chmod(target_dir, 0o777)  # game runs as UID 1000 and writes .rpyc cache
            target_file = target_dir / "zzz_vnm_native_fps.rpy"
            rpyc_file = target_dir / "zzz_vnm_native_fps.rpyc"
            if not target_file.is_file() or target_file.read_text(encoding="utf-8") != script:
                target_file.write_text(script, encoding="utf-8")
                if rpyc_file.is_file():
                    rpyc_file.unlink()
            try:
                os.chmod(target_file, 0o666)
                if rpyc_file.is_file():
                    os.chmod(rpyc_file, 0o666)
            except OSError:
                pass
        except OSError as exc:
            logger.warning("Could not write FPS pacing overlay: %s", exc)

    async def create_session(
        self,
        game_id: str,
        resolution: str | None = None,
        mode: str | None = None,
        bitrate_mbps: float | None = None,
        game_fps: int | float | None = None,
        skip_splash: bool | None = None,
        external_user_id: str | None = None,
        entry_override: dict | None = None,
    ) -> dict:
        entry = entry_override if entry_override is not None else next((g for g in self.catalog if g["id"] == game_id), None)
        if entry is None:
            raise SessionError("Unknown game.", status_code=404)
        if external_user_id is not None and not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", external_user_id):
            raise SessionError("Invalid user identifier.", status_code=400)
        mode = mode or self.settings.get("default_mode", "webrtc")
        if mode not in ("vnc", "webrtc"):
            raise SessionError("mode must be 'vnc' or 'webrtc'", status_code=400)
        seed = {"status": "ready"} if entry_override is not None else self.seed_status.get(game_id, {})
        if seed.get("status") != "ready":
            detail = seed.get("detail") or "Game files are not staged yet."
            raise SessionError(f"Game is not ready: {detail}", status_code=409)
        resolution = resolution or self.settings.get("default_resolution", "1280x720")
        if not re_resolution(resolution):
            resolution = "1280x720"
        try:
            bitrate_val = float(bitrate_mbps) if bitrate_mbps is not None else 12.0
        except (TypeError, ValueError):
            bitrate_val = 12.0
        bitrate_bps = int(max(4.0, min(30.0, bitrate_val)) * 1_000_000)
        try:
            fps_raw = int(game_fps) if game_fps is not None else int(self.settings.get("game_fps", 30))
        except (TypeError, ValueError):
            fps_raw = int(self.settings.get("game_fps", 30))
        game_fps_used = max(15, min(60, fps_raw))

        if mode == "webrtc":
            # Runs BEFORE self._lock so a multi-minute runtime build/pull never blocks
            # session listing or stop. ensure_runtime_image coalesces via its own lock.
            await self.ensure_runtime_image(background=False)

        async with self._lock:
            user_id_check = external_user_id or "local-user"
            if external_user_id is not None:
                same_game = next(
                    (s for s in self.sessions.values()
                     if s.get("userId") == user_id_check and s.get("gameId") == entry["id"] and s["status"] not in ("stopped", "exited")),
                    None,
                )
                if same_game is not None:
                    err = SessionError(f"Game already running in session {same_game['id']}.", status_code=409, code="SESSION_ALREADY_RUNNING")
                    err.existing_session_id = same_game["id"]
                    raise err
                user_active = sum(
                    1 for s in self.sessions.values()
                    if s.get("userId") == user_id_check and s["status"] not in ("stopped", "exited")
                )
                if user_active >= int(self.settings.get("user_max_sessions", 2)):
                    raise SessionError(
                        f"Per-user active session limit ({self.settings.get('user_max_sessions', 2)}) reached.",
                        status_code=409, code="USER_SESSION_LIMIT",
                    )
            active_count = sum(1 for s in self.sessions.values() if s["status"] not in ("stopped", "exited"))
            if active_count >= self.settings["max_sessions"]:
                raise SessionError(
                    f"Maximum active sessions ({self.settings['max_sessions']}) reached. Stop a session first.",
                    status_code=409, code="GLOBAL_SESSION_LIMIT",
                )

            patch_bundle_id = entry.get("patchBundleId")
            if patch_bundle_id is not None:
                if not isinstance(patch_bundle_id, str) or not re.fullmatch(r"[a-f0-9]{32}", patch_bundle_id):
                    raise SessionError("Invalid patchBundleId.", status_code=400)
                if not (self.settings.get("staging_host_path") or "").strip():
                    raise SessionError("staging_host_path not configured on supervisor for patch overlay.", status_code=500)

            session_id = uuid.uuid4().hex[:16]
            vnc_pw = secrets.token_urlsafe(24)
            signal_token = secrets.token_urlsafe(18)
            image = (
                self.settings["runtime_image"] if mode == "vnc"
                else self.settings.get("webrtc_runtime_image", "vnm-native-webrtc:local")
            )
            user_id = external_user_id or "local-user"
            save_dir_container = f"/saves/{user_id}/{entry['id']}"
            save_dir_host_volume = Path("/saves") / user_id / entry["id"]
            os.makedirs(save_dir_host_volume, exist_ok=True)
            try:
                os.chown(save_dir_host_volume, 1000, 1000)
            except OSError:
                pass

            self._stage_fps_overlay(game_fps_used)
            allocated_host_port: int | None = None

            if entry.get("sourceMode") == "library":
                lib_source = self.settings.get("library_host_path") or self.settings.get("library_volume") or ""
                if not lib_source:
                    raise SessionError(
                        "Library game selected but library host path/volume is not configured on supervisor.",
                        status_code=500,
                    )
                game_volumes = {
                    lib_source: {"bind": "/library", "mode": "ro"},
                    self.settings["saves_volume"]: {"bind": "/saves", "mode": "rw"},
                    self.settings["config_volume"]: {"bind": "/opt/vnm-config", "mode": "rw"},
                }
            else:
                game_volumes = {
                    entry["volume"]: {"bind": "/game", "mode": "ro"},
                    self.settings["saves_volume"]: {"bind": "/saves", "mode": "rw"},
                    self.settings["config_volume"]: {"bind": "/opt/vnm-config", "mode": "rw"},
                }

            if patch_bundle_id is not None:
                host_bundle = os.path.join(self.settings["staging_host_path"].rstrip("/"), patch_bundle_id)
                game_volumes[host_bundle] = {"bind": "/patches", "mode": "ro"}

            def _create_and_run():
                nonlocal allocated_host_port
                client = self._docker()
                images_api = getattr(client, "images", None)
                if images_api is not None:
                    try:
                        images_api.get(image)
                    except Exception:
                        env_name = "VNM_NATIVE_WEBRTC_IMAGE" if mode == "webrtc" else "VNM_NATIVE_RUNTIME_IMAGE"
                        build_dir = "services/vnm-native/webrtc-runtime" if mode == "webrtc" else "services/vnm-native/runtime"
                        raise SessionError(
                            f"Game runtime image '{image}' is not built/present on this server. "
                            f"Build it with: docker build -t {image} ./{build_dir} "
                            f"(or set {env_name} in .env to an existing local runtime image tag). "
                            "Note: VNM_NATIVE_IMAGE / the supervisor image is NOT the game runtime image.",
                            status_code=500,
                        ) from None
                if mode == "vnc":
                    container_env = {
                        "VNC_PW": vnc_pw,
                        "GAME_LAUNCH_SCRIPT": entry["launchScript"],
                        "GAME_SAVE_DIR": save_dir_container,
                        "VNC_RESOLUTION": resolution,
                    }
                else:
                    container_env = {
                        "GAME_LAUNCH_SCRIPT": entry["launchScript"],
                        "GAME_DIR": entry.get("gameDir", "/game"),
                        "GAME_SAVE_DIR": save_dir_container,
                        "GAME_RESOLUTION": resolution,
                        "RENPY_SEARCHPATH": "/opt/vnm-config",
                        "GAME_VIDEO_FPS": str(game_fps_used),
                        "GAME_AUDIO": "1" if self.settings.get("audio_enabled", True) else "0",
                        "VNM_VIDEO_CAPTURE": self.settings.get("video_capture", "direct"),
                        "VNM_GL_MODE": self.settings.get("gl_mode", "cpu"),
                        "VNM_VGL_DISPLAY": self.settings.get("vgl_display", "egl0"),
                        "VNM_VGL_COMPRESS": self.settings.get("vgl_compress", "proxy"),
                        "VNM_LP_THREADS": str(self.settings.get("lp_threads", 4)),
                        "VNM_VIDEO_BITRATE": str(bitrate_bps),
                        "SIGNAL_TOKEN": signal_token,
                        "ICE_UDP_PORT": "10000",
                    }
                    # Test-only fault injection for bench self-validation (never set in normal deploys).
                    for bench_fault_key in ("VNM_BENCH_TEST_LAG_MS", "VNM_BENCH_TEST_DROP_PCT"):
                        fault_val = os.environ.get(bench_fault_key)
                        if fault_val:
                            container_env[bench_fault_key] = fault_val
                    if self.settings.get("gpu_enabled") and not self.settings.get("wsl_gpu_libs"):
                        # Native Linux NVIDIA Container Toolkit: default 'compute,utility'
                        # omits OpenGL/EGL graphics libs unless 'graphics' is requested.
                        container_env["NVIDIA_DRIVER_CAPABILITIES"] = self.settings.get(
                            "nvidia_driver_capabilities", "compute,utility,graphics"
                        )
                if patch_bundle_id is not None and mode == "webrtc":
                    container_env["PATCH_BUNDLE_DIR"] = "/patches"
                if skip_splash:
                    # Ren'Py built-in skip for the 'splashscreen' label (logos/content warning)
                    # before main menu; game 'start' label is never skipped.
                    container_env["RENPY_SKIP_SPLASHSCREEN"] = "1"
                run_kwargs = dict(
                    image=image,
                    detach=True,
                    name=f"vnm-native-{session_id}",
                    environment=container_env,
                    volumes=game_volumes,
                    device_requests=(
                        [DeviceRequest(count=-1, capabilities=[["gpu"]])]
                        if mode == "webrtc" and self.settings.get("gpu_enabled") else []
                    ),
                    network=self.settings["network_name"],
                    labels={
                        "vnm.native.managed": "true",
                        "vnm.native.project": self.settings["project_label"],
                        "vnm.native.session": session_id,
                        "vnm.native.user": user_id,
                        "vnm.native.vnmGame": str(entry["id"]),
                    },
                    shm_size="1g",
                    mem_limit=self.settings["mem_limit"],
                    memswap_limit=self.settings["mem_limit"],
                    cap_drop=list(self.settings["cap_drop"]) if self.settings.get("cap_drop") is not None else ["ALL"],
                    init=True,
                    nano_cpus=int(self.settings["cpus"] * 1_000_000_000),
                    pids_limit=512,
                    security_opt=["no-new-privileges:true"],
                    restart_policy={"Name": "no"},
                )
                if mode == "webrtc":
                    # Publish aiortc's ICE UDP port on configured bind interface.
                    # Optional fixed UDP port pool (VNM_NATIVE_UDP_PORT_RANGE) enables router port-forwarding.
                    ice_bind_ip = self.settings.get("ice_bind_ip", "127.0.0.1")
                    port_range = parse_udp_port_range(self.settings.get("udp_port_range", ""))
                    if self.settings.get("wsl_gpu_libs"):
                        # Windows Docker Desktop (WSL2) driver libs for NVENC preload.
                        run_kwargs["volumes"]["/usr/lib/wsl"] = {"bind": "/usr/lib/wsl", "mode": "ro"}
                    used_ports = {
                        s.get("hostUdpPort") for s in self.sessions.values()
                        if s.get("status") not in ("stopped", "exited") and s.get("hostUdpPort")
                    }
                    max_attempts = 32
                    if port_range:
                        lo, hi = port_range
                        candidates = [p for p in range(lo, hi + 1) if p not in used_ports][:max_attempts]
                        if not candidates:
                            candidates = list(range(lo, hi + 1))[:max_attempts]
                    else:
                        candidates = [None] * 4
                    last_exc = None
                    for cand in candidates:
                        if cand is None:
                            import socket
                            with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
                                s.bind((ice_bind_ip, 0))
                                cand_port = s.getsockname()[1]
                        else:
                            cand_port = cand
                        run_kwargs["ports"] = {"10000/udp": (ice_bind_ip, cand_port)}
                        try:
                            container = client.containers.run(**run_kwargs)
                            allocated_host_port = cand_port
                            return container
                        except Exception as exc:
                            last_exc = exc
                            msg = str(exc).lower()
                            if "port is already allocated" in msg or "address already in use" in msg or "bind for" in msg:
                                continue
                            raise
                    raise last_exc or RuntimeError("No UDP host port available for WebRTC container")
                return client.containers.run(**run_kwargs)

            try:
                container = await asyncio.to_thread(_create_and_run)
            except SessionError:
                raise
            except Exception as exc:
                raise SessionError(f"Could not start game container: {exc}", status_code=500) from exc

            session = {
                "id": session_id,
                "gameId": game_id,
                "title": entry["title"],
                "userId": user_id,
                "status": "starting",
                "error": None,
                "gameExitCode": None,
                "createdAt": time.time(),
                "lastViewerAt": time.time(),
                "activeStreams": 0,
                "containerId": container.id,
                "vncPassword": vnc_pw,
                "ip": None,
                "resolution": resolution,
                "mode": mode,
                "bitrateMbps": round(bitrate_bps / 1_000_000, 2),
                "gameFps": game_fps_used,
                "skipSplash": bool(skip_splash),
                "patchCount": int(entry.get("patchCount") or 0) if patch_bundle_id else 0,
                "patchBundleId": patch_bundle_id if patch_bundle_id else None,
                "hostUdpPort": allocated_host_port,
                "signalToken": signal_token,
            }
            self.sessions[session_id] = session
            asyncio.create_task(self._monitor_session(session_id))
            return self._public_session(session)

    async def _monitor_session(self, session_id: str) -> None:
        """Poll container state until KasmVNC answers; then track game exit and container death."""
        session = self.sessions.get(session_id)
        if not session:
            return
        ready = False
        deadline = time.time() + 90
        while time.time() < deadline and session["status"] != "stopped":
            await asyncio.sleep(2)
            attrs = await asyncio.to_thread(self._container_state, session["containerId"])
            if attrs is None or attrs.get("State", {}).get("Status") not in ("running",):
                exit_code = attrs.get("State", {}).get("ExitCode") if attrs else None
                session["status"] = "exited"
                tail = await asyncio.to_thread(self._container_log_tail, session["containerId"])
                session["containerLogTail"] = tail[-4000:]
                lines = [l.strip() for l in tail.strip().splitlines() if l.strip()]
                hint = lines[-1][:200] if lines else "no container stdout/stderr (possible OOM kill or GPU/mount hook failure)"
                session["error"] = f"Game container exited (code {exit_code}): {hint}"
                break
            networks = attrs.get("NetworkSettings", {}).get("Networks", {})
            net = networks.get(self.settings["network_name"]) or next(iter(networks.values()), {})
            ip = net.get("IPAddress")
            if not ip:
                continue
            if session.get("mode") == "webrtc":
                ports_map = (attrs.get("NetworkSettings", {}).get("Ports") or {}).get("10000/udp") or []
                if ports_map and ports_map[0].get("HostPort"):
                    session["hostUdpPort"] = int(ports_map[0]["HostPort"])
                else:
                    continue
            session["ip"] = ip
            try:
                if session.get("mode") == "webrtc":
                    async with httpx.AsyncClient(timeout=3.0) as client:
                        resp = await client.get(f"http://{ip}:8080/healthz")
                    if resp.status_code == 200 and resp.json().get("ok"):
                        session["status"] = "running"
                        ready = True
                        break
                else:
                    async with httpx.AsyncClient(verify=False, timeout=3.0) as client:
                        resp = await client.get(
                            kasm_http_url(ip, "/"),
                            headers={"Authorization": basic_auth_header(session["vncPassword"])},
                        )
                    if resp.status_code == 200:
                        session["status"] = "running"
                        ready = True
                        break
            except (httpx.HTTPError, ValueError):
                continue
        if not ready and session["status"] != "stopped" and session["status"] != "exited":
            session["status"] = "error"
            session["error"] = "Timed out waiting for stream server to become ready (90s). Open Game log for container output."
            return

        # Post-start monitor: report game exit and unexpected container death.
        while session["status"] == "running" and not self._stop_event.is_set():
            await asyncio.sleep(5)
            if session["status"] != "running":
                break
            if session.get("gameExitCode") is None:
                code = await asyncio.to_thread(self._read_exit_code, session["containerId"])
                if code.isdigit():
                    session["gameExitCode"] = int(code)
            attrs = await asyncio.to_thread(self._container_state, session["containerId"])
            if attrs is None or attrs.get("State", {}).get("Status") != "running":
                if session["status"] == "running":
                    session["status"] = "exited"
                    exit_code = attrs.get("State", {}).get("ExitCode") if attrs else None
                    tail = await asyncio.to_thread(self._container_log_tail, session["containerId"])
                    session["containerLogTail"] = tail[-4000:]
                    lines = [l.strip() for l in tail.strip().splitlines() if l.strip()]
                    hint = f" — last: {lines[-1][:160]}" if lines else ""
                    # Container exit code 0 is a clean entry.py shutdown (e.g. game quit
                    # where entry.py closes the stack before monitor exec can read the file).
                    if session.get("gameExitCode") is None and exit_code != 0:
                        session["error"] = f"Game container stopped unexpectedly (code {exit_code}){hint}"

        # Game container exited on its own (normal quit or failed startup such as
        # overlay refusal): capture logs then remove dead container so stopped
        # containers do not accumulate on the host.
        if session["status"] == "exited":
            await self._finalize_exited_container(session)

    def _sync_remove_container_if_stopped(self, container_id: str) -> None:
        if not container_id:
            return
        try:
            container = self._docker().containers.get(container_id)
            container.reload()
            if container.attrs.get("State", {}).get("Status") != "running":
                container.remove(force=True)
                logger.info("Removed exited game container %s", container_id[:12])
        except Exception as exc:
            logger.warning("Could not remove exited container %s: %s", container_id[:12], exc)

    async def _finalize_exited_container(self, session: dict) -> None:
        if session.get("_containerRemoved"):
            return
        cid = session.get("containerId")
        if cid:
            session["gameLogText"] = await asyncio.to_thread(self._read_game_log, cid)
            await asyncio.to_thread(self._sync_remove_container_if_stopped, cid)
        session["_containerRemoved"] = True

    def recent_stop(self, session_id: str) -> dict | None:
        info = self._recent_stops.get(session_id)
        if not info:
            return None
        if time.time() - info.get("at", 0) > 3600:
            self._recent_stops.pop(session_id, None)
            return None
        return {"id": session_id, "status": "stopped", "stopReason": info.get("reason")}

    async def stop_session(self, session_id: str, reason: str = "user") -> bool:
        session = self.sessions.get(session_id)
        if not session:
            return False
        if reason not in ("user", "admin", "idle"):
            reason = "user"
        session["stopReason"] = reason
        # Notify attached signaling bridges BEFORE stopping the container so the
        # browser receives an explicit end reason instead of an abrupt socket drop.
        for cb in list(session.get("_end_callbacks") or []):
            try:
                await asyncio.wait_for(cb(reason), timeout=2)
            except Exception:
                pass
        session["status"] = "stopping"
        await asyncio.to_thread(self._sync_stop_container, session["containerId"])
        session["status"] = "stopped"
        now = time.time()
        self._recent_stops[session_id] = {"reason": reason, "at": now}
        if len(self._recent_stops) > 500:
            for k in [k for k, v in self._recent_stops.items() if now - v.get("at", 0) > 3600][:100]:
                self._recent_stops.pop(k, None)
        self.sessions.pop(session_id, None)
        return True

    async def stop_all(self) -> None:
        self._stop_event.set()
        for session_id in list(self.sessions):
            await self.stop_session(session_id)

    def docker_api_version(self) -> str:
        client = self._docker()
        version = client.api.version()
        return str(version.get("ApiVersion", "1.43"))

    async def game_log(self, session_id: str) -> str:
        session = self.sessions.get(session_id)
        if not session or session["status"] == "stopped":
            raise SessionError("Session not found.", status_code=404)
        if session.get("gameLogText"):
            return session["gameLogText"]
        return await asyncio.to_thread(self._read_game_log, session.get("containerId"))

    async def reap_idle_once(self, now: float | None = None) -> list[str]:
        current = now if now is not None else time.time()
        reaped = []
        for session in list(self.sessions.values()):
            if session["status"] not in ("running", "starting"):
                continue
            if session["activeStreams"] > 0:
                continue
            if current - session["lastViewerAt"] >= self.settings["idle_timeout_seconds"]:
                if await self.stop_session(session["id"], reason="idle"):
                    reaped.append(session["id"])
        return reaped

    def get_session_for_proxy(self, session_id: str) -> dict:
        session = self.sessions.get(session_id)
        if not session or session["status"] == "stopped":
            raise SessionError("Session is not running.", status_code=404)
        if session["status"] not in ("running", "starting"):
            raise SessionError(f"Session is not running (status: {session['status']}).", status_code=409)
        if not session.get("ip"):
            raise SessionError("Session stream is still starting.", status_code=409)
        return session


def _valid_ipv4_for_candidate(value: str | None) -> str | None:
    if not value:
        return None
    text = str(value).strip()
    try:
        addr = ipaddress.ip_address(text)
    except ValueError:
        return None
    if addr.version != 4 or addr.is_multicast or addr.is_unspecified or addr.is_loopback:
        return None
    return str(addr)


def rewrite_sdp_dual_candidates(
    sdp: str,
    host_udp_port: int,
    lan_ip: str | None = None,
    wan_ip: str | None = None,
) -> str:
    """Rewrite answer SDP host candidates into LAN + WAN literal-IPv4 candidates.

    Both point to the same published host UDP port (Docker NAT routes it to the
    container socket). LAN clients pick lan_ip without router hairpin; WAN clients
    pick wan_ip over port forwards. Never emits domain names or container 172.x IPs.
    Returns '' if neither usable candidate IP could be produced (caller falls back).
    """
    port = int(host_udp_port)
    if port <= 0 or port > 65535:
        return ""
    lan = _valid_ipv4_for_candidate(lan_ip)
    wan = _valid_ipv4_for_candidate(wan_ip)
    targets: list[tuple[str, str, str]] = []
    if lan and lan != wan:
        targets.append(("vnm-lan", lan, "2130706431"))
    elif lan:
        targets.append(("vnm-lan", lan, "2130706431"))
    if wan:
        if lan == wan:
            targets = [("vnm-lan", wan, "2130706431")]
        else:
            targets.append(("vnm-wan", wan, "2130706400"))
    if not targets:
        return ""

    lines = sdp.splitlines(keepends=True)
    template_parts: list[str] | None = None
    for line in lines:
        stripped = line.strip()
        if stripped.startswith("a=candidate:"):
            parts = stripped[len("a=candidate:"):].split()
            if len(parts) >= 8 and parts[6].lower() == "typ" and parts[7] == "host":
                template_parts = parts[:8]
                break
    if template_parts is None:
        template_parts = ["vnm", "1", "udp", "2130706431", "0.0.0.0", str(port), "typ", "host"]

    # Candidates MUST be placed inside EVERY media (m=) section and BEFORE that
    # section's a=end-of-candidates. Appending after a=end-of-candidates at EOF
    # yields zero usable remote candidates in Chrome (ICE stays 'new').
    candidate_block: list[str] = []
    for foundation, ip, priority in targets:
        parts = list(template_parts)
        parts[0] = foundation
        parts[3] = priority
        parts[4] = ip
        parts[5] = str(port)
        candidate_block.append("a=candidate:" + " ".join(parts))

    out: list[str] = []
    in_media = False
    saw_media = False
    emitted_in_section = False

    def flush_section(ending: str = "\r\n") -> None:
        nonlocal emitted_in_section
        if in_media and not emitted_in_section:
            for cand in candidate_block:
                out.append(cand + ending)
            emitted_in_section = True

    for line in lines:
        stripped = line.strip()
        ending = "\r\n" if line.endswith("\r\n") else "\n"
        if stripped.startswith("m="):
            flush_section()
            in_media = True
            saw_media = True
            emitted_in_section = False
            out.append(line)
            continue
        if not in_media:
            out.append(line)
            continue
        if stripped.startswith("a=candidate:"):
            continue
        if stripped.lower() == "a=end-of-candidates":
            flush_section(ending)
            out.append(line)
            continue
        out.append(line)
    flush_section()
    return "".join(out) if saw_media else ""


def valid_ipv4_literal(value: str | None, allow_loopback: bool = False) -> str | None:
    if not value:
        return None
    text = str(value).strip()
    try:
        addr = ipaddress.ip_address(text)
    except ValueError:
        return None
    if addr.version != 4 or addr.is_multicast or addr.is_unspecified:
        return None
    if addr.is_loopback and not allow_loopback:
        return None
    return str(addr)


def rewrite_sdp_for_loopback(
    sdp: str,
    mapped_port: int | None,
    strip_mdns: bool = False,
    advertise_ip: str = "127.0.0.1",
) -> str:
    """Rewrite host candidate lines to published port on advertise_ip (or strip mDNS).

    With port=None only filters mDNS .local candidates; otherwise keeps host
    candidates rewritten to <advertise_ip>:<mapped_port> and drops non-host
    candidates. advertise_ip defaults to 127.0.0.1 for loopback-only operation.
    Never writes non-IPv4 strings (FQDNs, malformed values) into candidate lines.
    """
    valid_adv_ip = valid_ipv4_literal(advertise_ip, allow_loopback=True)
    out: list[str] = []
    for line in sdp.splitlines(keepends=True):
        stripped = line.strip()
        ending = "\r\n" if line.endswith("\r\n") else "\n"
        if stripped.startswith("a=candidate:"):
            parts = stripped[len("a=candidate:"):].split()
            if ".local" in stripped:
                # Unresolvable mDNS names never route over direct port mapping.
                continue
            if mapped_port is not None:
                if len(parts) >= 8 and parts[6].lower() == "typ" and parts[7] == "host" and valid_adv_ip:
                    parts[4] = valid_adv_ip
                    parts[5] = str(mapped_port)
                    out.append("a=candidate:" + " ".join(parts) + ending)
                # Drop non-host candidates (or all candidates if IP invalid) on direct mapping.
                continue
        out.append(line)
    return "".join(out)


def re_resolution(value: str) -> bool:
    parts = value.split("x")
    return len(parts) == 2 and all(p.isdigit() and 480 <= int(p) <= 3840 for p in parts)
