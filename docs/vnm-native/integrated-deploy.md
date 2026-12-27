# Native GPU Streaming (vnm-native) — Integrated Deployment Guide

This describes the **integrated** native streaming mode implemented on `feature/native-integration` (Milestones M1 and M2 of [`integration-plan.md`](./integration-plan.md), owner decisions D35–D37, D41). It runs the native Linux Ren'Py build of a game in a per-session Docker container on the server and streams H.264 video + Opus audio over WebRTC to the VNoctis React UI.

M2 adds **ephemeral per-session patch overlays** (enabled VNoctis `GamePatch` files applied without ever touching the base game folder), an **admin native session visibility/stop panel** (`/admin/native` and a compact card on Dashboard), friendly **concurrency-cap handling** in the launch modal, and an **admin-only integrated Benchmark suite** backed by persistent server-side run storage.

It complements `web_build` (WASM in browser): native streaming requires a **live online connection** to the server, needs **no web build**, works for games whose web build breaks, and stores saves **per user on the server**.

> **Two separate images — supervisor vs. game runtime:**
> - `VNM_NATIVE_IMAGE` / `vnm-native` service image (`vnoctis-vnm-native`) is the **Python supervisor** — it never runs a game, built/pulled by Compose under the `native` profile.
> - `VNM_NATIVE_WEBRTC_IMAGE` (`vnm-native-webrtc:local` or `ghcr.io/seangoozey/vnoctis-vnm-native-webrtc:<tag>`) is the **per-session game runtime image** (Xvfb, PulseAudio, VirtualGL, NVENC/x264 encoder, `entry.py`), from `services/vnm-native/webrtc-runtime`.
>
> **Runtime image auto-provisioning (`VNM_NATIVE_AUTO_BUILD_RUNTIME=true` default):** when the native profile is enabled and `vnm-native` is running, the supervisor checks for `VNM_NATIVE_WEBRTC_IMAGE` locally on startup (background, non-blocking) and before any native session launch. If missing locally, it:
> 1. Tries a registry **pull** (when `VNM_NATIVE_AUTO_PULL_RUNTIME=true`).
> 2. If pull is disabled or fails (e.g. fork GHCR package not published), **builds it automatically from source** via the Docker daemon from `./services/vnm-native/webrtc-runtime` (mounted read-only into the supervisor at `/opt/webrtc-runtime-src` in `compose.yml`). Concurrent launches share one build (asyncio lock coalescing), and `list_sessions`/`stop_session` are never blocked by a build. HTTP build timeout is 1800s.
> 3. If auto-pull and auto-build both fail or are disabled and context is unavailable, returns an actionable error naming the exact `docker build -t <tag> ./services/vnm-native/webrtc-runtime` command. By default **`VNM_NATIVE_RUNTIME_AUTO_REBUILD=true`** (source-managed mode): when the mounted source context has a `Dockerfile`, supervisor builds from source directly when missing (skipping registry pull) and stamps a `vnm.native.runtime-src-sha256` label, then automatically rebuilds an existing local tag whenever `Dockerfile` or root `*.py` files change (on supervisor startup and before launch, lock-coalesced). Thus normal `docker compose up -d --build` after `git switch`/`git pull` keeps runtime code in sync with the checkout with **zero extra `.env` settings or manual `docker build`**. Only set `VNM_NATIVE_RUNTIME_AUTO_REBUILD=false` if you intentionally pin prebuilt GHCR runtime images independently of your local checkout (then missing-image behavior falls back to pull-first, build-if-missing).
>
> **Why `COMPOSE_PROFILES=native` and `VNM_NATIVE_ENABLED=true` are two `.env` lines:** Docker Compose has no conditional `if` on services, and YAML env interpolation cannot map `VNM_NATIVE_ENABLED=true` to a profile name. `COMPOSE_PROFILES=native` controls Compose pulling/building/starting the `vnm-native` container and its image; `VNM_NATIVE_ENABLED=true` controls `vnm-api`'s native routes and UI button. With both set in `.env`, plain `docker compose up -d` handles everything — including building a missing runtime image on first launch. If you deploy without the git checkout's `./services/vnm-native/webrtc-runtime` folder (compose file only), auto-build context won't exist and auto-pull must supply the image.
>
> **Upgrading an existing native server from M1 to M2:** `vnm-native-webrtc` (the game runtime image) gained `overlay.py` and `entry.py` changes. Auto-provisioning **never overwrites an image already present locally**. If you run a locally built runtime tag (e.g. `VNM_NATIVE_WEBRTC_IMAGE=vnm-native-webrtc:local`), rebuild it on the server once (`docker build -t <your VNM_NATIVE_WEBRTC_IMAGE tag> ./services/vnm-native/webrtc-runtime`) — or remove the old local tag and let the supervisor pull/build fresh — then recreate `vnm-native`, `vnm-api`, and `vnm-ui`. Sessions launched with an outdated runtime image lacking `overlay.py` would fail patch overlay startup (fail-closed) or report `patchCount: 0`.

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
- `vnm-native` publishes **no host TCP/HTTP port**. Its standalone web UI (including `POST /api/login`), `/api/*` routes, and `/s/*` proxy return `404` / close `4404` when `VNM_NATIVE_STANDALONE_UI=0`, and uvicorn caps WS frames at **4 MiB** (`--ws-max-size 4194304`). Both `vnm-native` and `vnm-api` **fail closed at startup** if `NATIVE_INTERNAL_TOKEN` is missing or shorter than **32 characters** when native streaming is enabled.
- All native REST routes require VNoctis `Authorization: Bearer <JWT>`; `/api/v1/native/admin/*` requires `admin` role. `userId` always comes from the verified JWT, never request body.
- Per-user capability flag `nativeStreamAllowed` (default `true`) is enforced server-side (`403 NATIVE_STREAMING_DISABLED`) on session creation, `signal-ticket` minting, and `/signal` WebSocket upgrade. Admins keep access to avoid self-lockout. User Management has a per-user **Native** checkbox and Create User has a matching checkbox. Users without native permission also never see Native tags/badges in Library or the game modal, and `/play-native/:gameId` direct links show a clean "Native streaming is disabled for your account" screen instead of a launch button.
- **Session end notifications & reasons:** `NativeSession.stopReason` (additive migration, applied automatically by `prisma migrate deploy` on `vnm-api` startup) records `user` / `admin` / `idle`. Supervisor `stop_session(reason=...)` notifies attached WebSocket bridges before stopping the container (JSON `{"type":"session-ended","reason":...}` + close code) and retains recent stop reasons for 1 h so `GET /internal/sessions/:id` can still report `stopReason` after container removal. Single-peer takeover on the game container sends `{"type":"session-takeover"}` and closes the old peer with code `4420`. Private close codes: **`4420` takeover, `4423` admin stop, `4424` idle timeout, `4425` user stop** (kept clear of `4401` auth, `4404` upstream-404/legacy-disabled, `4409` not-ready). `NativePlayer` maps both JSON control messages and these codes to explicit player cards: takeover ("Session opened on another device", with **Back to Library** and **Resume on this device**), admin kick ("Ended by administrator"), and idle stop ("Ended after inactivity"); normal game quit and self-stops still return straight to Library. Web/native tags in Library and the game detail modal reconcile web build status with native capability and running native sessions, gated on `nativeAllowed`.
- Signal tickets are **strictly session-owner-only** (even admins get `404` for another user's session), 48-hex random, **single-use** (deleted before check), 60 s TTL, bound to `(sessionId, userId)`, carried in `Sec-WebSocket-Protocol` (`['vnm-native', 'ticket.<hex>']`) so tickets never appear in URLs, and redacted from Fastify logs along with `authorization` and `x-vnm-native-token`.
- WS handshake rejection happens in `preHandler` **before HTTP 101 upgrade** (HTTP 401 returned to browser). Exact-path auth skip in `vnm-api` covers only `GET /api/v1/native/sessions/<id>/signal`; other paths remain Bearer-protected.
- Game containers get `/game` **read-only** bind of the game's host directory (never library-wide access), **`cap_drop: ALL`** (`VNM_NATIVE_CAP_DROP`, default `ALL`), `no-new-privileges`, Docker `init` (`tini` PID 1 zombie reaping), `pids_limit: 512`, memory/CPU caps with **`MemorySwap == Memory`** (no swap thrashing), a per-user/per-game `--savedir` on `vnm-native-saves`, a distinct project label (`VNM_NATIVE_PROJECT`, default `vnm-native-integrated`), and sit on `vnm-native-games` (a non-internal bridge separate from `vnm-network`, so game containers cannot resolve `vnm-api`/`vnm-builder` DNS names or route TCP packets to them — verified in M4 E2E). If a specific GPU/VirtualGL stack ever fails with `CapDrop=ALL`, `VNM_NATIVE_CAP_DROP` can name a minimal comma-separated capability list as an escape hatch (do this only with the security trade-off understood).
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
# Compose builds the supervisor, API, and UI images directly from this checkout
# (set matching VNM_*_IMAGE tags below). The per-session game runtime image is
# built automatically by the supervisor from source — no manual docker build needed.
docker compose build vnm-api vnm-ui vnm-native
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
# (COMPOSE_PROFILES=native is in .env, so --profile is not needed)
docker compose up -d --build vnm-api vnm-ui vnm-native
```

With default `VNM_NATIVE_RUNTIME_AUTO_REBUILD=true`, the runtime image above is built from source on first startup/launch and automatically rebuilt whenever `services/vnm-native/webrtc-runtime` source files change — **no extra `.env` variables and no manual `docker build` of the runtime image are needed after `git switch`/`git pull`**. Only newly started game containers pick up a rebuilt image; already running sessions keep their existing container. On a cold first runtime build (several minutes), the launch modal and player show explicit "Building native game runtime image…" progress text and `vnm-api` allows up to 15 minutes instead of timing out at 2 minutes. Back up the SQLite data directory (`VNM_ROOT/data`) before recreating `vnm-api`; migrations add `User.nativeStreamAllowed` and `NativeSession` additively.

> **Compose note for existing servers:** standard deployments only need `docker compose up -d` from the repo root (`.env` handles `COMPOSE_PROFILES` and image tags). Only pass extra `-f` files for genuine local overrides you deliberately keep. Note `vnm-native` game containers mount `${VNM_ROOT}/games` — if you override `/games` on `vnm-api` to a different host directory, also set `VNM_NATIVE_LIBRARY_HOST_PATH` to that **host** directory path (and `vnm-native`'s `/library` mount to the same host directory).

## User experience in M1 (play flow, unchanged in M2)

- **Game details modal:** shows a green **`▶ Native`** button next to `▶ Play` when native streaming is enabled, allowed for the user, and the game is not flagged native-unsupported by preflight (`nativeCapable === false` hides it; unrun preflight `null` still shows it and backend disk checks validate at launch). When the user already has a `running` or `starting` session for that game, the button becomes **`▶ Resume`** and jumps straight back into that session.
- **Pre-launch modal (`NativeLaunchModal`):**
  - Defaults: **1080p (1920×1080) · 30 fps · 12 Mbps · Canvas** render mode, skip-splash checked (skips only Ren'Py `splashscreen` label, never `start`).
  - Explicit selectors for resolution (`1920x1080`, `1280x720`), FPS (`30`, `60`), bitrate (`4`, `6`, `12`, `20` Mbps), render mode (`Canvas — low latency (default)` vs `Video — compatibility fallback`), and **Mobile preset** button (`1280x720 · 30 fps · 6 Mbps`).
  - If `MediaStreamTrackProcessor` is unavailable (e.g. plain non-localhost HTTP page), Canvas is disabled and the player falls back to Video mode with a visible notice. Canvas mode is default because `<video>` tag buffering can skew subjective timing tests; Video mode remains a one-select fallback.
- **Player page (`/play-native/:gameId`):**
  - Canvas direct frame drawing (`MediaStreamTrackProcessor` reader + `MessageChannel` with stale-frame drop — never accumulates a playback queue), audio on a dedicated `<audio>` element (browser A/V sync preserved in Video mode via combined `MediaStream` on `<video>`).
  - Top bar: `← Library` (detaches — **session keeps running** on server), live status pill, Canvas/Video switch (reconnects cleanly), live 30/60 FPS cap toggle (`tuning` message over WS without encoder rebuild), Mute, game cursor-art overlay toggle, Stats HUD (fps/Mbps/RTT/ICE candidate types/encoder), Reconnect, Fullscreen (requests fullscreen on the **wrapper div**, never `<video>`, and `<video controls={false}>` auto-resumes on pause so Chrome's video overlay controls never pause gameplay on click), and **`End session`** (explicit confirm, stops & removes container, preserves per-user saves on `vnm-native-saves`).
  - External links inside the game (e.g. Patreon) are intercepted by the runtime overlay and surface as an in-page **Open external link ↗** card rather than navigating away or failing silently.
  - Reconnect uses a fresh single-use ticket. Normal game quit (`game-exit` push) and self-stops return straight to Library; explicit end-reason cards handle device takeover (`"Session opened on another device"`, with Back to Library and Resume on this device, code `4420`), admin kick (`"Ended by administrator"`, code `4423`), and idle timeout (`"Ended after inactivity"`, code `4424`), backed by `NativeSession.stopReason` and status polling. Generic "Stream disconnected" is only shown when the session is still running on the server.
- **Lifecycle UX (post-review):** End session uses an app `ConfirmModal` (never `window.confirm`), fires a background stop with retries and immediately navigates to Library; game exit is watched by `entry.py` (`_watch_game`) so the container exits and is auto-removed after log capture; `GameDetailModal` shows `▶ Resume` for your running/starting session; top navbar **Native** link (monitor icon between Jobs and Users) opens `/admin/native` with a supervisor status monitor + rebuild button.
- **Offline mode:** `/play-native/...` refuses to launch in offline mode and explains native streaming needs a server connection.

## Saves, patches, and lifecycle notes

- Native saves are written to Docker volume `vnm-native-saves` at `<userId>/<gameId>/` (game launched with `<launchScript> --savedir /saves/<userId>/<gameId>` from `GAME_SAVE_DIR` in `entry.py`). They persist across container stop/restart and are **separate** from browser web-build saves (web ↔ native save backup/sync is optional milestone M3, never silent merge).
- If `vnm-native` supervisor restarts, its startup orphan sweep removes leftover game containers for `VNM_NATIVE_PROJECT`, and `vnm-api` reconciles `NativeSession` rows against the supervisor's live session list on read (`status` becomes `stopped` for vanished containers). `vnm-api` restarts alone do **not** kill running game containers (supervisor stays up); browser reconnects with a new ticket.
- The supervisor shares `vnm-native-config` volume to stage a tiny `RENPY_SEARCHPATH` overlay (`zzz_vnm_native_fps.rpy`) that paces Ren'Py redraws without vsync and intercepts `webbrowser.open` into the link log; game files on `/game` are never modified.

## M2: Patches, admin visibility, caps UX, and embedded benchmarks

### Ephemeral per-session patch overlays (`GamePatch` on native launches)

Native launches now apply the game's **enabled VNoctis patches** (`GamePatch` rows where `enabled = true`, ordered by `position` ascending so later patches overwrite earlier ones on target collisions) **without ever modifying `/games`**:

1. **Staging on `vnm-api` (`src/services/nativePatches.js`):**
   - Enabled patch packages are merged into a unique per-session staging directory `<WEB_BUILDS_PATH>/.vnm-native-stage/<32hex>/` (`game/...` files + `.manifest.json` recording `{ version: 1, count, patchRevision, patches, files: [{ path, size, sha256, patch }] }`).
   - Before writing, every source file in the patch package is checked with `lstat` (regular non-symlink file), expected byte size, and streamed **sha256** from the stored patch manifest. A changed/corrupt patch file aborts launch with `409 PATCH_FILE_CHANGED` (never silently launches an unpatched game).
   - Path rules mirror the patch manager and overlay: targets must start with `game/` and cannot traverse (`..`, backslashes, leading `/`, empty segments) or target reserved engine/runtime paths (`saves`, `cache`, `tokens`, `renpy`, `lib`, `__pycache__`, dot-prefixed, or `_vnm*` names).
   - Merged cap is **512 MiB** per session bundle (`400 PATCH_STAGE_TOO_LARGE`); a game with zero enabled patches produces **no staging directory and no `/patches` mount**.
   - Files are written with `0644` and directories `0755` so the game container's non-root `gameuser` (UID 1000) can read them. Partial bundles are deleted on any staging error.
   - The staging root `.vnm-native-stage` starts with `.vnm-`, so the existing `vnm-ui` nginx rules (`location ~ ^/web-builds/(.*\/)?\.vnm-` and the `/web-builds/` deny rules) return **404** to unauthenticated static requests — patch bundles are never downloadable over plain HTTPS.
2. **Supervisor mount (`services/vnm-native`):**
   - `vnm-api` sends only `patchBundleId` (strict `^[a-f0-9]{32}$`) and `patchCount` to `POST /internal/sessions` — never a filesystem path.
   - Supervisor requires `VNM_NATIVE_STAGING_HOST_PATH` (default in `compose.yml` `${VNM_ROOT}/web-builds/.vnm-native-stage` — the **host** path matching `vnm-api`'s `/web-builds/.vnm-native-stage`, same host-directory alignment rule as `VNM_NATIVE_LIBRARY_HOST_PATH`) and bind-mounts `<staging_host_path>/<token>` at **`/patches` (`mode: ro`)**, setting `PATCH_BUNDLE_DIR=/patches`.
   - `vnm-api` stores `patchStageToken` (private DB column, **never** included in `publicSession` JSON) and `patchCount` on `NativeSession` (additive migration `20261225040000_native_patch_staging` + startup column-ensure).
3. **In-container symlink-forest overlay (`webrtc-runtime/overlay.py`):**
   - Runs during `entry.py` startup step 5 before the Ren'Py process launches. First it **re-verifies** every bundle file's size + sha256 + non-symlink + realpath containment against `.manifest.json` and checks reserved paths; any mismatch raises and aborts game launch (`PATCH OVERLAY ERROR` in logs — fail closed, never run unpatched).
   - Builds `/tmp/vnm-game-overlay` from the read-only `/game` mount: untouched files and directories are symlinked in **O(1)** (no multi-GB copy), touched directory prefixes are materialized as real directories, patch files are real copied files, and root-level `*.sh` / `*.py` launchers are copied as **real** files so shell `readlink "$0"` resolves `basedir` to the overlay root rather than escaping to `/game`. Stale `.rpy` ↔ `.rpyc` counterparts are unlinked **inside the overlay only** so Ren'Py compiles fresh scripts rather than loading an old bytecode file.
   - Writes `/tmp/vnm-applied-patches.json` (`{ count, files }`) and reports `patchCount` in the signaling `hello` message. If the patch tree is empty, it returns `base_dir` unchanged.
4. **Cleanup:**
   - `vnm-api` removes `<staging>/<token>` on explicit user stop, admin stop, automatic reconcile to `stopped`, `404` from supervisor on session get, and session-create failure after staging.
   - On `vnm-api` startup, `cleanOrphanedNativeStages` deletes staging directories that are not referenced by any non-stopped DB session and are older than 15 minutes (never racing an in-flight launch).
   - Enabling/disabling/reordering patches applies on the **next** native launch; running native sessions keep their isolated snapshot. Patch state affects native only — web build staging and `/games` on disk are untouched.

### Launch modal patch notice and concurrency-cap UX

- When `GET /library/:gameId` reports `enabledPatchCount > 0`, `NativeLaunchModal` shows: *"Applies N enabled patch(es) in an isolated per-session overlay — original game files are never modified."*
- 409 conflict responses now carry machine-readable `code`:
  - `SESSION_ALREADY_RUNNING` (plus `existingSessionId`): shows **Resume running session** (unchanged from M1).
  - `USER_SESSION_LIMIT`: shows a panel listing **your own** active native sessions (`GET /native/sessions` filtered to non-stopped/non-exited) with per-row **Open** and **Stop** buttons. Stopping refreshes the list so you can immediately press **Start** again.
  - `GLOBAL_SESSION_LIMIT`: explains server native capacity is full, and for admins shows a **Manage native sessions** shortcut to `/admin/native`.

### Admin session visibility and stop

- New admin route **`/admin/native`** (`AdminNative` page, `<RequireAdmin>` guard, linked in Navbar desktop and mobile menus as **Native**), with tabs **Sessions** and **Benchmarks**.
- `NativeSessionsPanel` lists active native sessions for **all users** (`GET /api/v1/native/admin/sessions` merges Prisma rows, live supervisor status, and `username`), polling every 8 seconds:
  - Shows username, game title, specs (`resolution · fps · Mbps`), patch count badge, status badge + error text, and connected viewer count.
  - **Open** appears **only for sessions owned by the logged-in admin user** — consistent with owner-only signal tickets (opening another user's stream would kick them off the single-peer container WS).
  - **Stop** (with browser confirm) is available on every active row (`POST /api/v1/native/admin/sessions/:sessionId/stop`), stopping the container and cleaning its staging bundle.
  - A `<details>` section shows up to 25 recent stopped/exited rows.
- **Dashboard card:** `Dashboard.jsx` renders `<NativeSessionsPanel compact />` right after `SdkCache` when online and `isAdmin`. It checks `GET /native/status` on mount and renders **nothing** on servers where native streaming is disabled, so non-native dashboards are completely unchanged.

### Admin-only integrated Benchmark suite

- **Location:** `/admin/native` → **Benchmarks** (`NativeBenchPanel.jsx` + `src/lib/nativeBenchRunner.js`). O3 (locked) places the objective bench suite in M2 for admins only.
- **Transport:** unlike standalone bench UI on `vnm-native`, the integrated runner never calls supervisor directly from the browser. It creates game sessions via `POST /api/v1/native/sessions`, mints owner-only WS tickets via `POST /native/sessions/:id/signal-ticket`, and opens `wss://<host>/api/v1/native/sessions/:id/signal` with `Sec-WebSocket-Protocol: ['vnm-native', 'ticket.<hex>']` — exercising the exact production browser path through `vnm-ui` nginx and `vnm-api`.
- **Probes (ported faithfully from B1):**
  - `wsPing`: 2 warmup + 20 measured pings (`runToken` + `seq` match on browser `performance.now()`, 150 ms spacing, 1000 ms timeout). Warmups excluded from summary stats.
  - X-tail glass-to-glass: 24 alternating `bench-ping` samples with 2.5 s timeout cap — `xToCanvasDraw` (4 ms timer poll of 16×16 downsampled luma on canvas frames via `MediaStreamTrackProcessor` + `MessageChannel` with stale-frame drop) or `xToVideoCallback` (`requestVideoFrameCallback`). `wsAckMs` and server `drawMs` recorded alongside each sample.
  - **Timeouts are never dropped:** kept in `rawMetrics` with `timedOut: true` and folded into `p95AllCapMs` using the timeout cap, with `okCount`/`totalCount`/`timeoutCount` reported.
  - **Readiness gate (not a latency sample):** 32×18 mean luma (`0.2126R+0.7152G+0.0722B`) > 12 for 3 consecutive 400 ms samples, then 3 s settle. Cursor parked at `(0.98, 0.98)` bottom-right before sampling so the real cursor does not sit inside the top-left 48×48 probe window.
  - **Metrics saved per case:** `metrics.wsPing` / `metrics.xTail` summaries computed server-side by `bench.py` (`summarize_metric`), plus `streamHealth` (`avgFps`, `avgMbps`, `jbDelayMs`, `decodeMs`, `droppedDelta`, `freezeDelta`, `pliDelta`, `staleDroppedDelta`, `visualReady`) and `network` ICE candidate types / RTT min/median/max (plus full ICE diagnostics on connect failure).
- **Controls:**
  - Presets: **Quick** (default: `1280×720 canvas` + `1920×1080 canvas`, 2 cases), **Standard** (`720p`/`1080p` × `canvas`/`video`, 4 cases), **Custom** (resolution and mode checkboxes; supports a single 1-case battery for quick smoke tests).
  - FPS cap (30/60, default 30), bitrate (6/12/20 Mbps, default 12), skip-splash (default on), scene label (default `main-menu`), **Stop my existing session on a benched game if it blocks launch** (default on — only the admin's own sessions), and **Keep last test container running after battery** (default **off**).
  - Grouping: one session per resolution group, render modes iterated inside that group with clean WS/peer teardown between modes. Created containers are **always stopped in `finally` on completion or cancel unless Keep is checked** — the battery does not leave heavy game containers running by default.
  - UI displays a prominent **keep this tab visible** warning: Chrome throttles timers in hidden tabs and X-tail sampling pauses on `document.hidden` (interrupted cases marked `interrupted` and paused until visible again). Also note luma readiness confirms non-black game graphics on screen, not that a specific in-game menu scene has been reached — use `Scene label` to record what scene you manually left it on if you pre-position the game.
- **Persistence, proxy allowlist, and exports:**
  - Supervisor mounts named volume `vnm-native-bench-data` at `/bench-data` (`VNM_NATIVE_BENCH_DIR=/bench-data`) so runs survive supervisor restarts. On startup, runs still marked `running` on disk are marked `interrupted`. Unpinned runs prune beyond 300 (`max_runs`); pinned runs never prune.
  - Browser talks only to `vnm-api` under `/api/v1/native/admin/bench/*`, protected by global admin role check + explicit local `role === 'admin'` check + native-enabled check. Only an explicit route allowlist is proxied (list, create, import, export-all JSON, export-all CSV, get/update/delete run, upsert case, export single run JSON/CSV). `runId` and `caseId` must match `^[A-Za-z0-9_-]{1,64}$` before being interpolated into the upstream URL. Upstream calls attach `X-VNM-Native-Token` server-side (token never reaches browser) and forward `Content-Disposition` filenames; unreachable supervisor maps to `503 NATIVE_UNAVAILABLE`.
  - Supervisor serves these on `/internal/bench/*` with the same `require_internal_token` dependency as the rest of `/internal/*`. Non-admin users get `403` on all admin bench and admin session routes.
  - UI features: live case table (also used to view historical runs), **View**, **Pin/Unpin**, **JSON** export, **CSV** export, **Delete** (confirm), **Export all JSON**, **Export CSV** (downloads via `fetch` with Bearer token + `Content-Disposition` filename — no unauthenticated `<a href>` links), and **Import JSON** (accepts export bundle `{ runs: [...] }`, a single run object, or an array; skips content-hash duplicates, assigns new id on ID collision, recomputes canonical metrics if missing).
  - **Offline-save safety:** if `PUT` of a case fails twice, the payload is queued in `localStorage` under `vnmBenchPendingSyncM2.v1`, never silently dropped, and a banner offers **Retry sync now** (also attempted on page load and before a new battery starts).

## Scope boundaries and required pre-merge work

- **Not yet (optional M3):** web ↔ native save backup/sync bridge (`integration-plan.md` §6.2 M2/M3 manual save backup/restore and live sync were scoped separately from native patches; neither is required to merge native play + M2 value, and M3 live sync must never silently merge diverged saves). Standalone local R&D compose (`compose.native-local.yml`) is also present on this branch; R&D branch `feature/vnm-native` is retained on origin as an archive (PR #4 closed unmerged).
- **M4 security audit (application/container):** implemented on `feature/native-security-audit` and documented in [`security-audit.md`](./security-audit.md) (findings register, `npm audit`/`pip-audit` results, live container/egress/FD-leak E2E evidence, and optional host firewall rules for `vnm-native-games`). Includes `CapDrop=ALL` (`VNM_NATIVE_CAP_DROP` escape hatch), ≥32-char `NATIVE_INTERNAL_TOKEN` enforced on both `vnm-api` and `vnm-native` at startup, WS rate limits and 4 MiB WS size caps on both proxy hops, and hardened WS bridge socket cleanup.
- **Required before merging to `main`:** owner P40 GPU/VirtualGL smoke with `CapDrop=ALL` and owner external auth/WAN smoke (`security-audit.md` §6), plus **explicit owner approval**. PR #5 stays **unmerged** until then.
