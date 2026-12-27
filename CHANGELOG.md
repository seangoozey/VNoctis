# Changelog

All notable changes to VNoctis are documented in this file. The format is based
on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and release versions
follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
