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
- **Video capture & encoding:** `ffmpeg -f x11grab -draw_mouse 1 -framerate 30 -pix_fmt bgra` → PyAV frames → custom `CrispH264Encoder` (libx264 Baseline level 40, `ultrafast` + `zerolatency`, bitrate bounds **5–16 Mbps**, target 8 Mbps). aiortc's stock encoder defaults (1 Mbps target, 3 Mbps cap) visibly smeared UI text and gradients. `setCodecPreferences` restricts video to H.264.
- **Audio capture & encoding:** `ffmpeg -f pulse -fragment_size 3840 -sample_rate 48000 -channels 2 -i vnm_sink.monitor -f s16le` → 20 ms PyAV frames (`av.AudioFrame.from_ndarray`, PyAV 19 removed `frombytes`/`from_bytes`) → aiortc Opus encoder in the **same `RTCPeerConnection`** as video. Sharing one peer connection gives the browser RTP-timestamp A/V sync instead of our old manual AudioWorklet buffering. PyAV `AudioFrame.pts` increments by 960 per 20 ms frame at 48 kHz.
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

Adding another local game for testing: mount its folder into the supervisor at `/library/<name>:ro`, add a volume mount for `/game-cache/<id>`, and pass `VNM_NATIVE_GAMES_JSON` (JSON array of `{id, title, launchScript, volume, sourceDir}`). Entries are strictly validated (no path traversal, `.sh` basename only, named volumes only).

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
