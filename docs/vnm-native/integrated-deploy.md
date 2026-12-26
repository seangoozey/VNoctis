# Native GPU Streaming (vnm-native) — Integrated Deployment Guide (M1)

This describes the **integrated** native streaming mode implemented on `feature/native-integration` (Milestone M1 of [`integration-plan.md`](./integration-plan.md), owner decisions D35–D37). It runs the native Linux Ren'Py build of a game in a per-session Docker container on the server and streams H.264 video + Opus audio over WebRTC to the VNoctis React UI.

It complements `web_build` (WASM in browser): native streaming requires a **live online connection** to the server, needs **no web build**, works for games whose web build breaks, and stores saves **per user on the server**.

> **Two separate images — supervisor vs. game runtime:**
> - `VNM_NATIVE_IMAGE` / `vnm-native` service image (`vnoctis-vnm-native`) is the **Python supervisor** — it never runs a game, built/pulled by Compose under the `native` profile.
> - `VNM_NATIVE_WEBRTC_IMAGE` (`vnm-native-webrtc:local` or `ghcr.io/seangoozey/vnoctis-vnm-native-webrtc:<tag>`) is the **per-session game runtime image** (Xvfb, PulseAudio, VirtualGL, NVENC/x264 encoder, `entry.py`), from `services/vnm-native/webrtc-runtime`.
>
> **Runtime image auto-provisioning (`VNM_NATIVE_AUTO_BUILD_RUNTIME=true` default):** when the native profile is enabled and `vnm-native` is running, the supervisor checks for `VNM_NATIVE_WEBRTC_IMAGE` locally on startup (background, non-blocking) and before any native session launch. If missing locally, it:
> 1. Tries a registry **pull** (when `VNM_NATIVE_AUTO_PULL_RUNTIME=true`).
> 2. If pull is disabled or fails (e.g. fork GHCR package not published), **builds it automatically from source** via the Docker daemon from `./services/vnm-native/webrtc-runtime` (mounted read-only into the supervisor at `/opt/webrtc-runtime-src` in `compose.yml`). Concurrent launches share one build (asyncio lock coalescing), and `list_sessions`/`stop_session` are never blocked by a build. HTTP build timeout is 1800s.
> 3. If auto-pull and auto-build both fail or are disabled and context is unavailable, returns an actionable error naming the exact `docker build -t <tag> ./services/vnm-native/webrtc-runtime` command. Never overwrites an image already present locally.
>
> **Why `COMPOSE_PROFILES=native` and `VNM_NATIVE_ENABLED=true` are two `.env` lines:** Docker Compose has no conditional `if` on services, and YAML env interpolation cannot map `VNM_NATIVE_ENABLED=true` to a profile name. `COMPOSE_PROFILES=native` controls Compose pulling/building/starting the `vnm-native` container and its image; `VNM_NATIVE_ENABLED=true` controls `vnm-api`'s native routes and UI button. With both set in `.env`, plain `docker compose up -d` handles everything — including building a missing runtime image on first launch. If you deploy without the git checkout's `./services/vnm-native/webrtc-runtime` folder (compose file only), auto-build context won't exist and auto-pull must supply the image.
>
> Also note M1 runs the **unpatched game files** — VNoctis `GamePatch` overlays arrive in **M2** (patches installed into web build staging are not applied to `/game`, which is a read-only bind of the base game folder).

## Architecture at a glance

```
Browser (Chrome/Firefox/Safari)
  │  HTTPS REST + Bearer JWT        WSS (Sec-WebSocket-Protocol: vnm-native, ticket.<hex>)
  ▼                                ▼
vnm-ui (nginx:80) ── location ~ ^/api/v1/native/sessions/[^/]+/signal$ (Upgrade headers) ──┐
  └── location /api/ (SSE, no Upgrade) ───────────────────────────────────────────────────┤
                                                                                          ▼
                                                                                    vnm-api (Fastify, 3001)
                                                                                    • JWT + nativeStreamAllowed
                                                                                    • per-user ownership (404)
                                                                                    • single-use 60s WS tickets
                                                                                    • WS bridge + internal token
                                                                                          │  X-VNM-Native-Token
                                                                                          ▼
                                                                                    vnm-native supervisor (8080, expose ONLY)
                                                                                    • standalone UI disabled (404)
                                                                                    • spawns sibling game containers
                                                                                    • dual LAN+WAN SDP candidates
                                                                                          │  Docker API over /var/run/docker.sock
                                                                                          ▼
                                                                                    Game container (sibling, read-only /game)
                                                                                    • image: vnoctis-vnm-native-webrtc
                                                                                    • dedicated network vnm-native-games (NOT vnm-network)
                                                                                    • saves: volume vnm-native-saves/<userId>/<gameId>
                                                                                    • publishes only UDP 10000→host pool port
```

Security invariants in M1:
- Only `vnm-native` mounts `/var/run/docker.sock` (`vnm-api` and `vnm-ui` never do).
- `vnm-native` publishes **no host TCP/HTTP port**. Its standalone web UI, `/api/*` routes, and `/s/*` proxy return `404` / close `4404` when `VNM_NATIVE_STANDALONE_UI=0`. Lifespan **fails closed** if `NATIVE_INTERNAL_TOKEN` is missing or shorter than 16 characters.
- All native REST routes require VNoctis `Authorization: Bearer <JWT>`; `/api/v1/native/admin/*` requires `admin` role. `userId` always comes from the verified JWT, never request body.
- Per-user capability flag `nativeStreamAllowed` (default `true`) is enforced server-side (`403 NATIVE_STREAMING_DISABLED`). Admins keep access to avoid self-lockout. User Management has a per-user **Native** checkbox and Create User has a matching checkbox.
- Signal tickets are **strictly session-owner-only** (even admins get `404` for another user's session), 48-hex random, **single-use** (deleted before check), 60 s TTL, bound to `(sessionId, userId)`, carried in `Sec-WebSocket-Protocol` (`['vnm-native', 'ticket.<hex>']`) so tickets never appear in URLs, and redacted from Fastify logs along with `authorization` and `x-vnm-native-token`.
- WS handshake rejection happens in `preHandler` **before HTTP 101 upgrade** (HTTP 401 returned to browser). Exact-path auth skip in `vnm-api` covers only `GET /api/v1/native/sessions/<id>/signal`; other paths remain Bearer-protected.
- Game containers get `/game` **read-only** bind of the game's host directory (never library-wide access), `no-new-privileges`, `pids_limit: 512`, memory/CPU caps, a per-user/per-game `--savedir` on `vnm-native-saves`, a distinct project label (`VNM_NATIVE_PROJECT`, default `vnm-native-integrated`), and sit on `vnm-native-games` (a non-internal bridge separate from `vnm-network`, so game containers cannot reach `vnm-api` or `vnm-builder`).
- One active native container per `(userId, gameId)` (409 `SESSION_ALREADY_RUNNING` + `existingSessionId`, surfaced in UI as **Resume running session**), per-user cap `VNM_NATIVE_USER_MAX_SESSIONS` (default 2), global cap `VNM_NATIVE_MAX_SESSIONS` (default 3), and an idle reaper (`VNM_NATIVE_IDLE_TIMEOUT_SECONDS`, default 900 s) that only reaps sessions with **zero** connected viewer streams.

## Prerequisites (server)

1. **Linux host with Docker Engine + Docker Compose v2** (native mode is not intended for Windows production servers, though local Docker Desktop testing works).
2. **GPU path (recommended for the Tesla P40):**
   - NVIDIA driver compatible with the P40 (`570.172.08` verified in R&D) and **NVIDIA Container Toolkit** installed and configured for Docker (`docker run --rm --gpus all nvidia/cuda:12.4.0-base-ubuntu22.04 nvidia-smi`).
   - `VNM_NATIVE_GPU=1` and `VNM_NATIVE_GL_MODE=vgl` (VirtualGL EGL GPU rendering composited to Xvfb, with NVENC H.264 encode). These are the defaults in `compose.yml`.
   - `NVIDIA_DRIVER_CAPABILITIES` defaults to `compute,utility,graphics` so OpenGL/EGL libs are injected alongside NVENC.
3. **CPU-only fallback (no GPU / non-NVIDIA host):** set `VNM_NATIVE_GPU=0` and `VNM_NATIVE_GL_MODE=cpu` (Mesa llvmpipe software GL + x264 software encode — higher CPU usage, lower quality).
4. **Linux game runtime in the game folder:** the game directory under `VNM_ROOT/games/<subdir>` must ship a root-level `*.sh` script and `lib/linux-x86_64` (or preflight `nativeStream.suitableForNativeStream`). Windows-only builds are rejected with `400 NATIVE_UNSUPPORTED`.

## Configuration (`.env`)

```dotenv
# Enable the compose profile and the vnm-api feature flag
COMPOSE_PROFILES=native
VNM_NATIVE_ENABLED=true

# Generate a strong secret (openssl rand -hex 32); must match on vnm-api and vnm-native (same var)
NATIVE_INTERNAL_TOKEN=<64 hex chars from openssl rand -hex 32>

# Server's LAN IPv4 so LAN clients get a direct candidate (avoids router NAT hairpin failures)
VNM_NATIVE_LAN_IP=192.168.50.3

# Shared tag for supervisor and runtime images (latest, pr-<N>, or release tag)
VNM_NATIVE_IMAGE_TAG=latest

# UDP port pool published by sibling game containers (one port per active session)
VNM_NATIVE_UDP_PORT_RANGE=40000-40015

# Defaults are already these, shown for reference
VNM_NATIVE_GPU=1
VNM_NATIVE_GL_MODE=vgl
VNM_NATIVE_MAX_SESSIONS=3
VNM_NATIVE_USER_MAX_SESSIONS=2
VNM_NATIVE_IDLE_TIMEOUT_SECONDS=900
```

- **Do not hardcode a public IP** (`VNM_NATIVE_ADVERTISE_IP` left blank): the supervisor discovers WAN IPv4 dynamically via a cached HTTPS lookup (`https://1.1.1.1/cdn-cgi/trace`, cached 60 s, validated as global IPv4) and writes **both** a high-priority LAN candidate and a WAN candidate into the SDP answer. Leave `VNM_NATIVE_ADVERTISE_IP=` blank for normal use (an override forces that IP instead).
- **Router UDP forwards for WAN play:** forward UDP `40000`–`40015` (same external and internal port numbers — external port maps 1:1 to `hostUdpPort` in the SDP candidate) to the server's LAN IP. Only do this for testing before the M4 security audit is complete; forwards carry only encrypted WebRTC media for sessions started through authenticated HTTPS.
- **Origin IP note:** do not expose raw UDP or an unproxied grey-cloud DNS name unnecessarily; native media uses literal IPv4 candidates delivered inside the authenticated WSS SDP answer, so no grey-cloud media subdomain is needed.

## Starting it

### Option A — published CI images (`main` / tags / manual dispatch)

> **Repo CI status (verified 2026-12-25):** GitHub Actions is currently **disabled** on `seangoozey/VNoctis` (opening PR #5 triggered no workflow runs), so CI will not build or publish images unless Actions is enabled. Use Option B (source build on server) until then.

The Docker Images workflow builds `vnoctis-vnm-native` and `vnoctis-vnm-native-webrtc` alongside `vnm-api`/`vnm-builder`/`vnm-ui` **when Actions is enabled**:
- On **pull requests** targeting `main` it **builds but does not push** (`push: ${{ github.event_name != 'pull_request' }}`) — so `pr-<N>` tags are **not** published on GHCR. PR runs only verify that all five images compile.
- On **`main` pushes** it publishes `latest` and `sha-<commit>`; on **version tags** `vX.Y.Z`; on **manual `workflow_dispatch` runs** on a branch it pushes `sha-<commit>` (not `latest`).
- If you trigger a manual `workflow_dispatch` run on `feature/native-integration` and let it publish `sha-<commit>` images for all five services, you can point `.env` at that commit tag:
  ```dotenv
  VNM_NATIVE_IMAGE_TAG=sha-<commit>
  VNM_API_IMAGE=ghcr.io/seangoozey/vnoctis-vnm-api:sha-<commit>
  VNM_UI_IMAGE=ghcr.io/seangoozey/vnoctis-vnm-ui:sha-<commit>
  VNM_PULL_POLICY=missing
  ```
  (Verify GHCR package visibility/permissions allow your server to pull.)

`vnm-native` also auto-provisions `VNM_NATIVE_WEBRTC_IMAGE` if missing locally (pull via `VNM_NATIVE_AUTO_PULL_RUNTIME`, else source-build from the mounted context via `VNM_NATIVE_AUTO_BUILD_RUNTIME` — both default `true`).

### Option B — source build on server (recommended for branch testing before merge)

Build `vnm-api` and `vnm-ui` from the branch too (they contain the native API routes, migrations, and player UI — `main` images do not have them):

```bash
docker build -t vnoctis-vnm-api:native-m1 ./services/vnm-api
docker build -t vnoctis-vnm-ui:native-m1 ./services/vnm-ui
docker build -t vnoctis-vnm-native:local ./services/vnm-native
# Optional pre-build — VNM_NATIVE_AUTO_BUILD_RUNTIME=true builds this automatically if missing:
docker build -t vnm-native-webrtc:local ./services/vnm-native/webrtc-runtime
```

In `.env` (keep all your existing `.env` values and override compose files unchanged):

```dotenv
VNM_PULL_POLICY=never
VNM_API_IMAGE=vnoctis-vnm-api:native-m1
VNM_UI_IMAGE=vnoctis-vnm-ui:native-m1
VNM_NATIVE_IMAGE=vnoctis-vnm-native:local
VNM_NATIVE_WEBRTC_IMAGE=vnm-native-webrtc:local
COMPOSE_PROFILES=native
VNM_NATIVE_ENABLED=true
NATIVE_INTERNAL_TOKEN=<64 hex chars from openssl rand -hex 32>
VNM_NATIVE_LAN_IP=<server LAN IPv4>
```

Then (include any real local compose override `-f` files you still use — `compose.save-sync.yml` is a deprecated leftover and is not needed):

```bash
docker compose config --quiet
docker compose up -d vnm-api vnm-ui vnm-native
```

A locally present runtime image is never overwritten by auto-pull. Back up the SQLite data directory (`VNM_ROOT/data`) before recreating `vnm-api`; migrations add `User.nativeStreamAllowed` and `NativeSession` additively.

> **Compose note for existing servers:** standard deployments only need `docker compose up -d` from the repo root (`.env` handles `COMPOSE_PROFILES` and image tags). Only pass extra `-f` files for genuine local overrides you deliberately keep. Note `vnm-native` game containers mount `${VNM_ROOT}/games` — if you override `/games` on `vnm-api` to a different host directory, also set `VNM_NATIVE_LIBRARY_HOST_PATH` to that **host** directory path (and `vnm-native`'s `/library` mount to the same host directory).

## User experience in M1

- **Game details modal:** shows a green **`▶ Native`** button next to `▶ Play` when native streaming is enabled, allowed for the user, and the game is not flagged native-unsupported by preflight (`nativeCapable === false` hides it; unrun preflight `null` still shows it and backend disk checks validate at launch).
- **Pre-launch modal (`NativeLaunchModal`):**
  - Defaults: **1080p (1920×1080) · 30 fps · 12 Mbps · Canvas** render mode, skip-splash checked (skips only Ren'Py `splashscreen` label, never `start`).
  - Explicit selectors for resolution (`1920x1080`, `1280x720`), FPS (`30`, `60`), bitrate (`4`, `6`, `12`, `20` Mbps), render mode (`Canvas — low latency (default)` vs `Video — compatibility fallback`), and **Mobile preset** button (`1280x720 · 30 fps · 6 Mbps`).
  - If `MediaStreamTrackProcessor` is unavailable (e.g. plain non-localhost HTTP page), Canvas is disabled and the player falls back to Video mode with a visible notice. Canvas mode is default because `<video>` tag buffering can skew subjective timing tests; Video mode remains a one-select fallback.
- **Player page (`/play-native/:gameId`):**
  - Canvas direct frame drawing (`MediaStreamTrackProcessor` reader + `MessageChannel` with stale-frame drop — never accumulates a playback queue), audio on a dedicated `<audio>` element (browser A/V sync preserved in Video mode via combined `MediaStream` on `<video>`).
  - Top bar: `← Library` (detaches — **session keeps running** on server), live status pill, Canvas/Video switch (reconnects cleanly), live 30/60 FPS cap toggle (`tuning` message over WS without encoder rebuild), Mute, game cursor-art overlay toggle, Stats HUD (fps/Mbps/RTT/ICE candidate types/encoder), Reconnect, Fullscreen (requests fullscreen on the **wrapper div**, never `<video>`, and `<video controls={false}>` auto-resumes on pause so Chrome's video overlay controls never pause gameplay on click), and **`End session`** (explicit confirm, stops & removes container, preserves per-user saves on `vnm-native-saves`).
  - External links inside the game (e.g. Patreon) are intercepted by the runtime overlay and surface as an in-page **Open external link ↗** card rather than navigating away or failing silently.
  - Reconnect uses a fresh single-use ticket. If the session ends or container exits, the player shows a clean stopped state with a one-click restart button.
- **Offline mode:** `/play-native/...` refuses to launch in offline mode and explains native streaming needs a server connection.

## Saves, patches, and lifecycle notes

- Native saves are written to Docker volume `vnm-native-saves` at `<userId>/<gameId>/` (game launched with `<launchScript> --savedir /saves/<userId>/<gameId>` from `GAME_SAVE_DIR` in `entry.py`). They persist across container stop/restart and are **separate** from browser web-build saves in M1 (web ↔ native save sync is optional milestone M3, never silent merge).
- If `vnm-native` supervisor restarts, its startup orphan sweep removes leftover game containers for `VNM_NATIVE_PROJECT`, and `vnm-api` reconciles `NativeSession` rows against the supervisor's live session list on read (`status` becomes `stopped` for vanished containers). `vnm-api` restarts alone do **not** kill running game containers (supervisor stays up); browser reconnects with a new ticket.
- The supervisor shares `vnm-native-config` volume to stage a tiny `RENPY_SEARCHPATH` overlay (`zzz_vnm_native_fps.rpy`) that paces Ren'Py redraws without vsync and intercepts `webbrowser.open` into the link log; game files on `/game` are never modified.

## M1 scope boundaries (not in M1)

- **Not yet:** per-session application of VNoctis `GamePatch` patches (M2), admin Dashboard native sessions panel (M2), embedded admin **Bench** suite UI in the main app (M2; standalone local R&D bench remains in `compose.native-local.yml`), and web ↔ native save sync (optional M3).
- **Required before merging to `main` / production WAN use:** Milestone **M4 security audit** (Docker socket proxy or rootless evaluation, `cap_drop` verification with VirtualGL/Xvfb, network egress restrictions from `vnm-native-games` to RFC1918 LAN ranges, WS/REST fuzzing for encoded path traversal, FD-leak loop tests, `npm audit`, and supervisor logging redaction check). PR stays **unmerged** until explicit owner approval after M4.
