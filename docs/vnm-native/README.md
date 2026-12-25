# vnm-native: Native Linux Streaming Workspace

This directory is the persistent design workspace for **native Linux game streaming** (`vnm-native`), an alternative play mode to Ren'Py `web_build`. It exists so design context, product decisions, and rejected ideas survive across sessions and agents without re-deriving them from chat logs.

Related documents:

- **[concept.md](concept.md)** — the problem being solved, product goals, non-goals, user experience, and how it complements `web_build`.
- **[plan.md](plan.md)** — proposed container architecture, auth/proxy topology, GPU configuration, session lifecycle, security isolation, and phased delivery plan.
- **[decisions.md](decisions.md)** — decision log (accepted owner decisions, proposed defaults, open questions, and explicitly rejected options).

## Current status

- **Phase:** Local-only Phase 0 prototype **tested by owner and confirmed functional** on branch `feature/vnm-native` (`services/vnm-native/` + `compose.native-local.yml`, PR #4).
  - Owner verdict: proof of concept works (visual launch, input, saves; initial audio static root-caused and fixed). Initial tuning feedback: crushed resolution and ~500 ms audio lag → addressed by switching Kasm from default `video_quality=2` (Medium, 960×540 JPEG q5) to `video_quality=4` (Extreme, up to 1920×1200, q9, 60 fps), matching 4:3 display default (`1280x960`) for AC, and tightening AudioWorklet jitter buffers (70 ms prebuffer, 200 ms max backlog) with native 44.1 kHz mono Pulse capture (`PULSE_LATENCY_MSEC=20`).
  - Runs on **127.0.0.1 only** (never LAN/public). Still **not** wired into `vnm-api` or `vnm-ui` yet — next decision is whether to integrate into VNoctis (auth + "Play Natively" in game modal) based on owner experience.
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
