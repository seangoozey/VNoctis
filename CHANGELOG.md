# Changelog

All notable changes to VNoctis are documented in this file. The format is based
on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and release versions
follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.4.0] - 2027-01-01

Adds an opt-in lane-based web builder with a Python 2 runtime lane and modern
Python 3 lane, versioned per-release SDK caching with dedicated download jobs
and an admin SDK dashboard, a plugin-based shell/overlay pipeline, optional
Playwright browser verification staging for candidate builds, and stronger
build-preflight and candidate/evidence/notes lifecycle handling. New builder
feature flags default to `false`, so default configuration preserves legacy
`1.3.0` builder behavior until flags are enabled.

### Added

- **Build lanes and per-game host SDKs (plugin mode):**
  - `py2-pyapp` lane compiles Python 2 generation games (bundled engine `< 8.0`
    when `WEB_LANE_ROUTING=true`) using pinned host SDK `7.6.3` and its pyapp
    web runtime. Builds are online-only (no offline service-worker cache) and
    use an isolated `py2` save domain on promotion.
  - `py3-modern` lane uses host SDK `PY3_MODERN_HOST_SDK` (default `8.6.2`,
    exact `major.minor.patch` release string) with per-game `hostRelease`
    overrides of `8.5.2` or `8.6.2` in Build Options. Explicit lane overrides
    (`py3-modern`, `py2-pyapp`) take precedence over automatic lane routing.
  - Preflight Auto host selection on `py3-modern` scans source scripts for
    Python keyword character names (`define`/`default` speakers named with
    reserved keywords) and selects host `8.5.2` when present. In Auto mode only,
    a `py3-modern` syntax failure retries once on `8.5.2` (when game engine is
    `<= 8.5.2`) with clean staging; manual host overrides never auto-retry.
  - Build Options shows game engine version, effective lane, host SDK version
    and whether that host SDK is already cached on the server. Lane builds pin
    their lane host SDK; cached per-game target dropdown is hidden or adapted
    per lane mode. Games with host SDK below game engine version are refused
    before queuing SDK download jobs.
- **Versioned SDK manager and SDK dashboard:**
  - Per-release SDK cache under `/renpy-sdk/.vnm-sdk-versions` with pristine
    per-release SDK copies so builds do not cross-contaminate shared SDK web
    templates or launcher scripts across games.
  - SDK downloads run as dedicated Jobs visible on the Jobs page. Admin
    Dashboard gains an **SDK** section listing cached SDK versions, their disk
    usage size, and an abandon/remove action to free cached versions.
- **Plugin-based shell and overlay pipeline:**
  - `WEB_PLUGIN_REGISTRY` and `WEB_TEMPLATE_SHELL_HOOKS` (must always match)
    enable a manifest-driven plugin registry with lane compatibility checks,
    plugin summaries on build cards, and ownership-tracked overlay files.
  - Built-in plugins include base shells (`modern_shell`, `pyapp_shell`) plus
    `config_profile`, `progressive_policy`, `lazy_saves`, `modern_offline_manifest`,
    `save_metadata`, `py2_gl2_video`, `py2_httplib_compat`, `py3_stdlib_compat`,
    `legacy_urlopen`, and `modern_startup_scheduler`.
  - Both base shells serialize Emscripten `FS.syncfs` calls to prevent overlapping
    IDBFS flushes during engine saves and page unloads.
  - `pyapp_shell` fatal exception overlay surfaces the real Python traceback
    when a build exits (`Bye!`) instead of showing a bare `Bye!` screen. It
    automatically exits browser fullscreen so the panel is not hidden under a
    fullscreen canvas, offers **Copy traceback** (with non-HTTPS clipboard
    fallback) and **Download traceback.txt**, and leaves Ren'Py's native
    `_exception` screen (with Ignore/Rollback) untouched when that screen is
    shown instead of exiting.
- **Playwright smoke verification and candidate staging gate:**
  - With `WEB_PLAYWRIGHT_GATE=true`, builds stage into a candidate slot first
    and run headless Chromium verification before any active build is replaced.
    Active web builds are never overwritten by unverified output.
  - Verifier checks boot to interaction loop, Python bridge `scriptEntry`,
    renderer/`videoSupported`, externalized/local `movieProbe`, and an isolated
    local save/load roundtrip (`menuSmoke`) flushed to IDBFS; detects Ren'Py
    `_exception` screens and reads `traceback.txt` from Emscripten `FS` (works
    even after engine `Module.quit` kills the Python bridge), extracting concise
    Python exception summary lines. Captures `before.png`, `movie.png`,
    post-menu `menu.png`, and exception/timeout screenshots plus a JSON
    `report.json` bundle stored outside nginx-served build directories.
  - Candidate test builds and Test Play use isolated `cand-<12hex>` save
    domains (`SaveDomainSnapshot` sidecar storage); test saves never touch
    production saves and do not carry over on promotion. Non-default `py2`
    saves also live in `SaveDomainSnapshot`, leaving `default` save tables
    untouched.
  - Candidate cards show verification badges, metrics summaries, **Re-run
    verify**, **Test Play**, **View evidence report & screenshots**, and manual
    or automatic **Use for Web play** promotion. `promoteOnPass` defaults on
    only when no active build is present. Auto-promotion also requires
    `WEB_AUTO_PROMOTE_REQUIRES_PASS` (default `true`) when gate mode applies,
    and preflight `monkeypatchScreen` results of `high-risk` or `native-only`
    never auto-promote even if opted in (manual promote still allowed).
- **Candidate history and build metadata lifecycle:**
  - First-time promotion keeps the promoted build's record marked `promotedAt`
    rather than deleting it. Build history now includes **Promoted build
    records** with label, notes, log link, and **View evidence** link.
  - Clicking **Use for Web play** auto-saves any unsaved open label/notes draft
    first (and stops before opening confirmation if saving fails).
  - Evidence endpoints authorize evidence bundle IDs for a game via its
    candidate row, active `.vnm-build.json` `candidateId` marker, or producing
    `WorkJob` input snapshot, so evidence links on promoted active builds keep
    working even if the original candidate row was removed by older versions.
    The evidence modal reads the full screenshot list from `report.json`.
  - Web build cards display game patch status (patched count/names or not
    patched) just above the plugins applied list.
- **Lane-aware and script-level preflight screening:**
  - Preflight reports the SDK host/lane it actually checked against (e.g.
    `py2-pyapp` host SDK `7.6.3`) and separates legacy video stripping from
    browser-streamed/externalized video findings and counts.
  - Non-blocking cross-version `.rpy` re-parse warning fires only when source
    and build host cache salt (`RPYC_MAGIC` and `script_version`) do not match,
    including bundled `renpy/script.py` cache salt comparison when available.
  - `.rpyc` non-executing AST/string-pool checks, monkeypatch/native-only static
    screening with UI indicators, and per-build plugin/normalizer/rewrite and
    externalized-video summaries persisted on candidate markers.

### Changed

- With **Build** clicked in the patch window, navigation goes to **Build
  Options** rather than building immediately. Patch package paths and storage
  permissions hardening avoid EACCES/`files` path failures on toggling and build.
- Stale build detection (`checkStaleBuilds`) now skips Ren'Py runtime log files
  `log.txt`, `traceback.txt`, and `errors.txt` alongside `saves`, `cache`, and
  `__pycache__`, so running a native desktop build no longer falsely marks a
  web build `stale`.
- Builder logs distinguish configured `RENPY_SDK_VERSION`, game engine version,
  resolved lane host SDK, and final build SDK version instead of printing a
  single misleading "SDK version" line.

### Fixed

- **Candidate slot swap integrity:** promotion is idempotent per candidate/job
  under a per-candidate lock, preventing double swaps on duplicate callbacks or
  double-clicks. When replacing an existing active build, the candidate row and
  its `.vnm-build.json` marker are rewritten to describe the displaced files
  (never keeping promoted Playwright/lane/host metadata on displaced build
  files). Startup reconciliation restores interrupted staging swaps, syncs
  active pointers from on-disk markers, and repairs legacy mixed candidate rows.
- **Evidence and notes loss on promotion:** fixed 404 `CANDIDATE_NOT_FOUND` on
  View evidence after promotion deleted or repurposed candidate rows; fixed
  candidate notes being discarded by promotion (unsaved drafts now flush first,
  and promoted records are kept rather than deleted). Fixed candidate DELETE
  on promoted records removing active files (now returns `409` with guidance).
- **Evidence screenshot list and UTF-8 report writes:** evidence modal now uses
  `report.json`'s `screenshots` array (showing `menu.png`, `exception.png`,
  `late-exception.png`, etc.) and `evidence ENOENT` errors include the expected
  `.vnm-evidence/<id>/report.json` path. Playwright report writing sanitizes
  lone surrogate characters from binary `.rpyc` traceback dumps so JSON writes
  never fail with `surrogates not allowed`. Verifier console filtering ignores
  the benign Emscripten `FS.syncfs operations in flight` overlap warning only
  (real IDBFS/IndexedDB errors are still reported).
- **Stability and permissions:** permission-denied and `EPERM` retries on
  cross-user candidate renames with explicit `409` guidance; legacy ZIP64
  archive extraction compatibility; targeted SDK download URL and version
  parsing checks; stale queued `buildStatus` flag repair before queuing new jobs.
- **Runtime compatibility:** `py2-pyapp` WebGL2/GL2 enablement for games whose
  `00compat` disables GL2 (`py2_gl2_video`), `py3_stdlib_compat` for removed
  stdlib modules on 8.6.x hosts, `py2_httplib_compat`, legacy URL-open hooks,
  and non-fatal keyword-speaker host preflight checks (with fallback retry only
  in Auto mode).

### Migration notes

- **Additive database migrations and code-only rollback support:** Prisma
  `migrate deploy` runs automatically on API startup and applies two additive
  migrations (`lane_candidates_and_save_domains`, `game_active_web_lane`):
  defaulted/nullable columns on `WebBuildCandidate` and `Game` plus the new
  sidecar `SaveDomainSnapshot` table. Legacy save tables and `default` save
  namespaces are unchanged. Code-only rollback to `1.3.0` images without a
  database downgrade is supported (older API ignores the added columns and
  sidecar table), though standard pre-upgrade backup of `${VNM_ROOT}/data` is
  still strongly recommended before deploying or rolling back.
- **Feature flags default to `false` (legacy v1.3.0 builder behavior):**
  after updating images and `compose.yml`, no `.env` changes are needed for
  legacy behavior. To opt into the new lanes, set flags in `.env` and recreate
  `vnm-api` and `vnm-builder` (see `docs/web-builder-rollout.md`):
  - `WEB_PLUGIN_REGISTRY=true` and `WEB_TEMPLATE_SHELL_HOOKS=true` **must be set
    to the same value** (mismatch fails builder startup and returns
    `409 FLAG_MISMATCH` on API build requests). Enable both together.
  - Add `WEB_LANE_ROUTING=true` to auto-route bundled engine `< 8.0` games to
    `py2-pyapp` (leave `false` to run all new plugin builds on `py3-modern` for
    an initial soak). Add `WEB_PLAYWRIGHT_GATE=true` to stage builds as
    verified candidates; `PY3_MODERN_HOST_SDK=8.6.2` is the default py3 host
    (set an exact `major.minor.patch` version).
  - **Instant global rollback to legacy builder:** set those flags back to
    `false` and run `docker compose up -d` for `vnm-api` and `vnm-builder` —
    builder startup restores the legacy SDK web template when
    `WEB_TEMPLATE_SHELL_HOOKS=false`. Existing active web builds are not rebuilt.
- **Compose updates and volumes:** `compose.yml` adds the new environment
  variables and defaults; pull the updated `compose.yml` (and carry the new env
  entries into any local compose overrides). Preserve named/bind volumes for
  `/data`, `/web-builds`, `/renpy-sdk` cache, and `/patches-store` — never run
  `docker compose down -v`. For full rollback to `1.3.0`, stop the stack and
  restore `${VNM_ROOT}/data` (and `/web-builds` if restoring pre-upgrade active
  pointers) from backup before starting `1.3.0` images.
- **Host SDK downloads on first lane use:** lane host SDKs (`7.6.3` for
  `py2-pyapp`, `8.6.2` for `py3-modern` default, and `8.5.2` for Auto fallback or
  manual `hostRelease` overrides) are downloaded and cached on demand. Pre-cache
  them from Admin → SDK Jobs before running large candidate batches so builds
  do not wait on multi-hundred-megabyte SDK downloads mid-build. Per-release
  cached SDKs and build artifacts add disk usage under `/renpy-sdk` and
  `/web-builds`; unused SDK releases can be abandoned from Admin → SDK.
- **Known limitations in `1.4.0`:**
  - Playwright smoke verification is a smoke gate, not proof of playability: it
    runs at the first interactive Python context (which may be a pre-menu
    content-warning screen) and does not click New Game into gameplay, exercise
    custom load buttons, or measure idle CPU usage. Use Test Play and build
    notes for final judgment; Playwright badges and stored summaries reflect the
    verifier version at build time unless re-run.
  - New shell features (`FS.syncfs` serializer and pyapp exception overlay
    1.0.5) apply to **newly built** web bundles; existing promoted builds gain
    verifier v11 checks on **Re-run verify** but need a rebuild for shell changes.
  - `py2-pyapp` v1 is online-only (no offline cache) and uses its own `py2` save
    domain. Cross-version py2 bytecode/style drift on some older games (e.g.
    legacy style `align` values or custom loaders calling pre-7.6
    `FileLocation.load`) is surfaced in evidence/traceback overlays rather than
    patched by global builder shims.
  - Previously lost candidate notes from promotions performed before `1.4.0`
    are not retroactively recoverable from the database.
- Recommended deployment is immutable tags (`v1.4.0`) or pinned image digests
  rather than `:latest`. Keep existing Compose overlays (including any local
  image-tag overrides) in every `docker compose` invocation.

## [1.3.0] - 2026-12-27

Adds per-game production launch modes (`auto`, `web`, `native`, `unplayable`,
`untested`) that reconcile Web and Native play between Manager and Gallery,
rebuilds the web artifact lifecycle around non-destructive candidate build
slots, moves installed patch packages into dedicated patch storage, and
hardens library scanning against source loss and unmanaged files.

### Added

- **Per-game launch modes and Gallery reconciliation:**
  - New `Game.launchMode` (`auto` default) with `MIN_AUTO_WEB_SDK = 7.6.0`:
    `auto` serves Web when a build passed with a target SDK ≥ 7.6.0 (or a legacy
    build with no recorded SDK target) and otherwise behaves as `untested`.
    Explicit modes are `web`, `native`, `unplayable` (kept in Manager for
    retesting, hidden from Gallery without deleting), and `untested` (hidden).
  - Gallery now shows a single decided `Play` / `Resume` action with a visible
    `Web` or `Native` pill (native-only games also respect the per-user native
    streaming permission). Running native sessions resume directly without
    starting a duplicate container. Native cards, hero, and detail view include
    a quality preset picker whose last choice is remembered per user.
  - Manager shows separate admin test buttons (`Play`/`Build…` and `Native`)
    alongside an admin-only launch-mode selector, plus card status indicators
    (blue check for Web, green check for Native, yellow question mark for
    Untested, red X for Unplayable) and a **Build Status** section. Save History
    is hidden on native-only games because web and native saves are incompatible.
- **Web artifact lifecycle and candidate builds:**
  - `buildStatus` now reports the last build job outcome while a separate
    `webArtifactState` tracks whether active web build files are on disk.
  - Candidate build slots under `/web-builds/.vnm-candidates/<gameId>/…` let
    admins test alternate SDK targets or patch combinations without replacing
    the active web build. Candidates can be **Test Play** (isolated from active
    server saves, save-sync bridge, and offline service worker — candidate saves
    stay in the browser test session and do **not** carry over on promotion),
    promoted reversibly into production (`Use for Web play`), or retired.
  - Build Status renders the active web build and retained builds as wide cards
    showing SDK target, size, patch revision, and build-log link, and records
    `activeBuildJob` (the job that produced the active build, not the latest
    possibly-failed job).
  - **Build labels and notes** on builds and candidates, preserved when builds
    are retired or removed. A collapsible **Build history** drawer keeps
    non-destructive retirement records (with removal reason and log link) plus
    recent **failed build attempts** (SDK target, label, error, log link) so
    known-bad SDK routes are visible before rebuilding. Build Options warns
    when an SDK target has already failed.
  - Build target **SDK dropdown** listing `Recommended (8.5.2)`, `Target`
    (game's original SDK version), all other downloaded SDKs from server cache,
    and `Default policy`, replacing the free-text target input. Uncached custom
    overrides remain selectable.
- **Imports and host file placement:**
  - Explicit **Import prebuilt web ZIP** in Build Status (validated, staged, and
    atomically swapped without touching the active build until verified),
    replacing blind in-folder ZIP auto-import during scans.
  - **Unpacked Folder** tab in Import Game (directory picker or drag-and-drop)
    sharing the same finalization pipeline as archive/URL imports.
  - **Patch storage relocation:** installed patch packages now live in
    `${VNM_ROOT}/patches` (`/patches-store`, `PATCH_STORAGE_PATH`) instead of
    `/web-builds/.vnm-patches`, mounted read-only on `vnm-builder` and read-write
    on `vnm-api`. A verified startup migration moves existing packages over.
  - New `VNM_AUTO_DISCOVER_SOURCE_FOLDERS` environment variable (default `true`,
    forwarded by Compose): keeps current auto-adoption of Ren'Py folders dropped
    into `/games`; set to `false` to require **Import Game** for new registrations
    while still tracking `sourceMissing` on existing games. README documents
    exact `/games` and `/web-builds` behavior for host and SMB-share placement.

### Changed

- Scanner hardening: missing source folders mark games `sourceMissing` rather
  than deleting game rows, patches, saves, or logs; missing-source and orphan
  passes are skipped on empty or unreadable mounts; `.vnm-*` system directories
  are never swept or watched; orphan cleanup removes only directories carrying a
  `.vnm-build.json` ownership marker and reports unmarked unknown entries via an
  admin-only cleanup API; watcher events debounce for 12 seconds.
- Modal from **Build** in the patch window now opens **Build Options** rather
  than building immediately; modal Play on unbuilt games opens **Build…**;
  deprecated Build & Play flow replaced so `/play` URLs no longer request
  `/games/undefined/sdk` or `/library/undefined/compression`.
- Game modal no longer loses input/dropdown focus on background polls, and
  build submission is guarded against same-tick double-click 409 conflicts.
- Build errors show the server's specific message inline (e.g. patch validation
  failure with a one-click **Build without patches** shortcut) instead of bare
  `Conflict`, and stale `buildStatus` queued/building flags self-heal when no
  active job exists.
- Build log viewer pages up to 8 MiB per request without replaying completed
  logs like a live build, pins its header while scrolling, and groups package
  writing, `Creating package…`, and `[compressor]` spam into collapsed groups
  (lazy-mounted DOM). Navbar **Jobs** button styled amber with a queue icon.

### Fixed

- Candidate promotion `EPERM` between root-run builder and PUID-run API: builder
  makes published trees and candidate/staging parent directories shared-writable,
  API promotion uses retry-safe rename with rollback and clear `409` errors, and
  explicit web ZIP swaps use the same safe rename.
- Promoted candidate `500` errors and stale candidate metadata wiping modal
  state on launch-mode updates or artifact removal.
- Patch files being lost when toggling patches off/on and rebuilding (enabled
  patches are read from dedicated patch storage, not web-build directories).

### Migration notes

- **This release is NOT transparently reversible to `v1.2.0` by switching image
  tags alone.** It applies three database migrations (`game_launch_mode`,
  `web_artifact_lifecycle`, `build_labels_notes_history`) and **moves installed
  patch packages out of `<web-builds>/.vnm-patches` into `${VNM_ROOT}/patches`**
  (deleting the legacy directory after hash verification). Rolling back code to
  `v1.2.0` without restoring backups leaves patches in a location `1.2.0` does
  not read. Take a full pre-upgrade backup first.
- **Back up before upgrading** (with containers stopped or database quiesced):
  - `${VNM_ROOT}/data` (SQLite database, JWT secret, persisted config)
  - `${VNM_ROOT}/web-builds/.vnm-patches` (legacy patch location) and
    `${VNM_ROOT}/patches` (new patch location)
  - `${VNM_ROOT}/web-builds` (active and candidate web builds)
  A web save backup ZIP is not a complete application backup.
- **Startup behavior on upgrade:** Prisma migrations apply automatically on API
  start. Patch packages in `<web-builds>/.vnm-patches` are copied to
  `${VNM_ROOT}/patches` and verified by file hash and size before legacy files
  are removed; on mismatch, legacy storage is left intact. Ensure
  `${VNM_ROOT}/patches` has sufficient free space during first startup. No
  manual `.env` changes are required (`VNM_AUTO_DISCOVER_SOURCE_FOLDERS`
  defaults to `true`).
- **Rolling back after an upgrade:**
  - *Full rollback (supported):* stop the stack and restore `${VNM_ROOT}/data`
    and `${VNM_ROOT}/web-builds` (including `.vnm-patches`) from the pre-upgrade
    backup, then start the `v1.2.0` images.
  - *Code-only rollback without database restore (partial data risk):*
    additionally copy `${VNM_ROOT}/patches/<gameId>/<packageId>` back into
    `${VNM_ROOT}/web-builds/.vnm-patches/<gameId>/<packageId>` so `1.2.0` can
    find installed patches, and note that builds promoted from candidates or
    web states recorded only in `1.3.0` may not be recognized by `1.2.0`.
- Recommended deployment is immutable tags (`v1.3.0`) or pinned image digests
  rather than `:latest`. Keep existing Compose overlays (including any local
  image-tag overrides) in every `docker compose` invocation.

## [1.2.0] - 2026-12-26

Adds optional native Linux GPU game streaming alongside web play, an embedded
benchmark and supervisor admin suite, and advisory web preflight/lint checks.

### Added

- **Native Linux game streaming (opt-in):** runs a game's bundled Linux build in a
  fresh per-session Docker container on server GPU (NVENC H.264 encoding with
  VirtualGL OpenGL, automatic `libx264` CPU encoding fallback) or CPU OpenGL,
  streaming H.264 video and Opus audio over WebRTC into the browser player.
- Player and launch UX: `▶ Native` and direct `▶ Resume` buttons in Game Details,
  pre-launch settings dialog (`1080p · 30 fps · 12 Mbps · Canvas` default, resolution /
  FPS / bitrate selectors, Canvas vs. Video fallback toggle, skip-splash option,
  and Mobile preset `720p · 30 fps · 6 Mbps`), low-latency direct canvas draw with
  stale-frame drop, wrapper fullscreen, live 30/60 fps tuning, game cursor overlay,
  external-link prompt card, and stats HUD.
- Top navbar **Native** admin page (`/admin/native`, monitor icon): supervisor
  status monitor and runtime rebuild control, live native session list with logs
  and confirmed stop, and an embedded responsiveness **Benchmark** suite with
  resolution/mode/FPS/bitrate matrices, environment tags, saved runs, comparison,
  and JSON/CSV export/import.
- Per-user native permission control in User Management and Create User
  (`nativeStreamAllowed`, default on; admins retain access to prevent lockout),
  plus a server-wide `native` Compose profile and `VNM_NATIVE_ENABLED` flag.
- Enabled game patches applied automatically to native sessions as ephemeral
  per-session overlays (`/patches`) without modifying `/game` or `/games`.
- Source-managed per-session runtime image (`VNM_NATIVE_RUNTIME_AUTO_REBUILD=true`
  by default): the supervisor builds the game runtime image from checkout source
  and rebuilds it automatically when runtime source changes, with no manual
  runtime `docker build` step required after git updates.
- Advisory **Web preflight** panel in Build Options: static scan of loose files,
  archives, and enabled patches, plus target-SDK `lint`, checking progressive
  download rules, native plugins, video/Live2D compatibility, browser-unsafe
  APIs, and Linux runtime availability, with persisted results and SDK-target
  staleness tracking.

### Changed

- Session lifecycle and end-reason UX: **End session** uses an app confirmation
  modal (no browser `window.confirm`) and returns to Library immediately while
  stopping in the background; in-game quit shuts down and auto-removes the game
  container after log capture and returns the player to Library.
- Explicit end-reason screens instead of generic or silent disconnects for
  device takeover (`Session opened on another device`, with Resume on this device
  option), admin stop (`Ended by administrator`), and idle timeout (`Ended after
  inactivity`), backed by `NativeSession.stopReason` and pushed close codes
  (`4420`–`4425`). Generic "Stream disconnected" is shown only while the session
  is still running on the server.
- `README.md` documents native streaming setup, configuration, usage, session
  lifecycle, security model, API routes, and troubleshooting; deployment docs
  drop references to deprecated `compose.save-sync.yml`; `vnm-ui` nginx config
  routes native signaling WebSockets with dynamic upstream re-resolution.

### Security

- Native browser traffic is authenticated through JWT on `vnm-api`; WebRTC
  signaling uses single-use 60-second tickets in `Sec-WebSocket-Protocol` that are
  strictly session-owner-only (no spectator mode; even admins cannot attach to
  another user's stream).
- Supervisor standalone UI/API is disabled in integrated mode; `/internal/*` and
  internal WebSocket endpoints require a shared `NATIVE_INTERNAL_TOKEN` of at
  least 32 characters (both services fail closed at startup if missing/short);
  supervisor publishes no host TCP port.
- Game containers default to `CapDrop=ALL`, `no-new-privileges`, `init` (`tini`),
  `pids_limit=512`, memory/swap-equal limits, read-only `/game` and library
  mounts, and an isolated `vnm-native-games` network blocked from `vnm-api` and
  `vnm-builder` (documented escape hatch `VNM_NATIVE_CAP_DROP` if a custom GPU
  setup requires specific capabilities).
- WebSocket size caps (4 MiB) and rate limits on signaling, bounded pre-connect
  queues, and hardened bridge socket teardown (verified zero FD growth in
  repeated connect/disconnect tests).
- `nativeStreamAllowed` is enforced on session create, signal-ticket minting, and
  WebSocket upgrade (revoking permission invalidates already-minted tickets), and
  cross-user session access returns uniform `404`.
- Dependency vulnerability remediation from the native integration security
  audit (`npm audit` and `pip-audit` results and findings register in
  `docs/vnm-native/security-audit.md`). Removed private game titles, personal
  domain names, and private LAN IP addresses from repository docs and test fixtures.

### Fixed

- Cold runtime image build causing ~2-minute launch failures misreported as
  "Native supervisor is unreachable": client create timeout raised to 15 minutes,
  timeouts now reported honestly (`NATIVE_TIMEOUT` / HTTP `504`) instead of as
  connection failures, and explicit build/pull progress text shown in launch UI.
- Patch staging race where a timed-out create could delete the patch bundle
  while the supervisor was still launching the container (missing
  `/patches/.manifest.json`); staging is retained on timeouts, young `starting`
  rows have a 15-minute grace window, and orphan cleanup keeps live bundles.
- Leftover dead/exited game containers after game quit or startup refusal:
  exited containers are auto-removed after game logs are captured, and logs
  remain readable from cache afterward.
- Transient `502` / stale nginx upstream errors on `vnm-api` restarts dropping
  active native players onto dead-end screens; nginx re-resolves upstreams and
  player session lookups retry transient gateway failures.

### Migration notes

- Back up the SQLite database (`${VNM_ROOT}/data`), persisted configuration,
  keys, game data, and save data before upgrading. A save backup ZIP is not a
  complete application backup.
- Database migrations are **additive** and run automatically via
  `npx prisma migrate deploy` on `vnm-api` startup (`User.nativeStreamAllowed`,
  `NativeSession` table and its `patchCount` / `patchStageToken` / `stopReason`
  columns, and `Game` preflight columns). No manual migration command is needed.
- Standard web-only deployments need **no `.env` changes**: native streaming is
  off by default (`VNM_NATIVE_ENABLED=false`, empty `COMPOSE_PROFILES`).
- To enable native streaming in `.env`, set `COMPOSE_PROFILES=native`,
  `VNM_NATIVE_ENABLED=true`, `NATIVE_INTERNAL_TOKEN` from `openssl rand -hex 32`,
  and `VNM_NATIVE_LAN_IP` to the server's LAN IPv4 (with NVIDIA Container Toolkit
  for GPU defaults `VNM_NATIVE_GPU=1` / `VNM_NATIVE_GL_MODE=vgl`, or
  `VNM_NATIVE_GPU=0` / `VNM_NATIVE_GL_MODE=cpu` for software OpenGL). Start with
  plain `docker compose up -d --build` — no `--profile` flag or manual runtime
  image build needed. First cold runtime build takes several minutes and shows
  explicit progress in the UI. Only newly launched sessions use a rebuilt
  runtime image. Full steps in `README.md` and `docs/vnm-native/integrated-deploy.md`.
- For remote (outside-LAN) native play, forward UDP `40000-40015` (or
  `VNM_NATIVE_UDP_PORT_RANGE`, external = internal ports) to the server on every
  router/NAT hop. HTTPS reverse proxies (including Cloudflare's HTTP proxy)
  carry WebRTC signaling (WSS) but do not carry WebRTC UDP media.

### Known issues and limitations

- Native saves live on the server per user (`vnm-native-saves`) and are
  **separate from browser web saves**; there is no automatic web↔native save
  merge (manual export/import via Save History is available).
- Native streaming is online-only (never available from the offline web shell),
  consumes real server CPU/RAM/GPU while running, and enforces default caps of
  3 concurrent global sessions, 2 per user, and a 15-minute idle timeout.
  Streams are single-peer: opening a session on a second device moves the
  stream to that device while the game container keeps running.
- Web preflight and SDK `lint` are advisory and cannot prove a web build will
  run without runtime errors. `nativeCapable` reflects presence of a Linux
  runtime; games with Windows-only native plugins surface a warning.
- Per-game Web vs. Native mode management (web-to-native reconciliation) and a
  Native library filter, mobile touch hover simulation, mobile fullscreen exit
  ergonomics, safe web-build removal and `Failed` status reclassification, and
  automatic web↔native save synchronization are deferred to follow-up issues
  (#8–#12).
- Frontend production build emits a non-blocking >500 kB chunk-size warning.

## [1.1.0] - 2026-12-24

The first feature release of the independently maintained VNoctis project since
version 1.0.2.

### Added

- Per-user save synchronization, save history, orphaned-save management, and
  portable save backup import/export across users and devices.
- In-game save import/export, incremental save caching, browser asset caching,
  offline preparation, and storage management controls.
- Durable background imports and builds with progress, diagnostics, reusable
  assets, and resumable game uploads.
- Managed game patches with reusable import dialogs and patch validation.
- Cloudflare R2 publication settings, static gallery generation, and published
  game links.
- Game-specific Ren'Py SDK management, versioned SDK caches, per-game overrides,
  and a reviewed pinned-series SDK selection policy.
- Persistent Live2D support for cached SDK versions and deployments.
- GitHub Container Registry image publication and independent-fork deployment
  defaults.

### Changed

- Moved save preparation into a Web Worker and improved startup responsiveness,
  background loading, and pipelined imports.
- Consolidated Compose build configuration while preserving the documented
  deployment overlays and existing data-mount requirements.
- Expanded regression coverage and operational documentation for saves,
  background jobs, imports, startup, storage, and SDK behavior.

### Fixed

- Autosave rotation/catalog races, rejected upload retries, duplicate uploads,
  and save restoration reliability.
- Legacy Ren'Py web build compatibility, including URL loading, OpenGL runtime
  requirements, legacy preview-server handling, and Ren'Py 7.4 SDK selection.
- Patch storage preservation during startup cleanup and SDK-related build
  regressions.

### Migration notes

- Back up the application database, persisted configuration, signing/session
  keys, game data, and save data before upgrading an existing deployment.
- Apply the included Prisma migrations and follow the existing-server transition
  guidance in `docs/fork-development.md`; a save backup ZIP is not a complete
  application backup.
- Preserve the existing Compose overlays, data mounts, game directory names, and
  browser origin unless an intentional migration is planned.
