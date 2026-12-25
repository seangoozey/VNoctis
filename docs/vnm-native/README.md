# vnm-native: Native Linux Streaming Workspace

This directory is the persistent design workspace for **native Linux game streaming** (`vnm-native`), an alternative play mode to Ren'Py `web_build`. It exists so design context, product decisions, and rejected ideas survive across sessions and agents without re-deriving them from chat logs.

Related documents:

- **[concept.md](concept.md)** — the problem being solved, product goals, non-goals, user experience, and how it complements `web_build`.
- **[plan.md](plan.md)** — proposed container architecture, auth/proxy topology, GPU configuration, session lifecycle, security isolation, and phased delivery plan.
- **[decisions.md](decisions.md)** — decision log (accepted owner decisions, proposed defaults, open questions, and explicitly rejected options).

## Current status

- **Phase:** Local-only Phase 0 prototype on branch `feature/vnm-native` (`services/vnm-native/` + `compose.native-local.yml`, PR #4).
  - **VNC baseline (owner-tested):** functional proof of concept (native 7.4.4 launch, input, per-user `--savedir` saves), but owner judged picture washed-out/blurry and AudioWorklet PCM audio laggy or dropping out. Retained as selectable mode `vnc` for A/B comparison only.
  - **WebRTC spike (default mode `webrtc`, browser-verified):** one `RTCPeerConnection` per viewer streaming H.264 (libx264 5–16 Mbps `zerolatency`) video + Opus audio to native `<video>` for browser A/V sync, with XTest mouse/keyboard over signaling WS, Xvfb at native `1280x720` undecorated, and loopback UDP SDP rewrite without TURN. Playwright verified crisp video (~30 fps), Opus audio RTP (~120 kbps during music), click-through to New Game, `Space` advancing dialogue, reconnect, and persistent saves. **Owner subjective comparison (picture vs. local game, A/V sync, latency) is the next decision gate** on whether to integrate into `vnm-api`/`vnm-ui` and whether to target LAN access.
  - Runs on **127.0.0.1 only** (both supervisor HTTP and WebRTC UDP published ports). Still **not** wired into `vnm-api` or `vnm-ui`.
- **Phase 0c (stabilized 2026-12-24 — OWNER ACCEPTED locally, see D18):** D16's first Phase 0c pass failed owner testing (8–12 s freezes from REMB NVENC resets + non-IDR `PictureType.I` without `forced-idr`, plus main-loop XOpenDisplay/XSync per click). Stabilized build reverts to `54938ee` blocking pipe-paced capture (fixed FPS) and direct single-display WS input, keeps zero-lookahead NVENC with **`forced-idr=1`** and **fixed per-session bitrate** (never rebuilt on REMB), and keeps the isolated UX wins (fullscreen wrapper, XFixes custom cursor canvas, external-link toast, game render-FPS cap, stats HUD). Glass-to-glass hover on 30 fps stream is ~130–270 ms with zero multi-second freezes; ~50 ms target would need a separate 60 fps capture experiment. See D17 in `decisions.md` and `services/vnm-native/README.md`. **Owner verdict on `d5489b4` (D18):** 720p very responsive (below threshold to matter), 1080p looks good and acceptable responsiveness, audio great; local viability gate passed. Next goal named by owner: achieve this responsiveness over the internet (WAN).
- **Primary metric:** **time-cost vs. return value** (owner decision, see D10). No niche-game heroics, no reviving 7.4 web video.
- **Parallel merged work:** Layer 1 static web preflight and Layer 2 target-SDK `lint` are merged into `main` (PR #3). They feed Build Options and flag native-stream candidates (`nativeStream.suitableForNativeStream`).
- **Repo workflow rules (`AGENTS.md`):** Canonical remote is `origin` (`https://github.com/seangoozey/VNoctis.git`). Never commit feature work directly to `main`, never push to or PR against the historical `starrlord` upstream, and never merge without explicit owner approval. Merges are non-squash (`--no-ff`). Do not bump application versions on feature branches.

## Established background from investigation

Facts verified during prior sessions (local Docker + browser testing and upstream changelog reading):

- Another Chance (`test-data/AnotherChance-v1.69-pc`, Ren'Py 7.4.4) builds and plays through intro on pinned SDK `7.4.11` (`series-pinned` policy, commit `795962f`) with `another-chance-ipatch-v3.6.rpy`, then later hits `RuntimeError: maximum recursion depth exceeded` in the game's own `NotificationHider.__call__` (`screens/notification_side.rpy` line 7) during `int_alarm.rpy` line 113 on `7.4.11`. Exact `7.4.4` instead crashes at `intro.rpyc` line 58 with `Creating subsurface failed. child size = (455.0, 772.0)` due to 7.4.4 `webloader` calling `renpy.display.render.free_memory()` on each progressive image download (removed in 7.4.11).
- The game runs **natively on 7.4.4 without crashing** and already bundles `AnotherChance.sh` plus `lib/linux-x86_64/librenpython.so` — it can run on Linux natively with **zero web build step**.
- Its `renpy/*.py` files are byte-identical to stock 7.4.4; custom engine behavior lives in `game/` scripts (`engine/character.rpy` `BaseChar` hooks, monkeypatches via `ipatch` wrapping `ADVCharacter.do_display`).
- Ren'Py official changelogs describe 7.x web as beta aimed at small games and demos, added incremental (progressive) download in 7.4, and only added web movie playback in 8.1 (`7.4` `web.rpy` strips videos during repack). Python 2.7 continued past 7.4 through **Ren'Py 7.5.3** (Sept 10, 2022), which added browser `RangeError` memory workarounds and web audio fallback.
- Prior commits now in `main`: `001b5b5` (OpenGL runtime libs), `f59130c` (legacy `web_build` adapter), `795962f` (pinned series SDK policy, `7.4 → 7.4.11`), `ef1a71f` (legacy preview `webserver` stub + docs). Release `v1.1.0` was merged via PR #1 (`c18658e`).
