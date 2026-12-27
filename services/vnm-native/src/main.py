"""Local-only FastAPI supervisor for vnm-native.

- Binds to container 0.0.0.0:8080; compose publishes ONLY 127.0.0.1:<port>.
- Owns Docker API calls; per-session KasmVNC game containers run on an internal network.
- Reverse-proxies KasmVNC HTTP and WebSocket traffic while injecting upstream Basic Auth
  server-side so browsers never see container IPs or VNC passwords.
"""

from __future__ import annotations

import asyncio
import base64
from contextlib import asynccontextmanager, suppress
import json
import logging
import os
from pathlib import Path, PurePosixPath
import ipaddress
import re
import secrets
import ssl
import time

from fastapi import APIRouter, Body, Depends, FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse, Response, StreamingResponse
from starlette.websockets import WebSocketState
import httpx
from pydantic import BaseModel, ConfigDict, Field
import websockets

from bench import BenchStore, compute_cpu_percent, parse_capture_stats_from_logs, runs_to_csv
from config import settings_from_env
from sessions import SessionError, SessionManager, basic_auth_header, kasm_http_url, kasm_ws_url

logger = logging.getLogger("vnm-native")
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")

COOKIE_NAME = "vnm_native_auth"
STATIC_DIR = Path(__file__).resolve().parents[1] / "static"


def _unverified_ssl_context() -> ssl.SSLContext:
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    return ctx


@asynccontextmanager
async def lifespan(app: FastAPI):
    settings = settings_from_env()
    manager = SessionManager(settings)
    app.state.settings = settings
    app.state.manager = manager
    app.state.bench_store = None
    app.state.public_ip_cache = None
    if not settings.get("standalone_ui", True) and len(settings.get("internal_token") or "") < 32:
        raise RuntimeError(
            "NATIVE_INTERNAL_TOKEN (>=32 characters) is required when VNM_NATIVE_STANDALONE_UI=0. "
            "Generate with: openssl rand -hex 32"
        )
    with suppress(Exception):
        _get_bench_store()
    try:
        await manager.startup()
    except Exception as exc:
        logger.exception("Docker initialization failed: %s", exc)
        # Keep HTTP server alive so /api/health and UI can report degraded state.
        app.state.init_error = str(exc)

    async def reaper_loop():
        while True:
            await asyncio.sleep(30)
            with suppress(Exception):
                reaped = await manager.reap_idle_once()
                if reaped:
                    logger.info("Reaped idle sessions: %s", ", ".join(reaped))

    task = asyncio.create_task(reaper_loop())
    yield
    task.cancel()
    with suppress(asyncio.CancelledError):
        await task
    if app.state.settings:
        # Do not hang shutdown if Docker daemon is unreachable.
        with suppress(Exception):
            await asyncio.wait_for(manager.stop_all(), timeout=30)


app = FastAPI(title="vnm-native (local prototype)", lifespan=lifespan)


def _standalone() -> bool:
    return bool(app.state.settings.get("standalone_ui", True))


def _token_valid(candidate: str | None) -> bool:
    expected = app.state.settings["token"]
    return bool(candidate) and secrets.compare_digest(candidate, expected)


def _request_authenticated(request: Request) -> bool:
    if not _standalone():
        return False
    auth = request.headers.get("authorization", "")
    if auth.startswith("Bearer ") and _token_valid(auth[7:]):
        return True
    return _token_valid(request.cookies.get(COOKIE_NAME))


async def require_auth(request: Request) -> None:
    if not _standalone():
        raise HTTPException(status_code=404, detail="Standalone UI disabled.")
    if not _request_authenticated(request):
        raise HTTPException(status_code=401, detail="Local token required.")


class LoginBody(BaseModel):
    token: str


class CreateSessionBody(BaseModel):
    gameId: str
    resolution: str | None = None
    mode: str | None = None
    bitrateMbps: float | None = None
    gameFps: int | None = None
    skipSplash: bool | None = None


@app.get("/", response_class=HTMLResponse)
async def index_page():
    if not _standalone():
        raise HTTPException(status_code=404, detail="Standalone UI disabled.")
    html_path = STATIC_DIR / "index.html"
    return HTMLResponse(html_path.read_text(encoding="utf-8"), headers={"Cache-Control": "no-store"})


@app.get("/audio-worklet.js", include_in_schema=False)
async def audio_worklet_js():
    if not _standalone():
        raise HTTPException(status_code=404, detail="Standalone UI disabled.")
    path = STATIC_DIR / "audio-worklet.js"
    return HTMLResponse(
        path.read_text(encoding="utf-8"),
        media_type="application/javascript",
        headers={"Cache-Control": "no-store"},
    )


@app.get("/bench.js", include_in_schema=False)
async def bench_js():
    if not _standalone():
        raise HTTPException(status_code=404, detail="Standalone UI disabled.")
    path = STATIC_DIR / "bench.js"
    return Response(
        content=path.read_text(encoding="utf-8"),
        media_type="application/javascript",
        headers={"Cache-Control": "no-store"},
    )


@app.get("/healthz", include_in_schema=False)
async def healthz():
    return {"ok": True}


@app.get("/api/health")
async def health():
    if not _standalone():
        raise HTTPException(status_code=404, detail="Standalone UI disabled.")
    settings = app.state.settings
    init_error = getattr(app.state, "init_error", None)
    return {
        "status": "ok" if not init_error else "degraded",
        "dockerError": init_error,
        "maxSessions": settings["max_sessions"],
        "idleTimeoutSeconds": settings["idle_timeout_seconds"],
        "project": settings["project_label"],
        "iceServers": settings.get("ice_servers", []),
    }


@app.post("/api/login")
async def login(body: LoginBody):
    if not _standalone():
        raise HTTPException(status_code=404, detail="Standalone UI disabled.")
    if not _token_valid(body.token):
        raise HTTPException(status_code=401, detail="Invalid token.")
    response = JSONResponse({"ok": True})
    response.set_cookie(COOKIE_NAME, body.token, httponly=True, path="/", samesite="lax")
    return response


@app.get("/api/games")
async def games(_=Depends(require_auth)):
    return {
        "items": await app.state.manager.list_games(),
        "sessions": await app.state.manager.list_sessions(),
        "library": app.state.manager.library_info() if hasattr(app.state.manager, "library_info") else None,
    }


@app.post("/api/games/rescan")
async def rescan_games(_=Depends(require_auth)):
    return await app.state.manager.rescan_library()


@app.get("/api/sessions")
async def sessions(_=Depends(require_auth)):
    return {"items": await app.state.manager.list_sessions()}


@app.post("/api/sessions")
async def create_session(body: CreateSessionBody, _=Depends(require_auth)):
    try:
        session = await app.state.manager.create_session(
            body.gameId, body.resolution, body.mode, body.bitrateMbps, game_fps=body.gameFps,
            skip_splash=body.skipSplash,
        )
    except SessionError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    return session


# ── Objective bench suite API (server-side JSON persistence on /bench-data volume) ──


def _get_bench_store() -> BenchStore:
    store = getattr(app.state, "bench_store", None)
    if store is None:
        settings = getattr(app.state, "settings", None) or {}
        root = os.environ.get("VNM_NATIVE_BENCH_DIR", "/bench-data")
        store = BenchStore(root, max_runs=int(settings.get("bench_max_runs", 300)))
        app.state.bench_store = store
    return store


async def _collect_case_host_meta(session_id: str | None) -> tuple[dict, int | None]:
    manager = getattr(app.state, "manager", None)
    sessions = getattr(manager, "sessions", None)
    other_sessions = None
    container_id = None
    if isinstance(sessions, dict):
        other_sessions = sum(
            1 for sid, s in sessions.items()
            if sid != session_id and isinstance(s, dict) and s.get("status") not in ("stopped", "exited")
        )
        if session_id and isinstance(sessions.get(session_id), dict):
            container_id = sessions[session_id].get("containerId")
    if not container_id or not hasattr(manager, "_docker"):
        return {}, other_sessions

    def _sync():
        client = manager._docker()
        c = client.containers.get(container_id)
        st = c.stats(stream=False)
        cpu = compute_cpu_percent(st)
        raw = c.logs(tail=200)
        text = raw.decode("utf-8", errors="replace") if isinstance(raw, (bytes, bytearray)) else str(raw or "")
        out = parse_capture_stats_from_logs(text)
        if cpu is not None:
            out["containerCpuPctAvg"] = cpu
        return out

    try:
        health = await asyncio.wait_for(asyncio.to_thread(_sync), timeout=5.0)
        return health, other_sessions
    except Exception as exc:
        logger.debug("Bench host stats collection skipped: %s", exc)
        return {}, other_sessions


@app.get("/api/bench/runs")
async def bench_list_runs(limit: int = 200, gameId: str | None = None, pinned: bool | None = None, _=Depends(require_auth)):
    store = _get_bench_store()
    return {"items": store.list_summaries(limit=limit, game_id=gameId, pinned=pinned), "maxRuns": store.max_runs}


@app.post("/api/bench/runs")
async def bench_create_run(body: dict | None = Body(None), _=Depends(require_auth)):
    return _get_bench_store().create_run(body or {})


@app.post("/api/bench/runs/import")
async def bench_import_runs(body=Body(...), _=Depends(require_auth)):
    result = _get_bench_store().import_payload(body)
    if result.get("error"):
        raise HTTPException(status_code=400, detail=result["error"])
    return result


@app.get("/api/bench/export/all")
async def bench_export_all(_=Depends(require_auth)):
    bundle = _get_bench_store().export_bundle()
    fname = f"vnm-bench-export-{time.strftime('%Y%m%d-%H%M%S')}.json"
    return Response(
        content=json.dumps(bundle, ensure_ascii=False),
        media_type="application/json",
        headers={"Content-Disposition": f'attachment; filename="{fname}"'},
    )


@app.get("/api/bench/export.csv")
async def bench_export_csv_all(ids: str | None = None, _=Depends(require_auth)):
    store = _get_bench_store()
    runs = list(store.export_bundle()["runs"])
    if ids:
        wanted = {x.strip() for x in ids.split(",") if x.strip()}
        runs = [r for r in runs if r.get("id") in wanted]
    return Response(
        content=runs_to_csv(runs),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": 'attachment; filename="vnm-bench-samples.csv"'},
    )


@app.get("/api/bench/runs/{run_id}")
async def bench_get_run(run_id: str, _=Depends(require_auth)):
    run = _get_bench_store().get_run(run_id)
    if run is None:
        raise HTTPException(status_code=404, detail="Bench run not found.")
    return run


@app.put("/api/bench/runs/{run_id}")
async def bench_update_run(run_id: str, body: dict = Body(...), _=Depends(require_auth)):
    run = _get_bench_store().update_run(run_id, body)
    if run is None:
        raise HTTPException(status_code=404, detail="Bench run not found.")
    return run


@app.delete("/api/bench/runs/{run_id}")
async def bench_delete_run(run_id: str, _=Depends(require_auth)):
    if not _get_bench_store().delete_run(run_id):
        raise HTTPException(status_code=404, detail="Bench run not found.")
    return {"status": "deleted"}


@app.put("/api/bench/runs/{run_id}/cases/{case_id}")
async def bench_save_case(run_id: str, case_id: str, body: dict = Body(...), _=Depends(require_auth)):
    store = _get_bench_store()
    if store.get_run(run_id) is None:
        raise HTTPException(status_code=404, detail="Bench run not found.")
    if not isinstance(body.get("caseId") if "caseId" in body else case_id, str):
        raise HTTPException(status_code=400, detail="Invalid caseId.")
    session_info = body.get("sessionInfo") if isinstance(body.get("sessionInfo"), dict) else {}
    sid = session_info.get("sessionId")
    health_extra, other_sessions = await _collect_case_host_meta(sid)
    saved = store.save_case(run_id, case_id, body, health_extra=health_extra, other_sessions=other_sessions)
    if saved is None:
        raise HTTPException(status_code=400, detail="Invalid case payload.")
    return {"case": saved, "caseCount": len(store.get_run(run_id)["cases"])}


@app.get("/api/bench/runs/{run_id}/export")
async def bench_export_run(run_id: str, _=Depends(require_auth)):
    run = _get_bench_store().get_run(run_id)
    if run is None:
        raise HTTPException(status_code=404, detail="Bench run not found.")
    return Response(
        content=json.dumps(run, ensure_ascii=False, indent=2),
        media_type="application/json",
        headers={"Content-Disposition": f'attachment; filename="vnm-bench-{run_id[:8]}.json"'},
    )


@app.get("/api/bench/runs/{run_id}/export.csv")
async def bench_export_run_csv(run_id: str, _=Depends(require_auth)):
    run = _get_bench_store().get_run(run_id)
    if run is None:
        raise HTTPException(status_code=404, detail="Bench run not found.")
    return Response(
        content=runs_to_csv([run]),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="vnm-bench-{run_id[:8]}.csv"'},
    )


@app.post("/api/sessions/{session_id}/stop")
@app.delete("/api/sessions/{session_id}")
async def stop_session(session_id: str, _=Depends(require_auth)):
    stopped = await app.state.manager.stop_session(session_id, reason="user")
    if not stopped:
        raise HTTPException(status_code=404, detail="Session not found.")
    return {"status": "stopped"}


@app.get("/api/sessions/{session_id}/game-log")
async def game_log(session_id: str, _=Depends(require_auth)):
    try:
        log = await app.state.manager.game_log(session_id)
    except SessionError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    return {"log": log}


# WebRTC uses direct loopback UDP port forwarding (no TURN relay needed locally).


# ── WebRTC signaling bridge (SDP offer/answer + input events; A/V over loopback UDP) ──

async def _get_public_ip() -> str | None:
    """Discover current public IPv4 via HTTPS IP echo (cached 60s). Never raises."""
    settings = app.state.settings or {}
    override = (settings.get("advertise_ip") or "").strip()
    if override:
        return override
    now = time.time()
    cache = getattr(app.state, "public_ip_cache", None)
    if cache and now - cache.get("at", 0) < 60:
        return cache.get("ip")
    url = settings.get("public_ip_url") or "https://1.1.1.1/cdn-cgi/trace"
    found = None
    try:
        async with httpx.AsyncClient(timeout=3.0) as client:
            resp = await client.get(url)
            if resp.status_code == 200:
                for line in resp.text.splitlines():
                    if line.strip().startswith("ip="):
                        found = line.split("=", 1)[1].strip()
                        break
                if not found and resp.text.strip():
                    found = resp.text.strip().splitlines()[0].strip()
    except Exception as exc:
        logger.info("Public IP lookup via %s failed: %s", url, exc)
    valid = None
    if found:
        try:
            addr = ipaddress.ip_address(found)
            if addr.version == 4 and addr.is_global:
                valid = str(addr)
        except ValueError:
            pass
    app.state.public_ip_cache = {"at": now, "ip": valid}
    if not valid:
        logger.info("Public WAN IPv4 not available from %s; advertising LAN candidate only.", url)
    return valid


_WS_REASONS = {
    "takeover": (4420, "Session opened on another device"),
    "admin": (4423, "Session ended by an administrator"),
    "idle": (4424, "Session ended after inactivity"),
    "user": (4425, "Session ended"),
}


def _safe_ws_close_code(code: int | None, fallback: int = 1000) -> int:
    """Only allow wire-valid close codes (never reserved 1005/1006/1015)."""
    if code in (1000, 1001, 1002, 1003, 1007, 1008, 1009, 1010, 1011):
        return int(code)
    if isinstance(code, int) and 3000 <= code <= 4999:
        return code
    return fallback


def _upstream_close_info(upstream) -> tuple[int, str]:
    proto = getattr(upstream, "protocol", None)
    code = getattr(upstream, "close_code", None) or getattr(proto, "close_code", None) or 1000
    reason = getattr(upstream, "close_reason", None) or getattr(proto, "close_reason", None) or ""
    code = _safe_ws_close_code(code, 1011 if code not in (None, 1005) else 1000)
    reason_bytes = str(reason).encode("utf-8")[:120]
    return code, reason_bytes.decode("utf-8", errors="ignore")


async def _run_webrtc_proxy(websocket: WebSocket, session_id: str, dual_candidates: bool) -> None:
    manager: SessionManager = app.state.manager
    session = manager.sessions.get(session_id)
    if not session or session.get("mode") != "webrtc" or session["status"] != "running" or not session.get("ip"):
        await websocket.close(code=4409)
        return

    upstream_url = f"ws://{session['ip']}:8080/ws?token={session['signalToken']}"
    try:
        upstream = await websockets.connect(upstream_url, max_size=4 * 1024 * 1024, ping_interval=None, open_timeout=15)
    except Exception as exc:
        # Log exception class only: websocket exception strings can include URL query (?token=...).
        logger.warning("WebRTC signaling upstream failed for session %s (%s)", session_id, type(exc).__name__)
        await websocket.close(code=1011)
        return

    await websocket.accept()
    session["activeStreams"] += 1
    session["lastViewerAt"] = time.time()

    from sessions import rewrite_sdp_for_loopback, rewrite_sdp_dual_candidates

    settings = manager.settings
    lan_ip = (settings.get("lan_ip") or "").strip()
    wan_ip = (await _get_public_ip()) if dual_candidates else ""
    from sessions import valid_ipv4_literal
    override_ip = valid_ipv4_literal(settings.get("advertise_ip"), allow_loopback=True)
    host_hdr = (websocket.headers.get("host") or "").split(":")[0].strip()
    if dual_candidates:
        # Integrated mode: advertise only verified IPv4 literals (LAN + discovered WAN),
        # never the WS Host header domain. If both fail, omit candidates cleanly and flag it.
        fallback_ip = override_ip or valid_ipv4_literal(lan_ip, allow_loopback=False)
        adv_ip = fallback_ip or ""
        session["advertiseIp"] = wan_ip or fallback_ip or None
    else:
        adv_ip = override_ip or valid_ipv4_literal(host_hdr, allow_loopback=True) or "127.0.0.1"
        session["advertiseIp"] = adv_ip
    session["lanCandidateIp"] = valid_ipv4_literal(lan_ip, allow_loopback=False) or None

    upstream_close: dict = {"code": None, "reason": ""}
    browser_close: dict = {"code": 1000}
    peer_closed = False

    async def _end_peer(reason: str) -> None:
        nonlocal peer_closed
        code, close_text = _WS_REASONS.get(reason, _WS_REASONS["user"])
        upstream_close["code"] = code
        upstream_close["reason"] = close_text
        peer_closed = True
        with suppress(Exception):
            if websocket.client_state == WebSocketState.CONNECTED:
                await asyncio.wait_for(websocket.send_text(json.dumps({"type": "session-ended", "reason": reason})), timeout=1.5)
        with suppress(Exception):
            await asyncio.wait_for(websocket.close(code=code, reason=close_text), timeout=2)
        with suppress(Exception):
            await asyncio.wait_for(upstream.close(code=code, reason=close_text), timeout=2)

    callbacks = session.setdefault("_end_callbacks", set())
    callbacks.add(_end_peer)

    async def browser_to_upstream():
        try:
            while True:
                event = await websocket.receive()
                if event.get("type") == "websocket.disconnect":
                    browser_close["code"] = _safe_ws_close_code(event.get("code"), 1000)
                    break
                if event.get("text") is not None:
                    text = event["text"]
                    try:
                        msg = json.loads(text)
                        if msg.get("type") == "offer" and msg.get("sdp"):
                            msg["sdp"] = rewrite_sdp_for_loopback(msg["sdp"], None, strip_mdns=True)
                            text = json.dumps(msg)
                    except ValueError:
                        pass
                    await upstream.send(text)
        except Exception:
            pass

    async def upstream_to_browser():
        # websockets' async-for re-raises ConnectionClosed for non-1000 close codes
        # (e.g. 4420 takeover) — catch it so we can forward the exact close code.
        try:
            async for message in upstream:
                if isinstance(message, bytes):
                    await websocket.send_bytes(message)
                else:
                    try:
                        msg = json.loads(message)
                        if msg.get("type") == "answer" and msg.get("sdp") and session.get("hostUdpPort"):
                            if dual_candidates:
                                rewritten = rewrite_sdp_dual_candidates(
                                    msg["sdp"], session["hostUdpPort"], lan_ip=lan_ip or None, wan_ip=wan_ip or None
                                )
                                if not rewritten and not adv_ip:
                                    logger.warning(
                                        "No valid LAN/WAN IPv4 candidate available for session %s; answer has no host candidates. Set VNM_NATIVE_LAN_IP.",
                                        session_id,
                                    )
                                msg["sdp"] = rewritten or rewrite_sdp_for_loopback(msg["sdp"], session["hostUdpPort"], advertise_ip=adv_ip)
                                msg["wanAvailable"] = bool(wan_ip)
                            else:
                                msg["sdp"] = rewrite_sdp_for_loopback(msg["sdp"], session["hostUdpPort"], advertise_ip=adv_ip)
                            message = json.dumps(msg)
                    except ValueError:
                        pass
                    await websocket.send_text(message)
        except Exception:
            pass
        finally:
            if not peer_closed:
                code, reason = _upstream_close_info(upstream)
                upstream_close["code"] = code
                upstream_close["reason"] = reason

    pump_browser: asyncio.Task | None = None
    pump_upstream: asyncio.Task | None = None
    try:
        pump_browser = asyncio.create_task(browser_to_upstream())
        pump_upstream = asyncio.create_task(upstream_to_browser())
        done, _pending = await asyncio.wait(
            {pump_browser, pump_upstream},
            return_when=asyncio.FIRST_COMPLETED,
        )
        for task in done:
            with suppress(Exception):
                task.exception()
    except Exception as exc:
        logger.info("WebRTC signaling bridge closed (%s)", type(exc).__name__)
    finally:
        session["activeStreams"] = max(0, session["activeStreams"] - 1)
        session["lastViewerAt"] = time.time()
        callbacks.discard(_end_peer)
        # Ensure cancelled pump tasks actually finish before releasing sockets (no FD/task leaks).
        for t in (pump_browser, pump_upstream):
            if t is not None and not t.done():
                t.cancel()
        for t in (pump_browser, pump_upstream):
            if t is not None:
                with suppress(Exception, asyncio.CancelledError):
                    await t
        if not peer_closed:
            with suppress(Exception):
                await asyncio.wait_for(upstream.close(code=_safe_ws_close_code(browser_close.get("code"), 1000), reason=""), timeout=5)
        else:
            with suppress(Exception):
                await asyncio.wait_for(upstream.close(), timeout=5)
        if not peer_closed and getattr(websocket, "client_state", None) == WebSocketState.CONNECTED:
            code = upstream_close.get("code") or 1000
            reason = str(upstream_close.get("reason") or "")
            with suppress(Exception):
                await asyncio.wait_for(websocket.close(code=_safe_ws_close_code(code, 1011), reason=reason), timeout=5)


# ── Legacy standalone WebRTC signaling WS (disabled when standalone_ui=False) ──

@app.websocket("/api/sessions/{session_id}/webrtc")
async def webrtc_signal_proxy(websocket: WebSocket, session_id: str):
    if not _standalone():
        await websocket.close(code=4404)
        return
    token = websocket.cookies.get(COOKIE_NAME) or websocket.query_params.get("token")
    if not _token_valid(token):
        await websocket.close(code=4401)
        return
    await _run_webrtc_proxy(websocket, session_id, dual_candidates=False)


# ── Internal API (requires X-VNM-Native-Token; used only by vnm-api) ──

def _internal_token_valid(candidate: str | None) -> bool:
    settings = app.state.settings or {}
    expected = settings.get("internal_token") or ""
    return bool(expected) and bool(candidate) and secrets.compare_digest(candidate, expected)


async def require_internal_token(request: Request) -> None:
    if not _internal_token_valid(request.headers.get("x-vnm-native-token")):
        raise HTTPException(status_code=401, detail="Invalid internal token.")


internal_router = APIRouter(prefix="/internal", dependencies=[Depends(require_internal_token)])


class InternalCreateSessionBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    gameId: str = Field(pattern=r"^[a-f0-9]{32}$")
    userId: str = Field(pattern=r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
    title: str = Field(min_length=1, max_length=200)
    librarySubdir: str = Field(min_length=1, max_length=400)
    launchScript: str = Field(min_length=1, max_length=128)
    resolution: str | None = Field(default="1920x1080", pattern=r"^(1920x1080|1280x720)$")
    gameFps: int | None = Field(default=30, ge=15, le=60)
    bitrateMbps: float | None = Field(default=12.0, ge=1, le=40)
    skipSplash: bool | None = True
    patchBundleId: str | None = Field(default=None, pattern=r"^[a-f0-9]{32}$")
    patchCount: int = Field(default=0, ge=0, le=500)


def _validate_subdir(value: str) -> str:
    if not value or "\\" in value or ":" in value or "\x00" in value:
        raise HTTPException(status_code=400, detail="Invalid librarySubdir.")
    p = PurePosixPath(value)
    if p.is_absolute() or not p.parts or any(part in ("", ".", "..") for part in p.parts):
        raise HTTPException(status_code=400, detail="Invalid librarySubdir.")
    return "/".join(p.parts)


def _validate_launch_script(value: str) -> str:
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9 ._-]{0,127}\.sh", value) or "/" in value or "\\" in value:
        raise HTTPException(status_code=400, detail="launchScript must be a root-level .sh filename.")
    return value


@internal_router.get("/health")
async def internal_health():
    manager: SessionManager = app.state.manager
    settings = manager.settings
    active = sum(1 for s in manager.sessions.values() if s["status"] not in ("stopped", "exited"))
    return {
        "status": "ok" if not getattr(app.state, "init_error", None) else "degraded",
        "projectLabel": settings["project_label"],
        "activeSessions": active,
        "maxSessions": settings["max_sessions"],
        "userMaxSessions": settings.get("user_max_sessions", 2),
        "udpPortRange": settings.get("udp_port_range") or None,
        "runtimeImage": settings.get("webrtc_runtime_image"),
        "runtimeImageState": manager.runtime_image_state,
        "runtimeAutoRebuild": bool(settings.get("runtime_auto_rebuild")),
        "gpuEnabled": bool(settings.get("gpu_enabled")),
        "glMode": settings.get("gl_mode"),
        "idleTimeoutSeconds": settings.get("idle_timeout_seconds"),
        "standaloneUi": bool(settings.get("standalone_ui", True)),
    }


@internal_router.post("/sessions")
async def internal_create_session(body: InternalCreateSessionBody):
    settings = app.state.settings
    subdir = _validate_subdir(body.librarySubdir)
    script = _validate_launch_script(body.launchScript)
    lib_dir = (settings.get("library_dir") or "/library").rstrip("/")
    check_script = Path(lib_dir) / PurePosixPath(subdir) / script
    if not check_script.is_file():
        raise HTTPException(status_code=400, detail="Launch script not found in game directory.")
    lib_host = (settings.get("library_host_path") or "").rstrip("/")
    if not lib_host:
        raise HTTPException(status_code=500, detail="library_host_path not configured on supervisor.")
    # Validate on the container-visible /library mount (host_dir only exists on the
    # host and is passed verbatim to Docker as the sibling container bind source).
    check_dir = Path(lib_dir) / PurePosixPath(subdir)
    if not check_dir.is_dir():
        raise HTTPException(status_code=400, detail="Game directory not found in library mount.")
    host_dir = os.path.join(lib_host, *subdir.split("/"))

    entry_override = {
        "id": body.gameId,
        "title": body.title,
        "launchScript": script,
        "gameDir": "/game",
        "volume": host_dir,
        "patchCount": body.patchCount,
    }
    if body.patchBundleId is not None:
        entry_override["patchBundleId"] = body.patchBundleId
    try:
        session = await app.state.manager.create_session(
            body.gameId, body.resolution, "webrtc", body.bitrateMbps,
            game_fps=body.gameFps, skip_splash=body.skipSplash,
            external_user_id=body.userId, entry_override=entry_override,
        )
    except SessionError as exc:
        payload = {"detail": str(exc)}
        if getattr(exc, "code", None):
            payload["code"] = exc.code
        existing_id = getattr(exc, "existing_session_id", None)
        if existing_id:
            payload["existingSessionId"] = existing_id
        return JSONResponse(payload, status_code=exc.status_code)
    return session


@internal_router.post("/runtime/rebuild")
async def internal_rebuild_runtime():
    try:
        result = await app.state.manager.rebuild_runtime_image()
        return {"result": result, "runtimeImageState": app.state.manager.runtime_image_state}
    except SessionError as exc:
        return JSONResponse({"detail": str(exc)}, status_code=exc.status_code)


@internal_router.get("/sessions")
async def internal_list_sessions():
    return {"items": await app.state.manager.list_sessions()}


@internal_router.get("/sessions/{session_id}")
async def internal_get_session(session_id: str):
    manager = app.state.manager
    session = await manager.get_session(session_id)
    if not session:
        recent_fn = getattr(manager, "recent_stop", None)
        recent = recent_fn(session_id) if recent_fn else None
        if recent:
            return recent
        raise HTTPException(status_code=404, detail="Session not found.")
    return session


@internal_router.post("/sessions/{session_id}/stop")
@internal_router.delete("/sessions/{session_id}")
async def internal_stop_session(session_id: str, reason: str = "user"):
    if reason not in ("user", "admin", "idle"):
        reason = "user"
    stopped = await app.state.manager.stop_session(session_id, reason=reason)
    if not stopped:
        raise HTTPException(status_code=404, detail="Session not found.")
    return {"status": "stopped"}


@internal_router.get("/sessions/{session_id}/game-log")
async def internal_game_log(session_id: str):
    try:
        log = await app.state.manager.game_log(session_id)
    except SessionError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    return {"log": log}


app.include_router(internal_router)


# ── Internal bench store API (admin-only via vnm-api; token-gated here) ──

internal_bench_router = APIRouter(prefix="/internal/bench", dependencies=[Depends(require_internal_token)])


@internal_bench_router.get("/runs")
async def ibench_list_runs(limit: int = 200, gameId: str | None = None, pinned: bool | None = None):
    store = _get_bench_store()
    return {"items": store.list_summaries(limit=limit, game_id=gameId, pinned=pinned), "maxRuns": store.max_runs}


@internal_bench_router.post("/runs")
async def ibench_create_run(body: dict | None = Body(None)):
    return _get_bench_store().create_run(body or {})


@internal_bench_router.post("/runs/import")
async def ibench_import_runs(body=Body(...)):
    result = _get_bench_store().import_payload(body)
    if result.get("error"):
        raise HTTPException(status_code=400, detail=result["error"])
    return result


@internal_bench_router.get("/export/all")
async def ibench_export_all():
    bundle = _get_bench_store().export_bundle()
    fname = f"vnm-bench-export-{time.strftime('%Y%m%d-%H%M%S')}.json"
    return Response(
        content=json.dumps(bundle, ensure_ascii=False),
        media_type="application/json",
        headers={"Content-Disposition": f'attachment; filename="{fname}"'},
    )


@internal_bench_router.get("/export.csv")
async def ibench_export_csv_all(ids: str | None = None):
    store = _get_bench_store()
    runs = list(store.export_bundle()["runs"])
    if ids:
        wanted = {x.strip() for x in ids.split(",") if x.strip()}
        runs = [r for r in runs if r.get("id") in wanted]
    return Response(
        content=runs_to_csv(runs),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": 'attachment; filename="vnm-bench-samples.csv"'},
    )


@internal_bench_router.get("/runs/{run_id}")
async def ibench_get_run(run_id: str):
    run = _get_bench_store().get_run(run_id)
    if run is None:
        raise HTTPException(status_code=404, detail="Bench run not found.")
    return run


@internal_bench_router.put("/runs/{run_id}")
async def ibench_update_run(run_id: str, body: dict = Body(...)):
    run = _get_bench_store().update_run(run_id, body)
    if run is None:
        raise HTTPException(status_code=404, detail="Bench run not found.")
    return run


@internal_bench_router.delete("/runs/{run_id}")
async def ibench_delete_run(run_id: str):
    if not _get_bench_store().delete_run(run_id):
        raise HTTPException(status_code=404, detail="Bench run not found.")
    return {"status": "deleted"}


@internal_bench_router.put("/runs/{run_id}/cases/{case_id}")
async def ibench_save_case(run_id: str, case_id: str, body: dict = Body(...)):
    store = _get_bench_store()
    if store.get_run(run_id) is None:
        raise HTTPException(status_code=404, detail="Bench run not found.")
    if not isinstance(body.get("caseId") if "caseId" in body else case_id, str):
        raise HTTPException(status_code=400, detail="Invalid caseId.")
    session_info = body.get("sessionInfo") if isinstance(body.get("sessionInfo"), dict) else {}
    sid = session_info.get("sessionId")
    health_extra, other_sessions = await _collect_case_host_meta(sid)
    saved = store.save_case(run_id, case_id, body, health_extra=health_extra, other_sessions=other_sessions)
    if saved is None:
        raise HTTPException(status_code=400, detail="Invalid case payload.")
    return {"case": saved, "caseCount": len(store.get_run(run_id)["cases"])}


@internal_bench_router.get("/runs/{run_id}/export")
async def ibench_export_run(run_id: str):
    run = _get_bench_store().get_run(run_id)
    if run is None:
        raise HTTPException(status_code=404, detail="Bench run not found.")
    return Response(
        content=json.dumps(run, ensure_ascii=False, indent=2),
        media_type="application/json",
        headers={"Content-Disposition": f'attachment; filename="vnm-bench-{run_id[:8]}.json"'},
    )


@internal_bench_router.get("/runs/{run_id}/export.csv")
async def ibench_export_run_csv(run_id: str):
    run = _get_bench_store().get_run(run_id)
    if run is None:
        raise HTTPException(status_code=404, detail="Bench run not found.")
    return Response(
        content=runs_to_csv([run]),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="vnm-bench-{run_id[:8]}.csv"'},
    )


app.include_router(internal_bench_router)


@app.websocket("/internal/sessions/{session_id}/signal")
async def internal_signal_ws(websocket: WebSocket, session_id: str):
    if not _internal_token_valid(websocket.headers.get("x-vnm-native-token")):
        await websocket.close(code=4401)
        return
    await _run_webrtc_proxy(websocket, session_id, dual_candidates=True)


@app.get("/api/sessions/{session_id}/audio.pcm")
async def audio_pcm(session_id: str, request: Request, _=Depends(require_auth)):
    """Stream raw 16-bit mono 44.1kHz PCM from the container's PulseAudio monitor.

    Talks to Docker's HTTP API directly over the Unix socket with Tty=true so output
    is a single raw byte stream (no multiplex frame headers). Async streaming means
    disconnects immediately close the ffmpeg pipe (SIGPIPE) with no stuck threads.
    """
    manager: SessionManager = app.state.manager
    session = manager.sessions.get(session_id)
    if not session or session["status"] == "stopped":
        raise HTTPException(status_code=404, detail="Session not found.")
    if session["status"] != "running":
        raise HTTPException(status_code=409, detail="Audio is available once the session is running.")

    docker_version = manager.docker_api_version()
    transport = httpx.AsyncHTTPTransport(uds="/var/run/docker.sock")
    client = httpx.AsyncClient(transport=transport, base_url="http://docker", timeout=None)

    try:
        create_resp = await client.post(
            f"/v{docker_version}/containers/{session['containerId']}/exec",
            json={
                "AttachStdout": True,
                "AttachStderr": False,
                "Tty": True,
                "Cmd": [
                    "timeout", "3600", "sh", "-c",
                    "ffmpeg -v error -f pulse -fragment_size 2000 "
                    "-sample_rate 44100 -channels 1 -i default "
                    "-f s16le pipe:1 | base64",
                ],
                "Env": [
                    "HOME=/var/run/pulse",
                    "PULSE_RUNTIME_PATH=/var/run/pulse",
                    "PULSE_LATENCY_MSEC=20",
                ],
            },
        )
        create_resp.raise_for_status()
        exec_id = create_resp.json()["Id"]
        req = client.build_request(
            "POST",
            f"/v{docker_version}/exec/{exec_id}/start",
            json={"Detach": False, "Tty": True},
        )
        # Do not request Upgrade hijack; standard chunked raw-stream HTTP response.
        req.headers.pop("Connection", None)
        upstream = await client.send(req, stream=True)
        if upstream.status_code != 200:
            body = await upstream.aread()
            raise RuntimeError(f"exec start failed ({upstream.status_code}): {body[:200]!r}")
    except Exception as exc:
        await client.aclose()
        raise HTTPException(status_code=502, detail=f"Could not start audio stream: {exc}") from exc

    async def stream_bytes():
        # Decode base64 incrementally after stripping CR/LF so PTY newline rewrites
        # and line wraps never shift PCM sample byte alignment.
        b64_buf = bytearray()
        try:
            async for chunk in upstream.aiter_bytes():
                if await request.is_disconnected():
                    break
                b64_buf.extend(b for b in chunk if b not in (10, 13))
                usable = len(b64_buf) - (len(b64_buf) % 4)
                if usable:
                    yield base64.b64decode(bytes(b64_buf[:usable]))
                    del b64_buf[:usable]
        finally:
            await upstream.aclose()
            await client.aclose()

    return StreamingResponse(
        stream_bytes(),
        media_type="application/octet-stream",
        headers={"Cache-Control": "no-store"},
    )


# ── HTTP reverse proxy to per-session KasmVNC ─────────────────────

_HOP_HEADERS = {
    "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
    "te", "trailers", "transfer-encoding", "upgrade", "content-length",
    "content-encoding", "cross-origin-embedder-policy", "cross-origin-opener-policy",
    "cross-origin-resource-policy", "content-security-policy", "x-frame-options",
}


async def _proxy_http(request: Request, session_id: str, subpath: str):
    if not _request_authenticated(request):
        raise HTTPException(status_code=401, detail="Local token required.")
    manager: SessionManager = app.state.manager
    try:
        session = manager.get_session_for_proxy(session_id)
    except SessionError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc

    clean_path = "/" + subpath.lstrip("/")
    upstream_url = kasm_http_url(session["ip"], clean_path, request.url.query)
    headers = {
        key: value for key, value in request.headers.items()
        if key.lower() not in ("host", "cookie", "authorization", "accept-encoding", "connection", "origin")
    }
    headers["Authorization"] = basic_auth_header(session["vncPassword"])

    client = httpx.AsyncClient(verify=False, timeout=httpx.Timeout(15.0, read=60.0))
    try:
        upstream = await client.send(
            httpx.Request(request.method, upstream_url, headers=headers, content=await request.body()),
            stream=True,
        )
    except httpx.HTTPError as exc:
        await client.aclose()
        raise HTTPException(status_code=502, detail=f"Stream upstream unreachable: {exc}") from exc

    response_headers = {
        key: value for key, value in upstream.headers.items() if key.lower() not in _HOP_HEADERS
    }
    response_headers["Cache-Control"] = "no-store" if "text/html" in upstream.headers.get("content-type", "") else "public, max-age=3600"

    async def body_stream():
        try:
            async for chunk in upstream.aiter_bytes():
                yield chunk
        finally:
            await upstream.aclose()
            await client.aclose()

    return StreamingResponse(body_stream(), status_code=upstream.status_code, headers=response_headers)


@app.get("/s/{session_id}", include_in_schema=False)
async def session_root_redirect(session_id: str, request: Request):
    if not _request_authenticated(request):
        raise HTTPException(status_code=401, detail="Local token required.")
    target = f"/s/{session_id}/"
    if request.url.query:
        target += f"?{request.url.query}"
    return RedirectResponse(url=target, status_code=307)


@app.api_route("/s/{session_id}/", methods=["GET", "HEAD", "POST", "PUT", "OPTIONS"], include_in_schema=False)
async def session_index(session_id: str, request: Request):
    return await _proxy_http(request, session_id, "/")


@app.api_route("/s/{session_id}/{subpath:path}", methods=["GET", "HEAD", "POST", "PUT", "OPTIONS"], include_in_schema=False)
async def session_http_proxy(session_id: str, subpath: str, request: Request):
    return await _proxy_http(request, session_id, subpath)


# ── WebSocket reverse proxy (RFB stream) ──────────────────────────

@app.websocket("/s/{session_id}/{subpath:path}")
async def session_ws_proxy(websocket: WebSocket, session_id: str, subpath: str):
    if not _standalone():
        await websocket.close(code=4404)
        return
    token = websocket.cookies.get(COOKIE_NAME)
    if not token:
        token = websocket.query_params.get("token")
    if not _token_valid(token):
        await websocket.close(code=4401)
        return

    manager: SessionManager = app.state.manager
    try:
        session = manager.get_session_for_proxy(session_id)
    except SessionError:
        await websocket.close(code=4404)
        return

    upstream_path = subpath.lstrip("/") or "websockify"
    upstream_url = kasm_ws_url(session["ip"], upstream_path)
    offered = list(websocket.scope.get("subprotocols") or [])
    ssl_ctx = _unverified_ssl_context()

    try:
        upstream = await websockets.connect(
            upstream_url,
            additional_headers={
                "Authorization": basic_auth_header(session["vncPassword"]),
                "Origin": f"https://{session['ip']}:6901",
            },
            subprotocols=offered or None,
            ssl=ssl_ctx,
            max_size=64 * 1024 * 1024,
            ping_interval=None,
            open_timeout=20,
        )
    except Exception as exc:
        logger.warning("Upstream WebSocket connect failed for session %s: %s", session_id, exc)
        await websocket.close(code=1011)
        return

    try:
        await websocket.accept(subprotocol=upstream.subprotocol)
    except Exception:
        await upstream.close()
        return

    session["activeStreams"] += 1
    session["lastViewerAt"] = time.time()

    async def browser_to_upstream():
        while True:
            event = await websocket.receive()
            if event.get("type") == "websocket.disconnect":
                break
            if event.get("bytes") is not None:
                await upstream.send(event["bytes"])
            elif event.get("text") is not None:
                await upstream.send(event["text"])

    async def upstream_to_browser():
        async for message in upstream:
            if isinstance(message, bytes):
                await websocket.send_bytes(message)
            else:
                await websocket.send_text(message)

    try:
        done, pending = await asyncio.wait(
            {asyncio.create_task(browser_to_upstream()), asyncio.create_task(upstream_to_browser())},
            return_when=asyncio.FIRST_COMPLETED,
        )
        for task in pending:
            task.cancel()
        for task in done:
            with suppress(Exception):
                task.exception()
    except WebSocketDisconnect:
        pass
    except Exception as exc:
        logger.info("WebSocket proxy closed for %s: %s", session_id, exc)
    finally:
        session["activeStreams"] = max(0, session["activeStreams"] - 1)
        session["lastViewerAt"] = time.time()
        with suppress(Exception):
            await upstream.close()
        with suppress(Exception):
            await websocket.close()
