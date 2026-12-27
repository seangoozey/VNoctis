# vnm-native — Supervisor & Game Runtimes

`services/vnm-native` has **two run modes**:

1. **Integrated mode (M1 + M2, `feature/native-integration`)** — `vnm-native` runs behind `vnm-api` via the main `compose.yml` `native` profile (`COMPOSE_PROFILES=native`, `VNM_NATIVE_ENABLED=true`, `NATIVE_INTERNAL_TOKEN=<secret>`). Set `VNM_NATIVE_STANDALONE_UI=0` (already set in root `compose.yml`): standalone UI/static/`/api/*` routes return **404**, `/s/*` and legacy WS proxy routes are disabled, and `vnm-api` uses the `/internal/*` API with header **`X-VNM-Native-Token`** (lifespan fails closed if token is missing/short). Browser WebRTC signaling arrives on `/internal/sessions/{id}/signal` (token-gated, dual LAN+WAN SDP candidates); `/healthz` stays a public minimal `{ "ok": true }` healthcheck. **Runtime image auto-provisioning:** when the WebRTC game runtime image (`VNM_NATIVE_WEBRTC_IMAGE`) is missing locally, `ensure_runtime_image()` (background startup task + pre-launch await, lock-coalesced) pulls it when `VNM_NATIVE_AUTO_PULL_RUNTIME=true` and falls back to building it from `VNM_NATIVE_RUNTIME_BUILD_CONTEXT` (`/opt/webrtc-runtime-src`, mounted read-only by root `compose.yml`) when `VNM_NATIVE_AUTO_BUILD_RUNTIME=true`. By default `VNM_NATIVE_RUNTIME_AUTO_REBUILD=true` (source-managed when build context has a `Dockerfile`): supervisor builds from checkout source directly when missing (skipping registry pull), stamps a `vnm.native.runtime-src-sha256` label (SHA-256 over `Dockerfile` + root `*.py`), and automatically rebuilds an existing tag whenever those files change (lock-coalesced, runs at startup and before launch — no manual `docker build` or extra `.env` edits needed after `git switch`/`git pull`). Set `VNM_NATIVE_RUNTIME_AUTO_REBUILD=false` only to pin prebuilt GHCR images independently of local checkout (then missing images use pull-first auto-provisioning). Game containers mount `/game` read-only from `VNM_NATIVE_LIBRARY_HOST_PATH/<subdir>` (host path for Docker daemon sibling binds; script/dir existence validated on container `/library`), run with `pids_limit=512` and per-`(userId, gameId)` binding on `VNM_NATIVE_NETWORK` (`vnm-native-games` in integrated compose, non-internal so ICE UDP port publishing works). **M2 patch overlays:** when `POST /internal/sessions` receives an optional `patchBundleId` (strict 32-hex token) + `patchCount`, the supervisor validates `VNM_NATIVE_STAGING_HOST_PATH` and bind-mounts `<staging_host_path>/<patchBundleId>` at `/patches` read-only with `PATCH_BUNDLE_DIR=/patches`. Game `entry.py` then runs `overlay.py` (`build_overlay_game_root`), which verifies every `.manifest.json` file's size/sha256 and builds `/tmp/vnm-game-overlay` as a symlink forest over `/game` (patch files real-copied, root `.sh`/`.py` launchers real-copied, stale `.rpy`/`.rpyc` counterparts removed in overlay only — `/game` is never written, and bad bundles abort launch rather than run unpatched). Overlay reports `/tmp/vnm-applied-patches.json` and `patchCount` in `hello`; session dicts/`_public_session` include `patchCount`. `SessionError` conflicts carry `code` (`SESSION_ALREADY_RUNNING` + `existing_session_id`, `USER_SESSION_LIMIT`, `GLOBAL_SESSION_LIMIT`). **M2 internal bench API:** `/internal/bench/*` (all behind `X-VNM-Native-Token`, mirroring `/api/bench/*` routes — run list/create/import/get/update/delete, case upsert, JSON/CSV exports) is consumed only by `vnm-api`'s admin-allowlisted proxy and persists via `VNM_NATIVE_BENCH_DIR` (`/bench-data` on named volume `vnm-native-bench-data` in `compose.yml`). Full setup and security guide: [`docs/vnm-native/integrated-deploy.md`](../../docs/vnm-native/integrated-deploy.md).
2. **Standalone local R&D mode (Phase 0 bench stack)** — `VNM_NATIVE_STANDALONE_UI=1` (default when unset) with local token auth, `compose.native-local.yml` (also on branch `feature/vnm-native`). Documented below for local bench/regression testing.

Two transports are selectable in the launcher dropdown (and via `VNM_NATIVE_STREAM_MODE`):

- **WebRTC (H.264 video + Opus audio)** — **default**, recommended for owner comparison.
- **VNC (KasmVNC + Web Audio PCM)** — original baseline kept for A/B comparison.

## Quick start (from repo root)

```bash
# 1. Build the WebRTC runtime image (Xvfb + PulseAudio + Openbox + ffmpeg + aiortc)
docker build -t vnm-native-webrtc:local ./services/vnm-native/webrtc-runtime

# 2. Optional: build the KasmVNC runtime image (only needed for VNC mode)
docker build -t vnm-native-runtime:local ./services/vnm-native/runtime

# 3. Build and start the local supervisor (127.0.0.1 ONLY)
docker compose -f compose.native-local.yml up -d --build
```

Open **http://127.0.0.1:8310/** (`http://`, not `https://`).

- **Default local token:** `vnm-native-local-dev` (override with `VNM_NATIVE_LOCAL_TOKEN` in your shell before `docker compose ... up`).
- Keep transport set to **WebRTC (H.264 video + Opus audio)** and click **Launch game**.
  - First launch stages the game into a named volume (~10–30 s for a 564 MB game). Subsequent launches take ~5–10 s.
  - The player uses a native `<video>` element (`autoplay playsinline`, unmuted). Sound button toggles `video.muted` directly.
  - Mouse move/click/wheel and keyboard keys are forwarded from the `<video>` element over the signaling WebSocket to X11 XTest inside the game container.
  - Click **← Launcher** to leave the stream running in the background (stops after idle timeout with zero viewers) or **Stop session** to end the container immediately. Clicking **Open player** reconnects a new WebRTC peer to the same running game.

Stop the whole local stack:

```bash
docker compose -f compose.native-local.yml down
```

Saves and staged game volumes survive `down` (named volumes `vnm-native-saves` and `vnm-native-game-ac`).

## WebRTC transport architecture

```
Browser (http://127.0.0.1:8310)
  ├─ <video> (H.264 RTP + Opus RTP inside one RTCPeerConnection — native browser A/V sync)
  │     │  UDP RTP/RTCP ──► 127.0.0.1:<random_host_udp_port> (Docker loopback UDP port forward)
  │     │                 └─► game container UDP :10000 (aiortc ICE socket)
  │     └─ WSS/WS signaling + JSON input events ──► Supervisor /api/sessions/<id>/webrtc
  │                                                    │  WS ws://<container-ip>:8080/ws?token=<SIGNAL_TOKEN>
  │                                                    └─► aiortc (offer/answer) + XTest input injector
  └─ Supervisor ONLY mounts /var/run/docker.sock (never in game containers, never in browser)
```

Key implementation details (all hard-won from local testing):

- **Native container stack (`services/vnm-native/webrtc-runtime/entry.py`):** runs Xvfb at `GAME_RESOLUTION` (default `1280x720`, matching AC's native render size so there is no internal letterboxing), Openbox configured with **no window decorations** and windows placed at `(0,0)` (no maximize scaling), PulseAudio null sink `vnm_sink` as default sink + monitor source, and `/game/<launchScript> --savedir <save_dir>`.
- **Video capture & encoding:** `ffmpeg -threads 1 -filter_threads 1 -f x11grab -draw_mouse 0 -framerate 30 -pix_fmt yuv420p` (direct YUV420p — no Python BGRA→YUV swscale pass, single capture thread) → `CrispH264Encoder`:
  - **Hardware NVENC (`h264_nvenc`)** when GPU is enabled: `High` profile (CABAC + 8×8 transform for sharp text — Baseline forbids both), `preset=p1`, `tune=ll`, `rc=vbr` at target 12 Mbps (`VNM_VIDEO_BITRATE`). Benchmarked at ~250 fps encode throughput on an RTX 5060 Ti with ~0% CPU cost. Encoders are registered by patching `aiortc.codecs.get_encoder.__globals__` (`H264Encoder` / `OpusEncoder`); patching `CODECS` does **not** hook custom classes in aiortc 1.18.
  - **Fallback libx264** (`preset=ultrafast`, `tune=zerolatency`, `crf=20`) if NVENC probing fails, so non-GPU machines still run fast.
- **Single active peer + hard capture teardown:** each game container serves **one** `RTCPeerConnection` at a time — a new viewer closes the previous one. Tracks stop immediately on peer `closed`/`failed`, and `stop()` closes the pipe read FD and sends `SIGKILL` then `wait()` (plain `SIGTERM` leaves ffmpeg blocked on a full stdout pipe, leaking captures at ~50–130% CPU per ghost viewer). Verified **zero** leftover `ffmpeg` processes after disconnect or repeated reconnects.
- **Render-loop pacing on Xvfb (`RENPY_SEARCHPATH` overlay):** Xvfb's GLX is software-only (`llvmpipe`) and `SDL_GL_SetSwapInterval` returns `-1` (no vsync). Ren'Py's GL `should_redraw` relies on vsync, so animated menus render flat-out on CPU (measured 225%+ game CPU). The supervisor stages `zzz_vnm_native_fps.rpy` into a tiny shared volume (`vnm-native-config` at `/opt/vnm-config`) without touching read-only game files, and `entry.py` sets `RENPY_SEARCHPATH=/opt/vnm-config`. The script wraps pure-Python `Interface.draw_screen` (Cython `GLDraw` attrs are read-only, and `renpy.display.draw` is `None` during early `init`) to sleep out the `VNM_NATIVE_GAME_FPS` (default 30) frame budget, with `try/except` guards so an overlay failure can never crash the game. `LP_NUM_THREADS=4` caps llvmpipe worker threads.
- **Audio capture & encoding:** PulseAudio null sink `vnm_sink` is explicitly created with `rate=48000 channels=2` (avoiding default 44.1 kHz sink → 48 kHz capture double resampling). `ffmpeg -threads 1 -f pulse -sample_rate 48000 -channels 2 -i vnm_sink.monitor -f s16le` → 20 ms PyAV frames (`av.AudioFrame.from_ndarray`) → **`MusicOpusEncoder`** (aiortc's stock Opus encoder defaults to `application="voip"` at 96 kbps unless `track.contentHint == "music"`, which distorts music into a metallic/lossy sound). Ours forces `application="audio"`, `bit_rate=160_000`, VBR on, `compression_level=10` in the same `RTCPeerConnection` as video.
- **Loopback WebRTC without TURN (D13):** ICE/TURN on loopback failed earlier because `external-ip=127.0.0.1` produced asymmetric NAT mappings (browser→container vs. container→browser tuples didn't match). Instead:
  - Supervisor picks a free host UDP port on `127.0.0.1` and starts the game container with `-p 127.0.0.1:<free_port>:10000/udp` (`ICE_UDP_PORT=10000`; a small `create_datagram_endpoint` hook binds aiortc's ICE socket to port `10000` inside the container).
  - Game containers attach to normal bridge `vnm-native-ingress`. **Docker does not apply published ports to containers attached only to an `internal: true` network.**
  - No TURN/STUN server (`iceServers: []`). Supervisor rewrites the SDP answer's host candidates to `127.0.0.1:<mapped_host_port>` and drops srflx/relay candidates; for browser offers it strips unresolvable `.local` mDNS candidates. Docker's conntrack preserves the symmetric loopback UDP mapping, and aiortc discovers the browser's reflexive endpoint as a peer-reflexive (`prflx`) candidate and completes connectivity checks.
- **Input forwarding:** browser sends `{type: "input", event: {...}}` JSON over the same signaling WebSocket (throttled to ~60 Hz mousemove, letterbox-aware `nx`/`ny` coordinates computed from `videoWidth`/`videoHeight` and `getBoundingClientRect()`). `XInputInjector` uses `ctypes` on `libX11` + `libXtst` (`XTestFakeMotionEvent`, `XTestFakeButtonEvent`, `XTestFakeKeyEvent` via `XStringToKeysym`/`XKeysymToKeycode`), opening `:1` lazily (Xvfb starts after module import).
- **Autoplay policy note:** browsers require one user gesture before playing unmuted WebRTC audio. Clicking **Launch game** / **Open player** normally counts as a gesture; if sound is blocked by browser policy, click **Reload stream** or toggle sound once.

## VNC baseline architecture (mode `vnc`)

- KasmVNC (`kasmweb/core-ubuntu-jammy:1.16.0`, port `6901` with `-sslOnly` + HTTP Basic Auth) reverse-proxied through supervisor at `/s/<sessionId>/...` (Basic Auth `kasm_user:<random VNC_PW>` injected server-side; cookies of supervisor auth required).
- Player passes `video_quality=4` (Extreme: up to 1920×1200 JPEG/WebP q9, 60 fps — Kasm default `video_quality=2` capped regions at 960×540 q5, which caused the washed-out/blurry picture).
- Audio uses `ffmpeg -f pulse ... -ac 1 -ar 44100` from container Pulse monitor, base64-wrapped over `Tty: true` Docker exec HTTP stream (raw binary over PTY gets `onlcr` byte corruption), decoded in supervisor and played via an AudioWorklet ring buffer.

## Security boundaries (both modes)

- Supervisor HTTP and all game published ports bind **only** to `127.0.0.1`. WebRTC game containers never listen on LAN/public interfaces.
- Docker socket is mounted **only** into `vnm-native-local` (supervisor). Docker socket access is root-equivalent — before LAN/public/multi-user exposure, put a filtered Docker socket proxy (or rootless Docker) in front of it and wire real `vnm-api` user auth.
- Game volumes are staged into named Docker volumes (`copy2` + explicit `chmod 0755` on `.sh` and `lib/linux-x86_64`), mounted **read-only** at `/game`.
- Saves mount at `/saves` with per-user/per-game `--savedir /saves/<userId>/<gameId>`, pre-created and `chown`ed to UID 1000 (`gameuser`). Verified `.save` files survive container stop/relaunch.
- Game containers run with `no-new-privileges`, memory/CPU limits, random per-container passwords/tokens, and are removed on stop/idle timeout.

## Configuration (`compose.native-local.yml` environment)

| Variable | Default | Purpose |
|---|---|---|
| `VNM_NATIVE_PORT` | `8310` | Supervisor host port (published only on `127.0.0.1`) |
| `VNM_NATIVE_LOCAL_TOKEN` | `vnm-native-local-dev` | Local access token (HttpOnly cookie) |
| `VNM_NATIVE_STREAM_MODE` | `webrtc` | Default transport for API-created sessions without explicit `mode` |
| `VNM_NATIVE_WEBRTC_IMAGE` | `vnm-native-webrtc:local` | Runtime image for WebRTC mode |
| `VNM_NATIVE_RUNTIME_IMAGE` | `vnm-native-runtime:local` | Runtime image for VNC mode |
| `VNM_NATIVE_MAX_SESSIONS` | `2` | Maximum simultaneous game containers |
| `VNM_NATIVE_IDLE_TIMEOUT_SECONDS` | `900` | Stop session after zero connected stream viewers for this long |
| `VNM_NATIVE_RESOLUTION` | `1280x720` | Virtual display `WxH` (native 16:9 for AC; use `1920x1080` etc. for 1080p games) |
| `VNM_NATIVE_MEM_LIMIT` | `4g` | Per-game memory limit |
| `VNM_NATIVE_CPUS` | `4` | Per-game CPU limit |
| `VNM_NATIVE_GPU` | `1` in local compose (`0` in code) | Pass GPU to WebRTC containers (`DeviceRequest` `--gpus all` equivalent); NVENC auto-detected at runtime |
| `VNM_NATIVE_WSL_GPU_LIBS` | `1` in local compose (`0` in code) | Bind `/usr/lib/wsl` read-only for Windows Docker Desktop (WSL2) NVENC libs. Set `0` on native Linux servers |
| `VNM_NATIVE_GAME_FPS` | `30` | Target game render pacing via overlay (also sets capture `GAME_VIDEO_FPS`) |
| `VNM_VIDEO_CAPTURE` | `direct` | Video capture backend: `direct` (in-process X11 `XGetSubImage`) or `ffmpeg` (`x11grab` pipe) |
| `VNM_NATIVE_GL_MODE` | `cpu` local / `vgl` server | `cpu` runs game OpenGL on Mesa `llvmpipe`; `vgl` probes VirtualGL EGL GPU OpenGL and falls back to `llvmpipe` automatically if not hardware-accelerated |
| `VNM_NATIVE_VGL_DISPLAY` | `egl0` | VirtualGL 3D target passed to `vglrun -d` (`egl0` EGL device index, or `/dev/dri/cardN`; list valid IDs with `/opt/VirtualGL/bin/eglinfo -e` inside container) |
| `VNM_VGL_COMPRESS` | `proxy` | VirtualGL image transport to Xvfb: `proxy` = uncompressed X11 transport on local display (no JPEG artifacts/CPU compression cost) |

Adding another local game for testing: mount its folder into the supervisor at `/library/<name>:ro`, add a volume mount for `/game-cache/<id>`, and pass `VNM_NATIVE_GAMES_JSON` (JSON array of `{id, title, launchScript, volume, sourceDir}`). Entries are strictly validated (no path traversal, `.sh` basename only, named volumes only).

## Phase 0c (stabilized) — NVENC IDR/latency fixes & safe Tuning HUD (2026-12-24)

Phase 0c's first pass regressed badly in owner testing (8 s click delays, 12 s screen freezes). Root cause and fixes are recorded in `docs/vnm-native/decisions.md` **D17**; the unstable pieces were reverted to the `54938ee` pipeline shape and only non-destructive features were kept.

### Root cause of the Phase 0c freezes (measured)
- In this ffmpeg/NVENC build, **`forced-idr` defaults to `false`**. Setting `frame.pict_type = PictureType.I` therefore emitted **non-IDR I-slices (`NAL type 1`) without SPS/PPS** (`nals=[6,1]`), which still reference prior DPB frames.
- Phase 0c also **rebuilt the NVENC context on REMB bitrate changes** (every ≥1.5 s on >25% gap) and on manual bitrate changes. After a rebuild Chrome's reference DPB was wiped; non-IDR "keyframe" requests (from resets or PLI) could not decode, so Chrome froze until the next periodic IDR — default NVENC keyint at 30 fps is many seconds (8–12 s freezes match owner report).
- `tune=ll` (used in `54938ee`) also held back **2 frames** in encoder lookahead (verified: frames 0 and 1 produced no packets on first 3 calls).
- Phase 0c's input path opened/closed a fresh `XOpenDisplay` per click with `XSync` + `XQueryPointer` on the main asyncio loop, and routed WS + two DataChannels through a cross-thread `asyncio.Queue` (`call_soon_threadsafe`), so a slow X call stalled video RTP, audio, and WS signaling together.

### Current architecture (stabilized)
- **NVENC options:** `preset=p1`, `tune=ull`, `zerolatency=1`, `rc=vbr`, `delay=0`, `rc-lookahead=0`, `bf=0`, **`forced-idr=1`**, `spatial-aq=1`, `gop_size=60` (2 s IDR backstop at 30 fps). Verified NAL output: 1 frame in → 1 packet out immediately, and `force_keyframe` / first frame emits `nals=[7, 8, 6, ..., 5]` (true IDR + in-band SPS/PPS).
- **Bitrate is fixed per encoder context:** `VNM_VIDEO_BITRATE` env (default 12 Mbps), set via `bitrateMbps` (4–30) in `POST /api/sessions`. **Never rebuilt on REMB `target_bitrate`** — REMB is ignored. Bitrate changes from HUD apply on session restart together with resolution.
- **Video capture:** back to `54938ee` blocking `x11grab` pipe at fixed `-framerate GAME_VIDEO_FPS` (default 30) with fixed `90000 // fps` RTP pts step; `recv()` awaits `run_in_executor(_read_exact)`. No non-blocking drain loop, no wall-clock pts, no live capture-FPS mutation.
- **Input:** single ordered WebSocket channel (`{type:'input', event}`) → direct synchronous `XInputInjector.handle()` on the main loop with **one persistent `XOpenDisplay` and `XFlush`** (no `XSync`, no per-click open/close, no DataChannel split). Clicks inject position + button on the same connection. Browser throttles mousemove (~12 ms) and cancels trailing mousemove on `mousedown`.
- **WebSocket writes:** all sends (`answer`, `tuning-ack`, cursor shapes, external links) serialize through one per-connection `asyncio.Lock`.

### Kept UX features (verified)
- **Fullscreen wrapper:** Fullscreen button fullscreens `#playerStage` wrapper `<div>` (never `<video>`), plus `pause` auto-resume guard — Chrome native video controls never appear and clicking never pauses (`paused === false` verified in fullscreen).
- **Styled custom cursor overlay (toggleable, default ON):** `XFixesGetCursorImage` ARGB32 + hotspot streamed on cursor change to `<canvas id="rtcCursor">` at local pointer position; `-draw_mouse 0` omits cursor from video and CSS hides native cursor. Respects Ren'Py mouse-hide flag via `.rpy` `/tmp/vnm-mouse-visible` file.
- **External link toast:** `.rpy` overlay wraps `webbrowser.open`/`open_new`/`open_new_tab` to append URLs to `/tmp/vnm-external-links.log` and return `True` (no `xdg-open` in container). Container WS loop sends `{type:"link", url}` → non-blocking clickable toast opens in host browser.
- **Live Tuning HUD (honest scope):**
  - *Game render FPS cap* (15–60) is live via `/tmp/vnm-frame-interval` read by the `.rpy` `draw_screen` wrapper — note stream output FPS is still capped by the session's fixed capture FPS (30 by default).
  - *Bitrate Mbps (restart)* and *Resolution (restart)* apply together via **Apply resolution / bitrate & restart game** (stops old session, creates a new container with `resolution` and `bitrateMbps`).
  - *Live stats:* fps, Mbps, jitter buffer avg/target ms, decode ms/frame, dropped frames, RTT, `keyFramesDecoded`, `pliCount`, `freezeCount`.

### Gotchas preserved (do not regress)
- **Never set `RTCRtpReceiver.playoutDelayHint` on video:** tested values `10` and `0.01` froze `framesDecoded` permanently (Chrome A/V sync lockup) and `null` did not recover.
- **Never rebuild NVENC on REMB `target_bitrate`**, and never rely on `PictureType.I` alone for keyframes without `forced-idr=1`.
- **Overlay `.rpyc` permissions:** `_stage_fps_overlay` `chmod 0777` on `/vnm-config` and `0666` on `.rpy` lets UID 1000 write `.rpyc`.

### Measured verification of stabilized build (Windows Docker Desktop + Chrome via Playwright, AC)
- **Unit tests:** **17/17 passing** (per-session bitrate clamp/env, LAN config parsing & SDP advertise IP, native-Linux GPU `NVIDIA_DRIVER_CAPABILITIES`).
- **NAL verification inside runtime image:** `forced-idr: 1` emits `nals=[7, 8, 6, 6, 5]` on frame 0, on mid-stream `PictureType.I`, and on first frame after context recreation; zero lookahead delay (contrast: without `forced-idr`, frame 4 `PictureType.I` produced `nals=[6, 1]`).
- **Stream health (30 fps, 1280×720):** 30.0–30.1 fps steady, browser jitter buffer avg **~0.1 ms**, RTT 1–4 ms, 0 dropped packets on clean run, max `requestVideoFrameCallback` frame gap **166 ms** over 871 frames (`over200 = 0`, `over500 = 0`, `freezeCount = 0` on clean run).
- **Click reliability:** 20 rapid Settings-click / Escape cycles → **20/20 opened, 20/20 closed** on the single persistent X display connection. Content Warning Yes click → first visible frame change **100 ms** (screenshot-poll method including capture overhead). PLI test observed `pliCount` increment with clean IDR recovery.
- **Glass-to-glass hover latency (browser-internal `requestVideoFrameCallback` + luma sampling on button region, 20 legs):** min **131 ms**, median **221 ms**, max **271 ms** at 30 fps capture. This is back in the `54938ee` latency regime (not 8–12 s), but **~50 ms glass-to-glass is not achievable with 30 fps capture** (33 ms frame interval × 2–3 pipeline stages + software llvmpipe render). Next isolated latency lever to test (if owner approves) is 60 fps capture/pacing, not encoder resets.
- **Process hygiene:** 2 `ffmpeg` processes while viewing (1 `x11grab` video + 1 Pulse monitor audio), **0** after closing viewer.
- **Owner subjective verdict (D18):** 720p very responsive (imperfection below threshold to matter); 1080p looks good and responsiveness acceptable for AC; audio great. Local playability gate passed — next target is WAN responsiveness.

## Performance & GPU findings (2026-12-24 late tuning pass)

Measured on AC animated main menu, Windows Docker Desktop, NVIDIA RTX 5060 Ti:

| Metric | Before tuning pass | After tuning pass |
|---|---|---|
| Video encoder actually used | stock aiortc `libx264` `medium` (~1 Mbps Baseline — custom class never hooked!) | GPU `h264_nvenc` `High` (~11–12 Mbps VBR) |
| Video RTP throughput | ~0.3–4.9 Mbps | ~11 Mbps steady, 30.1 fps |
| Audio Opus | ~120 kbps or 96 kbps voip with double resampling | ~176 kbps music-mode stereo, native 48 kHz sink (~440 B packets) |
| Container CPU (`docker stats` per-core scale) | **~341%** (~3.4 cores; higher with leaked captures) | **~190%** (~1.9 cores) |
| Game process CPU | ~225% | ~127% |
| `x11grab` ffmpeg CPU | up to ~128% each, **multiple leaked instances** | **~11%**, exactly one instance ever |
| Processes 2 s after viewer disconnect | orphaned `x11grab` still capturing | **none** |
| Hover-to-frame-change latency | up to ~1 s under CPU starvation | ~40–143 ms (mostly Ren'Py button hover fade + 33 ms frame interval) |

**About GPU OpenGL rendering (not just NVENC encode):**
- `--gpus all` on Docker Desktop WSL2 exposes the NVIDIA GPU (`nvidia-smi` works inside containers with `nvidia` runtime). Video encode via NVENC is offloaded to GPU.
- **Game OpenGL rendering remains software (`llvmpipe`) under Xvfb:** Xvfb's GLX extension cannot use hardware GL, and in WSL2 non-WSLg containers Mesa's `d3d12` driver failed `dri2 screen` creation. Getting GPU OpenGL inside X11 without WSLg requires VirtualGL + EGL/GBM or a hardware Xorg server (works on native Linux with NVIDIA drivers, not on Windows WSL2 loopback). Given llvmpipe is now only ~1.3 cores for 30 fps and NVENC handles encode on GPU, CPU starvation (the cause of cursor lag) is addressed without fragile WSLg plumbing.
- On native Linux servers with NVIDIA Container Toolkit, `VNM_NATIVE_GPU=1` + `VNM_NATIVE_WSL_GPU_LIBS=0` enables NVENC out of the box (no `/usr/lib/wsl` mount).

## Verification (2026-12-24, Windows Docker Desktop + Chrome via Playwright)

Verified on WebRTC mode with AC (`test-data/AC-v1.69-pc`, native Ren'Py 7.4.4 Linux binary):

- ICE + DTLS connects without TURN; `<video>` renders `1280x720` at **~30 fps** (`video.currentTime` advances in real time).
- H.264 bitrate adapts with content complexity: ~0.3 Mbps on static screens, ~4.9 Mbps on detailed main menu art. Text and line art are crisp (no Kasm JPEG washout).
- Audio RTP flows inside the same peer connection: **~120 kbps Opus** (50 packets/s, ~297 B payload) during menu music; Pulse capture RMS > 1600 once music plays. Content Warning screen is genuinely silent (RMS = 0, 3-byte silence packets), so verify audio after entering menu/game.
- Mouse input via XTest clicked **Yes, continue** on Content Warning and **New Game** on main menu; keyboard `Space` advanced dialogue lines.
- Reconnect (closing player and clicking **Open player**) establishes a fresh WebRTC connection to the same running game process; `--savedir /saves/local-user/another-chance` loads previously saved slots (`1-1-LT1.save`, autosaves).
- Unit tests: **11/11 passing** in Linux container (auth, limits, idle reaper, proxy guard, SDP loopback rewrite).

## Known limitations (deliberate for Phase 0)

- **Local-loopback only.** WebRTC SDP rewrite currently rewrites candidates to `127.0.0.1:<port>` for local browser testing on this machine. Remote browser clients (phone/LAN) would need a real ICE host/mDNS candidate strategy (or TURN on the LAN IP, not `127.0.0.1`) plus `vnm-api` auth — intentionally not exposed in Phase 0.
- **Software OpenGL (`llvmpipe`)** in container. GPU pass-through is a later Linux-server profile step.
- **Custom Ren'Py patches/mods that crash natively:** native execution matches local Linux desktop behavior, but any game-specific engine quirk still exists — only cross-check against running the game locally on Linux.
- Sessions are tracked in supervisor memory; restarting supervisor forgets session records (startup cleanup removes labeled orphan containers; saves persist).

## Built-in responsiveness benchmark (2026-12-25, `feature/vnm-native`)

Open **Tuning** in the WebRTC player → click **Run responsiveness benchmark (~6s)**. Runs 24 automated samples (~5–6s) and prints live stats directly in the HUD; programmatic access via `await runResponsivenessBench(24)` (result stored in `window.__vnmBenchResult`).

**How it works (game-agnostic, no clock sync needed):**
1. On `bench-start` the game container maps a tiny **48×48 override-redirect topmost X11 window** at `(0,0)` filled pure white. On each `bench-ping {seq, want}` it repaints that window pure white (`want=1`) or black (`want=0`) and flushes X. Absolute color levels (not blind toggles) make server state drift impossible.
2. The browser measures `tSend = performance.now()` immediately before sending `bench-ping`, and its `requestVideoFrameCallback` loop samples the top-left 48×48 region of `<video>` via `VideoFrame` + 2D canvas (`16×16` downsample, `drawImage(video)` fallback on non-secure HTTP origins) until luma crosses `>150` (white) or `<105` (black). Both timestamps use the browser's own clock — **zero server/client clock synchronization assumptions**.
3. It also records `wsAckMs` (`bench-ping` send → `bench-ack` receipt on WS through supervisor proxy, which includes server X paint+flush). `g2gMedian - wsAckMedian` estimates the **stream pipeline tail** (x11grab capture interval + encode + RTP + decode + browser present).
4. On `bench-stop`, on benchmark error, and on WS disconnect/close, the probe window is **unmapped** (`IsUnMapped` verified with `xwininfo`). Only 48×48 corner pixels are overlaid during those ~6 seconds.

**What this metric means:** it measures **X display pixels → capture/encode/network/decode → browser frame presentation** (plus ~2–3 ms WS delivery leg). It intentionally excludes Ren'Py game logic tick + OpenGL draw time *before* pixels hit Xvfb. Comparing this number against real in-game hover glass-to-glass separates **streaming cost** from **game/software-GL render cost** — ideal for A/B comparisons on the server (CPU vs GPU OpenGL, resolutions, codecs).

**Measured local results (24 samples each, AC):**
- Loopback 720p: **24/24 ok**, g2g median **184.8 ms** (min 166.6, p90 185.5, max 186.3); WS control RTT median 3.0 ms; server X paint+flush 0.08 ms; est. stream tail ~181.8 ms.
- Loopback 1080p: **24/24 ok**, g2g median **151.5 ms** (min 133.0, p90 168.2, max 174.8); est. stream tail ~148.8 ms (different scene state — compare identical scenes for A/B).
- LAN URL `http://192.168.50.143:8310/` (LAN-bind mode, plain HTTP non-secure context): **24/24 ok**, g2g median **168.1 ms** (min 150.7, p90 185.0, max 185.4), WS control RTT 2.3 ms, browser ICE remote candidate `192.168.50.143:<mapped UDP port>` (verified non-loopback).

## Intranet / LAN testing mode (2026-12-25)

Defaults remain loopback-only (`127.0.0.1`) for safety on a local PC. For LAN tests where other devices on your network open the supervisor URL:

```bash
# Supervisor HTTP + WebRTC UDP published on all interfaces (0.0.0.0):
VNM_NATIVE_BIND=0.0.0.0 docker compose -f compose.native-local.yml up -d --build
# Then open from another LAN device: http://<server-LAN-IP>:8310/
```

Config knobs (all optional):
- `VNM_NATIVE_BIND` (default `127.0.0.1`): host bind IP for supervisor port `VNM_NATIVE_PORT` (default `8310`).
- `VNM_NATIVE_ICE_BIND_IP` (default follows `VNM_NATIVE_BIND`): host bind IP for per-session published WebRTC UDP ports (`10000/udp` in game container).
- `VNM_NATIVE_ADVERTISE_IP` (default empty = **auto from request `Host` header IP**): IP rewritten into SDP answer host candidates. Auto mode uses the exact IP the client used to reach supervisor, so multi-homed servers work without manual config. Set explicitly (e.g. `192.168.50.200`) to force a specific NIC address.
- `VNM_NATIVE_ICE_SERVERS` (JSON list of RTCIceServer objects, default `[]`): passed to browser `RTCPeerConnection` via `/api/health`. On a flat LAN direct host candidates suffice (`[]`); use STUN/TURN only if clients sit behind separate NATs or AP client isolation. Container-side aiortc uses `iceServers=[]` (host candidates via Docker UDP port-forward).
- WebSocket signaling goes through supervisor `/api/sessions/{id}/webrtc` (token cookie or `token` query param), so media WebRTC DTLS-SRTP fingerprints are negotiated through supervisor auth. Container `/ws` itself requires its random per-session `SIGNAL_TOKEN`.
- Codec `time_base`/`framerate` and `gop_size = 2 * fps` now scale with `GAME_VIDEO_FPS` (fixes 1 s GOP doubling IDR rate if FPS is raised to 60). Server `hello` message reports active encoder (`h264_nvenc` or `libx264`), resolution, fps, and bitrate into HUD.

## Tesla P40 server notes (driver `570.172.08`)

- **Verified NVENC hardware:** Tesla P40 **does have NVENC** — NVIDIA's official Video Encode and Decode GPU Support Matrix lists `Tesla P40` (Pascal GP102) with **2 NVENC chips (6th gen), unrestricted concurrent sessions**, H.264 YUV 4:2:0 and HEVC 4K encode supported (`https://developer.nvidia.com/video-encode-and-decode-gpu-support-matrix-new`). Driver branch **570.172.08** supports Pascal GP102.
- **GPU device passthrough on native Linux:** requires `nvidia-container-toolkit` configured for Docker and `VNM_NATIVE_GPU=1` on supervisor (passes `DeviceRequest(count=-1, capabilities=[["gpu"]])`). Supervisor now also sets container env `NVIDIA_DRIVER_CAPABILITIES=compute,utility,graphics` by default on native Linux GPU (configurable via `VNM_NATIVE_NVIDIA_DRIVER_CAPABILITIES`) — toolkit's bare `compute,utility` default omits OpenGL/EGL driver libraries needed for hardware OpenGL. (WSL2 path with `VNM_NATIVE_WSL_GPU_LIBS=1` is unchanged and still mounts `/usr/lib/wsl` + NVENC preload from `/usr/lib/wsl/lib`.)
- **Headless OpenGL rendering on Tesla (not NVENC):** Tesla P40 has no display outputs. Current `Xvfb` stack renders GL via Mesa `llvmpipe` on CPU. To use P40 hardware OpenGL on Linux we must give the game a real NVIDIA GL/EGL context — candidates to test on the server:
  1. **VirtualGL (`vglrun`) with EGL device display** (`VGL_DISPLAY=egl`, `vglrun -d egl …` or `vglrun` against a headless nvidia X server) rendering 3D on GPU into Pbuffers/EGL surfaces and compositing into Xvfb `:1` (where `x11grab` + NVENC capture). Requires VirtualGL package inside runtime image and NVIDIA EGL/GLX libs from host (`libEGL_nvidia.so.0`, `libGLX_nvidia.so.0`, `libnvidia-glcore.so.570.172.08`).
  2. **Xorg with NVIDIA driver headless** (`:1` running `Xorg` instead of `Xvfb` with `Option "AllowEmptyInitialConfiguration" "True"` and dummy/connected display config) — check whether Tesla + 570.172.08 datacenter driver exposes GLX screens on a displayless card; VirtualGL/EGL is generally more reliable on displayless Teslas.
  - **Host driver package check:** confirm host has the **full graphics userspace** installed for `570.172.08`, not just compute/headless-only packages — check `ls /usr/lib/x86_64-linux-gnu/libGLX_nvidia.so.0 /usr/lib/x86_64-linux-gnu/libEGL_nvidia.so.0` and `nvidia-container-toolkit --version`. Also verify container `nvidia-smi` sees P40 and `ffmpeg -encoders | grep nvenc` lists `h264_nvenc`.

## Game library auto-discovery & server stack (2026-12-25, `feature/vnm-native`)

Solves running `vnm-native` on the server where `./test-data/...` does not exist in git and games live in your real games folder (`${VNM_ROOT}/games` used by main `compose.yml`).

### Files
- **`compose.native-server.yml`** — standalone intranet stack (`name: vnm-native-server`), separate from `vnm-api` / `vnm-builder` / `vnm-ui` and from `compose.native-local.yml`.
  - Container `vnm-native` published on `${VNM_NATIVE_BIND:-0.0.0.0}:${VNM_NATIVE_PORT:-8310}:8080` (LAN-reachable by default for early intranet R&D; set `VNM_NATIVE_BIND=127.0.0.1` to restrict).
  - Mounts `${VNM_GAMES_HOST_PATH:-${VNM_ROOT}/games}` read-only at `/library` on supervisor, plus docker.sock, named save volume `vnm-native-server-saves`, and overlay volume `vnm-native-server-config`.
  - Dedicated bridge network `vnm-native-server-net` (non-internal so UDP ICE port publishes work) and project label `vnm-native-server`. Orphan cleanup on startup only removes containers labeled `vnm.native.project=vnm-native-server` — never main VNoctis containers or the local PC prototype.
  - GPU defaults for Linux server: `VNM_NATIVE_GPU=1`, `VNM_NATIVE_WSL_GPU_LIBS=0`, `NVIDIA_DRIVER_CAPABILITIES=compute,utility,graphics`.
- **`scripts/vnm-native-server.sh`** — convenience wrapper (`up` default, `build`, `status`, `logs`, `down`).
  - Reads specific keys (`VNM_ROOT`, `VNM_GAMES_HOST_PATH`, `VNM_NATIVE_PORT`, `VNM_NATIVE_LOCAL_TOKEN`) from `.env` without shell-sourcing the whole file.
  - Resolves games host folder to an **absolute path** and exports `VNM_GAMES_HOST_PATH` so child game containers (spawned by supervisor through Docker API) mount the exact host path.
  - `down` stops/removes **all running game containers with label `vnm.native.project=vnm-native-server`** first, then runs `docker compose ... down`. Saves volume is preserved.

### How to run on your server
From the repo checkout on branch `feature/vnm-native` (which already has `.env` containing `VNM_ROOT` for main VNoctis):
```bash
git fetch origin
git checkout feature/vnm-native
git pull origin feature/vnm-native

# Optional: override token (default is vnm-native-local-dev) and/or games path in .env or environment
# export VNM_NATIVE_LOCAL_TOKEN=some-long-local-token
# export VNM_GAMES_HOST_PATH=/absolute/path/to/games   # defaults to ${VNM_ROOT}/games

./scripts/vnm-native-server.sh up
./scripts/vnm-native-server.sh status
# Later teardown (removes all native game containers + supervisor):
./scripts/vnm-native-server.sh down
```
Open `http://<server-LAN-IP>:8310/` from a browser on your LAN (or SSH tunnel / your local HTTPS reverse proxy — note WebRTC UDP media uses direct host UDP ports published on `VNM_NATIVE_ICE_BIND_IP` `0.0.0.0`, so ICE candidates must be reachable from client browser; on flat LAN direct HTTP URL to server LAN IP works out of the box).

### Auto-discovery rules & direct read-only mounts
- Scans immediate subfolders of `/library` for a `*.sh` launcher **AND** a Ren'Py Linux runtime marker (`renpy/` directory or `lib/linux-x86_64`, `lib/linux-i686`, `lib/linux`).
- **Windows-only PC builds** (folders with `.exe` but no Linux `.sh` or runtime dir) are excluded automatically — a Linux container cannot run a Windows-only build. Top status line shows `N folders · M with Linux runtime`.
- **Prefers** the `.sh` whose stem matches a binary in `lib/linux-x86_64/` (e.g. `AC.sh` ↔ `lib/linux-x86_64/AC`), then folder-name match, then shortest name.
- **No staging copy:** library-mode games set `seed.status = ready` after verifying the script exists (`detail: "Direct read-only library mount (no copy)"`). Game containers mount the library root read-only at `/library:ro` (same path as supervisor) and run with `GAME_DIR=/library/<folder>` and `cwd=GAME_DIR`. Saves write only to `/saves/local-user/<game-id>` on the saves volume. No multi-GB `copytree` and no per-game named volume.
- **Rescan without restart:** click **Rescan games** in UI or `POST /api/games/rescan` (auth required). `/api/games` also returns `library` diagnostic info (`dir`, `exists`, `visibleFolders`, `linuxGamesFound`, `hostPath`) shown in the UI top bar — check this first if `Library dir ... NOT visible to supervisor` appears.
- Explicit `VNM_NATIVE_GAMES_JSON` entries with per-game `volume` still work (merged with discovered ones when JSON is set explicitly) and keep the original copy-to-volume behavior.

### Runtime robustness fix (`entry.py`)
- Added `GAME_DIR` env (default `/game`) used for `script_path` and `cwd`.
- `RENPY_SEARCHPATH` is now set **only if the directory exists AND contains `.rpy` files**. Previously pointing Ren'Py at a missing `/opt/vnm-config` crashed immediately with `OSError: [Errno 2] No such file or directory` in `renpy/main.py` `os.listdir`. Tested AC running from a completely read-only `/game` mount with **no** `/opt/vnm-config` mount — ran cleanly to Content Warning.

### Tesla P40 server expectations (before headless GPU OpenGL step)
- **NVENC encode:** expected to engage on P40 (`VNM_NATIVE_GPU=1` passes `DeviceRequest(count=-1, capabilities=[["gpu"]])`, equivalent to `docker run --gpus all`; runtime `entry.py` probes `h264_nvenc`). HUD stats line shows `h264_nvenc` vs `libx264` (from server `hello` message). To verify toolkit GPU visibility on server: `docker run --rm --gpus all vnm-native-webrtc:local nvidia-smi` (note image's default entrypoint runs the server; override with `--entrypoint nvidia-smi` and drop command: `docker run --rm --entrypoint nvidia-smi --gpus all vnm-native-webrtc:local`).
- **Game OpenGL rendering is STILL CPU `llvmpipe` for now:** `entry.py` starts `Xvfb` + Mesa software GL. On server CPU (likely more/faster cores than WSL2 budget) software GL may already feel decent, and NVENC encode is offloaded to P40, but replacing `llvmpipe` with real P40 OpenGL (VirtualGL/EGL or headless NVIDIA Xorg) is the next R&D step for 1080p responsiveness.
- For NVIDIA Container Toolkit to pass OpenGL/EGL driver libs into containers on Linux, host must have full graphics userspace for `570.172.08` (`libGLX_nvidia.so.0`, `libEGL_nvidia.so.0`) and `nvidia-container-toolkit` installed/configured.

### Verification of this feature (local Docker Desktop, isolated port 8311, `test-data`)
- 20/20 unit tests pass in Linux supervisor image (includes library discovery filtering, validation safety, library-mode child container volume/env assertions, `NVIDIA_DRIVER_CAPABILITIES` rules, LAN config).
- Ran `./scripts/vnm-native-server.sh up` against `test-data`: `/library` mounted read-only on supervisor; AC (`anotherchance-v1-69-pc`) discovered and marked ready with **no copy**; UI Launch button spawned game container mounting host library at `/library:ro` (`RW=false` verified via `docker inspect`, **no `/game` staging volume**); WebRTC connected and browser displayed game Content Warning cleanly.
- `./scripts/vnm-native-server.sh down` removed the running game container, supervisor container, and bridge network while leaving the separate `vnm-native-local` stack untouched.

### Server tuning knobs & NVENC utilization check (2026-12-25)
- `VNM_NATIVE_CPUS` (compose env, default `4`) sets game container CPU cgroup limit. In CPU software-GL (`llvmpipe`) testing on P40 server, session container hit **399.67% CPU** (pinned at 4-core cap) — raising `VNM_NATIVE_CPUS` (e.g. `8`) and `VNM_NATIVE_LP_THREADS` (env, passed to container `VNM_LP_THREADS`, default `4` llvmpipe worker threads) relieves CPU throttling contention between game GL render, game logic, x11grab, and Python track feeder. Also `VNM_NATIVE_AUDIO=0` disables the audio track/transceiver per session for pure video latency A/B tests.
- On P40 server NVENC was confirmed active (`encoder: h264_nvenc`, ~206 MiB context memory in `python3`, driver `570.172.08`). Note plain `nvidia-smi` `GPU-Util` measures graphics/CUDA cores, **not** the dedicated NVENC ASIC — check `nvidia-smi --query-gpu=utilization.encoder --format=csv -l 1` to see NVENC engine utilization.
- Built-in meter measured on server intranet: 720p X-draw→screen median **152.4 ms** (p90 154.7, WS RTT 1.1 ms, jb 0.1 ms) and 1080p median **166.4 ms** (p90 194, WS RTT 1.6 ms) — ~151–165 ms is pure X-to-browser pipeline tail (network/jitter negligible).
- **Audio A/V-sync hypothesis tested and ruled out (local A/B, 24 samples each):** disabling audio track (`VNM_NATIVE_AUDIO=0`) did NOT lower X→screen glass-to-glass (`audio ON` runs: medians 152.7 / 201.8 ms; `audio OFF` runs: medians 184.7 / 202.2 ms). Remaining ~150 ms tail lives in x11grab capture/pipe frame alignment + encode/transport/present, and shows ~30–50 ms run-to-run shifts consistent with discrete frame-backlog depth differences (1 frame = 33 ms). Default audio stays ON.

## Direct X11 capture (`XGetSubImage`) vs ffmpeg x11grab pipe (2026-12-25 — default is `direct`; `ffmpeg` opt-in)

`entry.py` supports two video capture backends selectable via `VNM_VIDEO_CAPTURE`. **Default is `direct` (restored in D24 after owner re-test on server);** `VNM_VIDEO_CAPTURE=ffmpeg` selects the `x11grab` pipe (with automatic fallback to `ffmpeg` if `direct` fails at track init). History: D23 had reverted to `ffmpeg` after an earlier `direct` run regressed hover feel on the server, but on re-test `ffmpeg` also felt chonky (720p probe median 184.3 ms) while `direct` measured better (720p median 136 ms, 1080p 152.2 ms), so the owner chose to stick with `direct`. Lesson retained: judge capture changes by real game hover/click feel on the P40 server, not probe numbers alone.
- `direct` (`DirectX11VideoTrack`): in-process core X11 `XGetSubImage` into one preallocated buffer (`ctypes` libX11), called **on demand** inside `recv()` after fixed-rate pacing sleep (skips missed slots rather than burst-catching up). Converts BGRA → yuv420p via PyAV `reformat` (libswscale — same BT.601 matrix as ffmpeg `x11grab`, verified exact luma values red Y=81, white Y=235, black Y=16). Dedicated single-worker `ThreadPoolExecutor` runs X calls on one thread off the asyncio loop; `stop()` waits for in-flight capture and cleanly frees buffer/image/closes display.
- Why not XShm: MIT-SHM `XShmAttach` returned `BadAccess` on this Xvfb/container when client called `shmat` before `XShmAttach`, and subsequent `XShmGetImage` failed `BadValue`; core `XGetSubImage` over local UNIX socket was already **5.75 ms median at 720p** and **14.93 ms at 1080p** (capture+convert in isolated benchmark) — well inside a 33 ms frame budget with zero SysV shm complexity. Direct server-side rolling stats in container logs confirm ~5.7–7.6 ms capture+convert avg per 150-frame window.

**Controlled A/B (24-sample built-in benchmark, static CW screen, isolated game containers, loopback, NVENC, 30 fps):**
| Config | Mode | g2g min | g2g median (rep1 / rep2) | Server capture+convert |
|---|---|---|---|---|
| 720p | `ffmpeg` pipe | 148.9 / 135.5 ms | 152.0 / 168.6 ms | subprocess + pipe read |
| 720p | `direct` | **110.1 / 108.8 ms** | **134.9 / 135.1 ms** (very tight p90 151.3–151.7) | **6.2–6.4 ms avg** |
| 1080p | `ffmpeg` pipe | 150.4 / 184.5 ms | 184.6 / 185.1 ms | subprocess + pipe read |
| 1080p | `direct` | **132.5 / 151.8 ms** | **151.5** / 184.6 ms | ~15–20 ms |

**Further insight (browser `<video>` render queue plateaus):**
- Measured medians cluster on discrete steps separated by **~33 ms (one 30 fps frame period)** — e.g. 151.5 vs 184.6 ms is exactly 33.1 ms apart.
- One post-reconnect run on settled scene measured **median 80.4 ms / min 35.2 ms** (`max` 115.2) while three consecutive runs on another scene measured 182.9 / 185.1 / 184.8 ms — a ~105 ms difference = **3 frames**.
- Server capture is only ~6 ms and NVENC is 1-in-1-out (zero lookahead verified), so the variable 33 ms plateaus and ~105 ms offset live in **Chrome's WebRTC `<video>` post-jitter-buffer render queue** (frames leave jitter buffer immediately — `jbDelay` ~0.1 ms — then sit in Chrome's renderer queue when its depth ratchets up to 3–4 frames). Reconnecting peer (Reload stream) resets that queue.
- Cleanup/reconnect verified: reload stream stops and recreates `DirectX11VideoTrack` cleanly with no tracebacks, audio Opus continues, benchmark works after reconnect, probe window unmapped after test, 0 leftover game containers on stop.
- Unit tests: **21/21 passing**.

## Headless GPU OpenGL rendering on Tesla P40 via VirtualGL (2026-12-25, D24)

**Problem:** with `VNM_NATIVE_GPU=1` and NVENC working, NVENC only handled *encoding*. Game OpenGL rendering still ran on CPU `llvmpipe` inside Xvfb, pinning the session container at its 4-core cgroup cap (~400% CPU in `docker stats`) while `nvidia-smi` showed only the Python NVENC process.

**Solution:** `services/vnm-native/webrtc-runtime/Dockerfile` installs official **VirtualGL 3.1.5** (`virtualgl_3.1.5_amd64.deb`, pinned SHA256 `df3f7788ce41b182a47c0d298e5cd6d2d63579522cb41825970b7726e825485e`). When `VNM_GL_MODE=vgl`:
1. After Xvfb `:1` starts, `entry.py` runs a pre-flight GL probe with a 20 s timeout: `vglrun -d <VNM_VGL_DISPLAY> -c <VNM_VGL_COMPRESS> glxinfo -B` with `__GLX_VENDOR_LIBRARY_NAME=nvidia` and (if present) `__EGL_VENDOR_LIBRARY_FILENAMES=/usr/share/glvnd/egl_vendor.d/10_nvidia.json`.
2. The probe result is accepted **only if** `OpenGL renderer string` is present AND does **not** contain `llvmpipe`, `softpipe`, `swrast`, or `software rasterizer`. (Tested locally on WSL: VirtualGL exited `0` while reporting `llvmpipe` — checking exit code alone would falsely claim GPU rendering.)
3. On success, the game launches via `vglrun -d <vgl_display> -c <compress> <game.sh> --savedir ...` with `DISPLAY=:1` unchanged and `VGL_COMPRESS=proxy` (uncompressed X11 transport into Xvfb — no JPEG loss or compression CPU). The GPU renders into off-screen EGL surfaces on the P40; VirtualGL composites frames into the normal Xvfb window, so **direct X11 capture, XFixes cursor, XTest input, Openbox placement, and saves all work unchanged**. `LD_PRELOAD` set by `vglrun` survives the game's `.sh` wrapper `exec` into the Ren'Py binary (compatible with `no-new-privileges:true`; VirtualGL ships zero setuid binaries).
4. On any probe failure, timeout, or software renderer, it logs the full probe output and launches the game normally on Xvfb (`llvmpipe`). **GPU GL misconfiguration can never prevent a game from launching.**

**Visibility & verification on the server:**
- HUD Tuning stats now shows a `GL:` line, e.g. `GL: Tesla P40/PCIe/SSE2` when GPU GL is active, or `GL: llvmpipe (...) [CPU OpenGL fallback (...)]` when fallback engaged. Also exposed as `glRenderer`/`glDetail` in `hello` WS JSON and the container's `/healthz`.
- While a game is running, `nvidia-smi` on the server should now list a graphics process for the game (in addition to Python NVENC), and `nvidia-smi --query-gpu=utilization.graphics,utilization.encoder --format=csv` shows separate graphics vs NVENC engine utilization. Also check session container CPU in `docker stats` — it should drop well below the `llvmpipe` ~400% cap.
- Host prerequisites (driver `570.172.08`):
  - `nvidia-container-toolkit` working (`docker run --rm --entrypoint nvidia-smi --gpus all vnm-native-webrtc:local`).
  - Full graphics userspace installed on the host for `570.172.08` (not compute-only): verify `ls /usr/lib/x86_64-linux-gnu/libEGL_nvidia.so* /usr/lib/x86_64-linux-gnu/libGLX_nvidia.so*` and `/usr/share/glvnd/egl_vendor.d/10_nvidia.json`. If the container's `probe` fails with EGL errors, run `sudo docker run --rm --entrypoint /opt/VirtualGL/bin/eglinfo --gpus all -e vnm-native-webrtc:local -e` to list EGL devices and adjust `VNM_NATIVE_VGL_DISPLAY` (default `egl0`).
  - Default container driver capabilities on native Linux are `compute,utility,graphics` (override `VNM_NATIVE_NVIDIA_DRIVER_CAPABILITIES`).
- **Verification status:** Docker build with pinned checksum, `vglrun` execution, probe success/rejection logic, `cpu` default path, and `vgl` fallback end-to-end (game launches, WebRTC connects, HUD `GL:` line, clean stop) were verified locally on Windows Docker Desktop. Actual P40 EGL device rendering **must be verified on the server** (Windows WSL2 has no NVIDIA headless EGL `egl0` device).

**Server commands:**
```bash
git fetch origin && git checkout feature/vnm-native && git pull origin feature/vnm-native
bash scripts/vnm-native-server.sh down   # optional: clear old game containers using previous image
bash scripts/vnm-native-server.sh up
```
Env overrides in `.env` / shell: `VNM_VIDEO_CAPTURE` (default `direct`), `VNM_NATIVE_GL_MODE` (default `vgl` on server compose, `cpu` locally), `VNM_NATIVE_VGL_DISPLAY` (default `egl0`).

## Canvas direct-draw render mode vs Chrome `<video>` (2026-12-25, D25)

**P40 GPU OpenGL server result (confirmed by owner):** `glRenderer` = `Tesla P40/PCIe/SSE2` via `VirtualGL -d egl0 -c proxy`, and game container CPU dropped from **~400% to ~62.5%**. However 720p and 1080p felt identical on menu hover and hover-overshoot lag remained (~150 ms class). That points at Chrome's native `<video>` playback queue as the remaining fixed-time buffer.

**What canvas mode does:**
- Reads already-decoded WebRTC `VideoFrame`s via `new MediaStreamTrackProcessor({ track })` and draws them straight to `<canvas id="rtcCanvas">` (`drawImage` + `frame.close()`), bypassing Chrome's `<video>` playback queue entirely (`#rtcVideo` `srcObject` left `null` in canvas mode).
- Audio is routed to a hidden `<audio id="rtcAudio">` element; mute button and XFixes custom cursor overlay work on both surfaces.
- **Backpressure by dropping stale frames:** if frames arrive faster than draws, older un-drawn frames are closed immediately (`dropped stale` counter in HUD), never queued for later playback. Draws are scheduled over a `MessageChannel` macrotask so bursts coalesce to the newest frame before drawing.
- **Default & toggle:** defaults to `canvas` wherever `MediaStreamTrackProcessor` exists (HTTPS or `http://localhost`/`127.0.0.1`). **On plain `http://<LAN-IP>` Chrome hides `MediaStreamTrackProcessor` (secure-context-only)** — there it automatically defaults to `video` and shows `[canvas needs https/localhost]` in the HUD. Use your HTTPS URL (or localhost) to test canvas mode remotely.
- **Live A/B in Tuning:** `Render mode` select (`Canvas (direct draw, low latency)` vs `Video tag (native Chrome)`) **reconnects WebRTC** (~2–4 s) rather than hot-swapping sinks on the same track — hot-swapping was tested and produced 728 ms backlog and a keyframe-request storm when returning from `<video>` to canvas. Reconnecting resets Chrome's decoder/jitter/sink state cleanly every time.
- HUD adds a `render:` line showing active path, canvas draw cost, and stale drops. Benchmark works in both modes and labels its endpoint honestly (`X draw → canvas draw` vs `X draw → screen` — canvas draw precedes final screen vsync composite by a few ms).

**Local test results:** fresh canvas connections measured ~56–59 ms median (min ~35–37 ms) at 720p with 24/24 samples passing, audio active, and 0 leftover containers on stop. Repeat runs on the same session can step up ~1 frame (~33 ms) on WebRTC scheduling plateaus. Test on the P40 server via your HTTPS URL with your top↔bottom hover jerk test is the real gate.

### 60 fps experiment to reach <50 ms (2026-12-25, D26)

Owner's P40 server canvas results: median **116.9 ms** at 720p (min 91.3, p90 125.5, max 126.9) and **116.7 ms** at 1080p — tight ~9 ms spread (no more `<video>` queue ratcheting), and identical at 720/1080. Notice **116.5 ms = 3.5 frame intervals at 30 fps**, pointing to a fixed *frame-count* pipeline depth. Perceptually owner notes <50 ms is the real target.

At **60 fps** locally (canvas + NVENC, 720p), median dropped to **39.5 ms (min 22.1, p90 45.0)** with 60.1 fps decoded and 0 drops/freezes; `<video>` at 60 fps measured 66.1 ms median.

To try 60 fps on the P40 server (no code change; existing `VNM_NATIVE_GAME_FPS` knob sets capture FPS, NVENC framerate, and initial game FPS cap):
```bash
VNM_NATIVE_GAME_FPS=60 bash scripts/vnm-native-server.sh up
```
Or persist `VNM_NATIVE_GAME_FPS=60` in `.env` (Docker Compose reads `.env` automatically) and run `bash scripts/vnm-native-server.sh up`. Relaunch the game from the page and use Canvas render mode (default on HTTPS). For 1080p60, raise the Bitrate slider to ~16–20 Mbps if motion looks soft. To revert to 30 fps, run `bash scripts/vnm-native-server.sh up` without the override (unset `.env` entry too).

### Measuring TRUE hover lag vs the X-window probe (2026-12-25, D28)

The "Run responsiveness benchmark" X-window probe paints a tiny override-redirect window directly onto Xvfb and measures **Xvfb paint → browser canvas draw**. It **excludes**:
1. Input delivery + the game's event loop + our `draw_screen` FPS-cap sleep + OpenGL render + VirtualGL's GPU→Xvfb copy before Xvfb pixels change (measured **~40–72 ms** on AC locally at 30 fps game cap, ~52 ms median).
2. Final browser page composite + monitor vsync after `<canvas>` draw (~10–16 ms).

So a 31.4 ms X-probe median at 60 fps corresponds to roughly **~70–90 ms input-to-photon** — matching owner feel. This is also why real hover (`input send → button highlight on canvas`) measured ~171–174 ms when the X-probe on the same session measured 118 ms (~53 ms gap = pre-Xvfb game time), with a median of **5 video frames drawn** before the highlight appeared.

**1080p60 capture ceiling (why HUD showed 48 fps at 1080 vs 61 fps at 720):** on idle 1080p Xvfb, `XGetSubImage` alone averages ~13 ms and total capture+convert wall time averages **16.1 ms** against the **16.67 ms** 60 fps frame budget (8.3 MB BGRA read over X11 socket per frame, competing with VirtualGL `proxy` XPutImage writes on the same single-threaded X server). 720p capture+convert is only ~5.4 ms, so 720p60 fits comfortably.

**Update (D30): the real-hover luma-threshold button was REMOVED.** On owner server tests it produced impossible 3.5 ms noise false-positives and dropped 1s-timeout legs from its median (e.g. 1/5 legs at 925 ms). Only the deterministic X-window probe remains, renamed `Run stream-latency benchmark` (`Stream tail: X-window draw → canvas draw / video frame callback`) so it is not confused with full click-to-hover latency. Game-loop + render + VirtualGL adds roughly ~40–70 ms on top of stream tail (measured directly inside the container via XTest → Xvfb pixel readout). Use real hover/click feel on target hardware as the acceptance check. All UI lives in `static/index.html` served by the supervisor; check the Tuning header build stamp to confirm a fresh container.

## Phase 1 R&D status & default render mode (2026-12-25, D31 — video default, latency tuning paused)

- **Default render mode is now `video`** (owner prefers it with working audio after D29). Canvas direct draw remains selectable in Tuning → `Render mode` (reconnects WebRTC on switch). Check Tuning header stamp `(UI 2026-12-25-r4 · videodefault)` to confirm you're on this UI.
- **Latency micro-optimization paused by owner:** current real hover feel (~80–120 ms class input-to-eye on server) is comfortable enough; chasing 20–40 ms further would require replacing WebRTC media/jitter-buffer transport with custom RTP + WebCodecs or replacing X11 root capture — poor time-to-return for this project. Synthetic Ren'Py benchmark game also judged not worth building (re-measures already-characterized segments with benchmark-game bias).
- **Capture FPS note for server:** `VNM_NATIVE_GAME_FPS` default stays `30` (clean, stable at 1080p). `60` works well at **720p** on P40 (~61 fps delivered); at 1080p X11 root capture (~16.1 ms wall avg) limits effective delivered fps to ~48.

## Objective Bench Suite — Milestone B1 (2026-12-25, `feature/vnm-native`, D32)

Open the supervisor page and click **Bench suite** (toolbar next to `Rescan games`). Full design is in `docs/vnm-native/benchmark-plan.md`. B1 measures the transport and stream tail objectively without modifying Ren'Py or `aiortc`. (`loopRtt` game-loop RTT is planned for Milestone B2 and is **not** in this build.)

### What it runs
- **`wsPing`** — WebSocket `ping`/`pong` round trip (`entry.py` replies without touching X). Browser `performance.now()` only. Default 20 samples + 2 warmups, 1,000 ms timeout cap, ~150 ms spacing.
- **`xTail`** — deterministic X-window black/white probe (the same mechanism as Tuning → `Run stream-latency benchmark`). Default 24 samples, 2,500 ms timeout cap. Saved with an explicit `metricKind`: `xToVideoCallback` (video mode, `requestVideoFrameCallback`) or `xToCanvasDraw` (canvas mode). Compare never mixes `metricKind` values and shows `delta n/a (timeouts/incomplete)` whenever either side had timeouts or missing samples — so a run that silently dropped slow frames cannot look "faster".
- **`streamHealth` & host load** — decoded FPS, bitrate, jitter buffer delay, decode time, freezes, dropped frames over the probe window, plus container CPU % (`containerCpuPctAvg`) and container `capture+convert` averages from logs (logged every 150 frames, so short cases can show `—`).
- All raw per-sample arrays are saved verbatim alongside server-computed summaries (`okCount`, `totalCount`, `timeoutCount`, `medianOkMs`, `p90OkMs`, `p95OkMs`, `minMs`, `maxMs`, `p95AllCapMs` where every timeout counts as the timeout cap).

### Presets, matrix grouping, and scenes
- **Quick** (default): `video` mode, 30 fps, 12 Mbps, 720p + 1080p (2 cases, 2 game launches; uncheck 1080p for a single case). **Extended matrix** exposes canvas mode, 30/60 fps, and 4/12/20 Mbps combinations.
- Cases are grouped by `{resolution, gameFps, bitrateMbps}`: one game launch per group, and render modes inside the group are tested by reconnecting the bench stream against that same game session.
- **Pause per session group to choose game scene** is checked by default: during the pause panel, input is forwarded to the game so you can navigate to a specific scene, then click Continue (mouse is parked in a corner and given 2.5 s settle time before probing). Uncheck it to run hands-off on the menu.
- Bench preview `<video>` is locally muted (so it is silent for you) but keeps the audio receive track active so server audio encoding load is representative.
- **Skip splash/content warning** (checked by default in bench UI; `POST /api/sessions` field `skipSplash: true`, default `false` outside bench) sets Ren'Py's built-in `RENPY_SKIP_SPLASHSCREEN=1` on the game container. This bypasses only the `splashscreen` label (in AC, just `call screen content_warning`) straight to the real main menu after all default/store initialization runs; the game's `start` label is never skipped. Verified live on AC to land on its main menu.
- **Visual game-readiness gate (bench UI `b1.4`):** `session.status === "running"` only means `entry.py`'s `/healthz` answered, and `entry.py` sets `ready=True` immediately after spawning the game process — Ren'Py is still loading scripts and Xvfb is still black. Previously the bench only waited a fixed 2.5 s after first frame (`videoWidth > 0` is true on black frames), so short runs probed a black boot screen (~25–28 ms pipeline-only minimums). Now every case first calls `waitForGameVisualsReady` (samples mean luma of decoded frames on a 32×18 offscreen canvas — used **only as a readiness gate**, never as a latency sample — requiring mean luma > 12 on 3 consecutive 400 ms checks, 120 s timeout), then waits an extra 4 s post-ready settle before probing. Result metadata records `streamHealth.visualReady` (`ready`, `waitMs`, `meanLuma`, `checks`) and flag `visualsReadyTimeout` (also shown as a red badge in case detail). Live AC local verification: gate waited 5.74 s post-connect until `meanLuma` 118.6, `xTail` min rose from boot-screen ~25–28 ms artifacts to **41.9 ms** (median 55.8 ms), screenshot at probe phase confirmed the main menu on screen.
- Keep the tab visible during a run: if the tab is hidden mid-case, the partial case is saved as `interrupted` and the runner waits for you to bring it back to the foreground. Each case is saved to disk immediately on completion; completed cases survive a cancel or reload. If a save PUT fails after a retry, results queue in `localStorage` and a sync bar offers **Retry sync**.

### Persistence, retention, History, Compare, export/import
- Results live in the Docker named volume mounted at `/bench-data` (`vnm-native-server-bench` on server compose, `vnm-native-bench-local` on local compose): `runs/<id>.json` plus `index.json`, atomic writes. Runs still marked `running` after an unclean supervisor restart are reconciled to `interrupted` at startup.
- Retention default is **300 unpinned runs** (`VNM_NATIVE_BENCH_MAX_RUNS`). Pin runs in History to exempt them from pruning.
- **History → Compare selected** (check 2–4 runs) compares matching `caseKey` + metric rows with medians, `(ok/total)`, `p95cap`, and color-coded ms deltas when clean and comparable. Run detail supports `feel` (`good`/`ok`/`bad`) + note and raw sample inspection.
- Exports: full JSON bundle (`/api/bench/export/all`), single run JSON/CSV (`/api/bench/runs/{id}/export[.csv]`), and per-sample CSV (`/api/bench/export.csv?ids=...`, 1 row per sample). JSON import dedupes identical content by hash and gives conflicting-id/different-content runs a fresh `id` with `importedFromId`.

### Per-session game FPS and WAN UDP port pool
- `POST /api/sessions` accepts optional `gameFps` (clamped 15–60, default `VNM_NATIVE_GAME_FPS`) so a 30 fps and 60 fps run can execute on the same deployment without editing `.env` and recreating containers. The session response also reports `gameFps`, `hostUdpPort`, and `advertiseIp`.
- By default ICE UDP uses an ephemeral host port bound on `VNM_NATIVE_ICE_BIND_IP` (loopback local, LAN/0.0.0.0 on server), which is fine for local/intranet. For future remote-WAN runs through your router/proxy where you forward a fixed UDP range:
  1. In server `.env` set e.g. `VNM_NATIVE_UDP_PORT_RANGE=40000-40015` and `VNM_NATIVE_ADVERTISE_IP=<public-or-ddns-ip>`.
  2. Forward router UDP `40000-40015` to the server's LAN IP.
  3. Re-run `bash scripts/vnm-native-server.sh up`. Sessions allocate distinct ports from that pool (skipping ports of active sessions, retrying on bind collisions) and SDP host candidates are rewritten to `<advertiseIp>:<hostUdpPort>`.
  This WAN path is **not yet live-tested from a remote network**.

### Test-only fault injection (never set in normal deploys)
Setting `VNM_BENCH_TEST_LAG_MS` and/or `VNM_BENCH_TEST_DROP_PCT` on the supervisor container passes them into new game containers, where `ping` replies are delayed/dropped artificially. Used only to validate that the suite's medians and timeout stats respond correctly; leave unset normally.

### B1 verification evidence (Windows Docker Desktop + Chrome via Playwright, 2026-12-25)
- Unit tests: **38/38 pass** (`python -m unittest discover -s /tests -t /tests` in Linux supervisor image), covering stats math, survivorship-bias fields, store replace/skip/reconcile/pin-prune, import dedupe/self-import/conflict, CSV, API auth & CRUD/export/import, `gameFps` override/clamp, UDP pool allocation/retry, and fault-env gating.
- Live battery smoke (720p, 30 fps, 12 Mbps, 1 game launch for video+canvas): video `wsPing` median 1.9 ms (10/10), `xTail` 35.5 ms (12/12, `xToVideoCallback`); canvas `wsPing` 1.9 ms (10/10), `xTail` 49.9 ms (12/12, `xToCanvasDraw`). Second video battery produced a clean matching `caseKey` and rendered the Compare table. Subjective feel PUT persisted. CSV/JSON export 200; self-export re-import returned `{"imported":0,"skippedDuplicates":7}`.
- Fault injection: +150 ms lag → `wsPing` median **153.1 ms** (20/20 ok); +150 ms & 40% drop → median **153.0 ms**, **13/20 ok / 7 timeouts**, `p95AllCapMs` **1000 ms** vs median 153 ms. Clean defaults restored afterwards and **0** game containers left running.
- **Not tested here:** server Tesla P40 deployment and remote-WAN browser runs — run B1 on the server via `scripts/vnm-native-server.sh up` to collect those baselines.

## R&D verdict & pause status (2026-12-25, D34 — paused by owner, unmerged)

Full record is in `docs/vnm-native/decisions.md` D34. Short version:

- **Technically proven:** per-game native Ren'Py containers on Tesla P40 (VirtualGL OpenGL + NVENC, direct X11 capture) streamed to browser over WebRTC UDP work on desktop and Android phone, over LAN and over cellular WAN. Milestone B1 bench suite measured clean baselines: on real animated main menu over LAN, `720p60 canvas` = **30.1 ms median stream tail** (60 fps delivered) and `1080p30 canvas` = **49.4 ms** (canvas beats `<video>` mainly by avoiding Chrome's `<video>` jitter-buffer inflation of 24–49 ms). On cellular WAN, 12 Mbps caused loss/PLI storms on radio dips while **4 Mbps** ran **0 timeouts / 0 PLIs / 0 drops** — but median stream tail stayed **~181–214 ms** due to fixed costs (~55 ms RTT, ~14–20 ms phone decode/frame, ~50–100 ms jitter buffer / 30 fps frame quantization).
- **Owner's return-on-effort verdict:** very doable, if not legitimately smart — barely beats the "can we / should we" barrier. Against owner's real alternative at fixed locations (**native local installs with Syncthing-synced save folders**; not realistic on phone), personal long-run value was judged **middling at best, probably**.
- **Decision:** R&D **paused**. Everything stays on `feature/vnm-native` (PR #4 left open and **unmerged**; `main` does not contain `vnm-native` and is unaffected). Forward-looking plans deferred to a later owner discussion.

### Server teardown / hygiene before switching server git branch

- Clean shutdown (from `feature/vnm-native` checkout on server): `bash scripts/vnm-native-server.sh down` — removes `vnm-native` supervisor and all labeled native game containers. Named volumes (`vnm-native-server-saves`, `-bench`, `-config`) are **kept** (saves + bench history preserved); do not delete volumes unless you intentionally want that data gone.
- Run that teardown **before** checking out `main` (or any branch without `vnm-native` files) on the server repo — the compose file and teardown script only exist on `feature/vnm-native`.
- When not actively testing WAN, remove the temporary **UDP 40000–40007 port forwards on both NAT devices**. If you leave `vnm-native` running for casual use, keep a strong `VNM_NATIVE_LOCAL_TOKEN` (supervisor holds `/var/run/docker.sock`).
