# vnm-native Decision Log

Format: each decision records status (`Decided` by owner, `Proposed` by agent pending owner confirmation, `Rejected` by owner, `Open`) and rationale.

## Decided (owner-confirmed)

### D1. Native Linux streaming is a complement to `web_build`, not a replacement — Decided (rationale revised 2026-12-24)
`web_build` remains a first-class mode where it works (zero per-player server CPU/RAM after build). `vnm-native` serves games that cannot feasibly run via `web_build` and accepts always being connected to the server.

**Owner clarification (supersedes offline/sync rationale):** offline play is **not** a requirement for the owner — it was inherited from upstream and has never been used by them. The owner's actual usage is server-hosted games streamed/served to browser tabs on local devices. Native streaming therefore preserves the owner's access pattern (browser from any device), and **user-bound server-side saves** are expected to be simpler and more reliable than browser offline save merging.

### D2. Streaming stack: KasmVNC; Selkies and Sunshine/Moonlight not used — Decided
- Owner prefers KasmVNC. Owner has used Selkies previously and judged it not right for this job.
- Sunshine/Moonlight were not needed after Kasm was chosen.
- Plain unmodified VNC without Kasm audio support is insufficient unless audio is solved separately (see D3).

### D3. Audio is desirable, exact sync is not mission-critical — Decided (resolved via fallback in Phase 0)
Owner: "audio sync is not mission critical here." Slight audio start delay on voice lines is acceptable.

**Phase 0 outcome (2026-12-24, revised after audio noise bug):** implemented the planned fallback — PCM (`s16le`, mono, 44.1 kHz) captured from PulseAudio's monitor with `ffmpeg -f pulse -fragment_size 2000`. First implementation produced intolerable static; root-caused to **two independent byte-stream corruptions** before playback:
1. PTY `onlcr` terminal output processing inserts `\r` before every `0x0A` byte in raw PCM over a `Tty: true` stream, shifting Int16 byte alignment; docker-py's non-TTY hijack socket generator mis-parses raw stream frame boundaries. Fixed by piping PCM through `base64` over a raw `Tty: true` non-hijack HTTP stream (Unix socket via `httpx.AsyncHTTPTransport(uds=...)`) and decoding incrementally in the supervisor — immune to all newline/frame mangling. Verified captured PCM spectrum shows clean music harmonics (peak 0.24, RMS ~0.04, 0% clipping) vs. prior uniform white noise (RMS 0.577).
2. Browser Web Audio buffer scheduling (`AudioBufferSourceNode` with manual `nextTime` resets) stacked overlapping buffers when `nextTime` was reset without cancelling queued nodes. Replaced with an **AudioWorklet ring buffer** (`audio-worklet.js`) that consumes one continuous sample stream with linear resampling, 150 ms prebuffer, and clean zero output on underrun.

### D4. GPU optional, owner wants it enabled on their headless server first — Decided
- Optional at deploy time; do not bake GPU into the image as mandatory.
- **Implementation clarification recorded:** GPU passthrough is a **container runtime / Compose** concern (devices, env vars, runtime reservations), **not a Dockerfile build arg**. Same image should support software `llvmpipe` fallback and GPU GL.
- Use `.env` + optional Compose override file (e.g. `compose.native-gpu.yml`) or profiles for devices/runtime selection.
- Local Windows Docker Desktop uses WSL2 (no `/dev/dri` directly; `/dev/dxg` for WSL GPU). Server Linux GPU is the primary target for GPU testing.

### D5. Low concurrency target; sequential A → close → B → close → A flow — Decided
Owner does not expect many concurrent users and cannot easily test concurrent-user scenarios live. Primary flow is sequential opening/closing of different games and returning to earlier ones. Design for **one active game per `vnm-native` slot** with clean teardown between games (409 Busy if occupied by another session), rather than complex multi-session multiplexing inside one container.

### D6. Dedicated `vnm-native` container; `vnm-api` is its only control client — Decided
Game code must not run inside `vnm-api` or `vnm-builder`. Put game execution in its own `vnm-native` container, with `vnm-api` communicating with it (supervisor HTTP on internal Docker network). Game container must be isolated from VNoctis data/secrets and from damaging the rest of the server.

### D7. Same VNoctis auth route and seamless embedded interface — Decided
Native stream must sit behind VNoctis's auth and embed inside the existing interface (not a separate raw VNC port the user opens outside VNoctis). Proposed mechanism (`auth_request` in `vnm-ui` nginx → `vnm-api` auth-check, plus same-origin iframe to KasmVNC client) is `[Proposed]` until ticket/cookie details are settled.

### D8. Layer 1 (static pre-flight) and Layer 2 (`lint`) approved for immediate build on `feature/web-preflight` — Decided
Layer 1 and Layer 2 are sensible and slot into the engine build interface. Build them on branch `feature/web-preflight` off `origin/main`. They are separate from and do not block `vnm-native` design.

### D9. Another Chance web-specific game-script chasing is out of scope — Decided
Making Another Chance specifically playable via Emscripten `web_build` is outside project scope. Native 7.4.4 runs it fine; chasing its custom Python script/runtime bugs under web is unbounded. General accommodations for older engines (SDK policy, packaging adapters) remain in scope.

### D10. Primary decision metric is time-cost vs. return value — Decided
Owner does not need every game made playable — there are always other games. `vnm-native` is worth building because it is useful to the owner and potentially to others using this public project, **only if** the implementation effort stays proportionate to that return. Scope is capped accordingly: low-concurrency container slots, per-session containers, no elastic cluster orchestration, and a local-only prototype before any `vnm-api`/`vnm-ui` integration.

### D11. Do not invest in advancing Ren'Py 7.4 web (or upstream web_build) for this project — Decided
- Owner agreed upstream `web_build` improvements might help the community, but deliver little substantial return to this project.
- Verified in local SDK 7.4.11 source: `web.rpy` strips videos because 7.4 web runtime has no movie playback path (`video.py` has no `DownloadNeeded`/remote-video support); making 7.4 web play video would require rebuilding the ancient Python 2.7 / pygame_sdl2 / emscripten WASM toolchain. Explicitly not pursued.
- Prefer targeted overlays (`compatibility.py`) or Ren'Py 8.5 per-game SDK override for cheap web wins; otherwise use native streaming for Linux-capable holdouts.

### D12. Per-session sibling game containers managed by a dedicated supervisor (supersedes P1 for local prototype and MVP direction) — Decided (local prototype)
- Local prototype and initial MVP direction use **one KasmVNC container per game session**, launched via Docker API by a small `vnm-native` supervisor service. Game containers get their own filesystem namespaces and cgroup limits, mount the game read-only, and receive `--savedir` pointing into a per-user/per-game folder on a shared saves volume.
- Docker socket is mounted **only** into the supervisor — never into `vnm-api`, and never exposed to the browser. Supervisor port binds to `127.0.0.1` in local mode; browser traffic to KasmVNC is reverse-proxied by the supervisor with upstream Basic Auth injected server-side, so browsers never see container credentials or container IPs.
- Security hardening note for later production integration (addresses owner concern 3.b.2): Docker socket access is root-equivalent on the host. Before exposing beyond trusted local admin use, restrict Docker API calls via a socket proxy or rootless Docker and re-validate with owner.

### D13. WebRTC H.264 + Opus in one peer connection over loopback UDP (no TURN) — Decided for prototype spike
- Owner rejected VNC picture quality (washed out/blurry 720p-like look) and considered chasing VNC audio further low-value ("Let's give webrtc a shot").
- Native `<video>` WebRTC with H.264 (5–16 Mbps custom libx264 bounds) + Opus in one `RTCPeerConnection` replaces separate RFB + AudioWorklet pipes with browser-native A/V synchronization.
- Local-only transport uses a single published loopback UDP port per container (`127.0.0.1:<random>:10000/udp`) and SDP candidate rewriting in the supervisor, avoiding TURN/coturn and loopback NAT asymmetry. No external TURN credentials or STUN traffic for local play.
- Semantic input stays simple: browser mouse/keyboard events → signaling WebSocket → X11 XTest. `RawVideoTrack`/`PulseAudioTrack` remain capture-based (x11grab + Pulse monitor), so any game that renders and plays audio on X11/Pulse works without engine-specific code.

### D14. Offload H.264 encode to GPU NVENC; keep game rendering on paced llvmpipe under Xvfb — Decided
- Root causes of WebRTC lag/high CPU found on measurement (not guesswork):
  1. Custom `CrispH264Encoder` was never invoked (wrong `aiortc.codecs.CODECS` registration key); actual stream was stock x264 `medium` at ~1 Mbps Baseline.
  2. `x11grab` ffmpeg processes leaked on viewer disconnect (`SIGTERM` alone blocked on full pipe write + `break` skipped `kill()`), multiplying CPU capture load across viewers/reconnects.
  3. Xvfb has no vsync (`SDL_GL_SetSwapInterval` = -1), so Ren'Py GL `should_redraw` renders uncapped on animated menus (llvmpipe ~225% CPU).
  4. aiortc Opus defaulted to `voip` (music distortion) + 44.1 kHz sink resampled to 48 kHz capture.
- Fixes verified: NVENC `h264_nvenc` High profile 12 Mbps (via `get_encoder.__globals__` patch + WSL2 `/usr/lib/wsl/lib` `ctypes` preload, auto-fallback to libx264 ultrafast CRF 20); single active peer per container + hard kill/close-pipe teardown; direct yuv420p single-thread ffmpeg capture; `LP_NUM_THREADS=4`; `RENPY_SEARCHPATH` overlay pacing `Interface.draw_screen` at 30 fps from a tiny supervisor volume (game files untouched); Opus `application="audio"` 160 kbps VBR + native 48 kHz sink.
- WSL2 GPU OpenGL rendering rejected for local prototype (D3D12 `dri2` screen init fails outside WSLg; would require VirtualGL/WSLg reimplementation). GPU video encode + 30 fps software render for 2D VNs brings container CPU from ~341% to ~190% with zero leaked captures.

### D15. Evaluation gate, latency target, and Tier 1 scope (owner notes — do not build until owner says go) — Decided (notes only)
Project is still in the **"is it worth it" evaluation phase**. These notes capture requirements and constraints for the next prototype pass, **not** authorization to implement yet.

**Owner UX findings from real browser testing (2026-12-24):**
- **Chrome fullscreen on `<video>` is broken for play:** Chrome treats native `<video>` fullscreen as video playback — native overlay controls appear, and **clicking the screen pauses the video**. Fix direction (later): fullscreen a wrapper `<div>` stage (`stageDiv.requestFullscreen()`) containing `<video>` + cursor/settings overlays, never `<video>` itself; suppress native controls and any click-to-pause default.
- **External links in native games (Patreon button in AC main menu):** clicking an external URL button currently does nothing in the container (expected — no desktop browser inside container). Some games may hang, spawn `xdg-open` dialogs (already seen in game stderr), or die when opening external links. Later angle: intercept browser-opening calls (or stub `webbrowser.open`/`xdg-open` safely) and forward `https://`/`http://` URLs to the user's host browser via a supervisor message — never blindly spawn desktop handlers in container. Must be scoped to explicit user clicks to avoid abuse.

**Tier 1 cursor constraint (owner correction to Tier 1.2 — important):**
- In-game cursors are **styled/custom artwork** in these games and **must be shown**; the OS/system cursor must **not** be shown. A generic arrow HTML overlay is **wrong** (would destroy custom cursor art and risk double cursors).
- Right direction for zero-latency styled cursor (design note): deliver cursor **shape/image + hotspot** to the browser and render an HTML canvas/SVG cursor at local mouse coordinates (~0 ms), while hiding the in-game/system cursor in the video:
  - Source options: X11 `XFixesGetCursorImage` (returns RGBA cursor image + position + hotspot when cursor shape changes) or Ren'Py `renpy.config.mouse` definitions (cursor name → image path + hotspot) exported via a tiny helper; send shape bitmap only on cursor change over WS, position follows local browser mouse immediately, with server-position reconciliation when needed. In-video cursor suppression must be verified per game so no double cursor appears. Evaluate after verifying feel is worth keeping.

**Latency target & product context:**
- **Target: ~50 ms** glass-to-glass (owner: 50 ms is perceivable but close enough not to care). At **100 ms**, mini-games that require clicking moving objects (which do occur inside these Ren'Py games) become annoying. That is the bar for "worth it", measured both on loopback and over network.
- Owner approved **rest of Tier 1** conceptually: zero-buffer NVENC settings, adaptive bitrate honoring congestion feedback + bounded VBV/bursts, and input via WebRTC DataChannels (unreliable/unordered for mouse position, reliable for clicks/keys).

**Tier 2 resolution / sharpness context:**
- Owner's display is **4K**; local side-by-side was slightly unfair on artwork (local may be high-res PNG/SVG), **but the point of comparison was font rendering quality** — streamed fonts were blurry/soft. Resolution/client-matching matters mainly for **text legibility**, not raw file size (~600 MB game assets aren't inherently low-res).
- Target native/matched render resolution (e.g. 1920×1080 or client-matched) with 1:1 pixels to avoid bilinear upscale blur on fonts; measure CPU impact of llvmpipe at higher resolution before committing.

**Required testing capability — live tweakable settings (owner priority):**
- Owner needs **live speed-vs-quality tuning controls** in the player during testing (no image rebuilds or game restarts between tweaks). Planned debug drawer/HUD (live-adjustable):
  - Game render target FPS (30/45/60 — pacer reads shared setting live) and capture FPS.
  - Video bitrate / max bitrate (update NVENC `bit_rate` live without context rebuild) and quality knobs (NVENC `tune` / AQ strength / CRF fallback).
  - Chrome `RTCRtpReceiver.track.playoutDelayHint` (e.g. `0` for minimum jitter-buffer delay vs. auto) — direct live knob for latency-vs-jitter trade-off.
  - Resolution selector (restart-required session setting — clearly labeled separately from live knobs).
  - **Live metrics readout** alongside controls so tweaks are measurable: video fps, actual Mbps, `jitterBufferTargetDelay` & avg `jitterBufferDelay`, decode ms/frame, dropped frames, ICE RTT, audio jitter/buffer. Cursor feel judged by owner side-by-side.

### D16. Phase 0c first-pass implementation (2026-12-24) — **SUPERSEDED by D17** (regressed badly in owner testing)
- Zero-lookahead NVENC (`tune=ull`, `delay=0`, `rc-lookahead=0`, `bf=0`, `spatial-aq`) verified to emit 10/10 packets without holdback; every encoder context rebuild must force IDR on first frame (non-IDR rebuild stalls Chrome decoder).
- Adaptive REMB bitrate clamped 4–20 Mbps (>25% change, ≥1.5 s throttle); manual HUD bitrate via context rebuild (PyAV `bit_rate` setter on open NVENC context does not reconfigure encoder).
- Non-blocking `x11grab` pipe drained to newest whole frame; `recv()` explicitly paces FPS with wall-clock RTP `pts` (aiortc sender does not pace itself).
- Input via two WebRTC DataChannels (`maxRetransmits:0, ordered:false` mousemove; ordered reliable clicks/keys/wheel) + single main-loop consumer queue; **fresh short-lived `XOpenDisplay` per click pair** (reused XTEST connection produced intermittent silent click misses at X/SDL level).
- Styled cursor via `XFixesGetCursorImage` RGBA + hotspot over WS to browser `<canvas>` overlay at local pointer position; video capture omits cursor (`-draw_mouse 0`) and browser CSS hides native cursor — custom art preserved, no OS cursor, no double cursor.
- **`playoutDelayHint` intentionally omitted:** Chrome receiver `playoutDelayHint` on video froze `framesDecoded` permanently (A/V sync lockup).
- Fullscreen uses `#playerStage` wrapper `<div>` + `<video>` `pause` auto-resume guard (no native controls, clicking never pauses).
- External `http(s)` links intercepted by wrapping Python `webbrowser.open*` in `.rpy` overlay and surfaced to host browser via non-blocking clickable link toast (no `xdg-open` inside container).
- Owner has live tuning HUD with metrics to evaluate against ~50 ms glass-to-glass target; subjective verdict pending before server GPU OpenGL prep.

### D17. Phase 0c regression postmortem & stabilization (2026-12-24 late) — Decided for prototype
**Owner result on D16 build:** ~150× worse — "8 seconds for a click to register and another 12 or so seconds to finally load the next screen", even at 720p. Many Phase 0c claims in D16 above were tested only in short isolated runs before stacking all changes together; D16's input and bitrate-rebuild design is **rejected and reverted**.

**Root causes (verified on runtime NVENC + code inspection):**
1. NVENC `forced-idr` defaults to `false` in this ffmpeg build: `PictureType.I` produced **non-IDR I-slices (`NAL 1`) without SPS/PPS** instead of IDRs.
2. D16 rebuilt NVENC context on REMB `target_bitrate` (>25% gap, 1.5 s throttle) and manual bitrate slider, forcing Chrome decoder reference-frame resets repeatedly. Non-IDR requests from PLI could not recover a wiped decoder → Chrome froze until periodic IDR (8–12 s at default keyint / 30 fps).
3. `tune=ll` buffered 2 frames in lookahead; `RawVideoTrack` non-blocking `_drain()` + wall-clock `pts` + `MediaStreamError` on transient empty pipe reads added fragile failure modes (any `MediaStreamError` ends aiortc's RTP sender loop permanently until track replacement).
4. Input opened/closed a fresh `XOpenDisplay` and called `XSync` + `XQueryPointer` **on the main asyncio loop thread** on every click, and funneled WS + dual DataChannels through a cross-thread `call_soon_threadsafe` queue. Main-loop X stalls froze RTP/audio/WS simultaneously.

**Decisions now enforced (stabilized Phase 0c):**
- **Fixed bitrate per encoder context (`VNM_VIDEO_BITRATE` / session `bitrateMbps`), never rebuilt on REMB.** Bitrate & resolution are restart-scoped settings via `POST /api/sessions` (`bitrateMbps` clamped 4–30).
- **NVENC:** `tune=ull`, `delay=0`, `rc-lookahead=0`, `bf=0`, `zerolatency=1`, **`forced-idr=1`**, `spatial-aq=1`, `gop_size=60`. Verified true IDR + SPS/PPS on every `force_keyframe` and zero lookahead.
- **Capture:** `54938ee` blocking pipe read at fixed `-framerate` + fixed 90 kHz pts step (self-clocking in aiortc). No live capture-FPS changes.
- **Input:** single ordered WebSocket channel → direct main-loop `XTest` on one persistent `XOpenDisplay` with `XFlush` (motion position + button on same connection). Verified 20/20 click and 20/20 key close cycles. DataChannel input channels removed.
- **Kept (isolated & verified):** fullscreen `#playerStage` wrapper + pause guard, XFixes styled cursor canvas overlay (`-draw_mouse 0`), `webbrowser` external-link toast, game render-FPS interval-file cap, `getStats()` HUD, locked WS sends. `playoutDelayHint` remains removed.
- **Latency honesty:** stabilized build is back to the `54938ee` latency regime (browser-internal hover glass-to-glass min 131 / median 221 ms at 30 fps capture, zero >200 ms frame gaps in clean run, 20/20 click reliability). Reaching owner's ~50 ms target will require **60 fps capture/pacing** (to be tested as a separate bounded change), not NVENC resets or `playoutDelayHint`. Owner subjective check of this build is the gate before GPU OpenGL server work.

### D18. Owner verdict on stabilized Phase 0c — local playability gate PASSED (2026-12-24) — Decided
Owner tested the stabilized build (`d5489b4`) on Windows Docker Desktop + Chrome and reported:
- **720p:** "very responsive. You can tell that it isn't perfect, but its under the threshold to matter."
- **1080p:** responsiveness is noticeable vs local but "for what I tested in this game, acceptable" and **looks good**.
- **Audio:** "The audio is great."
- **Overall:** workable progress; the explicit next goal named by owner is getting **this same responsiveness over the internet** (WAN): "If I got this responsiveness over the internet i'd be thrilled. That, of course, is the trick."

**Implication:** local WebRTC native-streaming viability is no longer in question for AC. Further work shifts from local codec/capture rescue to **WAN readiness** (NAT traversal / TURN-STUN, non-loopback candidate handling, upload-bandwidth-aware bitrate so fixed bitrate never saturates home upload and causes bufferbloat, HTTPS/TLS termination and auth exposure for signaling). Server GPU OpenGL (Linux native NVIDIA GL instead of WSL2 llvmpipe) also becomes relevant for 1080p render headroom and multi-session scaling.

### D19. Measured 60 fps cost vs. latency on software OpenGL (2026-12-24) — 60 fps not justified on llvmpipe
Bounded A/B run on Windows Docker Desktop + Chrome (AC main menu after CW, fresh containers, `GAME_VIDEO_FPS` and `.rpy` initial interval set together via `VNM_NATIVE_GAME_FPS`, bitrate `12 Mbps`, 4-core container cgroup limit). Supervisor restored to `VNM_NATIVE_GAME_FPS=30` afterwards.

| Config | Avg container CPU | Game process CPU (top sample) | Delivered stream fps | Browser-sampled frame cadence (rVFC interval mean / p10 / p90 / max) | Hover glass-to-glass (browser-internal luma, 20 legs) |
|---|---|---|---|---|---|
| 30 fps 720p | **206.7%** (~2.1 cores) | ~180% | 30.2 fps (`fps` stat) | 33.4 ms mean (~29.9 unique/s), 16.5 / 50.1 / 68.6 ms | min **215**, median **253**, max 273 ms |
| 60 fps 720p | **286.2%** (~2.9 cores, +38%) | ~200% | 60.3 fps (`framesDecoded` rate incl. repeated frames) | 18.6 ms mean (**53.8 unique/s**), 16.2 / 31.7 / 83.4 ms (mixed 16/33 ms intervals) | min **203**, median **233**, max 250 ms |
| 30 fps 1080p | **346.7%** (~3.5 cores) | **~310%** | 29.8 fps | 33.5 ms mean (~29.9/s), 16.5 / 50.2 / 83.2 ms | min **205**, median **270**, max 287 ms |
| 60 fps 1080p | **390.1%** (~3.9 cores — **pinned at 4-core limit**) | ~255% (throttled by cgroup budget) | 55 fps (`framesDecoded` rate) | 22.75 ms mean (**44 unique/s**), 16.2 / 33.5 / **99.5 ms** (irregular pacing) | Not cleanly measurable (uneven luma crossings) |

**Findings:**
- `game_fps` env alone without raising container CPU budget or moving off `llvmpipe` buys very little: 720p hover median improved only **~20 ms** (253 → 233 ms) for **+38% CPU**, and 1080p slammed into the 4-core cgroup ceiling (~390% CPU) with irregular 16/33 ms frame intervals and ~100 ms tail gaps.
- At 1080p30 on `llvmpipe` the game process itself already consumes ~3.1 of 4 allowed cores — explaining owner's felt 1080p lag gap vs 720p.
- Network Mbps does NOT double with fps at fixed bitrate, but `gop_size=60` in frames became a **1 s GOP at 60 fps** (vs 2 s at 30 fps), roughly doubling IDR frequency (`keyFrames` ~61 in window vs ~30); GOP length must scale with fps (`gop_size = 2 * fps`) if higher fps is ever enabled.
- **Conclusion:** keep **30 fps capture/render cap as default**. Revisit 60 fps only after native Linux **GPU OpenGL** removes the `llvmpipe` CPU bottleneck (and scale `gop_size` proportionally). WAN latency math (D18 follow-up): on a 50 ms RTT link, input-up (~25 ms) + video-back (~25 ms) already sets a ~50 ms network floor before rendering, so software-GL 30 fps WAN glass-to-glass is expected ~180–280 ms click-to-pixel; GPU OpenGL is the main remaining render lever.

### D20. Intranet-first testing, built-in responsiveness meter, and Tesla P40 server prep (2026-12-25) — Decided
- **Branch & merge policy (owner):** all R&D stays on `feature/vnm-native` (PR #4) so owner can build it up and tear it down cleanly. **Do not merge into `main`** for now.
- **Scope order (owner):** test **intranet (LAN)** operation first; remote internet (WAN) testing comes later. Security hardening can be relaxed for early tests (no other users on server, owner can limit program uptime), **but loopback remains the default bind** unless `VNM_NATIVE_BIND` is set.
- **Tesla P40 correction & verified facts:** I briefly misstated P40 as having no NVENC before checking the official source. NVIDIA's official Video Encode and Decode GPU Support Matrix (`https://developer.nvidia.com/video-encode-and-decode-gpu-support-matrix-new`) lists **Tesla P40: 2 NVENC chips (6th Gen Pascal), unrestricted sessions, H.264 and HEVC 4K encode = YES**. Driver pinned at **`570.172.08`** (570 branch supports Pascal GP102). Therefore server encode can stay on GPU NVENC; the main server task is **hardware OpenGL rendering** (replacing CPU `llvmpipe`).
- **Native-Linux GPU container config:** when `VNM_NATIVE_GPU=1` and not WSL, supervisor passes `NVIDIA_DRIVER_CAPABILITIES` (default `compute,utility,graphics`, env `VNM_NATIVE_NVIDIA_DRIVER_CAPABILITIES`) because NVIDIA Container Toolkit's default `compute,utility` omits OpenGL/EGL libraries. Requires host `nvidia-container-toolkit` + full graphics userspace libs matching `570.172.08` on host.
- **Headless OpenGL on displayless Tesla:** next R&D step on server is testing **VirtualGL with EGL (`vglrun` with `VGL_DISPLAY=egl`)** compositing into Xvfb `:1` (keeps existing `x11grab` capture untouched) vs headless NVIDIA Xorg. Do not assume Tesla renders GLX on plain Xvfb.
- **LAN networking config added:** `VNM_NATIVE_BIND` (supervisor host bind), `VNM_NATIVE_ICE_BIND_IP` (default follows bind), `VNM_NATIVE_ADVERTISE_IP` (default auto from request Host header IP so multi-NIC works per client URL), `VNM_NATIVE_ICE_SERVERS` JSON (default `[]`). SDP answer host candidates rewritten to `<advertise_ip>:<hostUdpPort>`; verified via `http://192.168.1.143:8310/` with browser connecting to remote ICE candidate `192.168.1.143:<port>` (not loopback).
- **Built-in responsiveness benchmark:** HUD Tuning button (and `runResponsivenessBench(N)`) toggles a 48×48 override-redirect topmost X11 window white/black per `bench-ping` and detects luma crossing on `<video>` frames via rVFC + `VideoFrame` (or `drawImage` fallback). Uses browser-only `performance.now()` clock (no clock sync needed). Reports g2g min/median/p90/max, WS control RTT median, server X paint+flush median, and estimated stream tail (`g2gMedian - wsAckMedian`). Measures **X pixels → screen** pipeline (excludes game logic/GL render before X), enabling clean A/B separation of streaming cost vs software-GL render cost. Probe window auto-unmaps on stop/error/disconnect. Codec `time_base`/`framerate` and `gop_size = 2*fps` now scale with `GAME_VIDEO_FPS`.
- **Unit tests:** **17/17 passing** in Linux supervisor image.

### D21. Library auto-discovery & direct read-only mounts for server intranet (2026-12-25) — Decided
- **Problem (owner hit on server):** `compose.native-local.yml` mounted `./test-data/AnotherChance-v1.69-pc`, absent on server checkout (`test-data` not in git) → `RuntimeError: Source game directory is missing AnotherChance.sh`; also loopback-only port bind made supervisor unreachable from another machine.
- **Decision:** new `compose.native-server.yml` + `scripts/vnm-native-server.sh` for Linux server R&D. Uses `${VNM_GAMES_HOST_PATH:-${VNM_ROOT}/games}` (same `VNM_ROOT` as main `compose.yml`), mounted read-only at `/library` on supervisor and directly into game containers. **Auto-discovers** folders with `.sh` AND Ren'Py Linux runtime marker (`renpy/` or `lib/linux-*`), preferring script matching `lib/linux-x86_64/<stem>`. Windows-only builds and non-Ren'Py script folders excluded. Direct read-only mount eliminates per-game `copytree` staging and per-game volumes; saves stay on shared `/saves` volume under per-game subdirs.
- **Path handling rule:** supervisor passes `VNM_NATIVE_LIBRARY_HOST_PATH` (resolved **absolute host path**) to Docker API `volumes` for child containers — never container-internal paths unless identical bind target is mounted (`/library` matches in both). Script exports `VNM_GAMES_HOST_PATH` absolute path before `docker compose up`.
- **Rescan API:** `POST /api/games/rescan` + UI button; `/api/games` exposes `library` diagnostics (`exists`, `visibleFolders`, `linuxGamesFound`).
- **Runtime fix:** `entry.py` honors `GAME_DIR` and only sets `RENPY_SEARCHPATH` when dir exists with `.rpy` files (prevents fatal Ren'Py `os.listdir` crash when overlay volume not mounted).
- **Isolation:** dedicated compose project name `vnm-native-server`, container `vnm-native`, network `vnm-native-server-net`, volumes `vnm-native-server-*`, label `vnm.native.project=vnm-native-server`. Orphan cleanup and script `down` act ONLY on that label. Default bind on server compose is `0.0.0.0` for LAN intranet convenience (owner approved relaxed security for short-lived intranet tests); local PC `compose.native-local.yml` keeps `127.0.0.1` default and original staged-volume catalog untouched.
- **Branch policy unchanged:** stay on `feature/vnm-native`, do not merge to `main`.

### D22. Direct in-process X11 capture replaces ffmpeg x11grab pipe as default (2026-12-25) — Decided for R&D
- **Motivation:** built-in meter showed ~150–165 ms X-draw→screen tail even with WS RTT ~1 ms, jb ~0.1 ms, and ~6 ms NVENC. Suspected ffmpeg x11grab pipe backlog + independent capture clock.
- **Implementation:** `DirectX11VideoTrack` using core X11 `XGetSubImage` (libX11 via ctypes) into one preallocated malloc buffer on a dedicated single-worker thread, BGRA→yuv420p via PyAV `reformat` (identical libswscale BT.601 color as ffmpeg — verified luma red 81, white 235, black 16). Paces in `recv()` to fixed slots (skips missed slots, captures after sleep so pixels are fresh). Safe teardown (`executor.shutdown(wait=True)` before freeing buffer/XFree/closing Display). Chose `XGetSubImage` over XShm after MIT-SHM `BadAccess`/`BadValue` issues in container Xvfb — core X11 was already 5.75 ms at 720p / 14.9 ms at 1080p.
- **Config:** `VNM_VIDEO_CAPTURE=direct` default (compose + supervisor pass-through); `VNM_VIDEO_CAPTURE=ffmpeg` retains old pipe path; automatic ffmpeg fallback if direct init raises.
- **Measured A/B:** 720p `direct` medians 134.9/135.1 ms vs `ffmpeg` 152.0/168.6 ms (min 108.8 vs 135.5 ms); server capture+convert avg ~5.7–7.6 ms.
- **Key finding on remaining X→screen floor:** X→screen medians quantize on ~33 ms (1-frame) steps (80.4 ms post-reconnect best vs ~183 ms typical runs; min observed 35.2 ms). NVENC and capture are near-zero queue, so remaining variable latency is Chrome's WebRTC `<video>` post-jitter-buffer render queue depth (~3 frames = ~100 ms when queue ratchets up; `jitterBufferDelay` stays 0.1 ms because frames already left jitter buffer). Audio A/V-sync ruled out (D20 audio-off A/B). Next candidate if we pursue lower glass-to-glass further: testing Chrome receiver `track.contentHint` / render-queue control or WebRTC frame presentation behavior (do NOT touch `playoutDelayHint` — froze decode earlier). Game GPU OpenGL remains relevant for game-render CPU cost (D19) separately from this stream-tail metric.
- Branch stays `feature/vnm-native` (no merge to `main`).

### D23. `direct` XGetSubImage reverted from default after owner hover regression (2026-12-25) — Decided
- **Owner test on P40 server (`direct` build):** synthetic built-in benchmark improved — 720p X→screen g2g median **136 ms** (min 118.6, p90 153.2; prior ffmpeg run on server was 152.4 ms median) and 1080p median **152.2 ms** (min 120.5, p90 157.9; prior 166.4 ms). NVENC active (`h264_nvenc`), jb ~0.1 ms, ICE RTT 1 ms.
- **Real feel on server regressed:** owner reports 720p with `direct` feels distinctly less responsive on menu button hover ("now feels like 1080 does... very distinct lag behind... before on 720 it was within tolerance"). This outweighs the synthetic probe improvement.
- **Local hover A/B did not reproduce:** on Windows local PC 720p hover luma legs measured `direct` median 219 ms vs `ffmpeg` median 247 ms (direct faster locally, opposite of owner's server feel). Indicates `direct` + CPU-load/Xvfb scheduling interaction differs between Windows WSL2 and his Linux server, and the 48×48 X-draw probe metric does not predict game-hover responsiveness. Lesson (reinforcing D17): **acceptance gate for capture changes must be real game hover/click feel on target hardware, not only probe g2g.**
- **Decision:** revert default `VNM_VIDEO_CAPTURE` to **`ffmpeg`** across config.py, sessions.py, entry.py, and both compose files. `VNM_VIDEO_CAPTURE=direct` remains available opt-in via env without code edits. `DirectX11VideoTrack` code kept in tree for reference/isolated testing, not default path. Unit tests updated (21/21 passing).

### D24. `direct` capture default restored; VirtualGL EGL headless GPU OpenGL with safe fallback (2026-12-25) — Decided for R&D
- **`direct` default restored:** after D23 reverted to `ffmpeg`, the owner re-tested on the P40 server and found `ffmpeg` also felt chonky (720p g2g median 184.3 ms, WS RTT 2 ms). Earlier `direct` server numbers were 720p median 136 ms and 1080p 152.2 ms. Owner explicitly chose: "Let's stick with direct." Default `VNM_VIDEO_CAPTURE=direct` restored in `config.py`, `sessions.py`, `entry.py`, and both compose files; `ffmpeg` remains selectable via env.
- **Why GPU OpenGL (rendering) matters separately from NVENC (encoding):** on the P40 server NVENC worked (`h264_nvenc`, Python context ~206 MiB in `nvidia-smi`), but game OpenGL still rendered on Mesa `llvmpipe` CPU inside Xvfb — session container pinned at 399.67% CPU (`VNM_NATIVE_CPUS=4` cap), zero game process on GPU, `GPU-Util` ~1%. Moving GL rendering onto the P40 removes CPU rasterization from the game hot path and reduces frame production jitter.
- **Architecture choice — VirtualGL EGL back end compositing into existing Xvfb (`DISPLAY=:1`):**
  - Install official VirtualGL `3.1.5` `.deb` in `webrtc-runtime/Dockerfile` with pinned SHA256 `df3f7788ce41b182a47c0d298e5cd6d2d63579522cb41825970b7726e825485e`. No setuid binaries shipped, so `no-new-privileges:true` stays intact.
  - Launch game under `vglrun -d ${VNM_VGL_DISPLAY:-egl0} -c ${VNM_VGL_COMPRESS:-proxy}`. `egl0` selects VirtualGL's EGL device back end (`eglQueryDevicesEXT` — no headless Xorg/X11 3D display needed on a displayless Tesla P40). `proxy` is uncompressed X11 image transport on same-machine `DISPLAY` (default for `DISPLAY=:1`, set explicitly).
  - Keep Xvfb `:1` + Openbox as the 2D window surface: game window lands on Xvfb at 0,0, so `DirectX11VideoTrack` (`XGetSubImage`), XFixes cursor art, XTest input, and the responsiveness probe all keep working unchanged.
  - Env on VirtualGL-wrapped processes (probe + game only, not global): `__GLX_VENDOR_LIBRARY_NAME=nvidia`, `VGL_LOGO=0`, and `__EGL_VENDOR_LIBRARY_FILENAMES=/usr/share/glvnd/egl_vendor.d/10_nvidia.json` only when that glvnd ICD file exists (injected by NVIDIA Container Toolkit with `graphics` capability).
- **Probe-gated with automatic CPU fallback:** before game launch (when `VNM_GL_MODE=vgl`, default on `compose.native-server.yml`), run `vglrun ... glxinfo -B` with 20 s timeout. Accept GPU GL only if exit code 0 AND `OpenGL renderer string` is non-empty and not `llvmpipe`/`softpipe`/`swrast`/`software rasterizer`. Verified locally that VirtualGL can return `rc=0` while falling back to Mesa `llvmpipe` — exit code alone is insufficient.
  - If rejected/timed out, log full probe tail to container logs and run the game directly on Xvfb `llvmpipe` (still reporting actual `glxinfo -B` renderer). Set `VNM_NATIVE_GL_MODE=cpu` to skip probing entirely (default on local compose).
- **Observability:** `hello` WS message, container `/healthz`, and Tuning HUD stats line expose `glRenderer` and `glDetail` (HUD shows `GL: <renderer>` and `[<glDetail>]` on fallback), so server tests immediately show whether P40 GPU GL or `llvmpipe` is in use.
- **Verification boundary:** build, SHA256 check, `vglrun` presence, probe acceptance/rejection, default `direct`+`cpu` WebRTC session (bench 12/12, median 86.2 ms locally, 0 leftover containers on stop), and forced-`vgl` fallback session verified locally. Headless EGL on displayless Tesla P40 is only verifiable on the Linux server; unit tests 21/21 pass.
- Branch remains `feature/vnm-native` (no merge to `main`).

### D25. P40 GPU OpenGL verified on server; canvas direct-draw render mode for browser `<video>` queue bypass (2026-12-25) — Decided for R&D
- **P40 GPU OpenGL server verification (owner):** `glRenderer` = `Tesla P40/PCIe/SSE2`, `glDetail` = `VirtualGL -d egl0 -c proxy`. Session container CPU dropped from **399.67% → ~62.5%** (`docker stats` idle/menu). `nvidia-smi` field for graphics engine utilization is `utilization.gpu` (NOT `utilization.graphics` — doc/query typo corrected for owner). GPU util only 2–4% graphics / 1–3% encoder on menu is normal (P40 EGL menu draws trivially; NVENC is dedicated ASIC).
- **Remaining owner-observed lag is browser-side, resolution-independent:** after GPU GL, owner reports 720p and 1080p feel **identical** and `direct` feels about the same. Hover overshoot test (hover top button, flick to bottom, flick back to top → bottom hover triggers after pointer already back at top) still shows ~150 ms-class lag, though tolerable. Conclusion: server GL render CPU is solved; remaining tail is dominated by **Chrome's native `<video>` post-decode playback/presentation queue** (time-based frame queue, so resolution-invariant).
- **Decision — `MediaStreamTrackProcessor` → `<canvas>` direct draw (`renderMode: 'canvas'` default where supported):**
  - Pull already-decoded `VideoFrame`s via `new MediaStreamTrackProcessor({ track })` from the WebRTC video receiver track, `ctx.drawImage` onto `<canvas id="rtcCanvas">` and `frame.close()`. `<video>` has `srcObject = null` in canvas mode so Chrome's `<video>` media queue never receives/buffers video. Audio goes to `<audio id="rtcAudio">` (muted only via shared `rtcMuted` state; `<video>` muted in canvas mode).
  - **Drop-stale backpressure:** pump stores into `pendingFrame` (closing any previously un-drawn frame and counting `dropped`), drawing scheduled via a `MessageChannel` macrotask (avoids 4 ms nested `setTimeout` clamp) so already-queued frames coalesce to newest before draw. HUD shows `dropped stale` counter + `draw ms`.
  - **Layout/input/cursor parity:** `#rtcCanvas` uses exact same CSS box as `#rtcVideo` (`width:100%`, `height:calc(100vh - 62px)` / `100%` fullscreen, `object-fit: contain` — supported on canvas). `activeSurfaceBox()` feeds `getVideoScale()` and `rtcNormPos()` so input normalization, custom XFixes cursor art scale/hotspot, and cursor hiding work identically on both surfaces. Mouse/wheel handlers bound on both `#rtcVideo` and `#rtcCanvas`. Bonus: no native `<video>` overlay controls / click-to-pause surface on canvas (and fullscreen uses `#playerStage` wrapper).
  - **Secure-context limitation:** `MediaStreamTrackProcessor` is exposed only in secure contexts (HTTPS or `localhost`/`127.0.0.1`). On bare `http://<LAN-IP>` origins it is `undefined` → `supportsDirectCanvas` is false, default falls back to `'video'` and HUD renders note `[canvas needs https/localhost]`. Selecting `canvas` in Tuning also falls back cleanly.
  - **Tuning A/B toggle (`#tgRenderMode`) reconnects WebRTC on change** (`stopWebRTC(); startWebRTC(id)`), not hot-swap on same track. **Why:** hot-swapping `MediaStreamTrackProcessor` → `<video>` → `MediaStreamTrackProcessor` on the SAME WebRTC track caused severe degradation on return to canvas: g2g median **728.9 ms** (min 332.7, p90 981) and `keyFramesDecoded` jumped to **20** — Chrome's track sink/decoder adapter retains/queues state across sink attach/detach cycles. Clean WebRTC reconnect per mode change resets decoder/jitter/sink state and measured consistently.
- **Benchmark adaptation:** when canvas active, samples pixels directly via `ctx.drawImage(#rtcCanvas)` polled at ~250 Hz (`setTimeout 4`) and labels metric `X draw → canvas draw` (`renderMode: 'canvas'`) vs `X draw → screen` for `<video>` (note: canvas metric ends at browser canvas draw, excluding final compositor-to-panel vsync ~5–16 ms). Labels tail line `Est. tail after WS ack`.
- **Local loopback measurements (Windows Docker Desktop, Chrome, NVENC, direct capture, 720p, 24 samples all 24/24 ok):**
  - Fresh canvas #1 median **56.0 ms** (min 36.7, p90 61.6); canvas #3 after fresh reconnect median **58.6 ms** (min 35.4, p90 74.9). Repeat benches on same session stepped up by ~1 frame (~86.5 / 92.9 ms) with `dropped stale` still 0 (plateau from WebRTC jitter/compositor scheduling, not JS queue buildup).
  - `<video>` after fresh reconnect measured **52.6 / 52.4 ms** (min 45.6 / 50.9) in that run, vs **102.2 ms** median (min 84.8) in an earlier same-session run — confirming `<video>` numbers on this PC also depend on Chrome render queue plateau. Server real-hover A/B remains the deciding test.
- Clean teardown verified: stop session closes processor reader/cancels frames, `canvasRender.active=false`, 0 leftover game containers, audio continues in canvas mode (1 audio track, not paused, not muted).
- Unit tests remain 21/21 (Python suite unchanged by static UI change). Branch stays `feature/vnm-native` (no merge).

### D26. Server canvas results confirm fixed frame-count queue; 60 fps capture path validated locally (2026-12-25) — Decided for R&D
- **Owner P40 server canvas results (HTTPS, GPU GL active, NVENC, `direct` capture):**
  - 720p: X-draw→canvas-draw median **116.9 ms**, min 91.3, p90 125.5, max 126.9.
  - 1080p: median **116.7 ms**, min 94.7, p90 123.5, max 129.
  - WS RTT 1.1 ms, jb 0.1 ms, decode ~0 ms, ICE RTT 1 ms. Variance is now **very tight (~9 ms p90−median spread)** vs prior `<video>` 33–100 ms jumps — Chrome `<video>` render-queue ratcheting eliminated.
- **Owner perceptual verdict:** 50 ms is within human tolerance; cutting ~50 ms while still >100 ms is only marginal perceptually. At 1080p canvas it looks good and is "still reasonably responsive." Do NOT treat incremental ~20–30 ms reductions above 100 ms as wins.
- **Key observation — frame-count hypothesis:** server canvas latency **116.7 ms ≈ 3.5 × 33.33 ms (3.5 frame intervals at 30 fps)**. Consistent across 720p and 1080p → fixed-depth frame pipeline (jitter buffer/decoder/frame cadence), not ms-bound compute. Prediction: at 60 fps capture (16.67 ms interval), same frame-count depth should cost ~half the ms.
- **Local 60 fps validation (`VNM_NATIVE_GAME_FPS=60` passed to supervisor env — existing knob flows into `GAME_VIDEO_FPS`, capture FPS, encoder framerate, and initial `game_fps` interval file; no code change needed):**
  - Canvas 60 fps fresh session: **median 39.5 ms, min 22.1 ms, p90 45.0 ms, max 130 ms** (one outlier sample), 24/24 samples ok.
  - `<video>` 60 fps on fresh reconnect: median 66.1 ms (min 39.6, p90 85.2).
  - Stream health at 60 fps: `fps 60.1`, `jbDelayMs 0`, `decodeMs 0.01`, `dropped 0`, `freezeCount 0`, `pli 0`, NVENC active, ~13.3 Mbps at 16 Mbps cap, canvas `drawn` tracked ~60 fps (`671` frames over ~11 s window). Clean stop with 0 leftover game containers.
- **Decision:** 30 fps stays default (`VNM_NATIVE_GAME_FPS` default 30 unchanged) for broad compatibility; **60 fps via env override is the recommended next server experiment** to chase <50 ms hover latency now that GPU GL and NVENC have headroom: `VNM_NATIVE_GAME_FPS=60 bash scripts/vnm-native-server.sh up`. For 1080p60, also raise session bitrate to ~16–20 Mbps if motion softens (restart-scoped Bitrate slider). Watch server `capture+convert` log avg for `direct` at 1080p (~15 ms isolated earlier — close to 16.7 ms frame budget; if tight, 720p60 or `VNM_NATIVE_CPUS` bump helps).
- Branch stays `feature/vnm-native` (no merge).

### D27. Three discrete latency plateaus (50/80/118 ms) traced to whole-frame buffer steps; real capture-time RTP PTS fix (2026-12-25) — Decided for R&D
- **Owner observation (before 60 fps):** initial game boot canvas bench ~118 ms; switching to video mode dropped to ~78 ms; switching back to canvas dropped to ~53 ms; subsequent tests bounce among ~118, ~80, ~50 ms. Perceptually 50 ms is "absolutely fine", 80 ms is passable, and microfluctuations of source uncertain.
- **Interpretation — frame-count quantization, not network noise:** the three clusters (~53, ~80–85, ~117–119 ms) are separated by **~33 ms = 1 frame interval at 30 fps** — i.e. 0, 1, or 2 extra buffered frames in the pipeline. Switching render mode (which reconnects WebRTC) re-rolls which integer frame-buffer operating point Chrome's WebRTC jitter/playout estimator settles on; neither mode is inherently always faster (locally we measured fresh `<video>` at 52.4 ms and fresh canvas at 56–58 ms, plus `<video>` at 102 ms and canvas at 117 ms on other runs).
- **Sender-side timestamp defect found & fixed:**
  - `aiortc` 1.18 `rtcrtpsender.py` maps RTP timestamps **directly from `enc_frame.timestamp`** (`origin + frame.pts`), while RTCP Sender Reports map `time.monotonic()` (real wall clock) to that RTP timestamp.
  - `DirectX11VideoTrack` previously set `yuv.pts = self._pts; self._pts += 3000` — a rigid per-emitted-frame counter that **did not advance on skipped real-time slots** (`now > _next_deadline + _interval`) or asyncio sleep overshoot. A 67 ms real capture gap got stamped as 33 ms of RTP time (or vice versa), feeding Chrome's playout-delay / NTP-to-RTP estimators contradictory capture-vs-arrival timing.
  - Fix: `_capture_and_convert` records `t_snap = perf_counter()` when `XSync` finishes; `recv()` sets `yuv.pts = round((t_snap - _t_origin) * 90000)` with strict monotonic guard (`> last_pts`), `time_base = 1/90000`. `CrispH264Encoder` `codec.time_base` set to `Fraction(1, 90000)` (instead of `1/VIDEO_FPS`) so PyAV/NVENC never rounds input PTS to whole 1/fps ticks (`codec.framerate` still `VIDEO_FPS`). `RawVideoTrack` (ffmpeg fallback, non-default) left unchanged (self-clocked by ffmpeg).
- **Verification of PTS fix:**
  - Isolated runtime test with Xvfb + `DirectX11VideoTrack.recv()` and injected 120 ms stall: max deviation of PTS timeline from wall-clock deltas after accounting for constant ~15 ms post-snapshot convert offset was **1.03 ms**, strictly monotonic.
  - Real compose session with NVENC: `hello.encoder = "h264_nvenc"`, `time_base=1/90000` accepted cleanly by PyAV/NVENC; 29.9 fps, 296 canvas draws in ~10 s, 0 stale drops, 0 WebRTC frame drops, 0 freezes, 0 PLI (5 periodic GOP keyframes), 0 leftover containers on stop.
- **Honest limit (did NOT eliminate plateaus alone):** local 30 fps session on a single connection still stepped across repeated benchmark runs (canvas medians 67.3 → 100.4 → 119.2 ms) despite wall-accurate sender PTS and `jbDelay` ~0. So Chrome's receiver-side playout/frame-buffer operating point still ratchets independently of sender timestamp jitter. Keep the PTS fix because truthful RTP timestamps are correct regardless (eliminates contradictory sender/RTCP timing), but **do not claim it fixes the 50/80/118 roulette**. Next real lever for those steps on server: test this build on P40 alongside `VNM_NATIVE_GAME_FPS=60` (at 60 fps each 1-frame step is 16.7 ms instead of 33.3 ms, compressing plateau spacing to ~33–50 / ~50–67 / ~67–84 ms).
- Branch stays `feature/vnm-native` (no merge).

### D28. Why the 31 ms probe metric understated felt hover lag; full latency decomposition & real-hover meter (2026-12-25) — Decided for R&D
- **Owner pushback on 60 fps server numbers:** X-probe canvas g2g reported median **31.4 ms** (720p, 61.1 fps) and **53.2 ms** (1080p, **48 fps** — not 60), yet subjective hover still felt higher than 31–50 ms ("There's no way this amount of lag is only 31-50ms").
- **Root cause of metric gap — X-window probe bypasses the game:**
  - The X-probe (`ResponsivenessProbe`) is a separate 48×48 override-redirect X window painted directly via `XFillRectangle` on Xvfb. It never passes through SDL/X11 input delivery, Ren'Py's `interact` loop, our `.rpy` `draw_screen` FPS-cap sleep, OpenGL rendering, or VirtualGL's EGL render/readback/XPutImage into Xvfb.
  - Probe also ends at **`<canvas>` draw** in browser memory (excludes final Chrome page composite + monitor vsync, ~10–16 ms).
- **Controlled decomposition (same AC session, measured 3 ways):**
  1. **Pure in-container `XTest` motion → Xvfb root button pixels change** (no browser, no stream; measured via `docker exec` XGetImage strip polling on verified menu button coords `nx≈0.09`): **39.4 / 45.3 / 52.1 / 60.8 / 71.6 ms** (median **~52 ms** at 30 fps game cap — 1–2 paced game frames + render + VirtualGL blit).
  2. **X-probe benchmark** on that session varied by plateau: 151.8 ms on one run, 118 ms on another, 66.9 ms on another.
  3. **Browser real input → button highlight on `#rtcCanvas`:** median **~190 ms** when X-probe was 151.8 ms (numbers sum: ~52 ms pre-Xvfb + stream tail), and **171–174 ms median (min 145.7)** via new UI meter when X-probe was 118 ms — difference **~53 ms**, matching in-container game paint time. `medianFramesDrawn` at reaction was **5 frames** (5 × 33.3 ms ≈ 167 ms at 30 fps — clean cross-check).
- **Reconciliation with owner 60 fps server experience:** real input→canvas at 60 fps ≈ X-probe (31–53 ms) + game loop/render/VirtualGL before Xvfb (~25–45 ms at 60 fps cap) ≈ **~60–95 ms**, plus ~10–16 ms screen composite → **~70–110 ms to screen**. That explains both why 31 ms X-probe didn't feel like 31 ms and why subjective feel was "passable, around 80 I can drive the lag". (Note: a prior exploratory local hover script sampled `nx=0.5` which hit AC's central character idle animation rather than menu buttons on left at `nx≈0.09`; corrected by screenshot verification. Lesson: always verify visual target coordinates with a screenshot.)
- **Why 1080p only reached 48 fps at 60 fps target (measured on idle Xvfb 1920×1080):**
  - `XGetSubImage+XSync` alone: **12.79–13.19 ms** avg (8.3 MB BGRA X11 socket copy).
  - `from_ndarray` + `reformat` BGRA→yuv420p: **1.83–2.04 ms** (`ascontiguousarray` is zero-copy view since `bytes_per_line == width*4`).
  - Total existing `_capture_and_convert` wall avg: **16.10 ms on an IDLE Xvfb** vs **16.67 ms** 60 fps frame budget. With VirtualGL `proxy` also pushing 8.3 MB frames into the same single-threaded Xvfb server via X11, `XGetSubImage` exceeds 16.67 ms on a fraction of frames → missed slots → effective ~48 fps. At 720p total capture is ~5.4 ms → easily sustains 60 fps (61.1 fps). Xvfb X server serialization is the structural 1080p60 ceiling for X11 root capture.
- **New Tuning tool: `Measure real hover response (5x, use cursor)` (`measureRealHover`):**
  - Uses saved `lastRtcPointer` from mouse over `#rtcCanvas`/`#rtcVideo` (so clicking the Tuning button doesn't lose the target point) or explicit `measureRealHover(5, {nx, ny})` (`window.__vnmMeasureRealHover`).
  - Parks remote pointer aside via direct WS input, samples baseline luma mean/std of a strip at target point, sends direct WS `mousemove` to target, and detects onset (`> max(2.5, 6*std)` for 2 consecutive polls). Reports median/min/max ms, median video frames drawn before visible (canvas mode), and explicit label that it **includes game loop + FPS cap + render + stream + draw** (excludes only final screen vsync). Works in both canvas and video render modes; does not conflict with X-probe bench.
  - Verified locally via Playwright on AC Chapter Select (`nx 0.09, ny 0.615`) and New Game (`ny 0.548`): 5/5 legs each, cursor position and explicit coords both work, clean stop with 0 leftover containers. Pure frontend change in `static/index.html` (supervisor serves it; game runtime unchanged).
- Branch stays `feature/vnm-native` (no merge).

### D29. Video-mode audio track routing bug fix (caused silent `<video>` AND altered `<video>` A/V pacing) (2026-12-25) — Decided for R&D
- **Owner report:** on server, 1080p felt "definitely more responsive on video mode than on canvas mode, but the audio drops out, so maybe that's why". Also owner did not see the `Measure Real Hover Response` button and noted canvas `drawImage` hook still counts ~48 fps max at 1080p.
- **Bug found in D25/D26 canvas audio refactor:** `pc.ontrack` added video tracks to `mediaStream` (used by `<video>` in Video mode) and audio tracks ONLY to `audioStream` (used by `<audio id="rtcAudio">` in Canvas mode). In Video mode `<video>`'s `srcObject` (`mediaStream`) therefore had **0 audio tracks** → audio dropped out in Video mode, AND Chrome's `<video>` played with **no audio track for A/V sync** (which can change Chrome's `<video>` presentation behavior — confounding Video vs Canvas comparisons!).
- **Fix:** `pc.ontrack` now adds every incoming track to `mediaStream` and audio tracks to `audioStream`. Verified in Chrome via Playwright switching Canvas → Video → Canvas through the Tuning `#tgRenderMode` select:
  - Canvas: `<video>` `srcObject === null`, muted, hidden; `#rtcAudio` has **1 audio track**, `paused=false`, `muted=false`.
  - Video: `<video>` has **1 video + 1 audio track**, `muted=false`, `paused=false`, visible; `#rtcAudio` paused with `srcObject=null`, muted (no double audio).
  - Canvas again: restored 1 audio track on `#rtcAudio`. Clean stop with 0 leftover game containers.
- **Why button was missing on server + prevention:** `/` already sends `Cache-Control: no-store`, so missing button meant server supervisor container was still running an older image (pre-`d001680`, e.g. supervisor never rebuilt or compose reused old image). Added explicit `docker build -t vnm-native-supervisor:local ./services/vnm-native` to `scripts/vnm-native-server.sh` `up` before compose up, and added a visible build stamp in Tuning header: **`(UI 2026-12-25-r2 · audio+realhover)`** so owner can visually confirm which UI build is loaded (and `grep` container `/app/static/index.html`).
- Branch stays `feature/vnm-native` (no merge).

### D30. Retracted/removed the luma-threshold real-hover meter; keep only deterministic X-window probe (2026-12-25) — Decided
- **Owner server test of D28's `measureRealHover`:** reported `1/5 legs`, median 925.8 ms (55 frames drawn), and on another run a minimum of **3.5 ms**. Owner verdict: "it doesn't even kind of work." Owner also judged latency chasing as potentially "chasing our tail".
- **Why it failed (and why my local validation missed it):**
  - Locally AC's main menu button patch happened to be a **uniform solid-color fill** with instant +37 luma swap and near-zero noise — an ideal case for a luma threshold. On real play/scenes with subtle hover visuals or background motion, a 2.5–8 luma mean threshold produces:
    - False positives at ~3.5 ms from normal frame-to-frame codec noise/animation (physically impossible round-trip latency), and
    - False negatives on subtle hover changes → legs time out at 1000 ms.
  - **Methodology bug I made:** timed-out legs (`onsetMs === null`) were **excluded from the median** (`if (onsetMs !== null) legs.push(...)`), so 1 noise-triggered 925 ms leg among 4 failures was reported as `median 925.8 ms`. Never drop failed trials silently from latency statistics.
- **Decision:** removed `measureHoverBtn`, `measureRealHover`, `realHoverResult`, and `lastRtcPointer` tracking from `static/index.html`. Renamed remaining deterministic benchmark button/labels to **`Run stream-latency benchmark` / `Stream tail (X-window draw → ...)`** so it is never confused with full click-to-eye hover latency (it measures X-server probe paint → browser draw/callback, bypassing the game loop). Kept the separate, reproducible fact from D28 (measured via container-side XGetImage): game loop + render + VirtualGL adds roughly **~40–70 ms before Xvfb** on top of stream tail.
- Kept fixes intact: D29 audio track fix (verified again post-removal: `<video>` has 1 audio track unmuted in Video mode) and visible Tuning build stamp updated to **`(UI 2026-12-25-r3 · audiofix)`**. Verified locally: probe bench 12/12 ok (52.1 ms median local), bad button absent, clean stop with 0 leftover containers. Unit tests 21/21 pass.
- Branch stays `feature/vnm-native` (no merge).

### D31. Default render mode set to `video`; Phase 1 latency micro-chasing paused by owner (2026-12-25) — Decided
- **Owner verdict:** pretty sure **Video mode** is better (now that D29 fixed audio on `<video>`); comfortable with current performance; uncertain how much more could be squeezed and questioning whether building a purpose-made Ren'Py benchmark game is worth it.
- **Decision on synthetic Ren'Py benchmark game:** **not worth building for latency tuning.** It would re-measure (a) the stream segment already measured deterministically by the X-window probe (`runResponsivenessBench`) and (b) the Ren'Py loop/FPS-cap/render segment already measured directly via container-side `XTest` → `XGetImage` (~40–70 ms before Xvfb at 30 fps cap). Additionally, a clean synthetic benchmark lacks real games' modified-engine quirks, shader load, and animated backgrounds, introducing benchmark-game bias. Real hover/click feel on actual games is the accepted oracle.
- **Default change:** `liveCfg.renderMode` default changed from `canvas`-if-supported to **`'video'`** across the board (fresh page load starts in `<video>` mode with audio unmuted on `<video>`). Canvas remains selectable live in Tuning `Render mode` dropdown (reconnects WebRTC cleanly; HTTPS/localhost required for `MediaStreamTrackProcessor`). Tuning build stamp set to **`(UI 2026-12-25-r4 · videodefault)`**.
- **Realistic remaining latency ceiling (why micro-chasing was paused):** real input-to-hover currently lands ~80–120 ms class (passable to comfortable per owner). Theoretical realistic floor for 30 fps WebRTC media path on real game frames is ~60–90 ms (~1 frame capture slot + encode + jitter buffer/decode + composite + game loop). Getting reliably below ~50 ms at 1080p would require structural replacements, not incremental tuning:
  - Replacing WebRTC's media/jitter-buffer pipeline with custom RTP transport + WebCodecs low-latency decode (re-implementing congestion control, packet loss recovery/FEC/NACK, A/V sync — weeks of R&D with new failure modes), and
  - Replacing Xvfb root X11 capture (16.1 ms wall avg at 1080p idle — already near 16.7 ms 60 fps budget) with a non-X11 compositor/framebuffer capture path.
  - Also VirtualGL `proxy` copy overhead at 1080p60 caps effective game/capture fps around ~48. None of these have favorable time-to-return at owner's current comfort level. Revisit only if remote WAN play later proves intolerable.
- **What Phase 1 R&D proved valuable (keep regardless of latency tuning):** native Linux execution of games whose `web_build` fails or is non-viable (e.g. modified-engine Ren'Py 7.4.4 AC); Tesla P40 GPU OpenGL via VirtualGL EGL (`glRenderer = Tesla P40/PCIe/SSE2`) cutting container CPU ~400% → ~62%; NVENC H.264 + music-mode Opus streaming with stable zero-lookahead IDR behavior; per-session server saves; isolated container/network/volume boundaries from `vnm-api`/`vnm-ui`; direct X11 `direct` capture default with `ffmpeg` fallback.
- Verified locally on fresh load (no manual switch): `liveCfg.renderMode === 'video'`, `<video>` visible/unpaused with 1 audio track and `muted=false`, `<audio>` paused, benchmark 12/12 ok (median 69.9 ms local), opt-in switch to canvas works with 1 audio track on `<audio>`, clean stop with 0 leftover containers. Branch remains `feature/vnm-native` (unmerged, PR #4 open; owner decides next steps).

## Rejected (do not re-propose as default architecture)

### R1. Layer 3 pre-publish headless browser smoke test gate — Rejected
Owner judged pre-publish automated browser smoke testing between packaging and publishing ("Layer 3") to be "probably insane" for this project. Do not add an automated browser playthrough gate to the build pipeline. (Using Playwright/browser manually for one-off verification and tests is fine and separate.)

### R2. Selkies / Sunshine+Moonlight as primary streaming stack — Rejected
See D2.

### R3. Running native game processes inside `vnm-api` or `vnm-builder` — Rejected
See D6.

### R4. Rebuilding/patching Ren'Py 7.4 WASM toolchain to support video — Rejected
See D11.

### R5. Offline native play / native-offline-to-web save merging — Rejected (owner never used offline play)
Native saves are per-user server-side directories. Web and native saves are not expected to merge offline.

### R6. Custom Ren'Py scene-graph / display-driver interpreter socket — Rejected by owner
Idea: hook Ren'Py's renderer/display driver in-container and serialize scene graphs or draw commands to re-render natively in browser. Owner rejected: engine-version dependent (Ren'Py 7.4 vs 8.5 internals differ), high complexity for low return over time-cost metric (D10). Keep X11/Pulse capture transport-agnostic.

### R7. TURN/coturn relay for loopback-only prototype — Rejected
With `external-ip=127.0.0.1`, Docker loopback UDP NAT produced asymmetric endpoint tuples (peer reflexive pair checks failed or only worked intermittently depending on container network mode), and Docker does not publish ports on `internal: true` networks. Direct loopback UDP port publishing + SDP host-candidate rewrite (D13) is simpler and needs zero TURN daemon.

## Proposed defaults (pending owner confirmation during implementation)

- **P1. Process-group kill + read-only container rootfs instead of Docker restart per switch:** supervisor inside `vnm-native` kills the whole process group (`killpg`) on stop/switch and uses per-session tmpfs `HOME`/`TMPDIR`, so switching games does not require Docker socket access to restart the container. Validate no zombie processes in Phase 0.
- **P2. Short-lived stream ticket exchanged for an HttpOnly cookie scoped to `/native-stream/`:** needed only if VNoctis's current JWT lives in `localStorage` (`Authorization: Bearer`) and therefore does not automatically accompany `<iframe>` or nginx `auth_request` requests. Check `useAuth.jsx` and API auth middleware first; prefer existing HttpOnly cookie if one already exists.
- **P3. Native saves in a dedicated bind/volume (`/saves` or `data/native-saves/...`):** keep mapping to VNoctis save metadata so existing backup/export tooling can cover them.
- **P4. Optional Compose profile for `vnm-native`:** allow deployments that only want `web_build` to skip running `vnm-native`. Owner's deployment will enable it.

## Open questions (for post-Phase 0 integration, after owner evaluates prototype)

1. **VNoctis auth transport for iframe/WebSocket:** when integrated into `vnm-ui`/`vnm-api`, confirm `useAuth.jsx` JWT storage (localStorage Bearer token) and exchange short-lived stream ticket for an HttpOnly cookie scoped to `/native-stream/` (P2) or use `auth_request` with subrequest header.
2. ~~KasmVNC packaging source~~ — **resolved for prototype:** official Docker Hub image `kasmweb/core-ubuntu-jammy:1.16.0` works cleanly on Windows Docker Desktop; reuse for Linux server (test on Ubuntu host).
3. ~~Save directory semantics~~ — **resolved default:** per-user subfolder `/saves/<userId>/<gameId>` via `--savedir`, pre-created and `chown`ed to UID 1000 (`kasm-user`). Confirmed AC writes saves there and reloads them in a fresh container after stop/relaunch.
4. **Viewer vs admin permission to launch native sessions:** when integrated, builds are admin-only; should viewers be allowed to start native-stream sessions (like playing web builds), or admin-only initially?
5. **Idle disconnect timeout:** prototype default is 900 s (15 min) with **zero active WebSocket viewers** (`VNM_NATIVE_IDLE_TIMEOUT_SECONDS`). Confirm desired value before server deployment.

### D32. Milestone B1 objective bench suite implemented; `loopRtt` deferred to B2 (2026-12-25) — Decided for R&D

- **Shipped in B1** (`services/vnm-native/src/bench.py`, `static/bench.js`, supervisor routes under `/api/bench/...`, `entry.py` `ping`/`pong`):
  - `wsPing`: WebSocket `ping`/`pong` round trip on browser clock only (no X paint, 20 samples + 2 warmup default, 1 s timeout cap, sequential ~150 ms spacing so it does not self-congest).
  - `xTail`: existing deterministic X-window override-redirect probe, labelled explicitly by endpoint `metricKind` (`xToVideoCallback` vs `xToCanvasDraw`). Compare refuses numeric deltas when `metricKind` differs or either side had timeouts/incomplete samples (`delta n/a`), preventing survivorship-bias false wins.
  - `streamHealth` + Docker one-shot stats (`containerCpuPctAvg`) and container log `capture+convert` averages. Note `capture+convert` only logs every 150 frames, so short cases may report `null` there.
  - Grouping: cases sharing `{resolution, gameFps, bitrateMbps}` share one game container launch and switch render mode by reconnecting the bench WebRTC stream. Preview `<video>` is locally `muted` while keeping the audio transceiver alive so server audio encode cost matches real sessions.
  - Persistence: server writes `/bench-data/runs/<id>.json` + `index.json` atomically after **every case** (named volume `vnm-native-server-bench` on server, `vnm-native-bench-local` locally). Run status left `running` after a supervisor crash is reconciled to `interrupted` on startup. Failed PUTs queue in browser `localStorage` with a manual Retry bar. Retention default 300 runs (`VNM_NATIVE_BENCH_MAX_RUNS`), `pinned` runs exempt from pruning.
  - Dedupe/import: `_content_hash` excludes volatile keys including `id` (excluding `id` prevents infinite new-copy duplication when re-importing a server's own export). Self-export re-import verified `{"imported":0,"skippedDuplicates":7}`.
  - WAN readiness knobs (not yet live-tested from remote location): per-session `gameFps` on `POST /api/sessions`, and optional fixed UDP port pool `VNM_NATIVE_UDP_PORT_RANGE` (`lo-hi`, span ≤1024, collision-retry) paired with `VNM_NATIVE_ADVERTISE_IP` and router UDP forward.
  - Self-validation fault injection: `entry.py` supports `VNM_BENCH_TEST_LAG_MS` and `VNM_BENCH_TEST_DROP_PCT` on `ping` handling (no X paint); supervisor passes them into game containers **only when set in supervisor env** (absent by default, unit-tested). On local 720p video: 150 ms lag → `wsPing` median **153.1 ms** (20/20 ok); 150 ms + 40% drop → median **153.0 ms** (13/20 ok, 7 timeouts, `p95AllCapMs` **1000 ms**).
- **B1 bugs caught by live Playwright smoke (not unit tests):** initial bench client never called `setRemoteDescription` on `answer` and never loaded `/api/health` `iceServers` (fixed in `connectBenchStream`). Local B1 smoke measured video `xToVideoCallback` median 35.5 ms (12/12) and canvas `xToCanvasDraw` 49.9 ms (12/12) on Windows loopback; 0 leftover game containers after runs. **Server P40 and remote WAN runs were NOT executed here.**
- **B2 still open:** `loopRtt` in-game loop probe (Ren'Py Python timer posting timestamps over the existing WS bridge to separate pre-Xvfb game time from stream tail) and scripted multi-machine result aggregation. Boundary unchanged: never modify Ren'Py engine internals or `aiortc` congestion control.

### D33. Visual game-readiness gate before bench probes (2026-12-25, bench UI `b1.4`) — Decided

Owner observed the flashing probe rectangle finishing before game graphics appeared. Root cause verified in code:
- `entry.py` sets `session_state.ready = True` immediately after `create_subprocess_exec` spawns the game process, so supervisor `status="running"` (~5.2 s) means only "Xvfb/audio/aiortc stack up and child spawned", not "Ren'Py reached menu" (AC loads 1,666 `.rpyc` files first).
- `connectBenchStream` resolves on `videoWidth > 0`, which is true on initial black boot frames, and the only settle was a flat 2.5 s. With small sample counts `xTail` ran entirely on a black Xvfb desktop (override-redirect probe window needs no game rendering); earlier run `min` values of ~25–28 ms were black-screen pipeline-only samples.

Decision: add `waitForGameVisualsReady` in `bench.js` — mean luma on a 32×18 downsampled canvas, requiring `luma > 12` on 3 consecutive 400 ms samples (120 s timeout), then 4 s post-ready settle before `wsPing`/`xTail`. Luma is strictly a **precondition gate**, not a latency measurement (D30 boundary preserved). Readiness result saved in `streamHealth.visualReady` and timeout flagged in `flags.visualsReadyTimeout` (never silently treated as clean). Also in `b1.3`: optional `skipSplash` (`RENPY_SKIP_SPLASHSCREEN=1`, Ren'Py built-in `00start.rpy` check verified in AC's 7.4 source) skips `splashscreen` (AC's `call screen content_warning`) straight to main menu; default `true` in bench UI, `false` on raw `POST /api/sessions`. Live local AC verification: gate waited 5.74 s post-connect (`meanLuma` 118.6), `xTail` min 41.9 ms (median 55.8 ms), probe-start screenshot confirmed main menu on screen.

### D34. vnm-native R&D verdict and pause: feasible and technically sound, long-term ROI judged middling by owner (2026-12-25) — Owner decision

#### Final technical findings (measured with Milestone B1 bench suite on P40 server, Another Chance, real animated main menu after D33 gate + `skipSplash`)

- **LAN baseline (`b1.4`, `server-full-b1.4` export, `wsPing` ~1.2–1.5 ms, ICE RTT ~1 ms):**
  - Canvas stream tail (`xToCanvasDraw`, Xvfb paint → canvas draw): **720p60 30.1 ms median** (p95 43.1 ms, 60.0 fps delivered, ~109% container CPU, 0 drops/PLIs); **1080p30 49.4 ms** (p95 60.7, locked 30 fps, ~109% CPU); **1080p60 49.0 ms** (only ~49.9 fps delivered — X11 `capture+convert` ~15.6–15.9 ms/frame against 16.67 ms budget; ~187% CPU).
  - `<video>` stream tail (`xToVideoCallback`): 50.3 ms (720p60) to 98.7 ms (1080p60). Under real menu motion (NVENC hitting 12–16 Mbps vs ~0.5 Mbps on black screens) Chrome's `<video>` jitter buffer inflated to **24–49 ms** vs **~9–11 ms flat on canvas**. Explains why `<video>` can look smoother in passive motion while feeling laggier for hover input, and why canvas is preferable for responsive streaming.
  - Methodology lesson (D33): before the visual readiness gate, first cases per group measured black boot screens; adding luma precondition gate + `RENPY_SKIP_SPLASHSCREEN` made `scenario:menu` repeatable and honest. Earlier `b1.1`/`b1.2` runs are considered boot-contaminated.
- **Cellular WAN runs from Android phone (Chrome 159 mobile, direct non-relayed UDP `prflx/host`):**
  - Required **forwarding UDP 40000–40007 on both NAT layers** (owner confirmed double NAT; single-router forward failed with `state=failed`, `tcpdump` empty on server). Initial port-forward attempts with `advertise_ip` literal public IP failed locally because router lacks UDP NAT hairpin; leaving `advertise_ip` blank (Host-header domain in SDP candidate) worked in Chrome.
  - **12 Mbps stream over weak cell:** intermittent radio bursts (`wsPing` p95 122–234 ms, ICE RTT max **633–680 ms**) caused bufferbloat (`jb` 236–403 ms) and PLI keyframe storms (23–30 PLIs), with 4/24 and 8/24 timeouts on worst cases (`p95AllCapMs` 2500 ms exposed the loss honestly). In clean radio windows later cases held 0 timeouts.
  - **4 Mbps 720p/1080p30 canvas (`cell-4mbps` export):** completely eliminated instability (**24/24 ok, 0 timeouts, 0 PLIs, 0 drops, 0 freezes**, `iceRttMax` **68–69 ms**, `wsPing` median ~55–59 ms) **but stream-tail medians barely improved** (213.7 ms at 720p30, 181.4 ms at 1080p30 vs ~188 ms at 1080p30 12 Mbps clean window). Remaining mobile tail is dominated by fixed pipeline cost: ~55 ms RTT (~28 ms each way), phone decode **~14–20 ms/frame** (vs 0.5–0.7 ms on desktop), ~50–100 ms canvas jitter buffer + 30 fps (33 ms) frame-slot quantization. Clean-network **720p60 canvas** on cell reached **154.8 ms** median stream tail (24/24) at the cost of ~13 ms/frame decode and higher phone battery/heat load.
  - Anecdotal mobile play test by owner matched data: 720p30 "quite playable", 1080p30 occasionally lags out without dying — consistent with phone decode load (~20 ms/frame at 1080p) + cell bursts inflating jitter buffer, against a ~230–260 ms input-to-visible budget on touch controls.

#### Strategic verdict and decision (owner's words, recorded plainly)

- Feasibility is **not** the open question: native container streaming (Xvfb + OpenGL/VirtualGL on P40 + NVENC + aiortc + browser video/canvas + WebSocket input + persistent per-user saves) works on desktop and phone browsers, over LAN and over real cellular WAN with both-NAT UDP forwards. Owner's assessment: **"We crossed the threshold of sanity for this project. This is very doable, if not legitimately smart. It only barely beats the can we do a thing / should we do a thing barrier."**
- The practical alternative for owner personally at fixed locations is **native local installs with Syncthing-symlinked save folders synced per game to each location** — zero stream latency, native rendering/resolution, no GPU/CPU streaming load, and free to set up for someone with owner's infrastructure. Syncthing/local install is **not realistic on phone**, which is the one place native streaming uniquely helps.
- On personal return for effort, owner judged: **"worth it to even me in the long run... who knows middling at best, probably."** Phase 0/1 R&D cost was mostly infrastructure learning (GPU OpenGL via VirtualGL, NVENC tuning, WebRTC pacing/jitter behavior, X11 capture bottlenecks) — useful knowledge, but not a strong argument to keep building product surface area around native streaming right now.

**Decision — pause `vnm-native` R&D and keep it off `main`:**
1. **Do not merge PR #4 (`feature/vnm-native` → `main`)** unless owner explicitly approves it in a future forward-looking discussion. Leave PR #4 open or close it later at owner's direction; never rebase/force-push/delete branch without approval.
2. **Freeze feature work on `vnm-native`.** Unimplemented ideas explicitly **parked and unapproved**: B2 `loopRtt` game-loop probe, launch UI resolution/FPS/bitrate selectors, TURN-over-VPS or Tailscale transport integration (and TURN `iceServers` wiring in `entry.py` + SDP relay candidate preservation), UPnP auto port mapping, mobile bitrate-adaptive logic, and integration into `vnm-api` / `vnm-ui` / VNoctis JWT auth. Note that `main` is already clean: `vnm-native` is a standalone compose stack (`compose.native-server.yml`) and touches neither `vnm-api`, `vnm-ui`, nor `vnm-builder`. (SDK management and web preflight branches were merged to `main` separately earlier and are independent successes.)
3. **Parking-lot questions for the future forward-looking conversation (not decided now):**
   - Does `vnm-native` have a narrow niche worth keeping (e.g. phone-only play of non-web-buildable games, or a manual per-game fallback alongside standard `web_build` + Syncthing saves), or should it stay an archived R&D branch?
   - If kept: deploy via Tailscale (zero router forwards, phone app required) vs TURN on a small VPS (zero router forwards, browser-only, +10–25 ms relay hop) rather than double-NAT manual port forwards; mobile default profile 720p30 canvas at 4–6 Mbps (reliability) vs 720p60 canvas at ~12 Mbps (responsiveness).
   - How saves relate between Syncthing-synced local native installs and server-side `/saves` native container saves (they would not merge automatically today).

#### Operational notes for owner's server checkout (left on `feature/vnm-native` at pause time)

- Native R&D supervisor is a **separate container** (`vnm-native`, image `vnm-native-supervisor:local`) from main VNoctis services. The server git checkout for `vnoctis` was on `feature/vnm-native` and held temporary `.env` entries (`VNM_NATIVE_UDP_PORT_RANGE=40000-40007`, strong `VNM_NATIVE_LOCAL_TOKEN`) plus **manual UDP 40000–40007 port forwards on both NAT devices**.
- Supervisor holds `/var/run/docker.sock` and is exposed on HTTPS `ren-bench.ghostsserver.com` — if left running for casual use, keep the strong token set (never default `vnm-native-local-dev`).
- Clean teardown from branch checkout: `bash scripts/vnm-native-server.sh down` (removes supervisor and all native game containers; preserves named volumes for saves and bench runs — only delete volumes explicitly if owner wants data gone). Then remove the temporary UDP 40000–40007 forwards on both routers if not needed.
- **Important before switching server's repo checkout off `feature/vnm-native` (e.g. back to `main`):** run `bash scripts/vnm-native-server.sh down` first — `compose.native-server.yml` and `scripts/vnm-native-server.sh` exist only on this branch, and removing them from the working tree while containers are running makes cleanup awkward (`docker rm -f vnm-native` plus stopping labeled game containers is the fallback).

### D35. Direction update: pursue VNoctis integration plan; keep direct UDP port forwards as interim transport; security audit gated on API/web integration (2026-12-25) — Owner decision

Supersedes D34's open-ended R&D pause **as to forward direction** (D34's measured latency/bandwidth findings and Syncthing trade-off context remain valid background).

- **Current environment state:** owner parked (shut down) the WAN port forwards and native containers for now.
- **Owner direction:** owner wants to **work toward integrating native streaming into VNoctis** (the forward-looking plan conversation begins; detailed integration plan not yet written at this commit).
- **Transport decision:** stick with **direct UDP port forwarding** (published host UDP ports to per-session game containers, `VNM_NATIVE_UDP_PORT_RANGE` pool) for now — do not divert into TURN VPS or Tailscale transport work at this stage.
- **Security audit & auth sequencing:** perform the dedicated security audit **after** native streaming is integrated into the rest of VNoctis and **gated through `vnm-api` and VNoctis web authentication**. Rationale by owner: port-forwarding exposure concern will be addressed structurally once traffic and sessions are mediated/authenticated by the real app layer rather than a standalone R&D token page.
- **Interim guardrails while transport is port-forwarded (not a substitute for the post-integration audit):**
  - Keep strong `VNM_NATIVE_LOCAL_TOKEN` on the standalone supervisor whenever running (never default token if reachable beyond trusted LAN); close router UDP forwards when testing is done.
  - Note architectural constraint for the later integration design: direct WebRTC UDP media bypasses HTTP reverse proxies. Orange-cloud Cloudflare proxy on a domain **only proxies HTTP(S) on standard HTTP ports** and makes DNS resolve to Cloudflare edge IPs — therefore:
    - VNoctis HTTPS API/auth/signaling WebSockets **can** sit behind Cloudflare orange proxy / NPM / Authentik.
    - Direct UDP SDP candidates (`advertiseIp`) **must** be a direct-reachable address (grey-cloud / DNS-only hostname pointing to home public IP, or literal IP) — pointing `advertiseIp` at an orange-cloud domain sends UDP to Cloudflare edge IPs and fails (or if literal home IP is used with an orange-cloud domain, home IP is exposed in SDP anyway). TURN relay candidates are the exception where media can traverse a relay on UDP/TLS 443 without direct home port forwards.
  - Remember supervisor holds `/var/run/docker.sock` in standalone form; integration into `vnm-api` (which also has Docker access for builds, or via a controlled supervisor interface) and its auth middleware is a primary focus of the planned post-integration security audit.

### D36. Integration architecture proposed (pre-M1 plan gate) (2026-12-25) — Proposal pending owner O1–O6 defaults confirmation

Owner approved drafting the integration architecture plan after D35. Full document: **`docs/vnm-native/integration-plan.md`** (proposals only — no integration code implemented, no merge to `main`). Key design points anchored in verified `main` code:

- **Topology:** keep `vnm-native` as a separate sibling service holding `/var/run/docker.sock` (neither `vnm-api` nor `vnm-builder` holds `docker.sock` today). `vnm-native` is `expose`-only on `vnm-network` (never host-published) and joins a separate `vnm-native-games` bridge for game containers so game binaries cannot reach `vnm-api`/`vnm-builder`. Unlike `vnm-builder` (unauthenticated internal HTTP), `vnm-native` requires `X-VNM-Native-Token` on every internal HTTP/WS request from `vnm-api`.
- **Auth & WS bridge:** all native REST routes under `/api/v1/native` pass through `vnm-api`'s existing global Bearer JWT + DB-role `onRequest` hook (`request.user.userId` always server-derived). Because browsers cannot send `Authorization` headers on `new WebSocket` and JWTs in query strings leak into logs, browser signaling uses **60 s single-use tickets delivered in `Sec-WebSocket-Protocol` headers** (`['vnm-native', 'ticket.<hex>']`), minted by an authenticated REST endpoint; `vnm-api` verifies ticket atomically and DB ownership before proxying WS via `@fastify/websocket` to `vnm-native`. Dedicated `location` block in `vnm-ui/nginx.conf` for the native signal route with `Upgrade`/`Connection "upgrade"` headers (existing `/api/` block uses `Connection ''` for SSE and would break WS).
- **Persistence & saves:** Prisma `NativeSession` model for server-verified ownership across `vnm-api` restarts; one active container per `(userId, gameId)` to prevent concurrent save writers, per-user/global caps. M1 native saves stay in per-user server folders `/saves/<userId>/<gameId>` on a named volume (shared across user's devices for native play, explicitly separate from web `SaveSyncState` saves). M2 manual backup + patch staging overlays; M3 live web↔native save sync optional and post-audit.
- **ICE policy:** direct UDP `VNM_NATIVE_UDP_PORT_RANGE` pool (port forwards per D35); **dual LAN + WAN host candidates** in SDP answer (host LAN IP from `VNM_NATIVE_LAN_IP` + public IPv4 discovered dynamically via cached HTTPS IP-echo, never hardcoded, never grey-cloud media DNS record) so LAN needs no UDP hairpin and WAN uses port forwards without DNS exposure of home IP. Default integrated player in React inside container fullscreen (avoids `<video>` native fullscreen controls pausing stream), `video` default with canvas toggle (O5).
- **Milestones:** M1 core integration + tests (~3–5 sessions) → M2 polish/patches/external-link/admin bench (~2–4 sessions) → **M4 security audit after API/web integration (required by D35 before production `main` merge or WAN enablement)**; M3 optional save sync later. Open owner defaults O1–O6 listed in `integration-plan.md` §10 (viewer launch allowed, 1 controller per session, bench in M2, compose `native` profile + `COMPOSE_PROFILES` in `.env` with `VNM_NATIVE_ENABLED` flag, video default, branch/PR #4 strategy).

### D37. M1 owner decisions locked & branch chosen for integration (2026-12-25) — Decided by owner

Locks O1–O6 from `integration-plan.md` §10 with overrides (see updated §10 text there for full wording):
- **O1:** Per-user native capability in User Management (`User.nativeStreamAllowed` default `true` for all users in v1); admin can revoke per user; global `VNM_NATIVE_ENABLED` env flag.
- **O2:** 1 controller per session, no spectator mode.
- **O3:** Bench/diagnostic suite in integrated product arrives in **M2** (admin-only); standalone local compose bench kept for dev.
- **O4:** Compose `profiles: ["native"]` + `COMPOSE_PROFILES=native` in `.env` + `VNM_NATIVE_ENABLED` flag; no hard `depends_on` from `vnm-api` on `vnm-native`.
- **O5:** Player default render mode = **canvas** (`video` kept as selectable fallback and auto-fallback when `MediaStreamTrackProcessor` unavailable on non-secure context). Pre-launch defaults **1080p · 30 fps · 12 Mbps** with explicit selectors for each plus a **Mobile preset** button (`720p · 30 fps · 6 Mbps`).
- **O6:** New branch **`feature/native-integration`** off `origin/main` carrying `services/vnm-native` and `docs/vnm-native`; PR targets `main`, never merged without owner approval + M4 audit. M1 implementation started by owner instruction ("Start it").

### D38. M1 implementation & local integrated verification (2026-12-25) — Verified on Windows Docker Desktop + Chrome

M1 implemented on `feature/native-integration` with all locked O1–O6 defaults (see `integrated-deploy.md` for exact files and deploy config). Three bugs were caught and fixed by live E2E / code review rather than unit tests alone:
1. **Dual-candidate SDP placement (`rewrite_sdp_dual_candidates`):** initial version stripped `a=candidate:` lines from every `m=` section and appended them after the final `a=end-of-candidates` — Chrome parsed zero remote candidates (`iceConnectionState` stayed `new`, `pcState` stayed `new`). Rewrote placement so candidates are emitted inside **every** `m=` section **before** its `a=end-of-candidates`, asserted by unit tests and verified live (ICE `State.SUCCEEDED`, peer-reflexive pair discovered, WebRTC connected).
2. **Signal tickets strictly session-owner-only:** game runtime (`entry.py` single-peer policy) closes the active player when a second WS/peer connects. Allowing admins to mint signal tickets for another user's session would therefore hijack/kick the viewer's stream. `signal-ticket` now requires `row.userId === request.user.userId` (404 otherwise, even for admins) and binds ticket `userId` to the JWT caller. Admins retain cross-user list/stop.
3. **Container-mount path check (`internal_create_session`):** existence check used `library_host_path` (host path, absent inside supervisor container on Linux). Changed existence check to container `/library` mount while passing the host path to Docker for sibling `/game` bind.

Verified locally (isolated compose project `vnm-e2e`, separate volumes/networks/labels, torn down afterward; standalone `vnm-native-local` untouched):
- `vnm-api` `npm test`: **105 pass, 0 fail, 1 skipped** (including 6 native tests covering auth skip regex path-traversal variants, AJV userId spoof stripping, capability 403, ownership 404s, single-use/replay/expired/wrong-session/race tickets, real `ws` bridge + upstream internal token header, admin-cannot-mint-ticket, and User PATCH/POST/GET `nativeStreamAllowed`).
- `vnm-native` Python `unittest` in Linux container: **47 tests OK** (token HTTP/WS auth order, standalone UI disabled 404/4404, fail-closed lifespan, traversal/DTO rejection, user caps/`pids_limit`, dual SDP per-section placement, container-mount validation with nonexistent local host path).
- `vnm-ui` `npm run build`: passes.
- Real Chrome (non-headless) Playwright E2E **through `vnm-ui` nginx** on `127.0.0.1` (secure context for `MediaStreamTrackProcessor`), CPU OpenGL / libx264 with `AnotherChance` 1.69 native Linux binary:
  - Pre-launch modal defaults `1920x1080 · 30 fps · 12 Mbps · canvas` and Mobile preset `1280x720 · 30 fps · 6 Mbps` asserted.
  - Real WebSocket upgrade + `Sec-WebSocket-Protocol` ticket through nginx `location ~ ^/api/v1/native/sessions/[^/]+/signal$` succeeded; WebRTC connected; `canvas` drew non-black frames at ~30 fps (avgRGB ~114, frame counter advancing).
  - Real mouse click on Settings (`input` events over WS → XTest) changed 95% of sampled canvas pixels; right-click returned to menu and stream stayed connected.
  - Container hardening verified via `docker inspect`: `PidsLimit=512`, read-only `/game` bind from host dir, network `vnm-e2e-native-games` only (not `vnm-network`), labels match gameId/userId. Supervisor `docker port` empty; `/internal` without token 401; supervisor `/` returns 404 when `VNM_NATIVE_STANDALONE_UI=0`.
  - Ticketless WS via nginx rejected with HTTP 401 before open; cross-user get/stop/ticket returned uniform 404.
  - Detach to Library kept container running; second launch showed 409 conflict panel and **Resume running session** reattached to the same session.
  - User Management **Native** checkbox persisted to API; `nativeStreamAllowed=false` viewer got `nativeAllowed:false` and 403 `NATIVE_STREAMING_DISABLED` on launch.
  - Explicit **End session** removed the game container, marked `NativeSession` row `stopped`, and left **0** leftover containers with project label.
  - Restarting `vnm-api` mid-session left the game container running, session reconciled back to `running`, and per-user save folder `<userId>` existed on `vnm-native-saves`.

Not yet verified here (deferred to server/P40 and later milestones): GPU NVENC + VirtualGL on the P40 for this exact integrated branch, WAN over port forwards, M2 patches / embedded admin bench, M4 security audit. PR remains **unmerged** pending owner approval and M4.

### D39. Owner P40 server verification of integrated M1 (2026-12-25) — Passed on two games

Owner deployed `feature/native-integration` on the Tesla P40 server and tested from the real **Game details → ▶ Native** UI:
- **First launch failed on runtime image:** `VNM_NATIVE_WEBRTC_IMAGE` resolved to a local tag (`vnoctis-vnm-native-webrtc:local`) whose image had not been built on the server; Docker's automatic fallback attempted a Docker Hub pull and failed with `pull access denied`. Root cause was skipping the webrtc-runtime image build step in Option B and conflating the supervisor image with the runtime image. Resolved on server by building `sudo docker build -t vnm-native-webrtc:local ./services/vnm-native/webrtc-runtime` and setting `VNM_NATIVE_WEBRTC_IMAGE=vnm-native-webrtc:local` + `docker compose up -d vnm-native`.
- **Result after fix (owner report):** **AnotherChance** launched and played without trouble, and **a second, previously untested game that is incapable of `web_build`** also launched and worked without trouble through integrated M1 on the P40 server. This directly validates M1's primary goal (making non-web-buildable Ren'Py titles playable in the VNoctis browser UI).
- **Repo hardening in response:** commit `60af095` added a supervisor pre-check (`images.get` before `containers.run`) that raises a clear `SessionError(500)` naming the exact missing image, the `docker build -t <image> ./services/vnm-native/webrtc-runtime` command, and the right `VNM_NATIVE_WEBRTC_IMAGE` variable (and explicitly notes supervisor image ≠ runtime image), instead of leaking Docker Hub pull-denied errors. `vnm-api` surfaces `detail` via `nativeClient` to the launch modal. Python unit suite now **48 tests OK**.
- **Docs updated:** prominent two-image warning and explicit "M1 runs unpatched game files (GamePatch overlays in M2)" note added at top of `integrated-deploy.md`.
- **Still pending before merge:** WAN UDP forwards on the integrated branch not yet re-tested by owner, M2/M4 scope decisions (M4 security audit + explicit owner approval still required before `main` merge).

### D40. Runtime image auto-provisioning & Compose enablement boundary (2026-12-25)

- **Owner server metrics on M1:** GPU and CPU usage normal on P40; response time matched prior WebRTC testing; zero bugs/errors after runtime image built.
- **Question from owner:** can `compose.yml` gate its imaging on `VNM_NATIVE_ENABLED=true` directly? Answer: Docker Compose has no conditional `if` on services; service/image build & pull & start gating in `docker compose up` is only controlled by Compose **profiles** (`COMPOSE_PROFILES=native`), and YAML interpolation cannot conditionally map a boolean env var to a profile list. Both variables stay in `.env` (O4 unchanged).
- **What compose.yml now automates (closing the runtime-image gap):**
  - `compose.yml` mounts `./services/vnm-native/webrtc-runtime` read-only into `vnm-native` at `/opt/webrtc-runtime-src` and passes `VNM_NATIVE_AUTO_BUILD_RUNTIME` (default `true`) + `VNM_NATIVE_RUNTIME_BUILD_CONTEXT`.
  - Supervisor `ensure_runtime_image()` runs in background at startup and before any webrtc session creation (outside `self._lock` so session list/stop never block). Order: local present → registry pull (`auto_pull_runtime`) → source build from mounted context (`auto_build_runtime`, Docker SDK `images.build` with `timeout=1800`, label `vnm.native.runtime=webrtc`, verifies image present after build). A dedicated asyncio lock coalesces concurrent callers so 6 simultaneous launches trigger exactly **1** build.
  - Failure paths return clear `SessionError(500)` text surfaced to the UI modal via `nativeClient` (`detail` → `message`). Never touches any image already present locally (so prebuilt `vnm-native-webrtc:local` and `VNM_PULL_POLICY=never` local tags are respected).
  - Unit tests expanded to **50 passing** in Linux container (coalescing, pull-fail → source-build fallback, disabled auto-provision error path). Compose config validated with `COMPOSE_PROFILES=native`.
