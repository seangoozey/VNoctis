# vnm-native Implementation Plan (Draft)

Status: Draft — no runtime implementation yet. Items marked **[Owner]** were confirmed in discussion; items marked **[Proposed]** are recommended defaults still open to owner adjustment. See `decisions.md`.

## 1. Topology and services

Add a fourth optional service: **`vnm-native`** (new Dockerfile + package under `services/vnm-native/`, orchestrated by `vnm-api`).

```
Browser (VNoctis React player view)
  └─ <iframe src="/native-stream/...">  (same origin, VNoctis cookie/JWT auth)
       └─ vnm-ui nginx  location /native-stream/  (WebSocket Upgrade headers)
            ├─ auth_request → vnm-api /api/v1/native/auth-check (JWT + active session authorization)
            └─ proxy_pass → vnm-native:PORT  (KasmVNC web client + stream socket)
                                    ▲
vnm-api (session lifecycle REST) ────┘  HTTP on internal Docker network only
  POST /internal/session/start {gameId, directoryPath, ...}
  POST /internal/session/stop
  GET  /internal/session/status
```

**Rules:**
- **[Owner]** Game code never runs inside `vnm-api` or `vnm-builder`. `vnm-api` communicates with `vnm-native` over HTTP on an internal Docker network.
- **[Owner]** Embedded in the same VNoctis interface, behind the same VNoctis auth route. Use `auth_request` in `vnm-ui` nginx to `vnm-api` so `vnm-api` owns all auth decisions and nginx streams WebSocket/video bytes directly (no proxying video frames through Node).
- **[Proposed]** Serve KasmVNC's own HTML5 client from `vnm-native` and embed via same-origin `<iframe>` inside VNoctis's React player page/modal. This inherits Kasm's tested keyboard, touch, soft-keyboard, clipboard, resize, and audio handling instead of re-implementing a client in React. Wrap it with a VNoctis React shell (loading spinner until `vnm-native` reports running, status/error banner, close/stop button).

## 2. `vnm-native` internal layout

Two processes inside the container, managed by a small entrypoint/supervisor:
1. **KasmVNC server + desktop stack**: Xvfb/Xvnc display, lightweight window manager (or fullscreen root window), Mesa OpenGL (with GPU support if enabled), PulseAudio for game audio, `dbus-x11` if needed.
2. **Tiny supervisor HTTP service** (Python FastAPI/stdlib or small Node server) reachable only by `vnm-api` on the internal network:
   - Maintains the single active session `{ gameId, pid, pgid, startedAt, saveDir }` (slot model — no multiple simultaneous games inside one container).
   - `start`: refuses if an active session exists unless `switch=true`; validates requested `gameId` resolves to an allowed directory under `/games` (never accept arbitrary host paths from the network); resolves launch command (see §3); launches detached with a **new process group/session** and per-session writable temp/HOME directory.
   - `stop`: sends SIGTERM to the process group, grace period, then SIGKILL to `killpg`; cleans per-session temp dir and resets audio/display state; keeps persistent save volume untouched. Verifies zero leftover child processes before reporting `stopped`.
   - Also auto-stops the game if the supervisor observes it crashed/exited, so `vnm-api` status reflects reality.

## 3. Launching games natively on Linux

- Game files mounted **read-only** (`/games:ro`) — native play never mutates original `.rpa`/`.rpy` files on disk.
- Determine launch command from static inspection (reuse Layer 1 native checks where possible):
  - Preferred: `<Game>.sh` or native Linux ELF in `lib/linux-x86_64/` (e.g. AC has `AnotherChance.sh` and `lib/linux-x86_64/librenpython.so` → runs its own bundled runtime with zero SDK requirement).
  - Pass Ren'Py CLI arguments safely via `execFile`-style argv (no shell string interpolation):
    - `--savedir <per-user-or-game-save-dir>` (Ren'Py 7.4's own CLI parser lists `--savedir DIRECTORY` in usage output — verified on 7.4.4).
  - Working directory set to game root (where `game/` and `renpy/` live); pass path explicitly.
  - If a game lacks bundled Linux runtime libs, **[Proposed]** v1 rejects with a clear message ("No Linux native runtime bundled for this game") rather than symlinking another SDK's runtime into read-only game dirs. SDK-overlay Linux runtime fallback can be a later enhancement using disposable overlays (like `vnm-builder` already does) if needed.
- Saves: writable named volume or bind mount (e.g. `/data/native-saves/<userId-or-shared>/<gameId>`) mounted into `vnm-native`. Keep predictable mapping to VNoctis's existing save-backup conventions so native saves can be backed up/exported via existing or thin-adapter save-backup routes.

## 4. GPU support (runtime config, not Dockerfile ARG)

**[Owner]** GPU is optional, should be easy to enable, and the owner wants to start with GPU enabled on their headless server. Use the same Docker image for software GL and GPU; toggle via `.env` + Compose configuration:

- Software GL fallback: `LIBGL_ALWAYS_SOFTWARE=1` (Mesa `llvmpipe`), works anywhere with no devices.
- Linux Intel/AMD `/dev/dri`: map render node (`/dev/dri/renderD128` or `/dev/dri`) + `libgl1-mesa-dri` in image, set `LIBGL_DRIVERS_PATH` if needed. Because Compose cannot cleanly omit a `devices:` entry when an env var is blank, use a small optional override file `compose.native-gpu.yml` (or Compose profile/override invocation documented in README and `.env.example` comments).
- NVIDIA: optional override using NVIDIA Container Toolkit device reservations (`driver: nvidia`, `capabilities: [gpu]`).
- **Windows local Docker Desktop caveat:** `/dev/dri` does not exist; GPU in WSL2 Linux containers uses `/dev/dxg` (Mesa D3D12 driver) or NVIDIA WSL passthrough. Document that local Windows tests may fall back to software GL even when server GPU tests use hardware GL.

## 5. Auth and session flow

- **Starting a session** (`POST /api/v1/native/session {gameId}`):
  - Require VNoctis login (admin or authorized viewer — confirm viewer permission policy; builds are admin-only today, playing a game is for any authorized user).
  - If another user's session occupies the single slot, return HTTP 409 with active session summary (low concurrency assumption: no queue needed initially, just clear feedback and optional admin takeover).
  - Create/record session record (in memory + SQLite or `WorkJob`-like record? **[Proposed]** lightweight DB model or in-memory registry persisted across API restarts with supervisor reconciliation — keep simple, document choice during implementation).
  - Issue/stream association token (or tie to active session owner + game). Store HttpOnly auth cookie or reuse existing VNoctis JWT cookie if present — verify what auth transport VNoctis currently uses (`Authorization: Bearer` in localStorage vs cookie!) because `<iframe>` navigation and `auth_request` subrequests do not attach `Authorization` headers from React state. **This is a critical implementation detail:** if VNoctis auth currently stores JWT in `localStorage` and sends `Authorization` headers via fetch only, then iframe + `auth_request` needs either (a) an HttpOnly auth cookie set alongside login, or (b) a short-lived signed stream ticket embedded in the iframe URL / exchanged for a cookie before loading `/native-stream/`. Recommend short-lived signed stream ticket exchanged for an HttpOnly cookie scoped to `/native-stream/` via `vnm-api` route, keeping existing JWT auth untouched elsewhere.
- **Stopping a session** (`DELETE /api/v1/native/session`): owner of session (or admin) → `vnm-native` `stop` → release slot.
- **Proxy auth-check** (`GET /api/v1/native/auth-check`): called by nginx `auth_request`; verifies valid session cookie/ticket and returns 200 or 401/403. Also enforce on WebSocket upgrade requests (same `location` block covers both).

## 6. Security isolation checklist

- `vnm-native` has **no published `ports:`** on host; only `expose` on an internal Docker network.
- Network egress: place game runtime on an `internal: true` Compose network (no external NAT/LAN access). If KasmVNC needs to serve both `vnm-ui` nginx and `vnm-api` on the same internal network, that works without internet egress. Game processes and supervisor share the container network namespace; supervisor listens only on that internal interface.
- Container hardening in Compose:
  - `read_only: true` root filesystem + small `tmpfs` for `/tmp`, `/run`, `/var/tmp`, X11 socket dirs.
  - Non-root user for game processes; `--cap_drop: [ALL]` (give supervisor only what it strictly needs to drop privileges to game user — if supervisor starts as root to `gosu` drop, drop `SETUID`/`SETGID` carefully and add back only those two capabilities, or run supervisor as non-root and spawn all games as that same dedicated non-root user with per-session subdirectories under `/tmp`). Prefer running everything as one dedicated non-root user so zero Linux capabilities are needed.
  - `security_opt: ["no-new-privileges:true"]`.
  - `mem_limit` and `cpus` limits (and `shm_size` e.g. `512m`–`1g` for Chromium/X/GL shared memory if needed by Mesa/Xvnc).
  - Never mount `/data` app DBs, JWT secrets, `.env`, Docker socket, or `/games` writable. Only `/games:ro` (or narrower per-game mounts) and the native saves volume.
- Restart resilience: if `vnm-native` container restarts or crashes, supervisor reports `stopped`; `vnm-api` marks stale session ended. On close button in UI, call `DELETE /session` (and best-effort stop on browser `beforeunload` via `sendBeacon` only as a hint, never sole cleanup — also enforce idle timeout in `vnm-native` supervisor after N minutes with no connected stream client / no input, e.g. 30 min configurable).

## 7. Phased delivery plan

- **Phase 0 — Standalone throwaway PoC (no VNoctis integration):**
  - Build a scratch container with Xvfb, Mesa `libgl1` + `libgl1-mesa-dri` (OpenGL + GLX libs — we already know 7.4 native needs `libGL.so.1`), PulseAudio, and KasmVNC packages from Kasm's official Debian packages/repo.
  - Mount AC read-only + scratch save dir, launch `AnotherChance.sh --savedir ...`.
  - Verify from Chrome (Playwright + manual interactive check): video renders, click/keyboard input works, audio plays, and AC runs natively into the `int_alarm` scene that broke on web (owner can manually verify this — automated bot only needs to verify boot + interaction without exception).
  - Validate GPU mapping path on Linux server later (locally software GL is acceptable fallback).
- **Phase 1 — `vnm-native` service + supervisor + Compose plumbing:**
  - Add `services/vnm-native` Dockerfile, supervisor API, Compose service (profile `native` optional or always-on behind env flag), read-only `/games` mount, save volume, internal network, hardening flags, `.env.example` keys, `compose.native-gpu.yml` override example.
- **Phase 2 — `vnm-api` session API + nginx `auth_request` proxy:**
  - Session start/stop/status routes with auth + single-slot 409 semantics, stream ticket/cookie exchange, nginx config for `/native-stream/` with `auth_request` and WebSocket headers. Tests for auth enforcement and permission boundaries.
- **Phase 3 — UI integration:**
  - Game action **Play (Native)** (or mode selector on Build/Play dialog) opening native player view with `<iframe>` in the same VNoctis chrome, loading spinner, session status polling, close/stop confirmation, mobile touch/fullscreen sanity check.
- **Phase 4 — Docs and validation:**
  - Update `README.md`, `.env.example`, `compose` docs, `AGENTS.md`-conformant `feature/vnm-native` branch and PR to `origin/main` (no merge without owner approval). Link back to `docs/vnm-native` docs (move/merge docs into feature branch or merge docs branch first — owner's call).

## 8. Open implementation risks to validate in Phase 0

1. KasmVNC installation footprint and licensing/packaging (KasmVNC server open-source packages availability on Debian/Ubuntu; confirm offline apt download story for reproducible Dockerfile builds).
2. KasmVNC audio quality/latency over WebSocket with Ren'Py's OpenAL/SDL audio through PulseAudio.
3. Ren'Py 7.4 GL1 vs GL2 under Mesa `llvmpipe` / GPU render node — any shader or window-focus quirks; whether `--savedir` flag works cleanly on 7.4.4 (`renpy.arguments` in 7.4 — verify `--savedir` exact spelling; `arguments.py` in 7.4 source is available locally to check).
4. Stream ticket/cookie integration with VNoctis's existing JWT auth (`services/vnm-api/src/index.js` auth middleware and `useAuth.jsx` token storage) without weakening existing routes.
5. Clean process-group teardown leaving zero orphan `python`/`renpy` processes between A → B switches.
