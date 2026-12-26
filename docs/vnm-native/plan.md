# vnm-native Implementation Plan (Draft)

**Integration architecture & M1/M2 implementation:** see [`integration-plan.md`](./integration-plan.md) (D35–D37, O1–O6 locked) and [`integrated-deploy.md`](./integrated-deploy.md) for running M1 + M2 on branch `feature/native-integration`. M1 (play integration, owner-verified on P40) and M2 (ephemeral patch overlays, admin sessions UI, integrated bench suite) are implemented on `feature/native-integration`; unmerged, M4 security audit and explicit owner approval required before `main` merge or WAN enablement. (Sections below describe the earlier Phase 0 prototype and remain as design history.)

Status: **Direction: pursue VNoctis integration (D35, 2026-12-25; supersedes open-ended pause in D34); still unmerged on `feature/vnm-native` (PR #4 open, not merged).** Phase 0 prototype + server GPU (VirtualGL/NVENC) + Milestone B1 objective bench suite are implemented and verified (`services/vnm-native/`, `compose.native-local.yml`, `compose.native-server.yml`). Technical feasibility succeeded; owner judged long-run personal value vs effort "middling at best, probably" relative to the alternative of native local installs with Syncthing save sync on fixed devices (phone excepted). Direct UDP port forwards remain interim transport until the full security audit **after** `vnm-api`/web-auth integration. TURN/Tailscale transport work is explicitly deferred by D35; B2 (`loopRtt`) and launch-setting selectors remain unapproved unless part of the upcoming integration plan. Items marked **[Owner]** were confirmed in discussion; items marked **[Proposed]** are recommended defaults still open to owner adjustment. See `decisions.md` (notably D10 time-cost/return metric, D11 no 7.4 web runtime work, D12 per-session game containers, D32 B1 scope, D34 verdict/pause).

## Phase 0 (current): Local-only prototype, browser-tested by owner

- **Scope:** Standalone local compose stack (`compose.native-local.yml`) with one Python FastAPI supervisor (`vnm-native`) and KasmVNC-based per-session game containers.
- **Local-only binding:** published only on `127.0.0.1:${VNM_NATIVE_PORT:-8310}` — unreachable from LAN or WAN. A local token (`VNM_NATIVE_LOCAL_TOKEN`, HttpOnly cookie for iframe/WS handshake) gates API and proxy requests.
- **Why sibling containers (D12) rather than one shared container:** each session gets a clean KasmVNC container with cgroup limits, read-only game volume mount, no internet network access (dedicated `internal` Docker network reachable only by supervisor), and disposable teardown (`stop` + `remove`). The supervisor is the only component holding `/var/run/docker.sock`.
- **Secure stream proxy:** browser iframe and WebSocket connect to the supervisor at `/s/{sessionId}/...`; supervisor strips the prefix, connects to `https://<container-ip>:6901` (KasmVNC runs with `-sslOnly`) and injects `Authorization: Basic kasm_user:<random VNC_PW>` server-side. Subprotocols are forwarded so noVNC binary WebSockets negotiate cleanly.
- **Save persistence:** named Docker volume `vnm-native-saves` mounted at `/saves`; game launched with `--savedir /saves/<userId>/<gameId>` (Ren'Py 7.4+ supports `--savedir`). Per-user and per-game subfolders prevent cross-user overwrites and persist across container stops/restarts.
- **Game mounting without Windows/host path translation bugs:** game files are staged once into a named Docker volume (`vnm-native-game-ac`) from the local `test-data` bind mount, then mounted read-only into game containers. Named volumes work identically on Windows Docker Desktop and Linux servers and avoid host-path lookup issues when creating sibling containers over Docker socket.
- **Guardrails:** `VNM_NATIVE_MAX_SESSIONS` (default 2), idle reaper when zero WebSocket viewers remain (`VNM_NATIVE_IDLE_TIMEOUT_SECONDS`, default 900s), container memory/CPU limits via env (`VNM_NATIVE_MEM_LIMIT` default `4g`, `VNM_NATIVE_CPUS` default `4`), orphan cleanup on supervisor startup scoped by project label.
- **Explicitly deferred until owner approves local prototype results:** integration into `vnm-api` (`/api/v1/native/...`), VNoctis JWT auth / `useAuth.jsx` binding, React embedded player in `vnm-ui`, Docker socket proxy/rootless hardening, GPU pass-through profile on Linux server, catalog-wide auto-discovery beyond configured local games.

### Phase 0 verification results (2026-12-24, Windows Docker Desktop + Chromium via Playwright)

Verified end-to-end with `AnotherChance` (`test-data/AnotherChance-v1.69-pc`, native 7.4.4 Linux binary):

- `vnm-native-local` publishes **only** `8080/tcp -> 127.0.0.1:8310`.
- Static preflight of native libs: `ldd` on `AnotherChance` and bundled `.so` files in the runtime image reported **zero missing shared libraries**.
- Game launch → KasmVNC ready → HTTP proxy `200` → WebSocket proxy handshake returns RFB banner `RFB 003.008` with Basic Auth injected server-side (browser never sees VNC password).
- Visual screenshots verified: Content Warning screen → click **Yes, continue** → animated main menu → **New Game** → in-game dialogue (custom AC `BaseChar` textbox renders natively) → `Escape` Save Game menu.
- Audio verified in browser: `/api/sessions/<id>/audio.pcm` PCM stream drove Web Audio (`AudioContext.state: running`, ~3.75 MB PCM received over a ~40 s play session, zero audio errors).
- Save persistence verified: saved slot 1 (`Day 1 - Bedroom`) into `/saves/local-user/another-chance/1-1-LT1.save`, clicked **Stop session** (game container removed, saves volume retained), relaunched a **new** game container, and **Load Game** displayed the saved thumbnail/entry.
- Only HTTP >= 400 response during browser session was the intentional initial `401` before login. Unit tests: 9/9 passing in Linux container.

Operational gotchas discovered (documented so future sessions don't rediscover them):
1. Kasm `vnc_startup.sh` interpolates `$KASM_SVC_SEND_CUT_TEXT` and `$KASM_SVC_ACCEPT_CUT_TEXT` directly as CLI flags — never set them to `"0"`.
2. `shutil.copyfile` staging drops execute bits; use `copy2` and explicitly `chmod 0755` `.sh` scripts and `lib/linux-x86_64` contents on the named volume (game mount itself is read-only).
3. Do not point the iframe or start audio while session status is `starting`; wait for `running` (otherwise iframe loads supervisor's JSON error response and audio attaches before Pulse is ready).
4. Kasm `index.html` `initSetting` reads URL query parameters first — passing `?path=s/<id>/websockify&autoconnect=true&resize=scale` routes noVNC's WebSocket cleanly through our subpath proxy; strip COOP/COEP/CSP/X-Frame-Options headers when proxying.
5. Kasm serves no files on `HEAD` (returns 404); HTTP proxy uses real method requests from browser `GET`s.

### Phase 0b — WebRTC transport spike (2026-12-24, default transport for owner evaluation)

Owner verdict on VNC spike: interface responsive, proof-of-concept functional, but picture looked washed-out/blurry (Kasm Medium JPEG cap) and custom AudioWorklet PCM audio lagged or dropped out under tightened backlog caps. Rather than keep tuning two independent pipes (RFB pixels + ad-hoc PCM stream), added a native WebRTC transport (`services/vnm-native/webrtc-runtime/`, `mode="webrtc"`, default):

- Per-session WebRTC game containers run Xvfb (default `1280x720` native AC resolution, undecorated Openbox placed at 0,0 — no maximize letterboxing), PulseAudio null sink + monitor, and the native Linux game binary with `--savedir /saves/<userId>/<gameId>`.
- A small Python `aiortc` server in that container streams **one `RTCPeerConnection`** carrying H.264 video (`x11grab` 30 fps → custom libx264 Baseline `ultrafast`/`zerolatency` 5–16 Mbps encoder) and Opus audio (`vnm_sink.monitor` 48 kHz stereo 20 ms frames). Browser renders into native `<video>` (`autoplay playsinline`), getting native browser A/V sync.
- Loopback UDP transport without TURN: one fixed container UDP port (`10000`) published on a random host loopback port (`127.0.0.1:<port>`); supervisor proxies signaling WS and rewrites answer SDP host candidates to `127.0.0.1:<mapped_port>` (offers strip `.local` mDNS). Containers must attach to normal bridge `vnm-native-ingress` because Docker ignores published ports on `internal: true` networks.
- Mouse/wheel/keyboard forwarded as JSON over the signaling WebSocket and injected via X11 XTest (`libX11`/`libXtst` ctypes, letterbox-normalized coordinates).
- Verified with Playwright on AC: `1280x720` ~30 fps H.264, ~4.9 Mbps on detailed menu art, ~120 kbps Opus audio during menu music, XTest click passed Content Warning and started New Game, `Space` advanced dialogue, reconnect attaches to the same game process and existing `--savedir` saves, 11/11 unit tests pass. Subjectively comparing A/V sync and feel is now with the owner.

## Phase 0c (BUILT 2026-12-24): Latency/sharpness optimization & live tuning bench

**Status: stabilized after owner regression report (see D17).** D16's first pass (DataChannel input, REMB/manual NVENC context rebuilds, non-blocking latest-frame drain, per-click XOpenDisplay/XSync) caused 8–12 s freezes in owner testing and was reverted. Kept: zero-lookahead NVENC with `forced-idr=1` at fixed per-session bitrate (no REMB rebuilds), `54938ee` blocking pipe-paced capture at fixed FPS, direct WS XTest input on one persistent display, XFixes styled cursor canvas (custom art, no OS cursor), fullscreen wrapper + pause guard, external-link toast, game render-FPS cap slider, and `getStats` HUD. `playoutDelayHint` and live REMB/context-rebuild sliders are deliberately excluded. Next: owner subjective re-test on `http://127.0.0.1:8310/`; only then bounded 60 fps capture experiment or server GPU OpenGL prep.

Summary of next prototype pass once owner approves:
1. **Zero-buffer NVENC:** `tune=ull`, `zerolatency=1`, `delay=0`, `rc-lookahead=0`, `bf=0` — measured 10/10 input frames emitted immediately vs. 8/10 with `tune=ll` (~67 ms saved). Verify visually for artifacts.
2. **Styled cursor at local speed (no system cursor, keep custom cursor art):** deliver game cursor bitmap + hotspot (XFixes cursor image or `renpy.config.mouse` export) to browser canvas overlay positioned by local mouse; hide in-video cursor without leaving a double cursor. Must not use generic arrow overlay.
3. **Adaptive bitrate & network input:** honor RTCP REMB `target_bitrate` via live NVENC `bit_rate` update, small VBV window, avoid IDR bursts (`intra-refresh` or long GOP + PLI keyframes), `spatial-aq` for text. Input over WebRTC DataChannels (`unordered, maxRetransmits=0` for `mousemove`, ordered reliable for clicks/keys) directly inside `RTCPeerConnection` — removes Python supervisor WS relay hop and TCP head-of-line blocking.
4. **Resolution / text legibility:** 1920×1080 (or client-matched) render target with 1:1 mapping; measure llvmpipe CPU before raising `VNM_NATIVE_GAME_FPS` above 30. Target ~50 ms glass-to-glass (≤100 ms max bar for mini-game click timing).
5. **Live tuning HUD in player:** sliders/selects for render FPS, capture FPS, bitrate, NVENC quality/AQ knobs, `track.playoutDelayHint` — live without rebuilds; resolution change explicitly marked restart-required. Live stats overlay (fps, Mbps, jitter buffer avg/target, decode ms, drops, RTT) shown next to controls.
6. **Fullscreen & external link hygiene:** fullscreen wrapper `<div>` (not `<video>` — Chrome pauses video on click in native video fullscreen); intercept external `http(s)` links so they open in host browser or are safely stubbed rather than hanging/crashing container games.

---

## Phase 1 (current R&D): Intranet LAN testing + Tesla P40 GPU OpenGL (2026-12-25)

Work stays on `feature/vnm-native` (no merge to `main` until owner asks). Order:
1. **Intranet LAN validation** (built 2026-12-25, local LAN-IP verified): enable LAN mode with `VNM_NATIVE_BIND=0.0.0.0` on supervisor/local server; connect from a second LAN device (laptop/phone/desktop on same LAN); run the **Tuning → Run responsiveness benchmark** on both devices and compare HUD metrics (g2g median/p90/max, WS RTT, jitter buffer ms, fps).
2. **Tesla P40 server bring-up** (Linux server, driver `570.172.08`):
   - Prereqs on host: `nvidia-container-toolkit` working for Docker, full graphics userspace for 570.172.08 present (`libGLX_nvidia`, `libEGL_nvidia`), P40 visible via `nvidia-smi`.
   - Set `VNM_NATIVE_GPU=1`, `VNM_NATIVE_WSL_GPU_LIBS=0`, `VNM_NATIVE_BIND=0.0.0.0` on server. Verify `h264_nvenc` is selected (server `hello` in HUD shows encoder).
   - Replace CPU `llvmpipe` OpenGL rendering with P40 GPU OpenGL: **implemented (D24)** — VirtualGL 3.1.5 (`vglrun -d egl0 -c proxy`, EGL back end) compositing into Xvfb `:1`, keeping direct X11 capture/input/cursor unchanged, with `glxinfo -B` software-renderer probe and automatic `llvmpipe` fallback (`gl_mode=vgl` default on server compose, `cpu` locally). `VNM_VIDEO_CAPTURE=direct` default restored (D24). Measure on P40 with built-in responsiveness benchmark + real hover A/B before and after at 720p/1080p; confirm HUD `GL:` line shows Tesla/NVIDIA renderer and `nvidia-smi` lists the game process. Fallback plan if headless EGL fails on P40: headless NVIDIA Xorg `:0` + `vglrun -d :0` (not yet implemented).
3. Keep 30 fps capture/render default (D19 A/B showed 60 fps not worth it on llvmpipe); re-test on GPU OpenGL only after baseline on P40 is measured.
4. **GPU OpenGL on P40 verified by owner (D25):** `Tesla P40/PCIe/SSE2` via VirtualGL EGL, session CPU ~400% → ~62.5%; hover lag unchanged between 720p/1080p. Browser `<video>` queue bypass via canvas direct draw (`MediaStreamTrackProcessor` → `<canvas>`) also built with Tuning A/B toggle, later superseded by D31 default (`video`).
5. **Phase 1 pause point reached (D31, 2026-12-25):** Owner prefers `video` render mode (now default in UI `r4`, with audio fixed in D29). Phase 1 R&D goals are demonstrated on the P40 server: non-web-buildable Ren'Py games run natively in browser, GPU GL renders on P40 (CPU ~400% → ~62.5%), NVENC + Opus audio + per-session saves work. Latency micro-chasing is paused by owner. Next decisions (owner-gated, not started): whether to keep `vnm-native` as a standalone intranet stack or integrate into VNoctis (`vnm-api` session API + auth ticket + `vnm-ui` embedded player — Phases 2+ below), and whether to merge `feature/vnm-native` to `main` (PR #4, currently unmerged by owner request).

---

## Planned objective bench suite (design only, not implemented)

- Proposal document: [`docs/vnm-native/benchmark-plan.md`](benchmark-plan.md) — modest, sequence-matched client→server→client probes (`wsPing`, `loopRtt` game-loop RTT, deterministic X-window stream tail `xTail`, plus `streamHealth`), strict anti-D30 statistical rules (browser clock only, timeouts counted with timeout-cap percentile, raw samples kept, Python unit-tested summary math), session-grouped Quick/Single/Extended batteries, preflight confound checks (tab visibility, ICE candidate/relay reporting, baseline RTT), per-case server-side persistence on a dedicated Docker volume with JSON/CSV export and cross-instance import, History / Run detail / Compare UI design, and Milestones B1 (core probes + storage + UI) and B2 (game-loop RTT overlay) with fault-injection validation of the bench itself.

## Original full-integration draft (kept for reference once prototype is validated)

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
3. Ren'Py 7.4 GL1 vs GL2 under Mesa `llvmpipe` / GPU render node — any shader or window-focus quirks (`--savedir DIRECTORY` is already confirmed present in 7.4.4's CLI parser; remaining check is write permissions on the mounted save volume).
4. Stream ticket/cookie integration with VNoctis's existing JWT auth (`services/vnm-api/src/index.js` auth middleware and `useAuth.jsx` token storage) without weakening existing routes.
5. Clean process-group teardown leaving zero orphan `python`/`renpy` processes between A → B switches.
