# vnm-native Objective Bench Suite — Plan & Interface Design

Status: **Milestone B1 implemented on `feature/vnm-native`** (R&D branch, no merge to `main` unless owner approves). Milestone B2 (`loopRtt` game-loop RTT probe, decision D32) is **not** implemented yet.
B1 shipped scope: `ping`/`pong` WS control RTT (`wsPing`), deterministic X-window stream tail (`xTail`, with `metricKind` distinguishing `xToVideoCallback` vs `xToCanvasDraw`), stream-health stats (`streamHealth` FPS/bitrate/jitter/decode/freezes/drops + Docker container CPU% and `capture+convert` log stats), multi-case grouping (one game launch per `{resolution, gameFps, bitrateMbps}` group, looping render modes inside it), per-case server persistence on `/bench-data`, timeout-aware summaries (`p95AllCapMs`, `timeoutCount`), run detail with subjective feel tag, History/Compare UI with guarded deltas, JSON + per-sample CSV export, JSON import with content-hash dedupe, localStorage retry queue on failed saves, per-session `gameFps` API override, and optional `VNM_NATIVE_UDP_PORT_RANGE` pool. Test-only `VNM_BENCH_TEST_LAG_MS` / `VNM_BENCH_TEST_DROP_PCT` fault injection validates probe math.
Scope: **modest** benchmark suite for measuring objective latency/health of the native-stream prototype across **Local loopback**, **Intranet LAN**, and **Remote WAN (via proxy/forward)**, with persisted, exportable results.

---

## 1. Goals and explicit non-goals

### Goals
1. Produce **objective, reproducible latency numbers** for the parts we can reasonably measure without modifying Ren'Py or `aiortc` internals.
2. Make every measurement **correlatable and self-auditing**: sequence-matched replies, browser-only clocks for round trips, explicit timeout counts, and **all raw samples stored** so stats can be recomputed later.
3. Persist results **server-side** (not browser `localStorage`) so runs survive page reloads, browser crashes, or remote connection drops — and so runs from different machines can be imported into one place and compared.
4. Work with **zero client installation**: you open the supervisor web UI in a browser at home, on LAN, or remotely, and click Start.

### Non-goals (v1 bench suite)
- No changes to `aiortc` congestion control, NVENC options, codec jitter buffers, or Ren'Py engine internals.
- No pixel-threshold detection on **game art** (permanently retired in D30). Only deterministic, synthetic **black/white probe windows** are measured optically.
- No cross-machine clock subtraction (never subtract container `perf_counter()` from browser `performance.now()`). Game-issued timestamps are only used for **durations inside the game clock** (e.g. queue delay inside container).
- No automated gameplay bot or synthetic "benchmark game". Bench runs against **your real library games** in states you choose (idle menu, specific scene) with explicit scenario tags.
- No load-testing of multiple concurrent players in v1 (suite enforces/verifies a **single active viewer stream** per game container so results are clean).

---

## 2. Metrics — what we objectively measure and why

The suite measures **four complementary objective signals**, each answering a different question:

| Metric ID | Protocol | Clock used | What it objectively answers |
|---|---|---|---|
| `wsPing` | Browser WS → `entry.py` `ping` → immediate `pong` (no X paint) | Browser only (`t1 - t0`) | Pure transport + supervisor WS proxy + container Python relay round-trip time. If this is noisy, nothing above it will be stable. |
| `loopRtt` | Browser WS `loop-ping` → `entry.py` UDP → game `.rpy` overlay (processed inside game loop) → UDP back → WS `loop-pong` | Browser round trip `t1 - t0` (+ `gameTickMs`: **in-game inter-tick duration** between serviced game loop ticks on container clock — one clock for that duration) | **Client → game Python loop → client** responsiveness through the game's own execution loop. Detects game-loop stalls, GC pauses, CPU cgroup throttling, and frame-budget saturation that `wsPing` (~1 ms) misses. |
| `xTail` | Existing deterministic 48×48 Xvfb probe (`bench-start` / `bench-ping` / `bench-stop`) | Browser only (`tDetect - tSend`) | **Stream output tail** from server pixels painted → browser draw/callback. Protocol unchanged for continuity with existing numbers. |
| `streamHealth` | WebRTC `pc.getStats()` sampled at start/end and every 1 s during each case + container CPU/capture logs | Durations/rates (no cross-clock diff) | Context & artifact metrics: decoded FPS, received FPS (`framesReceived`), bitrate (`Mbps`), jitter-buffer delay, decode ms, `framesDropped` delta, `freezeCount` delta, `pliCount` delta, ICE RTT min/median/max, canvas stale-drop count, session container CPU %, and `DirectX11VideoTrack capture+convert avg/max ms` parsed from container logs. |

### Important honesty rule on `xTail` endpoints (`metricKind`)
`xTail` has slightly different measurement endpoints depending on render mode:
- `canvas` mode: `xToCanvasDraw` (`X draw → <canvas> drawImage`, ~4 ms pixel poll).
- `video` mode: `xToVideoCallback` (`X draw → requestVideoFrameCallback` pixel check, which precedes final compositor paint by up to ~1 frame).

Each case stores `metricKind` explicitly and the UI displays the label next to numbers. **Comparison tables never silently treat `xToCanvasDraw` and `xToVideoCallback` as identical endpoints** — comparison rows are keyed by `(metricId, caseKey, metricKind)` (or shown with an explicit warning badge when compared across `metricKind`).

### Optional subjective annotation (kept strictly separate)
Each run (or case) can optionally carry a `subjective` block: `{ "feel": "great" | "ok" | "laggy" | null, "note": "hover flick passable at 1080p" }`. This is stored and displayed in history/comparison views so we can correlate objective numbers with real hand-feel, **but is never mixed into any millisecond metric or used to compute scores**.

---

## 3. Probe protocols and message shapes

### 3.1 Transport path (reuses existing authenticated WS)
Browser opens WS to existing supervisor endpoint `/api/sessions/{sessionId}/webrtc` (which already requires `SIGNAL_TOKEN` and proxies to `entry.py`'s WS). All messages below travel over that WS as JSON.

**Safety note:** `entry.py` currently enforces **one active peer per game container** (a new WS closes the previous one). The Bench UI therefore **stops/closes the normal Player stream before starting a battery** and uses its own dedicated `RTCPeerConnection` + WS + `<video>`/`<canvas>` inside the Bench view. Two benches or a player + bench never stream from the same container simultaneously.

### 3.2 `wsPing` (Milestone B1 — tiny `entry.py` addition)
- JS sends: `{"type": "ping", "runToken": "<hex>", "seq": 17}`
- `entry.py` handles immediately in `handle_ws` loop (before other branches): returns `{"type": "pong", "runToken": "<hex>", "seq": 17}` without touching X11 or any probe window. (~5 lines of code.)

### 3.3 `loopRtt` game-loop round trip (Milestone B2 — overlay + UDP bridge)
**Isolation principle:** all IPC between `entry.py` and the game overlay uses **localhost UDP inside the game container's own network namespace** (`127.0.0.1` only — never `0.0.0.0`, so nothing is exposed on the LAN or to the host).

- Game overlay (`zzz_vnm_bench.rpy`, separate from `zzz_vnm_native_fps.rpy`) starts at `init` phase in a guarded `try/except`:
  - Creates a non-blocking `socket.socket(AF_INET, SOCK_DGRAM)` bound to **`127.0.0.1:18765`** (fixed port is collision-free because each game has its own container network namespace).
  - Drains & replies in a lightweight `draw_screen` wrapper (once per actual game render iteration, tagged `via="frame"`) plus a fallback drain in `config.periodic_callbacks` for idle periods when `draw_screen` isn't called (tagged `via="periodic"`). Both wrapped in `try/except` so an error disables the bench hook without ever affecting the game.
- Flow:
  1. JS sends `{"type": "loop-ping", "runToken": "<hex>", "seq": 3}` at `t0 = performance.now()`.
  2. `entry.py` writes a short compact payload (`"{runToken}:{seq}"`) via its own non-blocking UDP socket (`127.0.0.1:18766`) to `127.0.0.1:18765` and records nothing that would block the event loop.
  3. Game loop hook drains its UDP socket, notes `t_now = time.perf_counter()` (on container clock), computes `gameTickMs = (t_now - last_tick_time) * 1000` (interval since previous serviced tick on the same container clock — exact duration, no cross-machine clock subtraction needed), and replies via non-blocking `sendto` to `127.0.0.1:18766` with `"{runToken}:{seq}:{gameTickMs:.2f}:{via}"`.
  4. `entry.py` receives UDP datagram on its asyncio loop, sends WS `{"type": "loop-pong", "runToken": ..., "seq": ..., "gameTickMs": ..., "via": "frame"}` back over the active WS guarded by `send_lock`.
  5. JS matches `(runToken, seq)` against its pending map; resolves latency `performance.now() - t0`. Unmatched replies increment an `orphanReplies` counter (diagnostic for late replies arriving after timeout) and are **never** counted as results.
- **Cadence interpretation (documented in UI tooltip):** `loopRtt` measures browser→game-loop→browser responsiveness and naturally includes one game-loop tick quantum; `gameTickMs` + `via` tell you whether the sample was serviced on a render frame (`via="frame"`) or idle periodic callback (`via="periodic"`) and what the game tick interval was. A ~33 ms `loopRtt` with `gameTickMs ≈ 33 ms` is one 30 fps tick, whereas a 200 ms `loopRtt` spike alongside normal WS ping indicates a game-loop stall. The suite also records `loopRttByVia` split summaries (`frame` vs `periodic`) if both hooks fire so idle periodic replies aren't mixed invisibly with frame replies.
- **Collision safety across reconnects/runs:** `runToken` is a fresh 8-byte random hex per battery run and `seq` increments monotonically across the whole run — a late `loop-pong` from case 1 arriving during case 4 cannot match because either `runToken` or `seq` differs.

### 3.4 `xTail` stream tail (existing protocol, unchanged)
Reuse the existing `ResponsivenessProbe` and WS messages `bench-start`, `bench-ping`, `bench-stop` exactly as implemented in `entry.py` (48×48 override-redirect window at `(0,0)`, black/white luma thresholds `>150` / `<105`, warmup until white visible + 300 ms settle). Keep `timeout` cap at `2500 ms` per sample. On cancel/stop, BenchRunner always sends `bench-stop` (and server already unmaps probe on WS close).

---

## 4. Statistical integrity rules (hard rules from D30 failure)

1. **All raw samples are persisted verbatim**, including timeouts, skipped warm-ups, and orphan counts. Nothing is filtered out before storage.
2. **Timeouts are never dropped silently from health reporting.** Every case metric summary includes both:
   - `okCount`, `totalCount`, `timeoutCount` (e.g. `19/24 ok · 5 timeouts`), and
   - `medianOkMs`, `p90OkMs`, `p95OkMs` (computed on non-timeout samples, always displayed **next to** `okCount/totalCount`), and
   - `p95AllCapMs` (p95 computed with timeouts valued at `timeoutCapMs` — so a run with 50% timeouts **cannot** look cleaner than a run with 0 timeouts).
3. **Warm-up samples** (first 2 of `wsPing` / `loopRtt`) are stored in raw `samples` with `"warmup": true` and excluded from summary medians (explicit, documented rule). `xTail` keeps its existing server/window warm-up and uses all 24 measured samples.
4. **Canonical summary stats computed in Python on supervisor** (`services/vnm-native/src/bench.py` pure functions) when a case result is saved. This puts median/percentile/timeout-cap logic in Python where our existing Linux-container `unittest` suite directly tests it (including edge cases: all timeouts, 1 success of 20, unsorted input, duplicate values, timeout-cap behavior). JS displays server-returned summaries (and can render provisional display-only stats while saving).
5. **Timeouts per metric:**
   - `wsPing`, `loopRtt`: `timeoutMs = 1000` ms (generous for WAN; recorded in config so analysis knows the cap used).
   - `xTail`: `timeoutMs = 2500` ms (existing protocol cap).

---

## 5. Modest case matrix — variables and batteries

### 5.1 Variables we care about

**Varied per case (part of `caseKey`):**
| Variable | Values in suite | How set |
|---|---|---|
| `resolution` | `1280x720` (default), `1920x1080` (toggleable) | Per-session `resolution` (existing API). Grouped so all cases of one resolution run before restarting for the next resolution. |
| `renderMode` | `video` (default), optional `canvas` checkbox | Client render mode (existing capability). `canvas` auto-skips with explicit `skipReason` on non-secure HTTP origins where `MediaStreamTrackProcessor` is unavailable. |
| `gameFps` (capture & initial game FPS target) | `30` (default), optional `60` checkbox | **Small planned API addition:** optional `gameFps` field on `POST /api/sessions` (integer 15–60, validated/clamped, defaulting to settings value) passed to container `GAME_VIDEO_FPS` — mirrors the existing `bitrateMbps` per-session parameter pattern. Avoids restarting supervisor or editing `.env` per battery. |
| `bitrateMbps` | `12` (default); Extended adds `4` and `20` | Per-session `bitrateMbps` (existing API). |

**Held constant during a battery and recorded in run metadata (deployment-level variables, not toggled per case in v1):**
- Capture backend `VNM_VIDEO_CAPTURE` (`direct` vs `ffmpeg`) — from `hello.captureMode`.
- Audio enabled `GAME_AUDIO` / `VNM_NATIVE_AUDIO` — recorded (`audioEnabled`).
- GPU OpenGL mode (`gl_mode` `vgl` vs `cpu`) and actual `glRenderer` / `glDetail` — from `hello` (`Tesla P40...` vs `llvmpipe`).
- Encoder `h264_nvenc` vs `libx264` — from `hello.encoder`.
- Supervisor CPU limit `VNM_NATIVE_CPUS` (`settings["cpus"]`) and `mem_limit` — from supervisor settings.

**Scenario variable (human-chosen real game state, tagged objectively with telemetry):**
- Cases run in groups per session configuration. Between session groups (or before a scenario's first case), Bench UI shows an optional **"Set scene & continue"** pause prompt:
  - User can navigate the streamed game manually (pointer/keyboard still forwarded during pause!) into a chosen scene — e.g. `static-menu` or `gameplay-active` — then clicks **Continue**.
  - Park pointer at a neutral spot (`nx=0.02, ny=0.02` via WS input) on Continue so cursor hover isn't changing pixels mid-run.
  - Scenario tag (`scenarioLabel`, default `"menu"`, editable text like `"chapter-1-walk"` or `"main-menu-static"`) is stored on every case run under that group.
  - `streamHealth` records `mbps` and `fps` during the run so `scenarioLabel` can be sanity-checked against actual frame/activity rate (`0.02 Mbps` = static screen; `5 Mbps` = active motion).

### 5.2 Battery presets (fixed `batteryVersion: "v1"` for comparability)

Only compare cases across runs when `batteryVersion` and `caseKey` match (comparisons across differing settings show side-by-side as informational, not deltas).

| Battery | Cases run (per scenario group) | Game session launches | Approx. wall time (incl. game boot) |
|---|---|---|---|
| **Quick (default)** | For each selected resolution (default `1280x720` + `1920x1080`), `renderMode=video`, `gameFps=30`, `bitrateMbps=12`: `wsPing` (20), `xTail` (24). Optional `includeCanvas` checkbox adds `canvas` cases (skipped cleanly on non-HTTPS). | 2 (one per resolution) | **~2.5–4 min** depending on game boot time |
| **Single-case custom** | User picks one `(resolution, renderMode, gameFps, bitrateMbps)` row and runs just it (useful for spot-checking remote connection in ~1 min). | 1 | ~45–90 s |
| **Extended (opt-in)** | Matrix of resolutions × `video` (+ `canvas` if checked) × `gameFps` (`30` and optional `60`) × `bitrateMbps` (`4`, `12`, `20`), plus `loopRtt` (20 idle samples; optional 20 samples while injecting synthetic mouse-move load). Grouped by identical session config to minimize restarts; UI shows estimated session count before Start. | Depends on checked grid (explicitly previewed) | Variable (UI estimates ~45–90 s per session group) |

**Sample counts per case (modest but statistically useful):**
- `wsPing`: 2 warm-up + **20 measured** samples at 150 ms spacing.
- `loopRtt`: 2 warm-up + **20 measured** samples at 100 ms spacing (B2).
- `xTail`: **24 measured** samples (existing protocol cadence).
- Inter-sample spacing keeps total case time ~10–15 s; between cases on the same session allow ~2 s cooldown so previous probe window teardown and stats settle.

---

## 6. Confound controls (what ruins benchmarks and how suite handles it)

1. **Background tab throttling (major Chrome pitfall):**
   - Before and **during** battery: monitor `document.visibilityState` and `window` blur/focus. If tab becomes hidden (`document.hidden === true`), **auto-pause** before next sample batch and show "Tab hidden — benchmark paused (Chrome throttles timers). Return to this tab to resume." Current in-flight sample marked `interrupted` (`ok=false`, excluded from `timeoutCount` but counted in `interruptedCount` — explicit third status so interrupted samples never inflate latency or masquerade as clean timeouts). Alternatively fail/pause cleanly at case boundary — **pause at case boundary + mark current sample interrupted** is simple and honest.
2. **Other streams competing for GPU/NVENC/CPU:**
   - Preflight queries `/api/sessions` and warns if other sessions are running; offers one-click "Stop other sessions" (explicit user click — never kills sessions silently). Records `otherSessionsRunning` count per case.
3. **Baseline network sanity check:**
   - Preflight runs a quick 10-sample `wsPing` against a temporary session (or reuses first session after start). Stores baseline `wsPingMedianMs` in run metadata. Each case also runs its `wsPing` before `xTail` so if `wsPing` jumped from 2 ms to 80 ms on a case, we know immediately it was a network/Wi-Fi/ISP hiccup rather than encoder behavior.
4. **ICE / NAT path changes (critical for local vs intranet vs remote comparisons):**
   - At start and end of every case, record from `pc.getStats()` the selected `candidate-pair` (and local/remote candidate types: `host`, `srflx`, `prflx`, `relay`, and IPs/ports in private diagnostic metadata). Store `iceLocalType`, `iceRemoteType`, `iceRttMs` (min/median/max over 1 s polls).
   - If `selectedCandidatePair` changes mid-case, set `case.flags.icePathChanged = true`.
   - If connection uses `relay` (TURN), flag `case.flags.relayed = true` — comparing a relayed WAN run to a direct LAN run without noting relay would be misleading. Also warn on **HTTP non-secure origin** that WebRTC works but `canvas` mode is unavailable.
5. **Game not on expected scene / idle low-bitrate state:**
   - Record per-case `mbps` and decoded `fps`. Cases include a `warmupWaitMs` (default 3 s after scene selection & stream reconnect) before sampling so stream encoder/jitter buffer settles after reconnect — same reason earlier runs gave cleaner numbers after fresh connect.
6. **Thermal / ordering drift across sequential cases:**
   - Cases are ordered deterministically per preset and store `orderIndex` in `run.json` so analysis can spot systematic first-vs-last drift. Users can re-run a single case via **"Re-run this case"** (creates a new saved run with `parentRunId` referencing the source run and only that case in `cases`).

---

## 7. Architecture & theoretical interface design

### 7.1 Where each piece runs (and why)

- **Browser (`BenchRunner` JS module in `static/index.html` or separate static `bench.js` loaded by `index.html`):**
  - Owns timing (`performance.now()`), sequence correlation, `RTCPeerConnection`, WS client, and rendering `<video>` / `<canvas>` elements.
  - **Why browser orchestrates:** round-trip endpoints must share the browser's clock. Remote machines need **zero software installed** — opening the web page is enough to benchmark *that* machine's path to the server.
  - **Self-contained state:** `BenchRunner` creates its own `pc`, `ws`, `video`, `canvas`, and timers (does **not** drive main player's DOM `#benchResult` or globals), except pausing main player stream via existing `stopWebRTC()` before starting. Stopping/finishing bench always closes its `pc`/`ws`, sends `bench-stop` if X-probe was active, and stops the session container via existing `/api/sessions/{id}/stop` (configurable `keepSessionOpen` checkbox off by default).
  - **State machine:**
    `idle → preflight → launchingSession → warmingUp → runningCase → (caseBoundaryCooldown | pauseForScene | pausedHiddenTab) → … → stoppingSession → done`
    with `cancelRequested` transitions to `stoppingSession → cancelled` from any active state, and `error` state that still saves partial results.
- **Supervisor (FastAPI `src/main.py` + new pure module `src/bench.py`):**
  - Auth-protected REST CRUD for saved runs (reuse existing token auth dependencies).
  - Storage on a **dedicated named Docker volume** (`/bench-data`).
  - Atomic JSON writes (`write .tmp` + `os.replace`, pattern already used for frame interval file) and summary computation in pure Python (`bench.py`).
  - Collects per-case container health metadata via Docker SDK (supervisor already holds `/var/run/docker.sock`):
    - One-shot non-stream stats (`container.stats(stream=False)`) at case start and end → CPU % over interval computed from `cpu_stats`/`precpu_stats` deltas (exact cgroup-based CPU %, no extra process).
    - Tail of container stdout logs (`container.logs(tail=200)`) filtered for `DirectX11VideoTrack window=150 capture+convert avg=... max=...` lines → records latest/avg `captureConvertAvgMs` & `captureConvertMaxMs` during case window. (If `direct` capture wasn't used or logs absent, fields are `null` — never error the case.)
- **Game container runtime (`entry.py` + `zzz_vnm_bench.rpy` in Milestone B2):**
  - `entry.py` additions isolated to WS message branches + a small `loop` UDP bridge object on the asyncio loop. All failures caught/logged (`logger.debug`) — a failed probe can never crash WS handler or game stack.
  - Overlay staged by supervisor into existing config volume `/vnm-config/zzz_vnm_bench.rpy` alongside `zzz_vnm_native_fps.rpy`, mounted at `/opt/vnm-config` and loaded via existing `RENPY_SEARCHPATH`. (Bench overlay only staged when `VNM_NATIVE_BENCH_OVERLAY` default `1` — or always staged since it's inert unless UDP pings arrive; default always staged is simplest and inert during normal play.)

### 7.2 Storage format & retention

- **Volume & path:** `/bench-data/runs/<runId>.json` (one self-contained JSON per run, `runId` = UUID).
  - Local compose adds named volume `native-bench-local` → container `/bench-data`.
  - Server compose adds named volume `native-bench-data` (named `vnm-native-server-bench`) → container `/bench-data`.
  - Survives `docker compose down` and `bash scripts/vnm-native-server.sh down` because neither passes `-v`. Document that `down -v` / deleting the volume deletes history.
- **Index:** `/bench-data/index.json` — small array of run summary stubs (id, createdAt, label, envPreset, status, gameId, scenarioLabels, headline medians), updated atomically alongside run file. Rebuilt by scanning `runs/*.json` on supervisor startup if missing (resilient to manual file deletion).
- **Retention:** auto-prune oldest `done`/`cancelled` runs when count exceeds `VNM_NATIVE_BENCH_MAX_RUNS` (default **300**; a typical run JSON with raw samples is ~60–120 KB → 300 runs ≈ 20–35 MB total). Never auto-prune runs marked `pinned: true` (user can pin a baseline run in UI so pruning skips it — small high-value touch for baseline comparisons).
- **Export / Import:**
  - Export single run `.json` (`Content-Disposition: attachment`) or **all runs bundle `.json`** (`{"schemaVersion":1,"runs":[...]}`).
  - Export per-sample flat **CSV** for pandas/Excel: one row per `(runId, caseId, metricId, sample)` with columns for run label, envPreset, createdAt, `caseKey`, scenario, config values, `seq`, `ok`, `timedOut`, `interrupted`, `warmup`, `valueMs`, plus per-case context columns (`iceRttMs`, `mbps`, `fps`, `glRenderer`, `renderMode`, etc.). Pure stdlib `csv` generation — easy and testable in `unittest`.
  - Import JSON (single run or bundle) via `POST /api/bench/runs/import`:
    - Preserves original `id` if unused; if `id` already exists with identical content hash → skip duplicate (`duplicatesSkipped` count); if same `id` with different content → store under new UUID and record `importedFromId`. Returns `{ imported, skippedDuplicates }`.
    - **Workflow win:** run local PC loopback battery → export bundle from laptop supervisor → open server supervisor UI → Import → compare local loopback vs server intranet vs remote WAN in **one table**.

### 7.3 REST API (all protected by existing supervisor auth)

| Method & path | Purpose |
|---|---|
| `GET /api/bench/runs?limit=100&gameId=...&pinned=...` | List run summary stubs (newest first), for history table & compare picker. |
| `POST /api/bench/runs` | Create run record at battery start (`status: "running"`, config, environment, empty `cases: []`). Returns `{ id, runToken }` (`runToken` for probe correlation generated server-side). |
| `GET /api/bench/runs/{runId}` | Full run JSON (all cases + raw samples). |
| `PUT /api/bench/runs/{runId}` | Update run-level fields (`status` transitions to `done`/`cancelled`/`error`, `subjective` feel/note, `pinned`, `notes`, `finishedAt`). |
| `PUT /api/bench/runs/{runId}/cases/{caseId}` | Save one completed/interrupted case result (raw samples in); supervisor computes canonical summaries via `bench.py`, attaches container CPU/capture stats metadata, writes atomically, returns updated case with computed summary. **Called after every case** so a WAN disconnect never loses completed cases. |
| `DELETE /api/bench/runs/{runId}` | Delete one run (explicit click + confirm). |
| `POST /api/bench/runs/{runId}/pin` (or via `PUT`) | Toggle `pinned` baseline flag. |
| `POST /api/bench/runs/import` | Import exported single/bundle JSON; deduplicates by content hash. |
| `GET /api/bench/runs/{runId}/export` | Download `.json` file. |
| `GET /api/bench/export/all` | Download bundle `.json` of all runs (for backup/migration to server). |
| `GET /api/bench/runs/{runId}/export.csv` (and `/api/bench/export.csv?ids=...`) | Download per-sample flat `.csv`. |

### 7.4 Data schema (illustrative single run JSON)

```json
{
  "schemaVersion": 1,
  "batteryVersion": "v1",
  "id": "0f2b...uuid",
  "runToken": "9a41c2e8d3017b55",
  "createdAt": "2026-12-25T21:10:00Z",
  "finishedAt": "2026-12-25T21:13:12Z",
  "status": "done",
  "label": "remote-office-fiber",
  "envPreset": "remote",
  "notes": "https via nginx + authentik forward",
  "pinned": false,
  "parentRunId": null,
  "uiBuildStamp": "UI 2026-12-25-r4 · videodefault",
  "gitCommit": "eae9490",
  "subjective": { "feel": "ok", "note": "hover flick passable at 1080p" },
  "environment": {
    "pageUrl": "https://ren.ghostsserver.com/...",
    "protocol": "https:",
    "userAgent": "Mozilla/5.0 ... Chrome/159 ...",
    "secureContext": true,
    "displayRefreshHz": 60,
    "clientViewport": [2560, 1340],
    "supervisor": {
      "cpusLimit": 4.0, "memLimit": "4g",
      "videoCaptureSetting": "direct", "audioEnabled": true, "glModeSetting": "vgl",
      "gpuName": "Tesla P40", "driverVersion": "570.172.08"
    }
  },
  "cases": [
    {
      "caseId": "c-0003",
      "caseKey": "1920x1080|video|fps30|br12|scenario:menu",
      "orderIndex": 2,
      "scenarioLabel": "menu",
      "config": { "resolution": "1920x1080", "renderMode": "video", "gameFps": 30, "bitrateMbps": 12 },
      "probeConfig": { "wsPingCount": 20, "wsPingTimeoutMs": 1000, "xTailCount": 24, "xTailTimeoutMs": 2500, "warmupSamples": 2 },
      "status": "done",
      "skipReason": null,
      "sessionInfo": {
        "sessionId": "...", "sessionCreateToRunningMs": 23410, "advertiseIp": "203.0.113.10", "hostUdpPort": 40003,
        "hello": { "encoder": "h264_nvenc", "captureMode": "direct", "fps": 30, "glRenderer": "Tesla P40/PCIe/SSE2", "bitrateMbps": 12 }
      },
      "network": {
        "iceLocalType": "srflx", "iceRemoteType": "host", "relayed": false, "icePathChanged": false,
        "iceRttMedianMs": 34, "iceRttMinMs": 29, "iceRttMaxMs": 51
      },
      "flags": { "otherSessionsRunning": 0, "tabInterrupted": false, "icePathChanged": false, "relayed": false },
      "metrics": {
        "wsPing": { "okCount": 20, "totalCount": 20, "timeoutCount": 0, "medianOkMs": 18.2, "p90OkMs": 24.1, "p95OkMs": 26.3, "minMs": 14.0, "maxMs": 29.0, "p95AllCapMs": 26.3 },
        "xTail": {
          "metricKind": "xToVideoCallback",
          "okCount": 24, "totalCount": 24, "timeoutCount": 0,
          "medianOkMs": 86.4, "p90OkMs": 101.2, "p95OkMs": 110.5, "minMs": 61.0, "maxMs": 118.0, "p95AllCapMs": 110.5
        }
      },
      "streamHealth": { "avgFps": 30.0, "avgMbps": 0.04, "jbDelayMs": 0.1, "decodeMs": 0.4, "droppedDelta": 0, "freezeDelta": 0, "pliDelta": 0, "staleDroppedDelta": null, "containerCpuPctAvg": 61.0, "captureConvertAvgMs": null },
      "samples": {
        "wsPing": [ { "seq": 1, "warmup": true, "ok": true, "ms": 41.2 }, { "seq": 3, "warmup": false, "ok": true, "ms": 18.2 } ],
        "xTail": [ { "seq": 1, "want": 0, "ok": true, "ms": 81.3, "wsAckMs": 2.1, "serverDrawMs": 0.03 } ]
      }
    }
  ]
}
```
(For `skipped` cases — e.g. `canvas` on plain HTTP — `status: "skipped"`, `skipReason: "canvas requires secure context (HTTPS or localhost)"`, `metrics: {}`, `samples: { ... empty arrays ... }` so skipped intent is preserved in saved results and comparison tables rather than silently missing.)

### 7.5 UI theoretical design (Bench Manager)

Single-file vanilla JS style consistent with current `static/index.html` (or a separate static `bench.js` served with `no-store` alongside `index.html` — keeping `index.html` from growing unwieldy is cleaner; load `<script src="/bench.js"></script>` with `no-store` on `main.py`).

- **Entry point:** **"Bench suite"** button in top navigation bar (next to existing library header buttons). Opens full-page view (or large modal covering main view) with left sidebar tabs: **New Run · History · Compare**.
- **New Run tab:**
  1. **Run metadata card:** Environment preset radio (`Local loopback` / `Intranet LAN` / `Remote WAN`), Run label text input (auto-suggested e.g. `intranet-2026-12-25-14-40` but editable), Notes input.
  2. **Preflight checklist (live, refresh button):**
     - Green/amber/red items: `Tab is visible & focused` · `Secure context` (HTTPS/localhost yes/no; shows whether canvas cases will run) · `WebRTC/ICE available` · `Other running sessions: N` (with "Stop other sessions" button) · `Active player stream: yes/no` (warns it will be stopped for benchmark) · `Baseline supervisor reachability` (fetch `/api/health` ms).
     - `Start battery` button disabled only for hard blockers (unauthenticated, WebRTC unavailable, cannot stop conflicting stream); soft warnings shown in amber with explicit "Run anyway".
  3. **Game & scenario card:**
     - Game dropdown (from `/api/games`), default scenario label input (`menu`), checkbox **`Pause before each session group so I can pick the game scene`** (default **checked** for first group, unchecked for subsequent groups of same scenario — user can uncheck for unattended runs).
     - Preview of exact session groups & cases to run with estimated launch count and rough duration (`2 session groups · 4 cases · est. ~3 min`).
  4. **Battery matrix card:**
     - Preset select: `Quick (video mode, 30 fps, 12 Mbps)` / `Single custom case` / `Extended custom`.
     - Checkboxes: Resolutions `[x] 1280x720  [x] 1920x1080`, Render modes `[x] video  [ ] canvas (HTTPS only)`, Game/capture FPS `30` / `60` (Extended), Bitrate points (Extended).
     - Subjective feel field (optional, editable after run too): dropdown `unrated / great / ok / laggy` + note.
  5. **Live run panel (visible during run):**
     - Status line: `Launching session for 1920x1080 (group 2/2)…` → `Warming stream…` → `Running case 3/4: xTail sample 11/24 (last median 84.2 ms, 11/11 ok)`.
     - Mini preview of stream (`480x270` visible inside card so user can watch and manually navigate during pause prompts — using the same `video`/`canvas` element moved/re-parented or sized inside preview box during run, since DOM re-parenting a `<video>` keeps playback alive or simply size the bench stage to `640px` wide during runs).
     - Live context strip: `WS RTT: 14 ms · ICE RTT: 18 ms · video 30 fps · 0.5 Mbps · container CPU 61%`.
     - Buttons: **Pause after this case** / **Continue scene pause** (when prompted) / **Cancel battery** (stops probes & session, saves partial run as `status: "cancelled"` — never discards already-saved cases).
- **History tab:**
  - Filter row: env preset dropdown, game dropdown, text search on label/notes, sort newest/oldest/best 720p median.
  - Table columns: Pin ☆ · Date/time · Label / env badge · Scenario · UI stamp/commit short · `wsPing` med · Best `xTail` med (per resolution tooltip; show `720p video` and `1080p video` columns explicitly) · `ok` sample ratio (`all cases ok` badge or amber warning with timeout count) · `feel` tag · Actions (**View**, **Compare+** checkbox, **Export JSON**, **Delete**).
  - Top action buttons: **Export all (JSON bundle)**, **Import JSON**, **Export selected CSV**.
- **Run detail view (drill-down from History):**
  - Full environment block rendered as compact key/value grid (commit, UI stamp, browser, display Hz, `glRenderer`, `hello.encoder`, `ice` types, flags) with amber warning badges for `relayed`, `icePathChanged`, `otherSessionsRunning > 0`, or `okCount < totalCount`.
  - Cases table: `caseKey` · `scenario` · `wsPing med (ok/total)` · `xTail med (ok/total)` · `xTail p90` · `p95AllCap` · `fps / Mbps` · `freezes` · `container CPU %` · `flags`. Expand row (or toggle) to see raw sample list and container capture logs lines.
  - Actions: **Re-run this case** (on a specific case), **Edit notes / feel / pin**, **Download JSON**, **Download CSV**, **Delete run**.
- **Compare tab:**
  - Multi-select 2–4 runs from list (or use pinned baselines as column 1) → comparison table.
  - Columns: `Run label (date, envPreset, protocol, ICE types)` with flags row; rows grouped by matching `caseKey` + `metricId` + `metricKind`.
  - Each cell shows `median ms (ok/total)` and colored delta vs chosen baseline column (`-14.2 ms` green / `+18.5 ms` red / `+0` neutral) — deltas hidden or greyed with warning icon if `okCount < totalCount` (timeouts present) so timeout-degraded runs never show false "green" wins.
  - Also compare `subjective.feel` column and notes side-by-side so objective deltas sit next to real impressions.

### 7.6 Stats & Python unit test plan (`src/bench.py` + existing `unittest` suite)

Pure functions:
- `percentile(sorted_vals, q)` (same convention documented explicitly — linear interpolation or nearest-rank chosen once and tested).
- `summarize_metric(samples, timeout_cap_ms, exclude_warmup=True)` → returns `okCount, totalCount, timeoutCount, interruptedCount, medianOkMs, p90OkMs, p95OkMs, minMs, maxMs, p95AllCapMs` (all rounded to 0.1 ms).
- `compute_case_cpu_percent(start_stats, end_stats)` → Docker cgroup CPU % formula with guards for zero/missing delta.

Unit tests added to `services/vnm-native/tests/test_bench.py` (run in supervisor Linux container via existing command):
- Exact medians/percentiles on known sequences.
- All-timeout case (`okCount=0`, medians `None`, `p95AllCapMs == timeoutCapMs`, `timeoutCount == totalCount`).
- Mixed success/timeout case verifies `medianOkMs` vs `p95AllCapMs` both present and `p95AllCapMs` >= `medianOkMs`.
- Warm-up samples excluded from summaries but present in stored sample array.
- Timeout-cap sensitivity: a run with 8 timeouts out of 20 never produces a better `p95AllCapMs` than a clean run of low values (catches D30 survivorship-bias regression).
- CPU percent delta math handles reset counters safely (returns `None` on negative delta).
- Storage round-trip test on `tmpfs`/`tempfile` dir: save case atomically, reload, prune respects `pinned: true`, import dedupes identical content hash.

---

## 8. Running in the three environments (runbook & comparability)

### Local loopback (`compose.native-local.yml` on Windows PC)
- Open `http://127.0.0.1:8310/` (localhost = secure context, so `canvas` mode also available if toggled). Default `renderMode` is `video`.
- Expect `iceLocalType`/`iceRemoteType` = `host` (loopback/LAN), `wsPing` ~1 ms, lowest stream tail (~50–80 ms class depending on platform).

### Intranet LAN (`compose.native-server.yml` on P40 server)
- Open from another LAN machine at `http://<server-LAN-IP>:8310/`.
- `canvas` cases will **auto-skip** (plain HTTP non-localhost lacks `MediaStreamTrackProcessor`) — expected and recorded as `skipped`. To test `canvas` on LAN, access via HTTPS URL or use `video` mode for LAN comparisons.
- Check preflight/ICE types show `host` (direct LAN) and low ICE RTT (~1–3 ms). If ICE uses `srflx` or relay on LAN, suite flags it — media may be hairpinning rather than direct LAN.

### Remote WAN (from office/remote location to server)
- Open server supervisor through existing HTTPS path (`https://ren.ghostsserver.com` or dedicated forwarded hostname/port mapped to `vnm-native` port `8310`). Must not collide with main VNoctis nginx routing — plan a dedicated hostname/port mapping for `vnm-native` (currently a standalone server on port `8310`, not behind main VNoctis `/api` — verify nginx/authentik proxy forwards HTTP + WebSocket upgrades plus long-lived WS without short read timeouts).
- **Verified ICE/UDP constraint in current code (`sessions.py` lines 521–527 & `rewrite_sdp` lines 694–716):**
  - Each game container's `aiortc` binds UDP port `10000/udp` inside its container, published on host interface `VNM_NATIVE_ICE_BIND_IP` (default `0.0.0.0` on server compose) at a **random ephemeral host port** chosen by temporarily binding port `0`.
  - Supervisor rewrites server SDP `host` candidates to `<advertise_ip>:<mapped_host_port>` and **drops non-host candidates** (and `.local` mDNS).
  - Consequence for WAN: **WebRTC media does NOT travel through nginx/authentik HTTPS proxy.** Browser media packets go over UDP to `<advertise_ip>:<ephemeral_mapped_port>`. Because mapped ports are currently random per session in the ephemeral range, router/firewall port-forwarding is impractical without a small change.
- **Small planned networking addition for remote runs (in B1 scope when WAN testing is wanted — tiny, self-contained):**
  - Add optional supervisor setting `VNM_NATIVE_UDP_PORT_RANGE` (e.g. `"40000-40015"` on server compose; default unset = current ephemeral behavior). When set, supervisor allocates host UDP ports from that fixed small pool (skipping ports bound by running sessions) and maps each container's `10000/udp` to that chosen host port. Also retry on `docker run` port-bind race when falling back to ephemeral ports.
  - Router/firewall forwards UDP `40000-40015` → server LAN IP `40000-40015`; `VNM_NATIVE_ADVERTISE_IP` / SDP rewrite uses the public IP when explicitly set (keep unset/auto-LAN for pure LAN runs so LAN clients don't hairpin through public IP — **store `advertiseIp` and `hostUdpPort` per session in `sessionInfo` metadata and flag `wanHairpinRisk` if page URL host is a private LAN IP but `advertiseIp` is a public IP** so misconfigured NAT hairpinning is obvious in results!).
  - Suite records effective `advertiseIp` and `udpMappedPort` per case. If ICE fails to connect within timeout (e.g. 20 s), case fails fast with clear error (`WebRTC ICE failed — check UDP port forward for mapped host port`) instead of hanging battery.
  - TURN/`VNM_NATIVE_ICE_SERVERS` is client-side `iceServers` config today; because server SDP drops non-host candidates, TURN-relayed server candidates are **not** offered — so direct UDP port-forwarding is the supported remote path in this plan (documented explicitly so nobody assumes TURN is an instant fallback).
- **Cross-environment check:** when comparing LAN vs WAN runs, confirm in Run detail that LAN run used LAN `advertiseIp` (no `wanHairpinRisk` flag) and WAN run used public `advertiseIp` with `icePathChanged=false` and a baseline `wsPing` consistent with remote RTT.
- Bandwidth variables on remote: test `bitrateMbps` points (`4` / `12` / `20`) in Extended battery against your 1 Gbps upload and remote download, recording `avgMbps` vs target bitrate plus `framesDropped` / `freezeCount` / `jbDelayMs`. Note TCP-based WS input/probe messages experience head-of-line blocking if WAN link congests — visible directly as correlation between `wsPing` spikes and `xTail` spikes.

---

## 9. Validation plan for the bench suite itself (before trusting any numbers)

Following the D30 lesson, the bench suite gets validated **adversarially** before we rely on its output:
1. **Unit tests pass** in Linux supervisor container (`test_bench.py` + existing 21 tests).
2. **Fault-injection test (test-only env or WS debug flag, disabled by default, never enabled in compose defaults):**
   - `VNM_BENCH_TEST_LAG_MS=120` on `entry.py` (for local verification only) artificially delays `pong` and `loop-pong` by 120 ms → suite-reported median must be within `120 ms ± 10 ms` (loopback jitter small). Reset env to 0 immediately after test.
   - `VNM_BENCH_TEST_DROP_PCT=50` drops half of replies → suite reports `timeoutCount ≈ totalCount/2`, `okCount < totalCount` warning badges appear in History/Compare, and deltas are suppressed/greyed (no false "green" wins).
3. **Cross-check against known physical constraints:** on loopback `wsPing` median must never be negative and must be < `loopRtt` median (game loop takes at least as long as immediate WS reply on the same path); `xTail` `okCount` should be 24/24 on a quiet local session (investigate immediately if not).
4. **Crash/disconnect recovery test:** start a battery, close browser tab mid-case after at least 1 case completed, reopen Bench → History shows run with `status` still `running` (or reconciled on load to `interrupted`) and the completed case fully stored with summary + raw samples. Import/export round-trip preserves data.

---

## 10. Milestones, rough sizing, and explicit scope cuts

All work on `feature/vnm-native` only, never `main`, never touching main VNoctis `vnm-api`/`vnm-ui`/`compose.yml`.

### Milestone B1 — Core probes, storage, Bench UI, comparison & export (recommended first slice)
Delivers ~80% of objective value using **only existing proven probe mechanics** (`wsPing` + `xTail` + `streamHealth` + ICE metadata):
- `entry.py`: `ping`/`pong` handler (~5 lines).
- `src/bench.py` + `src/main.py`: storage on `/bench-data` volume, CRUD, import/export JSON, CSV export, auto-prune with pin protection; `gameFps` optional per-session field in `POST /api/sessions`; `VNM_NATIVE_UDP_PORT_RANGE` fixed UDP port-pool allocation (for WAN port forwarding) + `advertiseIp`/`hostUdpPort` stored on session records.
- Both compose files: add `native-bench` named volume (`/bench-data`) and `VNM_NATIVE_BENCH_MAX_RUNS` env.
- Static `bench.js` + link in `index.html` + `no-store` route in `main.py`: Preflight, New Run wizard, BenchRunner orchestrator (`wsPing` + `xTail` on `video`, optional `canvas`), live progress + cancel/pause-on-hidden/scene pause, History list, Run detail, Compare (2–4 runs with deltas & timeout warnings), JSON/CSV export & import, subjective `feel` annotation.
- `test_bench.py` unit tests + adversarial local Playwright validation (`VNM_BENCH_TEST_LAG_MS` / drop test) + clean container teardown verification.
- Rough sizing: moderate focused chunk (largest part is self-contained vanilla JS UI & orchestrator — no changes to encoder, capture, or Ren'Py).

### Milestone B2 — Game-loop RTT (`loopRtt`) and container CPU/capture stats depth
- `zzz_vnm_bench.rpy` overlay staged into `/vnm-config` (localhost UDP `127.0.0.1:18765`, non-blocking `sendto`/`recv`, `try/except` self-disabling on error).
- `entry.py` asyncio UDP bridge (`127.0.0.1:18766`) ↔ WS `loop-ping`/`loop-pong` with `runToken`/`seq` pass-through and `gameQueueUs` duration field.
- JS integrates `loopRtt` metric (idle samples + optional input-load samples in Extended), Python summary tests extended for `loopRtt`, run JSON/UI columns/comparison include `loopRtt` and `gameLoopHzObserved`.
- Wire per-case container CPU (`container.stats(stream=False)` start/end) and `capture+convert avg/max` log extraction into saved case metadata.
- Rough sizing: smaller than B1; main risk is `.rpy` overlay loop-hook timing cadence, which we measure directly via `gameLoopHzObserved` and document.

### Explicitly left out of v1 (scope control)
- Multi-client simultaneous stress testing.
- TURN server installation/management (suite only *reports* if ICE chose relay; setting up TURN is a separate decision if remote UDP direct fails).
- Automated plot generation in browser (CSV export is enough for pandas/matplotlib offline; can add a tiny offline summary/plot script later if wanted).
- Cross-game auto-comparison scoring (different games have different render loads — results always shown per `gameId`).

---

## 11. Key design takeaways for implementation

1. **Browser clock only for round trips; sequence-token matching for correlation; timeouts counted, never dropped.**
2. **Results persist server-side per case as they complete** on a dedicated Docker volume, survive disconnects and restarts, and can be imported into one supervisor's history for cross-environment comparison.
3. **Compare like with like:** fixed `batteryVersion` and `caseKey` grouping, explicit `metricKind` labels for `video` vs `canvas` `xTail` endpoints, and visible flags for `relay`, `ICE path changed`, `other sessions running`, or incomplete sample counts.
4. **Inert on games when not benching:** WS `ping` costs nothing when unused; overlay bench socket only replies to loopback datagrams sent by `entry.py` and can never block or crash the game loop.
