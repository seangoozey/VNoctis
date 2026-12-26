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
from pathlib import Path
import secrets
import ssl
import time

from fastapi import Body, Depends, FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse, Response, StreamingResponse
import httpx
from pydantic import BaseModel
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


def _token_valid(candidate: str | None) -> bool:
    expected = app.state.settings["token"]
    return bool(candidate) and secrets.compare_digest(candidate, expected)


def _request_authenticated(request: Request) -> bool:
    auth = request.headers.get("authorization", "")
    if auth.startswith("Bearer ") and _token_valid(auth[7:]):
        return True
    return _token_valid(request.cookies.get(COOKIE_NAME))


async def require_auth(request: Request) -> None:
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
    html_path = STATIC_DIR / "index.html"
    return HTMLResponse(html_path.read_text(encoding="utf-8"), headers={"Cache-Control": "no-store"})


@app.get("/audio-worklet.js", include_in_schema=False)
async def audio_worklet_js():
    path = STATIC_DIR / "audio-worklet.js"
    return HTMLResponse(
        path.read_text(encoding="utf-8"),
        media_type="application/javascript",
        headers={"Cache-Control": "no-store"},
    )


@app.get("/bench.js", include_in_schema=False)
async def bench_js():
    path = STATIC_DIR / "bench.js"
    return Response(
        content=path.read_text(encoding="utf-8"),
        media_type="application/javascript",
        headers={"Cache-Control": "no-store"},
    )


@app.get("/api/health")
async def health():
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
    stopped = await app.state.manager.stop_session(session_id)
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

@app.websocket("/api/sessions/{session_id}/webrtc")
async def webrtc_signal_proxy(websocket: WebSocket, session_id: str):
    token = websocket.cookies.get(COOKIE_NAME) or websocket.query_params.get("token")
    if not _token_valid(token):
        await websocket.close(code=4401)
        return
    manager: SessionManager = app.state.manager
    session = manager.sessions.get(session_id)
    if not session or session.get("mode") != "webrtc" or session["status"] != "running" or not session.get("ip"):
        await websocket.close(code=4409)
        return

    upstream_url = f"ws://{session['ip']}:8080/ws?token={session['signalToken']}"
    try:
        upstream = await websockets.connect(upstream_url, max_size=4 * 1024 * 1024, ping_interval=None)
    except Exception as exc:
        logger.warning("WebRTC signaling upstream failed: %s", exc)
        await websocket.close(code=1011)
        return

    await websocket.accept()
    session["activeStreams"] += 1
    session["lastViewerAt"] = time.time()

    import json as _json
    from sessions import rewrite_sdp_for_loopback

    # Advertise IP clients can reach for WebRTC UDP media: explicit config wins,
    # otherwise use the Host header IP the client actually connected to (LAN IP or 127.0.0.1).
    adv_ip = (manager.settings.get("advertise_ip") or "").strip()
    if not adv_ip:
        host_hdr = (websocket.headers.get("host") or "").split(":")[0].strip()
        adv_ip = host_hdr if host_hdr and host_hdr != "localhost" else "127.0.0.1"
    session["advertiseIp"] = adv_ip

    async def browser_to_upstream():
        while True:
            event = await websocket.receive()
            if event.get("type") == "websocket.disconnect":
                break
            if event.get("text") is not None:
                text = event["text"]
                try:
                    msg = _json.loads(text)
                    if msg.get("type") == "offer" and msg.get("sdp"):
                        # Strip mDNS .local candidates the container cannot resolve.
                        msg["sdp"] = rewrite_sdp_for_loopback(msg["sdp"], None, strip_mdns=True)
                        text = _json.dumps(msg)
                except ValueError:
                    pass
                await upstream.send(text)

    async def upstream_to_browser():
        async for message in upstream:
            if isinstance(message, bytes):
                await websocket.send_bytes(message)
            else:
                try:
                    msg = _json.loads(message)
                    if msg.get("type") == "answer" and msg.get("sdp") and session.get("hostUdpPort"):
                        msg["sdp"] = rewrite_sdp_for_loopback(msg["sdp"], session["hostUdpPort"], advertise_ip=adv_ip)
                        message = _json.dumps(msg)
                except ValueError:
                    pass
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
    except Exception as exc:
        logger.info("WebRTC signaling bridge closed: %s", exc)
    finally:
        session["activeStreams"] = max(0, session["activeStreams"] - 1)
        session["lastViewerAt"] = time.time()
        with suppress(Exception):
            await upstream.close()
        with suppress(Exception):
            await websocket.close()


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
