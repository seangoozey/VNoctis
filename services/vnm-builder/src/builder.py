"""Core Ren'Py web-build logic — SDK detection, subprocess execution, API callbacks."""

import asyncio
import json
import os
import re
import shutil
import signal
import time
import sys
from pathlib import Path

import httpx

from functools import partial

from compressor import create_compressed_overlay, cleanup_overlay
from compatibility import (
    prepare_build_overlay, detach_overlay_script_links,
    adapt_legacy_urlopen_imports, supports_web_build_command, prepare_legacy_web_launcher,
)
from save_metadata import prepare_save_metadata, read_save_metadata
from patches import apply_patches
from build_storage import create_source_overlay, publish_build, materialize_mutable_files, resolve_target_dir, write_build_marker, directory_size_bytes, ensure_shared_dir
from published_assets import write_assets
from lazy_saves import prepare_lazy_saves, publish_lazy_marker
from progressive import DEFAULT_PROGRESSIVE_RULES
from offline_manifest import write_offline_manifest
from sdk_manager import (
    RenPySDKManager, SDKNotCachedError, detect_renpy_version, release_version,
)
from sdk_policy import resolve_sdk_target
from startup import prepare_startup
from startup_web import publish_startup_scheduler
from script_normalizer import normalize_game_overlay, source_profile_for_engine
from lanes import (
    FALLBACK_PY3_HOST_RELEASE,
    LANES,
    assert_coherent_web_flags,
    lane_host_release,
    resolve_lane,
    resolve_lane_and_host,
)
from logger import setup_logger

logger = setup_logger("vnm-builder.builder")


def _env_flag(name: str, default: bool = False) -> bool:
    raw = os.environ.get(name)
    if raw is None or raw == "":
        return default
    return raw.strip().lower() in ("1", "true", "yes", "on")


def _overlay_error_excerpt(overlay_dir, limit: int = 1200) -> str:
    """Extract concise Ren'Py errors.txt lines for candidate failure evidence."""
    path = Path(overlay_dir) / "errors.txt"
    try:
        lines = [ln.strip() for ln in path.read_text(encoding="utf-8", errors="replace").splitlines() if ln.strip()]
    except OSError:
        return ""
    if not lines:
        return ""
    return " | ".join(lines[:12])[:limit]

# Headless environment — suppress SDL display/audio initialisation
_HEADLESS_ENV = {
    "SDL_AUDIODRIVER": "dummy",
    "SDL_VIDEODRIVER": "dummy",
}


async def owned_file_work(function, *args):
    """Finish an owned filesystem operation before cancellation removes its output."""
    task = asyncio.create_task(asyncio.to_thread(function, *args))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        try:
            await task
        finally:
            raise


class RenPyBuilder:
    """Manages Ren'Py SDK interaction, subprocess builds, and API status callbacks."""

    def __init__(
        self,
        sdk_path: str,
        games_path: str,
        web_builds_path: str,
        api_url: str,
    ):
        self.sdk_path = Path(sdk_path)
        self.games_path = Path(games_path)
        self.web_builds_path = Path(web_builds_path)
        self.patch_storage_path = Path(os.environ.get("PATCH_STORAGE_PATH") or (self.web_builds_path / ".vnm-patches"))
        self.api_url = api_url.rstrip("/")
        self.sdk_version = self._detect_sdk_version()
        self.sdk_manager = RenPySDKManager(self.sdk_path, self.sdk_version)
        self.sdk_preparations: dict[str, dict] = {}
        self.active_builds: dict[str, asyncio.subprocess.Process] = {}
        self.active_lints: dict[str, asyncio.subprocess.Process] = {}
        self._cancelled_jobs: set[str] = set()
        self.publishing_jobs: set[str] = set()

        # Ensure output directories exist
        self.logs_dir = self.web_builds_path / "logs"
        self.logs_dir.mkdir(parents=True, exist_ok=True)

        logger.info(
            "RenPyBuilder initialised — sdk=%s  version=%s  games=%s  builds=%s",
            self.sdk_path,
            self.sdk_version,
            self.games_path,
            self.web_builds_path,
        )

    # ── SDK version detection ──────────────────────────────

    def _detect_sdk_version(self) -> str:
        """Read the configured SDK version without executing engine code."""
        return detect_renpy_version(self.sdk_path) or "unknown"

    # ── SDK availability check ─────────────────────────────

    def sdk_available(self) -> bool:
        """Return True if the SDK directory exists and contains a launcher."""
        return self._resolve_launcher() is not None

    def _resolve_launcher(self, sdk_path: str | Path | None = None) -> str | None:
        """Return the absolute path to a Ren'Py launcher executable.

        Returns the path to ``renpy.sh`` or ``renpy.py``, or *None* if no
        usable launcher was found. Defaults to the configured SDK.
        """
        sdk = Path(sdk_path) if sdk_path is not None else self.sdk_path
        # Option 1: renpy.sh (Linux container — primary scenario)
        sh_launcher = sdk / "renpy.sh"
        if sh_launcher.is_file():
            return str(sh_launcher)

        # Option 2: renpy.py as a fallback
        py_launcher = sdk / "renpy.py"
        if py_launcher.is_file():
            return str(py_launcher)

        return None

    # ── Validate game path ─────────────────────────────────

    def validate_game_path(self, game_path: str) -> str | None:
        """Return an error message if the game path is not a valid Ren'Py project, else None."""
        p = Path(game_path)
        if not p.is_dir():
            return f"Game directory does not exist: {game_path}"

        # A valid Ren'Py game should have a "game" subdirectory
        game_subdir = p / "game"
        if not game_subdir.is_dir():
            return f"No 'game/' subdirectory found in {game_path}"

        return None

    async def _select_sdk(
        self, game_path: str, log_fn, target_release: str | None = None
    ) -> tuple[Path, str]:
        """Choose the SDK target resolved for this build or game."""
        game_version = detect_renpy_version(game_path)
        decision = resolve_sdk_target(game_version, self.sdk_version, target_release)
        target = decision["targetRelease"]
        default_release = release_version(self.sdk_version)
        if not game_version:
            await log_fn(
                "[vnm-builder] Game engine version not detected; "
                f"using configured SDK {self.sdk_version}"
            )
            return self.sdk_path, self.sdk_version

        await log_fn(f"[vnm-builder] Game engine: Ren'Py {game_version}")
        if target != release_version(game_version) and not target_release:
            await log_fn(
                f"[vnm-builder] SDK policy ({decision['policy']}): "
                f"using target Ren'Py {target}"
            )
        if target == default_release:
            return self.sdk_path, self.sdk_version

        sdk_path = self.sdk_manager.cached(target)
        if sdk_path is None:
            raise SDKNotCachedError(
                f"Ren'Py SDK {target} is not cached. "
                "Complete its SDK preparation job before retrying the build."
            )
        sdk_version = detect_renpy_version(sdk_path) or target
        await log_fn(f"[vnm-builder] Using cached policy target SDK at {sdk_path}")
        return sdk_path, sdk_version

    def game_sdk_status(self, game_path: str, target_override: str | None = None) -> dict:
        """Describe a game's policy target without changing the cache."""
        game_version = detect_renpy_version(game_path)
        decision = resolve_sdk_target(game_version, self.sdk_version, target_override)
        target = decision["targetRelease"]
        default_release = release_version(self.sdk_version)
        if not game_version or target == default_release:
            status = "configured"
            cached = self.sdk_available() if not game_version else (
                self.sdk_available() if target == default_release else self.sdk_manager.cached(target) is not None
            )
        else:
            cached = self.sdk_manager.cached(target) is not None
            status = "cached" if cached else "missing"
        return {
            **decision,
            "release": target,
            "configuredVersion": self.sdk_version,
            "status": status,
            "cached": cached,
        }

    # ── Helper: build env dict ─────────────────────────────

    @staticmethod
    def _build_env() -> dict[str, str]:
        """Return an environment dict suitable for headless Ren'Py subprocesses."""
        env = {**os.environ, **_HEADLESS_ENV}
        return env

    # ── Helper: stream subprocess output ───────────────────

    async def _stream_output(
        self,
        proc: asyncio.subprocess.Process,
        log_fn,
        log_file: Path,
    ):
        """Stream subprocess output, handling both \\n and \\r line endings.

        Ren'Py progress output uses ``\\r`` to overwrite lines in-place.
        ``readline()`` only splits on ``\\n``, so all the ``\\r``-separated
        progress concatenates into one massive line that exceeds asyncio's
        64 KB buffer limit.  Reading raw chunks and splitting manually
        avoids the overflow.
        """
        assert proc.stdout is not None
        buffer = ""
        while True:
            chunk = await proc.stdout.read(8192)
            if not chunk:
                break
            text = chunk.decode("utf-8", errors="replace")
            buffer += text

            # Split on both \r and \n
            while "\n" in buffer or "\r" in buffer:
                idx_n = buffer.find("\n")
                idx_r = buffer.find("\r")

                if idx_n == -1:
                    idx = idx_r
                elif idx_r == -1:
                    idx = idx_n
                else:
                    idx = min(idx_n, idx_r)

                line = buffer[:idx].strip()
                # Skip \r\n combination
                if idx + 1 < len(buffer) and buffer[idx] == "\r" and buffer[idx + 1] == "\n":
                    buffer = buffer[idx + 2:]
                else:
                    buffer = buffer[idx + 1:]

                if line:
                    await log_fn(line)

        # Flush remaining buffer
        if buffer.strip():
            await log_fn(buffer.strip())

    async def _prepare_archives(self, job_id, source, overlay, log_fn, log_file):
        """Extract into owned directories, then replace overlay links rather than source files."""
        await owned_file_work(create_source_overlay, source, overlay)
        archives = sorted(overlay.rglob('*.rpa'))
        if not archives:
            return
        await self._notify_api_status(job_id, 'building', stage='unpacking-rpa')
        for number, archive in enumerate(archives, 1):
            destination = Path(f'/tmp/rpa-{job_id}')
            destination.mkdir(parents=True, exist_ok=True)
            try:
                await log_fn(f'[preparing] Unpacking archive {number}/{len(archives)}: {archive.name}')
                proc = await asyncio.create_subprocess_exec(sys.executable, '-m', 'unrpa', '-p', str(destination), str(archive),
                    stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT)
                self.active_builds[job_id] = proc
                await self._stream_output(proc, log_fn, log_file)
                await proc.wait()
                if proc.returncode != 0:
                    raise RuntimeError(f'Archive extraction failed: {archive.name} (exit {proc.returncode})')
                for root, _, files in os.walk(destination):
                    target_directory = archive.parent / Path(root).relative_to(destination)
                    target_directory.mkdir(parents=True, exist_ok=True)
                    for name in files:
                        target = target_directory / name
                        if target.is_symlink() or target.is_file(): target.unlink()
                        (Path(root) / name).rename(target)
                archive.unlink()
            finally:
                cleanup_overlay(str(destination))

    # ── Main build coroutine ───────────────────────────────

    async def build_game(
        self,
        job_id: str,
        game_id: str,
        game_path: str,
        log_callback,
        compress_assets: bool = True,
        force_recompress: bool = False,
        patches: list | None = None,
        sdk_target: str | None = None,
        target_subdir: str | None = None,
        lane: str | None = None,
        plugin_overrides: dict | None = None,
        candidate_id: str | None = None,
        host_sdk_version: str | None = None,
        allow_host_fallback: bool = False,
        legacy_image_lookup: str | None = None,
        build_recipe: dict | None = None,
        recipe_hash: str | None = None,
    ):
        """Public build entry point with bounded one-time py3 host fallback.

        In Auto host mode (allow_host_fallback=True), if a py3-modern build on a
        newer host fails web_build with a source SyntaxError and the game engine
        is allowed on the legacy-compatible 8.5.2 host, retry once on 8.5.2 with
        clean staging/overlay state. Explicit host overrides never auto-retry.
        """
        try:
            return await self._build_game_once(
                job_id=job_id, game_id=game_id, game_path=game_path, log_callback=log_callback,
                compress_assets=compress_assets, force_recompress=force_recompress,
                patches=patches, sdk_target=sdk_target, target_subdir=target_subdir,
                lane=lane, plugin_overrides=plugin_overrides, candidate_id=candidate_id,
                host_sdk_version=host_sdk_version, defer_failure_notify=True,
                legacy_image_lookup=legacy_image_lookup, build_recipe=build_recipe, recipe_hash=recipe_hash,
            )
        except asyncio.CancelledError:
            raise
        except Exception as first_exc:
            if not self._can_auto_fallback_py3_host(
                first_exc, game_path, lane, host_sdk_version, allow_host_fallback, job_id,
            ):
                failed_extra = getattr(first_exc, "vnm_failed_extra", None) or {}
                await self._notify_api_status(
                    job_id, "failed", error=str(first_exc),
                    stage=getattr(first_exc, "vnm_failure_stage", None),
                    extra=failed_extra or None,
                )
                raise

            initial_host = host_sdk_version or lane_host_release("py3-modern")
            log_file = self.logs_dir / f"{job_id}.log"
            fallback_line = (
                f"[vnm-builder] Host SDK {initial_host} failed script compilation with a Python SyntaxError; "
                f"retrying once with legacy-compatible host SDK {FALLBACK_PY3_HOST_RELEASE} "
                "(Auto host fallback — staging directory reset)."
            )
            try:
                with open(log_file, "a", encoding="utf-8") as fh:
                    fh.write(fallback_line + "\n")
            except OSError:
                pass
            await log_callback(fallback_line)
            logger.warning("Auto host fallback triggered for job=%s: %s -> %s (%s)", job_id, initial_host, FALLBACK_PY3_HOST_RELEASE, str(first_exc)[:200])
            try:
                return await self._build_game_once(
                    job_id=job_id, game_id=game_id, game_path=game_path, log_callback=log_callback,
                    compress_assets=compress_assets, force_recompress=force_recompress,
                    patches=patches, sdk_target=sdk_target, target_subdir=target_subdir,
                    lane=lane, plugin_overrides=plugin_overrides, candidate_id=candidate_id,
                    host_sdk_version=FALLBACK_PY3_HOST_RELEASE, defer_failure_notify=False,
                    legacy_image_lookup=legacy_image_lookup, build_recipe=build_recipe, recipe_hash=recipe_hash,
                )
            except Exception as second_exc:
                with open(log_file, "a", encoding="utf-8") as fh:
                    fh.write(f"[vnm-builder] Retry on host SDK {FALLBACK_PY3_HOST_RELEASE} also failed: {str(second_exc)[:300]}\n")
                raise

    def _can_auto_fallback_py3_host(
        self,
        exc: Exception,
        game_path: str,
        lane: str | None,
        host_sdk_version: str | None,
        allow_host_fallback: bool,
        job_id: str,
    ) -> bool:
        """True only for eligible Auto py3-modern SyntaxError source-compile failures."""
        try:
            if not allow_host_fallback or not _env_flag("WEB_PLUGIN_REGISTRY"):
                return False
            game_version = detect_renpy_version(game_path)
            from sdk_manager import release_version
            initial_host = host_sdk_version or lane_host_release("py3-modern")
            if release_version(initial_host) == FALLBACK_PY3_HOST_RELEASE:
                return False
            eff_lane = resolve_lane(lane, game_version, _env_flag("WEB_LANE_ROUTING"), True)
            if eff_lane != "py3-modern":
                return False
            from rpyc_ast import game_engine_too_new_reason
            if game_engine_too_new_reason(game_version, FALLBACK_PY3_HOST_RELEASE, "py3-modern"):
                return False
            # Fallback host must be cached (versioned cache dir or matching default SDK).
            cached_fallback = self.sdk_manager.cached(FALLBACK_PY3_HOST_RELEASE)
            default_root_match = (
                release_version(getattr(self, "sdk_version", None)) == FALLBACK_PY3_HOST_RELEASE
                and Path(getattr(self, "sdk_path", "")).is_dir()
            )
            if cached_fallback is None and not default_root_match:
                return False
            # Only retry source syntax failures from web_build (never SDK/download/network errors).
            msg = str(exc)
            if "web_build command failed" not in msg:
                return False
            syntax_pat = re.compile(r"SyntaxError|invalid syntax", re.IGNORECASE)
            if syntax_pat.search(msg):
                return True
            log_file = self.logs_dir / f"{job_id}.log"
            if log_file.is_file():
                with open(log_file, "rb") as fh:
                    fh.seek(max(0, log_file.stat().st_size - 65536))
                    tail = fh.read().decode("utf-8", errors="replace")
                return bool(syntax_pat.search(tail))
            return False
        except Exception:
            return False

    async def _build_game_once(
        self,
        job_id: str,
        game_id: str,
        game_path: str,
        log_callback,
        compress_assets: bool = True,
        force_recompress: bool = False,
        patches: list | None = None,
        sdk_target: str | None = None,
        target_subdir: str | None = None,
        lane: str | None = None,
        plugin_overrides: dict | None = None,
        candidate_id: str | None = None,
        host_sdk_version: str | None = None,
        defer_failure_notify: bool = False,
        legacy_image_lookup: str | None = None,
        build_recipe: dict | None = None,
        recipe_hash: str | None = None,
    ):
        """Execute the Ren'Py web build for a game.

        Uses the ``web_build`` command via the SDK launcher::

            renpy.sh <sdk>/launcher web_build <game_path> --destination <output_dir>

        Parameters
        ----------
        job_id : str
            The BuildJob ID for tracking.
        game_id : str
            The Game ID for output directory naming.
        game_path : str
            Absolute path to the game directory inside the container.
        log_callback : async callable(str)
            Called with each line of build output.
        """
        log_file = self.logs_dir / f"{job_id}.log"
        target_dir, target_rel_path = resolve_target_dir(self.web_builds_path, game_path, target_subdir)
        target_dir.parent.mkdir(parents=True, exist_ok=True)
        ensure_shared_dir(target_dir.parent)
        if target_subdir and target_dir.parent.parent != self.web_builds_path:
            ensure_shared_dir(target_dir.parent.parent)
        staging_dir = self.web_builds_path / ".vnm-staging" / job_id
        staging_dir.parent.mkdir(parents=True, exist_ok=True)
        ensure_shared_dir(staging_dir.parent)
        output_dir = staging_dir / "output"
        previous_dir = staging_dir / "previous"
        start_time = time.monotonic()
        sdk_path: Path | None = None
        sdk_acquired = False
        plugin_mode = _env_flag("WEB_PLUGIN_REGISTRY")
        lane_routing = _env_flag("WEB_LANE_ROUTING")
        game_version = detect_renpy_version(game_path)
        effective_lane = lane or "py3-modern"
        source_profile = source_profile_for_engine(game_version)
        normalizer_summary = None
        plugin_summary_data = None
        offline_supported = True
        failure_stage: str | None = None
        exit_code: int | None = None
        callback_extra: dict = {}
        from config_profile import evaluate_search_prefixes, list_overlay_game_files, normalize_image_lookup_mode
        lookup_mode = normalize_image_lookup_mode(legacy_image_lookup)
        search_prefix_summary: dict | None = None

        async def _log(line: str):
            """Write to log file and notify subscribers."""
            with open(log_file, "a", encoding="utf-8") as fh:
                fh.write(line + "\n")
            await log_callback(line)

        try:
            await _log(f"[vnm-builder] Build started for job={job_id} game={game_id}")
            await _log(f"[vnm-builder] Game path: {game_path}")
            await _log(f"[vnm-builder] Base default SDK version (non-lane builds only): {self.sdk_version}")
            logger.info("Build started job=%s game=%s path=%s", job_id, game_id, game_path)

            # Notify API: building
            await self._notify_api_status(job_id, "building")
            try:
                assert_coherent_web_flags()
            except ValueError as flag_exc:
                failure_stage = "config-flags"
                raise RuntimeError(str(flag_exc)) from flag_exc
            host_source = None
            try:
                effective_lane = resolve_lane(lane, game_version, lane_routing, plugin_mode)
                if plugin_mode:
                    host_info = resolve_lane_and_host(
                        lane, game_version,
                        resolved_host=host_sdk_version,
                        lane_routing_enabled=lane_routing,
                        plugin_enabled=True,
                    )
                    host_release_pin = host_info["hostRelease"]
                    host_source = host_info["source"]
                else:
                    host_release_pin = None
            except ValueError:
                failure_stage = "lane-routing"
                raise
            if effective_lane == "py2-pyapp" and not plugin_mode:
                failure_stage = "lane-routing"
                raise RuntimeError("py2-pyapp lane requires WEB_PLUGIN_REGISTRY=true")
            lane_cfg = LANES[effective_lane]
            offline_supported = lane_cfg.offline_supported
            if plugin_mode and host_release_pin:
                from rpyc_ast import game_engine_too_new_reason
                engine_block_reason = game_engine_too_new_reason(game_version, host_release_pin, effective_lane)
                if engine_block_reason:
                    failure_stage = "host-sdk-guard"
                    await _log(f"[vnm-builder] Build refused before SDK selection: {engine_block_reason}")
                    raise RuntimeError(engine_block_reason)

            # Select the SDK prepared by the API's dedicated SDK job. In plugin lane
            # mode both lanes pin their lane host SDK (py2-pyapp -> 7.6.3, py3-modern ->
            # 8.6.2 by default or PY3_MODERN_HOST_SDK); legacy mode keeps sdk_target.
            await self._notify_api_status(job_id, "building", stage="selecting-sdk")
            select_target = host_release_pin if plugin_mode else sdk_target
            sdk_path, sdk_version = await self._select_sdk(game_path, _log, select_target)
            if plugin_mode:
                await _log(
                    f"[vnm-builder] Web lane: {effective_lane} "
                    f"(host SDK release {host_release_pin} [{host_source}], building with {sdk_version})"
                )
            if plugin_mode and effective_lane == "py2-pyapp":
                if not (Path(sdk_path) / "web" / "index.js").is_file() or not (Path(sdk_path) / "web" / "index.wasm").is_file():
                    raise RuntimeError(
                        f"Pyapp web platform runtime is missing from SDK at {sdk_path}/web (index.js / index.wasm required)"
                    )
            self.sdk_manager.acquire(sdk_path)
            sdk_acquired = True
            await _log(f"[vnm-builder] Build SDK version: {sdk_version}")

            # ── Resolve launcher ────────────────────────────
            launcher = self._resolve_launcher(sdk_path)
            if launcher is None:
                raise RuntimeError(
                    f"Ren'Py SDK not found or not usable at {sdk_path}"
                )

            env = self._build_env()
            env["RENPY_LAUNCHER_DIR"] = str(sdk_path)

            # Keep the previous playable build until replacement output validates.
            output_dir.mkdir(parents=True, exist_ok=True)

            # ── Compress images into overlay (if enabled) ────
            overlay_dir = Path(f"/tmp/build-{job_id}")
            build_source = game_path  # default: build from original
            compress_stats = {}

            if compress_assets:
                prepared_source = Path(f'/tmp/prepare-{job_id}')
                await self._prepare_archives(job_id, game_path, prepared_source, _log, log_file)
                applied = await owned_file_work(apply_patches, prepared_source, self.patch_storage_path, game_id, patches or [])
                for name in applied:
                    await _log(f"[vnm-builder] Applied patch: {name}")
                try:
                    await _log("[vnm-builder] Compressing images for web build...")
                    await self._notify_api_status(job_id, "building", stage="optimizing")
                    compress_stats = await create_compressed_overlay(
                        str(prepared_source), str(overlay_dir), log_callback=_log,
                        published_root=target_dir, force_recompress=force_recompress,
                    )
                    build_source = str(overlay_dir)
                    await _log(
                        f"[vnm-builder] Image compression complete — "
                        f"building from overlay at {overlay_dir}"
                    )
                except Exception as comp_exc:
                    await _log(
                        f"[vnm-builder] ⚠️ Image compression failed: {comp_exc} "
                        f"— building uncompressed in a temporary overlay"
                    )
                    logger.warning(
                        "Compression failed job=%s: %s — proceeding uncompressed",
                        job_id, comp_exc,
                    )
                    compress_stats = {}
                    await owned_file_work(create_source_overlay, prepared_source, str(overlay_dir))
                    build_source = str(overlay_dir)
            else:
                await _log("[vnm-builder] Asset compression skipped (user opted out)")
                await self._prepare_archives(job_id, game_path, overlay_dir, _log, log_file)
                applied = await owned_file_work(apply_patches, overlay_dir, self.patch_storage_path, game_id, patches or [])
                for name in applied:
                    await _log(f"[vnm-builder] Applied patch: {name}")
                build_source = str(overlay_dir)

            live2d_support = await owned_file_work(
                self.sdk_manager.prepare_live2d_support,
                sdk_path,
                game_path,
                build_source,
            )
            for name in live2d_support:
                await _log(f"[vnm-builder] Installed bundled Live2D support: {name}")

            # Both compatibility and metadata hooks share the same disposable
            # overlay in every build mode; neither writes to imported sources.
            await owned_file_work(materialize_mutable_files, overlay_dir)
            if not plugin_mode:
                overlay_files = await owned_file_work(list_overlay_game_files, build_source)
                sp_decision = await owned_file_work(partial(
                    evaluate_search_prefixes,
                    Path(game_path) / "renpy" / "config.py",
                    Path(sdk_path) / "renpy" / "config.py",
                    mode=lookup_mode,
                    game_files=overlay_files,
                ))
                await owned_file_work(prepare_build_overlay, build_source, bool(sp_decision["shouldApply"]))
                search_prefix_summary = {
                    k: sp_decision[k] for k in ("mode", "reason", "shouldApply", "collisionCount", "effectivePrefixes")
                }
                if sp_decision["shouldApply"]:
                    await _log(
                        f"[vnm-builder] Compatibility: preserving native search_prefixes lookup fallback ({lookup_mode})"
                    )
                elif sp_decision["reason"] == "collision-skipped":
                    await _log(
                        f"[vnm-builder] Compatibility: skipped legacy search_prefixes fallback due to "
                        f"{sp_decision['collisionCount']} asset collision(s) (mode=auto)"
                    )

                adapted_imports = await owned_file_work(adapt_legacy_urlopen_imports, build_source, sdk_version)
                for script in adapted_imports:
                    await _log(
                        f"[vnm-builder] Compatibility: {script}: urllib2.urlopen import "
                        "-> urllib.request.urlopen (no network emulation)"
                    )

                metadata_file = await owned_file_work(prepare_save_metadata, build_source)
                lazy_saves = await owned_file_work(prepare_lazy_saves, build_source, sdk_path)
                await _log('[vnm-builder] Lazy save adapter: ' + ('pinned SDK supported' if lazy_saves else 'complete hydration fallback'))
                startup = await owned_file_work(prepare_startup, build_source, sdk_path)
                env["VNM_SAVE_METADATA"] = str(metadata_file)

                # ── Write progressive_download.txt for web build ──
                prog_dl = Path(build_source) / "progressive_download.txt"
                if prog_dl.exists():
                    await _log(
                        "[vnm-builder] progressive_download.txt already exists "
                        "— keeping existing rules"
                    )
                else:
                    prog_dl.write_text(DEFAULT_PROGRESSIVE_RULES, encoding="utf-8")
                    await _log(
                        f"[vnm-builder] Wrote progressive_download.txt to {build_source}"
                    )
            else:
                # ── Plugin pipeline (Stage 3 core + Stage 4 pre-build plugin plan) ──
                from plugins import (
                    discover_plugins, execute_phase, select_and_plan, plugin_summary,
                    PluginCompatibilityError, PluginExecutionError,
                )
                await owned_file_work(detach_overlay_script_links, build_source)
                norm_summary = await owned_file_work(partial(
                    normalize_game_overlay, str(Path(build_source) / "game"),
                    source_profile=source_profile,
                ))
                normalizer_summary = {k: v for k, v in norm_summary.items() if k != "files"}
                if norm_summary.get("totalRewrites"):
                    await _log(
                        f"[vnm-builder] Pre-parse normalizer: {norm_summary['totalRewrites']} rewrites "
                        f"across {norm_summary['filesRewritten']} scripts"
                    )
                try:
                    manifests = discover_plugins()
                    plan = select_and_plan(
                        manifests,
                        lane=effective_lane,
                        host_version=sdk_version,
                        host_release=release_version(sdk_version),
                        host_sdk_path=sdk_path,
                        overlay_dir=build_source,
                        source_game_path=game_path,
                        game_facts={"engineVersion": detect_renpy_version(game_path),
                                    "gameId": game_id, "offlineSupported": offline_supported,
                                    "legacyImageLookup": lookup_mode},
                        source_profile=source_profile,
                        enabled_overrides=plugin_overrides,
                    )
                    for line in plan.drain_logs():
                        await _log(line)
                    await owned_file_work(partial(
                        execute_phase, plan, "overlay",
                        overlay_dir=build_source, host_sdk_path=sdk_path,
                        source_game_path=game_path,
                        game_facts={"gameId": game_id, "offlineSupported": offline_supported,
                                    "legacyImageLookup": lookup_mode},
                        source_profile=source_profile,
                    ))
                    for line in plan.drain_logs():
                        await _log(line)
                except PluginCompatibilityError as exc:
                    failure_stage = exc.failure_stage
                    for line in plan.drain_logs():
                        await _log(line)
                    raise
                except PluginExecutionError as exc:
                    failure_stage = "plugin-apply"
                    for line in plan.drain_logs():
                        await _log(line)
                    raise
                metadata_file = Path(build_source) / "vnm-save-directory.json"
                env["VNM_SAVE_METADATA"] = str(metadata_file)
                sp_meta = (
                    (plan.entries.get("config_profile") or {}).get("shared", {}).get("config_meta", {}).get("searchPrefixes")
                    if plan else None
                )
                if isinstance(sp_meta, dict):
                    search_prefix_summary = {
                        k: sp_meta[k] for k in ("mode", "reason", "shouldApply", "collisionCount", "effectivePrefixes") if k in sp_meta
                    }
                callback_extra.update({
                    "lane": effective_lane,
                    "hostSdkVersion": sdk_version,
                    "sourceProfile": source_profile,
                    "normalizerSummary": normalizer_summary,
                    "legacyImageLookup": lookup_mode,
                })

            # Backstop .rpyc AST/protocol guard on the fully prepared overlay
            # (unpacked .rpa, patches, and plugin outputs) before web_build runs.
            if plugin_mode:
                from rpyc_ast import assert_host_can_load_rpyc, scan_game_tree_rpyc
                rpyc_guard_summary = await owned_file_work(
                    scan_game_tree_rpyc, Path(build_source) / "game", sdk_version, effective_lane,
                )
                try:
                    assert_host_can_load_rpyc(rpyc_guard_summary, game_version, sdk_version, effective_lane)
                except RuntimeError as guard_exc:
                    failure_stage = "host-sdk-guard"
                    await _log(f"[vnm-builder] Build refused by .rpyc host guard before web_build: {guard_exc}")
                    raise

            # ── web_build via launcher ───────────────────────
            await _log("[vnm-builder] Building web distribution via web_build...")
            await self._notify_api_status(job_id, "building", stage="packaging")
            launcher_basedir = os.path.join(str(sdk_path), 'launcher')
            if not await owned_file_work(supports_web_build_command, sdk_path):
                legacy_launcher = staging_dir / 'legacy-launcher'
                await owned_file_work(
                    prepare_legacy_web_launcher, sdk_path, legacy_launcher,
                )
                launcher_basedir = str(legacy_launcher)
                await _log(
                    "[vnm-builder] Compatibility: using legacy build_web() adapter "
                    f"for Ren'Py {sdk_version}"
                )

            build_cmd = [
                launcher,           # selected renpy.sh path
                launcher_basedir,   # selected SDK launcher (or owned legacy overlay)
                'web_build',        # native or adapter-provided web_build command
                build_source,       # disposable overlay, with optional compression
                '--destination',    # destination flag
                str(output_dir),    # /web-builds/{dirName}
            ]
            await _log(f"[vnm-builder] Running: {' '.join(build_cmd)}")

            build_proc = await asyncio.create_subprocess_exec(
                *build_cmd,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.STDOUT,
                env=env,
                cwd=str(sdk_path),
            )
            self.active_builds[job_id] = build_proc

            await self._stream_output(build_proc, _log, log_file)
            await build_proc.wait()
            build_rc = build_proc.returncode

            elapsed = time.monotonic() - start_time
            await _log(
                f"[vnm-builder] web_build exited with code {build_rc} "
                f"after {elapsed:.1f}s"
            )

            # ── Verify index.html exists in the output ───────
            if build_rc != 0:
                exit_code = build_rc
                excerpt = _overlay_error_excerpt(build_source)
                msg = f"web_build command failed with exit code {build_rc}"
                if excerpt:
                    msg = f"{msg}: {excerpt}"
                raise RuntimeError(msg)

            index_file = output_dir / "index.html"
            if not index_file.is_file():
                raise RuntimeError(
                    f"web_build completed but index.html not found in {output_dir}"
                )
            if not plugin_mode:
                if lazy_saves:
                    publish_lazy_marker(index_file, engine=sdk_version)
                startup_scheduler = await owned_file_work(publish_startup_scheduler, output_dir) if startup else False
                if startup and not startup_scheduler:
                    raise RuntimeError('Web runtime changed after startup adapter verification')
                await _log('[vnm-builder] Responsive startup: ' + ('pinned runtime supported' if startup_scheduler else 'standard engine fallback'))
                await _log('[vnm-builder] Preparing verified offline asset inventory...')
                await owned_file_work(write_offline_manifest, output_dir)
            else:
                from plugins import execute_phase, plugin_summary, PluginExecutionError
                try:
                    await owned_file_work(partial(
                        execute_phase, plan, "shell",
                        overlay_dir=build_source, output_dir=output_dir,
                        host_sdk_path=sdk_path, source_game_path=game_path,
                        game_facts={"gameId": game_id, "offlineSupported": offline_supported},
                        source_profile=source_profile,
                    ))
                    for line in plan.drain_logs():
                        await _log(line)
                except PluginExecutionError:
                    failure_stage = "plugin-shell"
                    for line in plan.drain_logs():
                        await _log(line)
                    raise
                plugin_summary_data = plugin_summary(plan)
                callback_extra["pluginSummary"] = plugin_summary_data
                callback_extra["offlineSupported"] = offline_supported
            # ── Clean up redundant distributable ZIP ──────────
            # Ren'Py web_build creates a distributable .zip alongside
            # the extracted web root.  Only the extracted folder is
            # served by nginx, so delete the ZIP to save disk space.
            sibling_zip = output_dir.with_suffix(".zip")
            if sibling_zip.is_file():
                sibling_zip.unlink()
                await _log(f"[vnm-builder] Removed redundant distributable ZIP: {sibling_zip}")

            # ── Success ─────────────────────────────────────
            reusable = await owned_file_work(write_assets, output_dir, compress_stats)
            await _log(f'[vnm-builder] {reusable} optimized images indexed in the published build; no separate image cache retained.')
            from playwright_verifier import count_externalized_videos, concise_summary
            video_externalized_count = count_externalized_videos(output_dir)
            if candidate_id or plugin_mode:
                callback_extra["videoExternalizedCount"] = video_externalized_count
                callback_extra.setdefault("lane", effective_lane)
                callback_extra.setdefault("hostSdkVersion", sdk_version)
            if search_prefix_summary is not None:
                callback_extra.setdefault("searchPrefixesProfile", search_prefix_summary)
            callback_extra.setdefault("legacyImageLookup", lookup_mode)
            if recipe_hash:
                callback_extra["recipeHash"] = recipe_hash
            if build_recipe is not None:
                callback_extra["buildRecipe"] = build_recipe
            marker_extra: dict = {
                "legacyImageLookup": lookup_mode,
                "searchPrefixesProfile": search_prefix_summary,
            }
            if recipe_hash:
                marker_extra["recipeHash"] = recipe_hash
            if build_recipe is not None:
                marker_extra["buildRecipe"] = build_recipe
            if plugin_mode:
                marker_extra.update({
                    "lane": effective_lane, "hostSdkVersion": sdk_version, "manifestVersion": 1,
                    "pluginSummary": plugin_summary_data,
                    "normalizerSummary": normalizer_summary,
                    "videoExternalizedCount": video_externalized_count,
                })
            write_build_marker(
                output_dir, game_id, job_id, sdk_version, "builder",
                extra=marker_extra,
            )
            self.publishing_jobs.add(job_id)
            await self._notify_api_status(job_id, "building", stage="publishing")
            publish_build(output_dir, target_dir, previous_dir, web_builds_root=self.web_builds_path)
            size_bytes = directory_size_bytes(target_dir)
            elapsed = time.monotonic() - start_time
            web_build_path = f"/web-builds/{target_rel_path}"
            await _log(
                f"[vnm-builder] ✅ Web build successful! Output at: {target_dir} "
                f"({elapsed:.1f}s)"
            )
            save_directory = read_save_metadata(metadata_file)

            if candidate_id and _env_flag("WEB_PLAYWRIGHT_GATE"):
                await self._notify_api_status(job_id, "building", stage="verifying", extra={"candidateId": candidate_id})
                await _log(f"[vnm-builder] Running Playwright smoke verification (lane={effective_lane})…")
                ev_dir = self.web_builds_path / ".vnm-evidence" / candidate_id
                try:
                    from playwright_verifier import run_web_build_verification
                    pw_report = await asyncio.to_thread(
                        run_web_build_verification,
                        target_dir,
                        ev_dir,
                        lane=effective_lane,
                        expect_video=True,
                    )
                    callback_extra["playwrightStatus"] = pw_report.get("status", "error")
                    callback_extra["playwrightSummary"] = concise_summary(pw_report, f".vnm-evidence/{candidate_id}")
                    boot_ms = ((pw_report.get("metrics") or {}).get("bootMs"))
                    await _log(
                        f"[vnm-builder] Playwright verification result: {pw_report.get('status')} "
                        f"(boot {boot_ms} ms; checks {json.dumps(pw_report.get('checks') or {})})"
                    )
                except Exception as verify_exc:
                    logger.exception("Playwright verifier crashed for candidate %s", candidate_id)
                    callback_extra["playwrightStatus"] = "error"
                    callback_extra["playwrightSummary"] = {
                        "status": "error", "fatalError": str(verify_exc)[:400], "checks": {},
                    }
                    try:
                        from playwright_verifier import write_crash_report
                        write_crash_report(ev_dir, str(verify_exc), lane=effective_lane)
                    except Exception:
                        pass
                    await _log(f"[vnm-builder] Playwright verifier error (candidate build retained): {verify_exc}")

            await self._notify_api_status(
                job_id,
                "done",
                web_build_path=web_build_path,
                save_directory=save_directory,
                size_bytes=size_bytes,
                extra=callback_extra or None,
            )
            logger.info(
                "Build completed job=%s game=%s elapsed=%.1fs",
                job_id, game_id, elapsed,
            )
            return {
                "saveDirectory": save_directory, "webBuildPath": web_build_path, "sizeBytes": size_bytes,
                **(callback_extra if plugin_mode else {}),
            }

        except asyncio.CancelledError:
            await _log("[vnm-builder] Build was cancelled")
            logger.info("Build cancelled job=%s game=%s", job_id, game_id)
            # Don't notify API — the cancel route already set status to
            # 'cancelled' / 'not_built'.  Sending "failed" here would
            # overwrite that and leave the game in a broken state.
            raise

        except Exception as exc:
            if job_id in self._cancelled_jobs:
                # Subprocess was killed by cancel_build() → non-zero exit
                # code raised a RuntimeError.  The API cancel route already
                # updated the status, so skip the callback.
                await _log("[vnm-builder] Build was cancelled")
                logger.info(
                    "Build cancelled (subprocess terminated) job=%s game=%s",
                    job_id, game_id,
                )
                raise asyncio.CancelledError() from exc

            error_msg = str(exc)
            await _log(f"[vnm-builder] ❌ Build FAILED: {error_msg}")
            logger.error(
                "Build failed job=%s game=%s error=%s", job_id, game_id, error_msg
            )
            failed_extra = dict(callback_extra)
            if exit_code is not None:
                failed_extra["exitCode"] = exit_code
            exc.vnm_failure_stage = failure_stage
            exc.vnm_exit_code = exit_code
            exc.vnm_failed_extra = failed_extra
            if defer_failure_notify:
                raise
            await self._notify_api_status(
                job_id, "failed", error=error_msg, stage=failure_stage, extra=failed_extra or None,
            )
            raise

        finally:
            if sdk_acquired and sdk_path is not None:
                self.sdk_manager.release(sdk_path)
            was_cancelled = job_id in self._cancelled_jobs
            self._cancelled_jobs.discard(job_id)
            self.publishing_jobs.discard(job_id)
            self.active_builds.pop(job_id, None)
            # Always clean up the build overlay
            cleanup_overlay(str(Path(f"/tmp/build-{job_id}")))
            cleanup_overlay(str(Path(f"/tmp/prepare-{job_id}")))
            cleanup_overlay(str(Path(f"/tmp/rpa-{job_id}")))
            # If cancelled, remove the partial output directory so stale
            # files don't linger on disk until the next build.
            if output_dir.exists():
                try:
                    await asyncio.to_thread(shutil.rmtree, output_dir)
                    logger.info(
                        "Cleaned up partial output dir %s after cancel",
                        output_dir,
                    )
                except Exception as cleanup_exc:
                    logger.warning(
                        "Failed to clean up partial output %s: %s",
                        output_dir, cleanup_exc,
                    )
            if previous_dir.exists():
                await asyncio.to_thread(shutil.rmtree, previous_dir)
            if staging_dir.exists():
                await asyncio.to_thread(shutil.rmtree, staging_dir)

    # ── Cancel a running build ─────────────────────────────

    async def cancel_build(self, job_id: str):
        """Cancel a running build by terminating its subprocess."""
        # Mark as cancelled BEFORE killing the subprocess so that
        # build_game()'s exception handlers know this was intentional
        # and skip the API status callback.
        self._cancelled_jobs.add(job_id)

        proc = self.active_builds.get(job_id)
        if proc is None:
            return

        logger.info("Cancelling build job %s (pid=%s)", job_id, proc.pid)

        try:
            proc.send_signal(signal.SIGTERM)
        except (ProcessLookupError, OSError):
            return

        try:
            await asyncio.wait_for(proc.wait(), timeout=10.0)
            logger.info("Build %s terminated gracefully", job_id)
        except asyncio.TimeoutError:
            logger.warning("Build %s did not terminate in 10s, sending SIGKILL", job_id)
            try:
                proc.kill()
            except (ProcessLookupError, OSError):
                pass

        self.active_builds.pop(job_id, None)

    # ── API notification helper ────────────────────────────

    async def _notify_api_status(
        self,
        job_id: str,
        status: str,
        *,
        error: str | None = None,
        web_build_path: str | None = None,
        save_directory: str | None = None,
        stage: str | None = None,
        size_bytes: int | None = None,
        extra: dict | None = None,
    ):
        """POST a status update back to vnm-api's internal endpoint."""
        url = f"{self.api_url}/api/v1/internal/build/{job_id}/status"
        payload: dict = {"status": status}
        if stage is not None:
            payload["stage"] = stage
        if error is not None:
            payload["error"] = error
        if web_build_path is not None:
            payload["webBuildPath"] = web_build_path
        if status == "done":
            payload["saveDirectory"] = save_directory
            if size_bytes is not None:
                payload["sizeBytes"] = size_bytes
        if extra:
            payload.update(extra)

        try:
            async with httpx.AsyncClient(timeout=10) as client:
                resp = await client.post(url, json=payload)
                if resp.status_code >= 400:
                    logger.error(
                        "API status callback failed: %s %s — %s",
                        resp.status_code,
                        url,
                        resp.text,
                    )
        except Exception as exc:
            logger.error("API status callback error: %s — %s", url, exc)
