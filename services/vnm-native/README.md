# vnm-native — Local-Only Prototype (Phase 0)

A **standalone, local-only** test bed for running a Ren'Py game's native Linux executable in a sibling Docker container and playing it in a browser. It exists to evaluate whether native streaming is good enough (sharpness, A/V sync, input feel, cost) to justify integrating into VNoctis (`vnm-api` + `vnm-ui`).

It does **not** touch `vnm-api`, `vnm-builder`, `vnm-ui`, your `compose.yml`, or any imported game directory.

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

Adding another local game for testing: mount its folder into the supervisor at `/library/<name>:ro`, add a volume mount for `/game-cache/<id>`, and pass `VNM_NATIVE_GAMES_JSON` (JSON array of `{id, title, launchScript, volume, sourceDir}`). Entries are strictly validated (no path traversal, `.sh` basename only, named volumes only).

## Phase 0c — Latency/sharpness optimization & live Tuning HUD (2026-12-24)

Built on `feature/vnm-native` for owner evaluation against the **~50 ms** glass-to-glass target (100 ms ceiling for click-timing mini-games).

### Player controls (all live unless marked restart)
Click **Tuning** in the player bar to open the live tuning panel:
- **Game render FPS (15–60):** live — container writes `/tmp/vnm-frame-interval`, and the in-game `.rpy` overlay (`RENPY_SEARCHPATH` volume, game files untouched) adjusts its `Interface.draw_screen` pacing interval on its next periodic callback (~sub-second).
- **Capture FPS (15–60):** live — `RawVideoTrack.recv()` paces output to `capture_fps` and non-blockingly drains the ffmpeg pipe to the **newest complete frame** (drops stale queued frames, whole-frame aligned buffer).
- **Bitrate Mbps (2–30) + Auto bitrate (REMB):** manual mode recreates NVENC context at the requested bitrate (debounced); auto mode follows Chrome RTCP REMB `target_bitrate` clamped to 4–20 Mbps (rebuild only on >25% change, max once per 1.5 s). **Every context rebuild forces an IDR keyframe on its first output frame** — without that, Chrome's H.264 decoder stalls on non-IDR P-frames from the new context (green/black screen).
- **Custom cursor overlay (default ON):** game cursor bitmap (`XFixesGetCursorImage` ARGB32 → RGBA) + hotspot sent over WS only when cursor changes; browser `<canvas>` overlay positioned by local `clientX/Y` with `transform` (near-zero cursor latency), styled hotspot scaling with video display scale. `-draw_mouse 0` keeps cursor pixels out of video and X11 cursor is hidden from browser via `cursor: none` — so **game's own cursor art, no OS cursor, no double cursor**. Respects Ren'Py mouse-hide state (`.rpy` writes `/tmp/vnm-mouse-visible`).
- **Resolution + Apply & restart:** `1280x720` / `1920x1080` / `2560x1440` (explicitly labeled restart-required).
- **Live stats readout:** fps, Mbps, jitter-buffer avg & target ms (computed from deltas / `jitterBufferEmittedCount`), decode ms/frame, dropped frames, ICE RTT, DataChannel readyStates.

### Input & UX changes
- **WebRTC DataChannels for input:** `vnm-input-fast` (`ordered:false, maxRetransmits:0`) for `mousemove`; `vnm-input-rel` (`ordered:true`) for clicks/keys/wheel. Input goes straight peer-to-peer inside `RTCPeerConnection` — no supervisor Python WS relay and no TCP head-of-line blocking on mousemoves. WS input fallback kept until DataChannels open.
- **Serialized server-side input queue + fresh X connection per click:** all input events (both DataChannel and WS) go into one main-loop `asyncio.Queue` consumer (FIFO, no cross-thread Xlib calls). `mousedown` opens a **fresh short-lived `XOpenDisplay` connection** shared with its matching `mouseup` (closed after release): reusing one long-lived XTEST `Display*` across rapid browser clicks caused intermittent silent click misses in X11/SDL2 even when `XQueryPointer` showed button down; fresh connection per click pair (~0.5 ms local) made real browser `page.mouse` clicks 100% reliable in tests.
- **Fullscreen fixed:** Fullscreen button fullscreens `#playerStage` wrapper `<div>` (never `<video>`), so Chrome's native video overlay controls never appear. A `pause` listener immediately re-plays `<video>` so clicking cannot pause the stream (verified `video.paused === false` after fullscreen click).
- **External links captured safely:** `.rpy` overlay wraps Python `webbrowser.open`, `open_new`, `open_new_tab` (shared `sys.modules` singleton, Python 2 compatible) to append URL to `/tmp/vnm-external-links.log` and return `True` without spawning a browser/`xdg-open` in container. Container WS task tails that file and sends `{type:"link", url}` → player shows a non-popup-blocked **link toast with clickable link** (`target="_blank" rel="noopener noreferrer"`) to open on host browser. Verified clicking AC's support banner captured `https://discord.gg/UfYMbkzq2X` and displayed toast while game kept running.

### Phase 0c gotchas discovered (do not regress)
- **aiortc RTP sender does NOT self-pace video:** `RTCRtpSender._run_rtp` sends packets immediately after `track.recv()` returns. `RawVideoTrack.recv()` **must sleep** to pace target FPS (an earlier version set `_next_send = now` instead of `now + interval` and never slept → RTP flood → frozen decoder).
- **Do NOT set `RTCRtpReceiver.playoutDelayHint` on video:** tested values `10` and `0.01` froze `framesDecoded` indefinitely (Chrome A/V sync held video frames while audio clock advanced `currentTime`), and `null` did not recover them. Removed from HUD deliberately.
- **PyAV `codec.bit_rate = x` on an OPEN NVENC context does not change encoder output** (verified packet bytes unchanged). Rebuild context (with forced IDR) to apply bitrate changes.
- **Overlay `.rpyc` permissions:** supervisor stages `.rpy` as root; game runs as UID 1000 and writes `.rpyc` next to `.rpy`. `_stage_fps_overlay` `chmod 0777` on `/vnm-config` and `0666` on `.rpy` prevents `Permission denied: .rpyc` script-load crashes.

### Measured Phase 0c verification (Windows Docker Desktop + Chrome via Playwright, AC)
- Real DOM `page.mouse` click via DataChannels + serialized queue passed Content Warning to menu music (~173 kbps Opus audio).
- Real `page.mouse` click on support banner produced clickable Discord URL toast (`https://discord.gg/UfYMbkzq2X`); game unaffected.
- Live tuning to **45 fps / 18 Mbps manual** at 720p without restart: **45.1 fps**, clock advanced 4.02 s in 4.0 s wall time, container CPU **~76%**.
- `playoutDelayHint` untouched (Auto): browser jitter buffer avg ~6–11 ms, GPU H.264 decode <1 ms/frame, ~30 fps steady at default.
- 1080p at 30 fps llvmpipe CPU is modest; **1080p at 45–60 fps on software llvmpipe jumps container CPU to ~360%** (expect GPU OpenGL on native Linux server to make high-res/high-fps cheap).
- Unit tests: **12/12 passing** in Linux supervisor image.

## Performance & GPU findings (2026-12-24 late tuning pass)

Measured on Another Chance animated main menu, Windows Docker Desktop, NVIDIA RTX 5060 Ti:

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

Verified on WebRTC mode with Another Chance (`test-data/AnotherChance-v1.69-pc`, native Ren'Py 7.4.4 Linux binary):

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
