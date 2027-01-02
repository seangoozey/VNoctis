"""vnm-builder — Ren'Py web-build worker service.

Exposes a FastAPI application with:
  GET  /health            — service health check
  POST /build             — enqueue a web build
  DELETE /build/{jobId}   — cancel a queued or running build
  GET  /build/{jobId}/log — SSE stream of build log lines
"""

import asyncio
import os
import re
import signal
import threading
import time
import uuid
from contextlib import asynccontextmanager
from pathlib import Path

import uvicorn
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from builder import RenPyBuilder, owned_file_work
from build_queue import BuildQueue
from logger import setup_logger
from sdk_manager import SDKInUseError, SDKNotCachedError, SDKPreparationCancelled, release_version
from functools import partial

from preflight import scan_game_preflight
from lint_check import run_target_sdk_lint, kill_process_group

# ── Structured JSON Logging ────────────────────────────────
logger = setup_logger("vnm-builder")

# ── Configuration ──────────────────────────────────────────
SDK_PATH = os.getenv("RENPY_SDK_PATH", "/renpy-sdk")
GAMES_PATH = os.getenv("GAMES_PATH", "/games")
WEB_BUILDS_PATH = os.getenv("WEB_BUILDS_PATH", "/web-builds")
API_URL = os.getenv("API_URL", "http://vnm-api:3001")
MAX_CONCURRENT_BUILDS = int(os.getenv("BUILD_CONCURRENCY", os.getenv("MAX_CONCURRENT_BUILDS", "1")))

# ── Globals (initialised in lifespan) ──────────────────────
builder: RenPyBuilder | None = None
build_queue: BuildQueue | None = None
_start_time: float = time.time()
_shutting_down: bool = False


# ── Graceful Shutdown Helper ───────────────────────────────
async def graceful_shutdown():
    """Perform graceful shutdown: stop builds, persist logs, notify API."""
    global _shutting_down
    if _shutting_down:
        return
    _shutting_down = True

    logger.info("Builder shutting down...")

    if build_queue is not None:
        # Cancel all active builds gracefully
        # Stop the build queue workers
        try:
            if builder is not None:
                for preparation in builder.sdk_preparations.values():
                    preparation["cancel"].set()
            await build_queue.stop()
        except Exception as exc:
            logger.warning("Error stopping build queue: %s", exc)

    logger.info("Builder shutdown complete")


def _handle_shutdown_signal(signum, frame):
    """Signal handler for SIGTERM/SIGINT — schedules async shutdown."""
    sig_name = signal.Signals(signum).name
    logger.info("Received %s, initiating graceful shutdown...", sig_name)
    try:
        loop = asyncio.get_running_loop()
        loop.create_task(graceful_shutdown())
    except RuntimeError:
        # No running event loop — just log and exit
        logger.warning("No event loop available for async shutdown")


# Register signal handlers
signal.signal(signal.SIGTERM, _handle_shutdown_signal)
signal.signal(signal.SIGINT, _handle_shutdown_signal)


# ── Lifespan ───────────────────────────────────────────────
@asynccontextmanager
async def lifespan(_app: FastAPI):
    global builder, build_queue

    # Fail closed before accepting jobs if template hooks and plugin registry are mixed.
    from lanes import assert_coherent_web_flags
    assert_coherent_web_flags()

    builder = RenPyBuilder(
        sdk_path=SDK_PATH,
        games_path=GAMES_PATH,
        web_builds_path=WEB_BUILDS_PATH,
        api_url=API_URL,
    )
    try:
        await asyncio.to_thread(builder.sdk_manager.install_persistent_live2d_support)
    except Exception as exc:
        logger.warning("Live2D support bootstrap failed: %s", exc)
    build_queue = BuildQueue(builder=builder, max_concurrent=MAX_CONCURRENT_BUILDS)
    await build_queue.start()

    logger.info("vnm-builder ready  (sdk_version=%s)", builder.sdk_version)
    yield

    await graceful_shutdown()


# ── FastAPI app ────────────────────────────────────────────
app = FastAPI(title="vnm-builder", version="1.0.0", lifespan=lifespan)


# ── Request / response models ─────────────────────────────
class BuildRequest(BaseModel):
    jobId: str
    gameId: str
    gamePath: str
    compressAssets: bool = True
    forceRecompress: bool = False
    patches: list[dict] = Field(default_factory=list)
    sdkTarget: str | None = None
    targetSubdir: str | None = None
    lane: str | None = None
    pluginOverrides: dict | None = None
    candidateId: str | None = None
    hostSdkVersion: str | None = None
    allowHostFallback: bool = False
    legacyImageLookup: str | None = None
    buildRecipe: dict | None = None
    recipeHash: str | None = None


class VerifyCandidateRequest(BaseModel):
    candidateId: str
    gameId: str
    dirName: str


class BuildAccepted(BaseModel):
    status: str = "accepted"
    jobId: str


class SDKPrepareRequest(BaseModel):
    jobId: str
    release: str


# ── SDK inspection, preparation, and cache management ─────

@app.get("/sdk/status")
async def sdk_game_status(gamePath: str, targetRelease: str | None = None):
    assert builder is not None
    error = builder.validate_game_path(gamePath)
    if error:
        raise HTTPException(status_code=400, detail=error)
    try:
        return builder.game_sdk_status(gamePath, targetRelease)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/sdk")
async def sdk_cache():
    assert builder is not None
    items, support = await asyncio.gather(
        asyncio.to_thread(builder.sdk_manager.list_cached),
        asyncio.to_thread(builder.sdk_manager.live2d_support_status),
    )
    return {"items": items, "support": support}


_MAX_LIVE2D_ARCHIVE_BYTES = 512 * 1024 * 1024


@app.post("/sdk/support/{kind}")
async def upload_sdk_support(kind: str, request: Request):
    assert builder is not None
    if kind not in ("web", "native"):
        raise HTTPException(status_code=400, detail="Invalid Live2D SDK archive type")
    content_length = request.headers.get("content-length")
    if content_length and content_length.isdigit() and int(content_length) > _MAX_LIVE2D_ARCHIVE_BYTES:
        raise HTTPException(status_code=413, detail="Live2D SDK zip exceeds the 512 MB limit")

    work_dir = builder.sdk_manager.support_archive_dir
    await asyncio.to_thread(work_dir.mkdir, parents=True, exist_ok=True)
    temporary = work_dir / f".upload-{uuid.uuid4().hex}.zip"
    try:
        received = 0
        with temporary.open("wb") as stream:
            async for chunk in request.stream():
                received += len(chunk)
                if received > _MAX_LIVE2D_ARCHIVE_BYTES:
                    raise HTTPException(status_code=413, detail="Live2D SDK zip exceeds the 512 MB limit")
                stream.write(chunk)
        if received == 0:
            raise HTTPException(status_code=400, detail="The uploaded Live2D SDK zip is empty")
        return await owned_file_work(builder.sdk_manager.install_live2d_archive, kind, temporary)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    finally:
        temporary.unlink(missing_ok=True)


@app.delete("/sdk/{release}")


@app.delete("/sdk/{release}")
async def remove_sdk(release: str):
    assert builder is not None
    try:
        removed = await owned_file_work(builder.sdk_manager.remove, release)
    except SDKInUseError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if not removed:
        raise HTTPException(status_code=404, detail=f"Ren'Py SDK {release} is not cached")
    return {"removed": True, "release": release}


@app.post("/sdk/prepare")
async def prepare_sdk(body: SDKPrepareRequest):
    assert builder is not None
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", body.jobId):
        raise HTTPException(status_code=400, detail="Invalid SDK job ID")
    if release_version(body.release) != body.release:
        raise HTTPException(status_code=400, detail="Invalid Ren'Py release")
    if body.jobId in builder.sdk_preparations:
        raise HTTPException(status_code=409, detail="SDK preparation is already running")

    cancel = threading.Event()
    task = asyncio.create_task(
        owned_file_work(builder.sdk_manager.ensure, body.release, cancel),
        name=f"sdk-prepare-{body.jobId}",
    )
    builder.sdk_preparations[body.jobId] = {
        "task": task,
        "cancel": cancel,
        "release": body.release,
    }
    try:
        path = await task
        description = await asyncio.to_thread(
            builder.sdk_manager.describe, path, body.release,
        )
        return {"status": "done", "jobId": body.jobId, "sdk": description}
    except SDKPreparationCancelled as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except asyncio.CancelledError:
        cancel.set()
        try:
            await task
        finally:
            raise
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    finally:
        builder.sdk_preparations.pop(body.jobId, None)


@app.delete("/sdk/prepare/{job_id}")
async def cancel_sdk_preparation(job_id: str):
    assert builder is not None
    preparation = builder.sdk_preparations.get(job_id)
    if preparation is None:
        raise HTTPException(status_code=404, detail="SDK preparation is not running")
    preparation["cancel"].set()
    return {"status": "cancelling", "jobId": job_id}


# ── Web preflight routes ────────────────────────────────────


class PreflightRequest(BaseModel):
    gamePath: str
    gameId: str | None = None
    sdkTarget: str | None = None
    patches: list[dict] = Field(default_factory=list)
    lane: str | None = None
    hostOverride: str | None = None
    legacyImageLookup: str | None = None
    compressAssets: bool = True
    buildRecipe: dict | None = None
    recipeHash: str | None = None


class LintPreflightRequest(BaseModel):
    jobId: str
    gamePath: str
    gameId: str | None = None
    sdkTarget: str | None = None
    timeoutSeconds: int = 180
    patches: list[dict] = Field(default_factory=list)
    lane: str | None = None


def _validate_preflight_request(game_path: str, sdk_target: str | None) -> None:
    assert builder is not None
    error = builder.validate_game_path(game_path)
    if error:
        raise HTTPException(status_code=400, detail=error)
    if sdk_target is not None and release_version(sdk_target) != sdk_target:
        raise HTTPException(status_code=400, detail="sdkTarget must be an exact major.minor.patch release")


@app.post("/preflight")
async def web_preflight(body: PreflightRequest):
    assert builder is not None
    _validate_preflight_request(body.gamePath, body.sdkTarget)
    if body.lane is not None and body.lane not in ("py3-modern", "py2-pyapp"):
        raise HTTPException(status_code=400, detail="lane must be py3-modern or py2-pyapp")
    if body.hostOverride is not None:
        from lanes import validate_py3_host_release
        try:
            validate_py3_host_release(body.hostOverride)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        if body.lane == "py2-pyapp":
            raise HTTPException(status_code=400, detail="hostOverride is only supported on py3-modern")
    if body.legacyImageLookup is not None and body.legacyImageLookup not in ("auto", "on", "off"):
        raise HTTPException(status_code=400, detail="legacyImageLookup must be one of: auto, on, off")
    if body.recipeHash is not None and not re.fullmatch(r"[0-9a-f]{64}", body.recipeHash):
        raise HTTPException(status_code=400, detail="recipeHash must be a 64-character hex sha256 digest")
    try:
        return await owned_file_work(partial(
            scan_game_preflight,
            builder,
            body.gamePath,
            body.sdkTarget,
            body.patches,
            body.gameId,
            body.lane,
            body.hostOverride,
            legacy_image_lookup=body.legacyImageLookup,
            compress_assets=body.compressAssets,
            build_recipe=body.buildRecipe,
            recipe_hash=body.recipeHash,
        ))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/preflight/lint")
async def web_preflight_lint(body: LintPreflightRequest):
    assert builder is not None
    _validate_preflight_request(body.gamePath, body.sdkTarget)
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", body.jobId):
        raise HTTPException(status_code=400, detail="Invalid lint job ID")
    if body.gameId is not None and not re.fullmatch(r"[a-f0-9]{32}", body.gameId):
        raise HTTPException(status_code=400, detail="Invalid game ID")
    if body.lane is not None and body.lane not in ("py3-modern", "py2-pyapp"):
        raise HTTPException(status_code=400, detail="lane must be py3-modern or py2-pyapp")
    timeout_seconds = min(max(int(body.timeoutSeconds), 30), 600)
    try:
        return await run_target_sdk_lint(
            builder,
            body.jobId,
            body.gamePath,
            body.sdkTarget,
            timeout_seconds,
            body.patches,
            body.gameId,
            body.lane,
        )
    except SDKNotCachedError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.delete("/preflight/lint/{job_id}")
async def cancel_web_preflight_lint(job_id: str):
    assert builder is not None
    proc = getattr(builder, "active_lints", {}).get(job_id)
    if proc is None or proc.returncode is not None:
        raise HTTPException(status_code=404, detail="Lint check is not running")
    kill_process_group(proc)
    return {"status": "cancelling", "jobId": job_id}


# ── Build routes ───────────────────────────────────────────


@app.get("/health")
async def health():
    """Service health check with SDK version and uptime."""
    assert builder is not None
    return {
        "status": "ok",
        "service": "vnm-builder",
        "version": "1.0.0",
        "sdkVersion": builder.sdk_version,
        "sdkAvailable": builder.sdk_available(),
        "uptime": round(time.time() - _start_time, 1),
    }


@app.post("/build", status_code=202, response_model=BuildAccepted)
async def start_build(body: BuildRequest):
    """Enqueue a Ren'Py web build.

    Returns 202 Accepted immediately; the build runs asynchronously.
    """
    assert builder is not None
    assert build_queue is not None

    # Reject new builds during shutdown
    if _shutting_down:
        raise HTTPException(
            status_code=503,
            detail="Service is shutting down, not accepting new builds.",
        )

    # Validate SDK availability
    if not builder.sdk_available():
        raise HTTPException(
            status_code=503,
            detail="Ren'Py SDK is not available. Ensure the SDK volume is mounted.",
        )

    # Validate the game path
    error = builder.validate_game_path(body.gamePath)
    if error:
        raise HTTPException(status_code=400, detail=error)

    if body.sdkTarget is not None and release_version(body.sdkTarget) != body.sdkTarget:
        raise HTTPException(status_code=400, detail="sdkTarget must be an exact major.minor.patch release")
    if body.lane is not None and body.lane not in ("py3-modern", "py2-pyapp"):
        raise HTTPException(status_code=400, detail="lane must be py3-modern or py2-pyapp")
    if body.hostSdkVersion is not None and release_version(body.hostSdkVersion) != body.hostSdkVersion:
        raise HTTPException(status_code=400, detail="hostSdkVersion must be an exact major.minor.patch release")
    if body.candidateId is not None and not re.fullmatch(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}", body.candidateId):
        raise HTTPException(status_code=400, detail="candidateId must be a UUID string")
    if body.candidateId and body.targetSubdir and body.targetSubdir != f".vnm-candidates/{body.gameId}/{body.candidateId}":
        raise HTTPException(status_code=400, detail="targetSubdir does not match candidateId")
    if body.legacyImageLookup is not None and body.legacyImageLookup not in ("auto", "on", "off"):
        raise HTTPException(status_code=400, detail="legacyImageLookup must be one of: auto, on, off")
    if body.recipeHash is not None and not re.fullmatch(r"[0-9a-f]{64}", body.recipeHash):
        raise HTTPException(status_code=400, detail="recipeHash must be a 64-character hex sha256 digest")

    # Enqueue
    await build_queue.add(
        job_id=body.jobId,
        game_id=body.gameId,
        game_path=body.gamePath,
        compress_assets=body.compressAssets,
        force_recompress=body.forceRecompress,
        patches=body.patches,
        sdk_target=body.sdkTarget,
        target_subdir=body.targetSubdir,
        lane=body.lane,
        plugin_overrides=body.pluginOverrides,
        candidate_id=body.candidateId,
        host_sdk_version=body.hostSdkVersion,
        allow_host_fallback=body.allowHostFallback,
        **({"legacy_image_lookup": body.legacyImageLookup} if body.legacyImageLookup else {}),
        **({"build_recipe": body.buildRecipe, "recipe_hash": body.recipeHash} if body.recipeHash else {}),
    )

    return BuildAccepted(jobId=body.jobId)


_verify_tasks: dict[str, asyncio.Task] = {}


@app.post("/verify-candidate", status_code=202)
async def start_candidate_verification(body: VerifyCandidateRequest):
    """Re-run Playwright verification on an already staged candidate build."""
    assert builder is not None
    import httpx

    candidate_id = body.candidateId
    game_id = body.gameId
    expected_dir = f".vnm-candidates/{game_id}/{candidate_id}"
    if body.dirName != expected_dir or not re.fullmatch(r"\.vnm-candidates/[a-f0-9]{32}/[0-9a-fA-F-]{36}", body.dirName):
        raise HTTPException(status_code=400, detail="dirName must be .vnm-candidates/<gameId>/<candidateId>")
    if candidate_id in _verify_tasks and not _verify_tasks[candidate_id].done():
        raise HTTPException(status_code=409, detail="Candidate verification is already running")

    from build_storage import resolve_target_dir
    try:
        target_dir, _rel = resolve_target_dir(builder.web_builds_path, "", body.dirName)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    async def _run_and_report():
        from playwright_verifier import run_web_build_verification, concise_summary
        ev_dir = Path(builder.web_builds_path) / ".vnm-evidence" / candidate_id
        try:
            if not (target_dir / "index.html").is_file():
                summary = {"status": "failed", "fatalError": "Candidate build files are missing on disk.", "checks": {}}
                status = "failed"
            else:
                lane = "py2-pyapp" if (target_dir / "index.html").read_text(encoding="utf-8", errors="replace").find('"shellFamily":"pyapp"') != -1 else "py3-modern"
                report = await asyncio.to_thread(
                    run_web_build_verification, target_dir, ev_dir, lane=lane, expect_video=True,
                )
                status = report.get("status", "error")
                summary = concise_summary(report, f".vnm-evidence/{candidate_id}")
        except Exception as exc:
            status = "error"
            summary = {"status": "error", "fatalError": str(exc)[:400], "checks": {}}
        try:
            async with httpx.AsyncClient(timeout=30) as client:
                resp = await client.post(
                    f"{builder.api_url}/api/v1/internal/candidates/{candidate_id}/verification",
                    json={"gameId": game_id, "playwrightStatus": status, "playwrightSummary": summary},
                )
                if resp.status_code >= 400:
                    logger.error("Candidate verification callback failed: %s %s", resp.status_code, resp.text)
        except Exception as exc:
            logger.error("Candidate verification callback error: %s", exc)

    _verify_tasks[candidate_id] = asyncio.create_task(_run_and_report())
    return {"accepted": True, "candidateId": candidate_id}


@app.delete("/build/{job_id}")
async def cancel_build(job_id: str):
    """Cancel a queued or running build."""
    assert build_queue is not None

    status = build_queue.get_status(job_id)
    if status is None:
        raise HTTPException(status_code=404, detail=f"Job {job_id} not found")

    if status not in ("queued", "building"):
        raise HTTPException(
            status_code=400,
            detail=f"Cannot cancel job with status '{status}'",
        )

    cancelled = await build_queue.cancel(job_id)
    if not cancelled:
        raise HTTPException(status_code=404, detail=f"Job {job_id} not found or already finished")

    return {"status": "cancelled", "jobId": job_id}


@app.get("/build/{job_id}")
async def build_status(job_id: str):
    assert build_queue is not None
    record = build_queue.get_record(job_id)
    if record is None:
        raise HTTPException(status_code=404, detail="Job not found")
    return record


@app.get("/build/{job_id}/log")
async def stream_build_log(job_id: str, request: Request):
    """SSE stream of build log lines for the given job.

    First replays any existing lines from the log file, then streams
    new lines as they appear. Sends a ``done`` event when the build
    finishes and closes the connection.
    """
    assert build_queue is not None
    assert builder is not None

    # Check if we have a log file for this job
    log_file = builder.logs_dir / f"{job_id}.log"

    # Subscribe to live log stream
    sub_queue = build_queue.subscribe_logs(job_id)

    async def _event_generator():
        try:
            # Phase 1: Replay existing log lines from file
            if log_file.is_file():
                with open(log_file, "r", encoding="utf-8") as f:
                    for line in f:
                        line = line.rstrip("\n\r")
                        if line:
                            yield f"data: {line}\n\n"

            # Phase 2: Stream live lines from subscriber queue
            status = build_queue.get_status(job_id)
            if status in ("done", "failed", "cancelled"):
                # Build already finished — just send the done event
                yield f"event: done\ndata: {status}\n\n"
                return

            while True:
                # Check for client disconnect
                if await request.is_disconnected():
                    break

                try:
                    line = await asyncio.wait_for(sub_queue.get(), timeout=30.0)
                except asyncio.TimeoutError:
                    # Send keepalive comment
                    yield ": keepalive\n\n"
                    continue

                if line is None:
                    # Sentinel: stream ended
                    final_status = build_queue.get_status(job_id) or "done"
                    yield f"event: done\ndata: {final_status}\n\n"
                    break

                yield f"data: {line}\n\n"

        finally:
            build_queue.unsubscribe_logs(job_id, sub_queue)

    return StreamingResponse(
        _event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


# ── Entrypoint ─────────────────────────────────────────────
if __name__ == "__main__":
    log_level = os.getenv("LOG_LEVEL", "info").lower()
    uvicorn.run(
        "main:app",
        host="0.0.0.0",
        port=3002,
        log_level=log_level,
    )
