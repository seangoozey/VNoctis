<div align="center">

# 🎴 VNoctis Manager

**Self-hosted visual novel library manager & web player**

[![Docker](https://img.shields.io/badge/Docker-Compose-2496ED?logo=docker&logoColor=white)](https://docs.docker.com/compose/)
[![Node.js](https://img.shields.io/badge/Node.js-24-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)](https://react.dev/)
[![Python](https://img.shields.io/badge/Python-3.11-3776AB?logo=python&logoColor=white)](https://www.python.org/)

</div>

---

## Independently maintained fork

This is [seangoozey's VNoctis fork](https://github.com/seangoozey/VNoctis), based on
[starrlord/VNoctis](https://github.com/starrlord/VNoctis). The VNoctis name is retained.
`main` contains the integrated save sync, backups, offline/cache, compatibility
and background-job work. New development branches start from this repository's
`main`. See [fork development and migration](docs/fork-development.md).

## 📖 Overview

**VNoctis Manager** is a self-hosted, Docker-based web application for managing, building, and playing [Ren'Py](https://www.renpy.org/) visual novels directly in your browser. Point it at a directory of Ren'Py games and get a **Netflix-style browsable library** enriched with metadata from [VNDB](https://vndb.org/), one-click WebAssembly builds, and an in-browser player — all behind a single `docker compose up`.

---

## 📸 Screenshots

These screenshots show the original interface. Dashboard, Jobs and save backup controls are described below.

| | |
|:---:|:---:|
| <img src="extras/screenshots/1-gallery-view.png" width="460" alt="Gallery View"> | <img src="extras/screenshots/2a-import-game.png" width="460" alt="Import Game"> |
| **Gallery View** — Browse your library in a responsive card grid | **Import Game** — Upload an archive or paste a URL |
| <img src="extras/screenshots/2b-extracting-game.png" width="460" alt="Extracting Game"> | <img src="extras/screenshots/3-edit-metadata.png" width="460" alt="Edit Metadata"> |
| **Extracting Game** — Real-time progress during extraction | **Edit Metadata** — Manually edit or refresh from VNDB / Steam |
| <img src="extras/screenshots/4-view-game-details.png" width="460" alt="View Game Details"> | <img src="extras/screenshots/5a-building-game.png" width="460" alt="Building Game"> |
| **View Game Details** — Cover art, synopsis, tags, screenshots | **Building Game** — Live log streaming during WebAssembly build |
| <img src="extras/screenshots/5b-building-game.png" width="460" alt="Build Queue"> | <img src="extras/screenshots/6-loading-game.png" width="460" alt="Loading Game"> |
| **Build Queue** — Progress and queue status | **Loading Game** — In-browser player loading a compiled VN |
---

## ✨ Features

- **Game Library** — Responsive card grid with banner-style cover images, skeleton loading states, and automatic discovery of new games via file watcher
- **Search & Filter** — Client-side search by title, filter by rating / build status / metadata source / tags, sort by title / rating / release date / date added / last built
- **Pagination** — Page-based navigation with prev/next controls, ellipsis compression for large libraries, "Show All" toggle, and responsive sibling-window that tightens on mobile
- **Favorite Games** — Mark games as favorites with a ❤️ heart icon on library cards, gallery cards, and detail modals; per-user favorites persist across devices via the database; each user maintains their own favorites list; filter the library to show favorites only via a pill badge in the sort bar; the gallery displays a dedicated "❤️ My Favorites" category row scoped to the logged-in user
- **Hide / Unhide Games** — Hide games from the library view via a hover icon on cards or a button in the detail modal; hidden count shown as a pill badge in the sort bar with one-click toggle to reveal hidden items; "Unhide All" button to restore all hidden games at once
- **VNDB Integration** — Fuzzy-matches game directories to VNDB entries and fetches cover art, synopsis, ratings, developer, tags, screenshots, release date, and estimated play time
- **Steam Integration** — Search the Steam catalog by name (games + DLC), link any game to a Steam app ID, and pull cover art (library capsule), description, developer, release date, genres, screenshots, and Metacritic score; locally-cached app list refreshes every 24 hours
- **Background Imports and Builds** — Accepted imports and builds continue after closing the launcher. An admin Jobs page provides persisted progress, cancellation, retries and retained logs with reconnecting delivery and full downloads. See [background jobs](docs/background-jobs.md) for recovery and deployment details.
- **Image Compression** — Automatic lossy recompression of JPEG, PNG, and WebP images during web builds using a symlink overlay — original game files are never modified, unchanged optimized images can be reused on rebuilds; size savings depend on the game
- **Pre-built ZIP Import** — Explicit **Import prebuilt web ZIP** action in a game's **Build Status** panel validates and atomically swaps in an externally built web distribution without rebuilding (or use **Mark as Playable** for manually extracted files already in `/web-builds`)
- **Game Import via UI** — Upload a `.zip`, `.tar.bz2`, or `.rar` game archive or paste a remote URL — with resumable file uploads, confirmed-byte progress, drag-and-drop, and automatic extraction into the games directory
- **Save Sync and History** — Per-user/per-game progress, offline recovery, retained save versions and restore controls; see [save synchronization](docs/save-sync.md).
- **Save Backups** — Reimportable VNoctis snapshot ZIPs, personal bulk backups and reviewed administrator migrations across users, including games not yet installed.
- **Game Caching and Offline Preparation** — Reuse downloaded game assets and manage per-account offline preparation from the dashboard; see [download storage](docs/game-download-storage.md).
- **In-Browser Player** — Full-screen iframe player with chrome bar, orientation hints for mobile, and save synchronization notices; on iOS (iPhone/iPad) the chrome bar is replaced with a minimal floating "← Library" pill overlay that auto-fades to maximise gameplay viewport
- **Native Linux Game Streaming (optional)** — Stream a game's native Linux build from an isolated per-session Docker container on the server GPU (or CPU OpenGL fallback) into the browser over WebRTC (H.264 + Opus audio), for games that cannot build or run reliably as web builds; per-user server saves separate from browser saves, ephemeral enabled-patch overlays, explicit session-end reason screens, and an admin supervisor/benchmark page. See [Native Linux Game Streaming](#native-linux-game-streaming).
- **Metadata Management** — Edit metadata manually, refresh from VNDB or Steam, force-link or unlink VNDB / Steam IDs via tabbed search with autocomplete, custom covers via URL
- **Dark / Light Theme** — System-aware theme toggle with manual override, animated star-field background on build screens and library (dark mode), fully responsive from mobile to desktop
- **Multi-User Authentication** — Database-backed user accounts with bcrypt password hashing, two roles (`admin` / `viewer`), persistent JWT sessions with `userId` + `role`, automatic session validation, login rate limiting, and an admin user management panel for creating, editing, and deleting accounts
- **User Management Panel** — Admin-only page for managing user accounts: create users with username/password/role, change roles (admin ↔ viewer), reset passwords, and delete accounts with cascading favorite and save cleanup; safety guards prevent deleting yourself or demoting the last admin
- **Progressive Downloads** — Automatically generates `progressive_download.txt` rules so GUI images load upfront while game art, music, and voice stream on demand — existing rules in a game directory are preserved
- **Responsive Startup** — Verified Ren'Py web builds show interface-preparation progress and yield between screen batches. Loading avoids chained-timer throttling in hidden desktop tabs; mobile suspension still applies. Existing games need rebuilding. See [browser startup](docs/web-startup.md).
- **Custom Loading Screen** — Branded web presplash image automatically replaces the default Ren'Py loading screen in all web builds
- **Cloudflare R2 Publishing** — One-click publish of built web games to Cloudflare R2 object storage with real-time SSE progress streaming, automatic static gallery generation (self-contained HTML with integrated in-browser player), publish status badges on all cards, per-game unpublish, and an admin settings modal for credentials (AES-256-GCM encrypted at rest)
- **Docker-Native** — Three-service core Compose stack (plus an opt-in fourth `native` profile service for GPU streaming) with health checks, builder resource limits, network isolation, and bind-mounted persistent data; a legacy standalone build file uses named volumes

---

## 🏗️ Architecture

The core stack consists of three Docker services communicating over an internal bridge network; enabling native streaming adds a fourth Compose service (`vnm-native`, profile `native`) that spawns per-session game runtime containers on the Docker daemon:

```text
Core:  Browser ──HTTPS──▶ vnm-ui (Nginx :80) ──▶ vnm-api (Fastify :3001) ──▶ vnm-builder (FastAPI :3002)

Optional native streaming (COMPOSE_PROFILES=native):
       Browser ──WSS signaling (/api/v1/native/sessions/:id/signal)──▶ vnm-api ──▶ vnm-native supervisor (:8080, no host port)
       Browser ◀────────────────── WebRTC H.264 + Opus media (UDP) ─────────────────▶ per-session game container
                                                                                    (spawned by vnm-native via docker.sock)
```

Default mounts in `compose.yml`:

| Container path | API | Builder | UI | Persistent host location |
|---|---|---|---|---|
| `/games` | read/write | read/write | — | `${VNM_ROOT}/games` |
| `/web-builds` | read/write | read/write | read-only | `${VNM_ROOT}/web-builds` |
| `/data` | read/write | logs subdirectory only | — | `${VNM_ROOT}/data` |
| `/renpy-sdk` | — | read/write | — | `${VNM_ROOT}/renpy-sdk` |
| `/covers`, `/screenshots` | read/write | — | read-only | Corresponding folders under `${VNM_ROOT}` |

Build overlays protect source files from SDK writes; mount permissions also allow
imports, publication and administrative deletion. The SDK mount must be writable
for downloads and the engine's generated files. Only the UI port is published.

| Service | Stack | Role |
|---|---|---|
| **vnm-ui** | React 19 · Vite 6 · Tailwind CSS v4 · Nginx | SPA frontend — library page, game detail modals, search/filter/sort, in-browser player |
| **vnm-api** | Node.js 24 · Fastify 5 · Prisma · SQLite | REST API — game scanning, VNDB & Steam metadata enrichment, cover & screenshot caching, durable job orchestration, save sync/history/backups and authenticated log reads |
| **vnm-builder** | Python 3.11 · FastAPI | Build service — Ren'Py SDK `web_build`, persistent build queue, disposable overlays and CPU-aware asset optimization |
| **vnm-native** *(profile `native`)* | Python 3.12 · FastAPI · WebRTC | Optional native supervisor — spawns sibling Linux game containers via the Docker API, bridges WebRTC signaling, builds/updates the game runtime image, manages per-user saves, concurrency caps and idle timeouts |

---

## 🚀 Quick Start

### Prerequisites

- **Docker Engine 24+** and **Docker Compose v2**.
- A host directory for games and persistent application data.
- Ren'Py game directories containing a `game/` subdirectory or a bundled `renpy/`
  engine, or supported archives to import through the UI.
- **HTTPS or localhost** for service-worker caching and offline preparation.
  Physical mobile/Safari acceptance remains pending; automated mobile checks use
  Chrome viewport layouts.

The builder downloads the configured Ren'Py SDK and web platform on first start
(default `8.5.2`) into `${VNM_ROOT}/renpy-sdk`, mounted at `/renpy-sdk` in the
container. When a game includes a bundled `renpy/` engine with a different release,
the build page reports its full engine version, required `major.minor.patch` release
and cache state. **Prepare SDK** or **Start Build** creates a dedicated, persistent
SDK download job; the build starts only after that job succeeds. Matching SDKs are
cached side by side under `${VNM_ROOT}/renpy-sdk/.vnm-sdk-versions/` instead of
loading game scripts with an incompatible release. Games without detectable engine
versions continue to use the configured SDK. The first build of each additional
release therefore needs network access and sufficient disk space; later builds
reuse the cached SDK. Administrators can inspect release sizes and active use under
**Dashboard → Ren’Py SDK cache**, or remove an unused cached release without touching
playable game builds. The configured fallback and SDKs in use cannot be removed.

### Configure

```bash
git clone https://github.com/seangoozey/VNoctis.git
cd VNoctis
cp .env.example .env
# Edit .env: set VNM_ROOT, VNM_ADMIN_PASSWORD and appropriate PUID/PGID values.
```

Keep `.env` and runtime data out of Git.

### Build from source

This works without published registry images and builds the checked-out version.
Set these values in `.env`:

```dotenv
VNM_PULL_POLICY=never
VNM_API_IMAGE=vnoctis-vnm-api:local
VNM_BUILDER_IMAGE=vnoctis-vnm-builder:local
VNM_UI_IMAGE=vnoctis-vnm-ui:local
```

Then use the single Compose file:

```bash
docker compose config --quiet
docker compose up -d --build
```

### Use published images

Use this after the fork's [Docker Images workflow](https://github.com/seangoozey/VNoctis/actions/workflows/docker-images.yml)
has successfully published accessible packages. Keep `VNM_PULL_POLICY=missing`
and the published `VNM_*_IMAGE` values in `.env`:

```bash
docker compose pull
docker compose up -d
```

Defaults are `ghcr.io/seangoozey/vnoctis-vnm-api:latest`,
`ghcr.io/seangoozey/vnoctis-vnm-builder:latest` and
`ghcr.io/seangoozey/vnoctis-vnm-ui:latest`. `.env` image overrides can select a
different tag or registry. GHCR packages must be public for anonymous pulls, or
your Docker client must authenticate with access to them.

Open **http://localhost:6773** (or your configured `HOST_PORT`) and sign in using
the initial admin credentials from `.env`.

### Existing installations

Read [fork development and migration](docs/fork-development.md#existing-server-transition)
before changing branches, images or Compose files. Preserve the current database,
keys, game directory names and mounts. Existing TrueNAS overrides still need both
`-f compose.yml -f compose.save-sync.yml` until their settings are migrated.

`compose_local_build.yml` is the older standalone named-volume layout. Switching
to it, or away from it, does not migrate data automatically. Keep using your
existing Compose invocation until the storage layout has been compared.

---

## ⚙️ Configuration

Copy [`.env.example`](.env.example) to `.env` for settings forwarded by Compose. Advanced service environment variables that are not referenced in `compose.yml` need a local Compose override. After changing container environment values, **recreate** the affected service using your existing Compose files; `restart` does not apply new `.env` values.

### Paths

Set **`VNM_ROOT`** to a single root directory and all sub-paths are derived automatically. This is the only path variable you need.

| Variable | Default | Description |
|---|---|---|
| `VNM_ROOT` | `/mnt/user/appdata/vnm` | Root directory for all VNoctis Manager data. The following sub-directories are used under this path: |

```
${VNM_ROOT}/
├── games/          # Ren'Py visual novel game directories
├── patches/        # Installed patch packages (mounted at /patches-store)
├── renpy-sdk/      # Ren'Py SDK (auto-downloaded on first start)
├── data/           # SQLite database, keys, logs and job/backup staging
│   ├── logs/       # vnm-api.log + vnm-builder.log
│   ├── import-jobs/ # Staged uploads for background imports
│   └── save-backups/ # Temporary backup/import tasks (24-hour expiry)
├── covers/         # Cached cover art images
├── screenshots/    # Cached VNDB screenshot images
└── web-builds/     # Compiled output, retained job logs and builder queue records
```

### Networking

| Variable | Default | Description |
|---|---|---|
| `HOST_PORT` | `6773` | Port exposed on the host for the web UI |
| `VNM_UI_GROUP_ADD` | *(required)* | Additional numeric group for the UI container; set `999` for the existing server or your host-specific group ID |

### Images

| Variable | Default | Description |
|---|---|---|
| `VNM_PULL_POLICY` | `missing` | Image pull policy for all services; use `never` with local source-build tags |
| `VNM_API_IMAGE` | `ghcr.io/seangoozey/vnoctis-vnm-api:latest` | API image; use `vnoctis-vnm-api:local` for source builds |
| `VNM_BUILDER_IMAGE` | `ghcr.io/seangoozey/vnoctis-vnm-builder:latest` | Builder image; use `vnoctis-vnm-builder:local` for source builds |
| `VNM_UI_IMAGE` | `ghcr.io/seangoozey/vnoctis-vnm-ui:latest` | UI image; use `vnoctis-vnm-ui:local` for source builds |

### Authentication

| Variable | Default | Description |
|---|---|---|
| `VNM_ADMIN_USER` | `admin` | Initial admin username — used to seed the admin account on **first startup only**; subsequent logins authenticate against the database |
| `VNM_ADMIN_PASSWORD` | *(required)* | Initial admin password — used to seed the admin account on **first startup only** (stored as a bcrypt hash in the database); also used when `RESET_ADMIN_PASSWORD=true` to force-reset the admin password |
| `VNM_JWT_SECRET` | *(auto-generated)* | JWT signing secret; auto-created and persisted to `/data/.jwt-secret` if not provided |
| `VNM_SESSION_TTL_DAYS` | `30` | How many days login sessions remain valid before requiring re-authentication |
| `RESET_ADMIN_PASSWORD` | `false` | Set to `true` to force-reset the initial admin account's password from `VNM_ADMIN_PASSWORD` on next startup; remove the override after recovery; this is not automatically cleared |

`RESET_ADMIN_PASSWORD` is supported by the API but is not forwarded by the base
Compose file. For recovery, set the desired `VNM_ADMIN_PASSWORD` in `.env` and
append a temporary local override to your **existing** Compose invocation:

```yaml
# compose.admin-reset.yml
services:
  vnm-api:
    environment:
      RESET_ADMIN_PASSWORD: "true"
```

Recreate `vnm-api` with that override, verify the password, then recreate it using
the normal invocation without the reset override. Keep any source-build and
permission/resource overrides in both invocations.

### VNDB Integration

| Variable | Default | Description |
|---|---|---|
| `VNDB_API_BASE` | `https://api.vndb.org/kana` | VNDB API base URL |
| `VNDB_RATE_DELAY_MS` | `200` | Delay between VNDB API requests (ms) |
| `VNDB_MATCH_THRESHOLD` | `0.7` | Fuzzy match confidence threshold (0.0–1.0) |
| `VNDB_API_TOKEN` | *(empty)* | Optional VNDB API token for higher rate limits ([get one here](https://vndb.org/u/tokens)) |
| `METADATA_TTL_DAYS` | `30` | Days before metadata is considered stale and re-fetched |

### Builder

| Variable | Default | Description |
|---|---|---|
| `BUILD_CONCURRENCY` | `1` | Maximum concurrent Ren'Py web builds |
| `RENPY_SDK_VERSION` | `8.5.2` | **First-boot seed only** for the base `/renpy-sdk` root SDK (and legacy non-lane fallback builds). Accepts `X.Y.Z` or `X.Y.Z.B` (download URLs always normalize to the 3-part `X.Y.Z` release, which Ren'Py hosts). Once `/renpy-sdk/renpy.sh` exists on the persistent volume, changing this variable and recreating containers **never upgrades the root SDK**. Cached lane/target SDKs live separately under `/renpy-sdk/.vnm-sdk-versions/<X.Y.Z>` |
| `PY3_MODERN_HOST_SDK` | `8.6.2` | Pinned host SDK release for `py3-modern` lane builds (3-part `major.minor.patch`, downloaded via SDK jobs into `.vnm-sdk-versions/`). Py3 games newer than this host are refused; `py2-pyapp` lane pins `7.6.3`. Neither lane uses `RENPY_SDK_VERSION` once the pin differs from the base root |
| `VNM_AUTO_DISCOVER_SOURCE_FOLDERS` | `true` | When `true`, scanner auto-adopts Ren'Py folders manually placed in `/games`. Set `false` so only **Import Game** registers new games (existing games' `sourceMissing` status still updates) |

### Native Streaming (optional)

Only needed when enabling native Linux game streaming (see [Native Linux Game Streaming](#native-linux-game-streaming) for the full guide). Defaults below match `.env.example` and `compose.yml`.

| Variable | Default | Description |
|---|---|---|
| `COMPOSE_PROFILES` | *(empty)* | Set to `native` in `.env` to start the `vnm-native` supervisor with normal `docker compose up` (no `--profile` flag needed) |
| `VNM_NATIVE_ENABLED` | `false` | Enables native routes and UI on `vnm-api` (requires `NATIVE_INTERNAL_TOKEN` ≥32 chars at API startup) |
| `NATIVE_INTERNAL_TOKEN` | *(empty)* | Shared service-to-service secret between `vnm-api` and `vnm-native`. Generate with `openssl rand -hex 32`; both services **fail closed at startup** when enabled if it is missing or shorter than 32 characters |
| `VNM_NATIVE_LAN_IP` | *(empty)* | Server's LAN IPv4 advertised to LAN players so clients connect directly without router NAT hairpin |
| `VNM_NATIVE_ADVERTISE_IP` | *(auto)* | Leave blank to auto-discover WAN IPv4 via HTTPS IP-echo for remote play (or override with a verified IPv4 literal; never a domain) |
| `VNM_NATIVE_UDP_PORT_RANGE` | `40000-40015` | Host UDP ports allocated to game containers for WebRTC media (one per session; forward on router only for remote play) |
| `VNM_NATIVE_GPU` / `VNM_NATIVE_GL_MODE` | `1` / `vgl` | GPU VirtualGL OpenGL mode by default; set `VNM_NATIVE_GPU=0` and `VNM_NATIVE_GL_MODE=cpu` for software OpenGL without a GPU |
| `VNM_NATIVE_MAX_SESSIONS` / `VNM_NATIVE_USER_MAX_SESSIONS` | `3` / `2` | Global and per-user concurrent native container caps |
| `VNM_NATIVE_IDLE_TIMEOUT_SECONDS` | `900` | Stops a session after this many idle seconds with zero connected streams (15 minutes) |
| `VNM_NATIVE_MEM_LIMIT` / `VNM_NATIVE_CPUS` | `4g` / `4` | Per-game-container memory/swap and CPU limits |
| `VNM_NATIVE_IMAGE` | `ghcr.io/seangoozey/vnoctis-vnm-native:${VNM_NATIVE_IMAGE_TAG:-latest}` | The **supervisor service** image (a normal Compose service built by `docker compose build vnm-native`) |
| `VNM_NATIVE_WEBRTC_IMAGE` | `ghcr.io/seangoozey/vnoctis-vnm-native-webrtc:${VNM_NATIVE_IMAGE_TAG:-latest}` | The **per-session game runtime template** image spawned by the supervisor — not a Compose service. Source-managed by default |
| `VNM_NATIVE_RUNTIME_AUTO_REBUILD` | `true` | Builds the game runtime image from checkout `./services/vnm-native/webrtc-runtime` when missing and rebuilds automatically when its source SHA-256 changes, so `git pull` + normal compose commands need no manual runtime `docker build` |

### Image Compression (Web Builds)

| Variable | Default | Description |
|---|---|---|
| `COMPRESS_JPEG_QUALITY` | `80` | JPEG quality target (0–100). Lower = smaller files, more artifacts |
| `COMPRESS_PNG_QUALITY` | `60-80` | PNG quality range for pngquant lossy palette quantisation (min-max, 0–100) |
| `COMPRESS_WEBP_QUALITY` | `80` | WebP quality target (0–100) |
| `COMPRESS_WEBP_METHOD` | `2` | WebP encoder effort (0–6), independent of quality; `4` restores the earlier method |
| `COMPRESS_WORKERS` | `0` | `0` = auto within the container CPU quota/affinity. Positive values request fewer workers; concurrent builds share the allowance |

### Cloudflare R2 Publishing

| Variable | Default | Description |
|---|---|---|
| `VNM_R2_MODE` | `false` | Set to `true` to enable Cloudflare R2 publishing mode. On first start in R2 mode, `vnm.db` is copied to `vnm-r2.db` (the base database is never modified). All R2 tables and columns are applied to `vnm-r2.db` only. R2 credentials are configured at runtime via the admin UI (R2 settings modal in the navigation bar). |

> **Note:** R2 credentials (account ID, access key ID, secret, bucket name, public URL) are stored in the database at runtime via the admin settings page — they are **not** environment variables. The secret access key is encrypted at rest using AES-256-GCM.

The builder's default Compose limits are 8 CPUs and 16 GiB memory. Adjust those
in a local override for your host. Compression respects the container's actual
quota/affinity rather than using every host CPU; `BUILD_CONCURRENCY` and
`COMPRESS_WORKERS` control different levels of parallelism.

### General

| Variable | Default | Description |
|---|---|---|
| `LOG_LEVEL` | `info` | Log verbosity (`debug`, `info`, `warn`, `error`) |
| `LOG_PATH` | `/data/logs` | Directory for persistent log files inside the container. Both vnm-api and vnm-builder write structured JSON logs here (`vnm-api.log` and `vnm-builder.log`). Logs are also written to stdout for `docker compose logs`. |
| `TZ` | `America/Chicago` | Container timezone |
| `PUID` | `99` | API user ID for bind-mount ownership; the default builder is explicitly configured as root |
| `PGID` | `100` | API group ID for bind-mount ownership |

---

## ☁️ Cloudflare R2 Publishing

VNoctis Manager can publish built web games to [Cloudflare R2](https://developers.cloudflare.com/r2/) — Cloudflare's S3-compatible object storage — making games publicly accessible without needing to serve them from the manager itself. A self-contained static gallery page (`index.html`) is automatically regenerated whenever games are published or unpublished.

### Setup

1. **Enable R2 mode** — add `VNM_R2_MODE=true` to your `.env` and recreate the API container using your normal Compose files. On first start, `vnm.db` is copied to `vnm-r2.db`; the original database is never modified.

2. **Create a Cloudflare R2 bucket** in the Cloudflare dashboard with public access enabled (set a custom domain or use the bucket's `r2.dev` subdomain).

3. **Create an R2 API token** with _Object Read & Write_ permissions scoped to your bucket.

4. **Configure credentials in VNoctis Manager** — log in as admin, click the **R2** button in the navigation bar (only visible in R2 mode) to open the settings modal, and fill in:
   - **Account ID** — from the Cloudflare dashboard
   - **Access Key ID** — from the R2 API token
   - **Secret Access Key** — from the R2 API token (encrypted at rest with AES-256-GCM)
   - **Bucket Name** — the R2 bucket name
   - **Public URL** — the base URL for your bucket (e.g., `https://vn.example.com`)

5. **Test the connection** — click **Test Connection** to verify credentials and bucket access before saving.

### Publishing a Game

Once credentials are saved, any fully-built game can be published:

- **From the Library** — open the game detail modal and click **Publish to R2** (cloud upload icon)
- **From the Gallery** — hover a game card and click the upload icon, or open the detail modal

A progress modal streams real-time upload progress. On completion, a **View Published** link opens the public gallery in a new tab.

### What Gets Uploaded

For each game, VNoctis Manager uploads the entire web build to `{bucket}/{gameId}/`:

```
{bucket}/
├── {gameId}/          # Web build files
│   ├── index.html
│   ├── game.data
│   ├── game.js
│   ├── game.wasm
│   └── ...
├── gallery.json       # Gallery metadata (auto-regenerated)
└── index.html         # Static gallery page (auto-regenerated)
```

The **static gallery** (`index.html`) is a self-contained single-file page with embedded CSS and vanilla JS. It supports searching, sorting, and opening a game detail modal with a **Play** button that launches the game in a full-screen iframe player with a top navigation bar. The player includes a **Library** button to return to the gallery — no browser back button needed.

### Publish Status

Games display their R2 publish status across the UI:

| Badge | Meaning |
|---|---|
| ✓ **R2** (green) | Published and accessible |
| ↑ **Uploading** (pulsing yellow) | Publish in progress |
| ○ **Unpublished** (gray) | Built but not published |

### Unpublishing

Open the game detail modal and click **Unpublish** — this deletes all game files from R2 under `{bucket}/{gameId}/` and regenerates the static gallery without the unpublished game.

### Scope

R2 publishes a public static gallery and game assets. Cross-origin published
games do not receive the manager's authenticated save synchronization or offline
preparation features. Those features target same-origin games served by VNoctis.

---

## 📤 Game Import (Archive, Unpacked Folder, or URL)

You can import a Ren'Py game directly from the UI by uploading an archive, uploading an unpacked folder, or pasting a remote archive URL.

**Supported archive formats:** `.zip`, `.tar.bz2`, `.rar`

All three paths converge on the same import finalization pipeline: permission normalization, `game/*.rpa` archive extraction policy (via `unrpa`), Ren'Py project validation, exclusive folder creation in `/games` (an existing folder is **never** overwritten), and direct database registration.

### Method 1: Archive File

1. Click the green **Import Game** button in the top navigation bar.
2. Select the **Archive File** tab (default).
3. **Drag and drop** an archive file (`.zip`, `.tar.bz2`, or `.rar`) onto the drop zone, or click to browse.
4. Click **Upload & Import**. VNoctis creates a job and uploads bounded chunks through a small pipeline, verifying chunks alongside transfer without a full-file pre-scan. Progress distinguishes bytes sent from bytes confirmed by the server.
5. Keep the browser open to transfer the file, or **Pause & close**. To resume, reopen **Import Game** (or **Jobs → Resume upload**) and reselect the same archive. Confirmed chunks survive browser reloads and API restarts and are retained for 24 hours after the last confirmed progress.
6. Once the complete verified upload is accepted, archive inspection, extraction and registration continue in the background. Follow the job from **Jobs**; the game appears in the library after processing completes.

Unfinished uploads belong to the administrator who started them. Automatic retries
are bounded, and failures include an upload ID and downloadable diagnostics without
authentication tokens. If all bytes arrived but final acceptance was interrupted,
**Jobs → Finish upload** queues processing without selecting the file again.
See [resumable imports](docs/resumable-imports.md) for recovery and deployment details.

### Method 2: Upload Unpacked Folder

If a game is already extracted on your computer (for example a folder with `game/` containing `.rpy`, `.rpyc`, or `.rpa` files):

1. Open **Import Game** and select the **Unpacked Folder** tab.
2. Drop the unpacked folder onto the drop area, or click it to pick a directory.
3. Click **Upload & Import Folder**. Files upload in small batches with their relative paths intact to `/games/.vnm-staging/folder-<uuid>/`, then a background import job runs the shared finalization pipeline and registers the game directly in the library.

The relative-path transfer preserves subfolder structure without requiring you to zip first. Upload batches whose filenames traverse outside staging are rejected and cleaned up.

### Method 3: From URL

1. Click the green **Import Game** button in the top navigation bar.
2. Select the **From URL** tab.
3. Paste a direct download URL to an archive file (e.g., `https://example.com/game.zip`).
4. Click **Download & Import** — the API immediately accepts a background job and returns its ID.
5. Follow download, extraction and registration from **Jobs**. Processing continues after closing the overlay or browser.

> URL downloads happen server-side. Jobs show byte progress when the remote server supplies a size, plus the current stage and retained log. URL imports infer the archive format from the URL filename; unrecognised extensions default to `.zip`. Failed/cancelled processing can be retried from Jobs while its staged input remains available. See [background jobs](docs/background-jobs.md) for restart and cleanup behavior.

### Manually placing files on the host (filesystem / SMB share)

VNoctis does not require you to copy files directly into Docker volumes, but it tolerates and preserves host-side placements. Exact behavior differs by folder:

- **Dropping an unpacked game source folder into `/games` (host or SMB share): works today (by default).**
  - On API startup, manual **Rescan**, or a directory-watcher event after a **12-second** quiet debounce, the scanner adopts any non-`.vnm-*` subdirectory of `/games` that looks like a Ren'Py project (`game/` with `.rpy`, `.rpyc`, or `.rpa` files) and adds it to Manager automatically. Non-Ren'Py folders and `.vnm-*` system folders are skipped and left untouched.
  - Unlike **Import Game** (UI), manual drops **bypass** the import pipeline's `.rpa` unpack policy, permission normalization, and metadata lookup — the game is registered with its folder title (or `options.rpy` title) as-is. Once on disk, builds run through the normal builder overlay and Native play runs directly from source.
  - Because the folder name and hash-derived `Game.id` are now reserved, a later **Import Game** for the same folder name returns `409 FOLDER_EXISTS` (never overwrites). To replace or re-import cleanly, use Manager **Delete** first or import under a distinct folder name.
  - Removing or disconnecting a source folder **never deletes** its `Game` row, patch records, saves, or build logs — it is marked `sourceMissing: true` and its record is restored (`sourceMissing: false`) automatically when the folder reappears. Only explicit admin **Delete** removes a game record.
  - **Disabling share auto-adoption:** set `VNM_AUTO_DISCOVER_SOURCE_FOLDERS=false` to make scans update existing registered games (`sourceMissing`/`sourceLastSeenAt`) only — new folders placed in `/games` are ignored and games can only enter via **Import Game** (archive, Unpacked Folder, or URL). Default is `true` (current behavior).
- **Dropping pre-built web files or `.zip` files into `/web-builds`: does NOT register or play anything on its own.**
  - The scanner **never** auto-imports `.zip` files and never adopts folders from `/web-builds` as playable builds.
  - To use manual files on the host, extract the web build into `/web-builds/<game folder>/` (folder name matching the game's `webBuildDirName` / directory name) and click **Mark as Playable** in Manager — this verifies `index.html`, writes a `.vnm-build.json` marker, and sets `webArtifactState: 'present'`. Alternatively, prefer **Import prebuilt web ZIP** in Build Status.
  - Orphan cleanup only removes *unreferenced* build folders that carry a `.vnm-build.json` marker. Unmarked unknown directories are preserved and listed via the admin unmanaged-build-entries API, removable only by explicit admin cleanup.

### Archive Structure Handling

The import handles two common archive layouts:

| Archive Structure | Behavior |
|---|---|
| `GameName.zip` → contains a single folder `GameNameFolder/` | Extracts to `/games/GameNameFolder/` (uses the inner folder name) |
| `GameName.zip` → contains `game/`, `game.sh`, `game.exe` at root | Creates `/games/GameName/` from the archive filename and extracts into it |

> The same logic applies to `.tar.bz2` and `.rar` archives.

### Reverse Proxy Configuration

If you use a **reverse proxy** in front of VNoctis Manager (e.g., **Nginx Proxy Manager**, Traefik, Caddy), configure its limits for the operations you use. The browser importer sends at most 16 MiB per request and can reduce chunks after HTTP 413 responses; the default total game-archive limit remains 24 GiB. Legacy multipart uploads and save-backup imports still need their larger request limits:

#### Nginx Proxy Manager

Edit the proxy host for VNoctis Manager → **Advanced** tab → paste:

```nginx
client_max_body_size 24576m;
proxy_connect_timeout 300;
proxy_send_timeout 600;
proxy_read_timeout 600;
```

#### Standard Nginx / OpenResty

Add to the `server` or `location` block:

```nginx
client_max_body_size 24576m;
proxy_connect_timeout 300;
proxy_send_timeout 600;
proxy_read_timeout 600;
```

#### Traefik

```yaml
# Dynamic configuration (file provider)
http:
  middlewares:
    vnoctis-upload:
      buffering:
        maxRequestBodyBytes: 25769803776  # 24 GiB
```

Attach that middleware to the VNoctis router using the appropriate provider
reference. Traefik buffers requests before forwarding them, including to disk;
allow enough proxy storage for large uploads. See the [buffering documentation](https://doc.traefik.io/traefik/reference/routing-configuration/http/middlewares/buffering/).

#### Caddy

```caddyfile
request_body {
    max_size 25769803776 # 24 GiB
}
```

See Caddy's [`request_body` reference](https://caddyserver.com/docs/caddyfile/directives/request_body) for the versions and syntax supported by your installation.

The bundled Nginx permits 24 GiB requests for legacy game uploads. New browser imports use chunks of at most 16 MiB, reducing after HTTP 413 responses down to 256 KiB. Save-backup ZIPs have a separate 16 GiB limit. Proxy body limits and idle timeouts still apply to each request; extraction/build time does not need one HTTP request to stay open.

---

## 📦 Pre-built ZIP Import

If you have already built a game's web distribution on another machine (or don't want to use the built-in builder), you can import the pre-built web output explicitly.

> The library scanner **no longer auto-imports `.zip` files** dropped inside game folders. Prebuilt web builds enter VNoctis only through the explicit admin import below (or manual extraction + Mark as Playable), so a stray archive or game-data ZIP can never silently overwrite a working web build.

### Method 1: Explicit Web ZIP Import (Recommended)

1. **Build the game** on another machine using Ren'Py's **Build Distributions → Web** option.
2. In Manager, open the game's card to open `GameDetailModal` and find the **Build Status** (`Web builds on disk`) section.
3. Click **Import prebuilt web ZIP** and choose the `.zip` file.
4. The server uploads to staging and validates **before** touching your current active build:
   - Path safety: no absolute paths, `..` traversal, backslashes, symlinks, or encrypted entries.
   - Layout: `index.html` at the ZIP root or inside a single top-level folder (flattened to root automatically).
   - Runtime check: `renpy.js`, `renpy.wasm`, `index.js`, `game.zip`, or a `game/` folder is present.
5. If validation fails, an inline error is shown and **the previous active web build is left completely untouched**.
6. On success, the files atomically swap into the active web build folder and the game is tagged `buildSource: "prebuilt-zip"`.

Because prebuilt ZIPs did not pass through VNoctis's tracked SDK builder pipeline, they start **Untested** under `auto` launch mode and stay off Gallery until an admin explicitly sets Gallery launch mode to **Web only**.

### Method 2: Manual Extraction + Mark as Playable

If you prefer to place pre-built web files on the server directly rather than uploading a ZIP through the browser (e.g., very large pre-built trees or files already on the host), you can manually extract them and tell VNoctis Manager they're ready:

1. **Extract the web build** directly into the web-builds volume on the host:
   ```
   /your/web-builds/path/MyVisualNovel/
   ├── index.html              ← must exist at this level
   ├── game.data
   ├── game.js
   ├── game.wasm
   └── ...
   ```
   > The folder name must match the game's directory name in `/games/`.

2. **Open the game** in the UI — click the game card, then click **Play** (or navigate to `/play/<gameId>`).
3. **Click "Mark as Playable"** — the button appears below "Build Now" on the build screen. The system verifies that `index.html` exists in the expected `/web-builds/<folder>/` location and marks the game as built.
4. **Play immediately** — the game loads in the in-browser player.

> If the web build files aren't in the right location, the button shows an error message indicating the expected path.

---

## 🧩 Web Build Artifacts, Candidate Builds, and Scanner Safety

### Last build job vs active web files

VNoctis separates **what the last build job did** from **what web files are on disk**:

- `buildStatus` is the last build-job outcome (`not_built`, `queued`, `building`, `built`, `failed`, `stale`).
- `webArtifactState` describes the active web build files (`none`, `present`, `deleted`, `abandoned`).
- `activeBuildJobId` points to the job whose output is currently active, while `buildDetails` / `buildJobId` describe the last job.
- Removing or abandoning web files (`Remove build files` or `Abandon web build` in Build Status) deletes the files from disk and records `webArtifactState`, `webArtifactFreedBytes`, `webArtifactReason`, and an audit row — while **keeping** `builtAt`, `builtSdkTarget`, patch/build history, and `/web-builds/logs/*.log`. A failed rebuild on a game that already has playable files keeps those files present and active.
- Build queue rejections (`409` `BUILD_IN_PROGRESS`, `SOURCE_MISSING`, or `PATCH_FILE_MISSING`/`PATCH_FILE_CHANGED`/`PATCH_PACKAGE_INVALID`) display the server's specific `message` inline inside Build Options (never as the generic HTTP status label `Conflict` and never as a fatal modal load error). Patch errors offer a one-click **Build without patches** toggle shortcut; Build Options closes only after the server accepts the job. `POST /build/:gameId` also self-heals a stale `buildStatus: "queued"`/`"building"` flag when no queued/running build jobs exist in the database.

In the Manager game modal, **Build Status** shows every retained web build as a wide stacked card: the **Active for Web play** card first (with SDK version, built date, measured size on disk, patches/compression info, and the job result and log link for *those specific files* via `activeBuildJob` — never an unrelated newer failed job), followed by **Other builds retained**. Each card states clearly which SDK built it, links to its own build log, and has its own verdict selector, **Test Play**, **Use for Web play** (promote), and individual **Destroy** button. Switching Gallery launch mode (`Web` / `Native` / etc.) never deletes build records or build files on disk, and removing active web files leaves all other retained builds listed and promotable.

### Mode-switch artifact prompt

When an admin changes Gallery launch mode to `Native only` or `Unplayable` on a game that still has web files on disk, VNoctis never deletes them automatically. An inline prompt offers three explicit choices:

- **Keep web files** — leave them on disk (admins can still test web play; Gallery ignores them).
- **Remove web files** — delete files and set `webArtifactState: "deleted"`.
- **Mark abandoned** — remove files and record `webArtifactState: "abandoned"`.

### Candidate build slots & build target override

SDK experiments and patch tests do not need to overwrite a working web build:

- `POST /build/:gameId` accepts `slot: "auto" | "active" | "candidate"` and `usePatches` (default `true`). Build Options in the UI exposes both.
- `auto` resolves to `candidate` when an active web build is present and either the target SDK release differs from `builtSdkTarget` or `usePatches` is `false`; otherwise `active`.
- **Build target SDK dropdown:** in Build Options, `Ren'Py SDK` offers a dropdown of targets: **Recommended (8.5.2)** first (default recommendation until SDK policy re-evaluation), **Target (game original X.Y.Z)** second, then all other SDKs already **downloaded/cached** on the server under `Downloaded SDKs`. Choosing one calls `PUT /games/:gameId/sdk/policy` with `{ "targetRelease": "X.Y.Z" }` (`game-override`); **Default policy** (or **Use default SDK policy**) clears the override. Start Build downloads and caches a missing target automatically.
- Candidate builds write to `/web-builds/.vnm-candidates/<gameId>/<candidateId>/` and **never** modify the active `Game` build state, `webSaveDirectory`, or offline cache.
- **Test Play** opens `/play/<gameId>?candidate=<candidateId>` (admin-only metadata endpoint), served by nginx from the candidate slot with `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: require-corp`, and `Cache-Control: no-store`. `.vnm-*` marker files inside candidate folders are not publicly served. Candidate test-play is **online-only and isolated from production server saves**: nginx injects `/candidate-play.js` before game scripts (suppressing Ren'Py's offline service-worker registration and unregistering previously registered `.vnm-candidates` workers) and **intentionally does not load `save-sync.js`** — server save sync keys `vnmBuild` to the active `Game.builtAt` and rejects mismatches with `409 SAVE_BUILD_CHANGED`. Candidate test saves remain local to that browser session (via normal Ren'Py IDBFS) and never overwrite live account saves.
- **Use for Web play (Promote)** swaps the candidate with the active web build folder **reversibly** — the previous active build moves into that candidate slot (updating both its database row and `.vnm-build.json` marker) so you can switch back at any time. Even if `webBuildDirName` was unset on a legacy game, the old active folder is located via `webBuildPath` and retained.
- **Destroy** deletes only that candidate's folder and record; other builds and Gallery launch mode are untouched.

### Build log viewer

- **Fast, non-replaying load for finished logs:** logs are retained in browser memory up to **500,000 lines**. During initial catch-up `useBuildLog` fetches up to **8 MiB per request** (`GET /jobs/:id/log?offset=…&maxBytes=…`, server caps `maxBytes` at 8 MiB and defaults to 64 KiB for normal pollers) back-to-back with no inter-page sleep and commits to React state **once** after catching up. A finished log renders all at once instead of trickling in for minutes and pretending to compile live; `Live` indicator only applies to non-terminal jobs. Once a terminal job is fully read, polling stops entirely.
- **Collapsed spam groups (lazily mounted):** runs of 3+ consecutive spam lines collapse into `<details>` summaries — web zip `Writing the web zip package. - N of M`, `Creating package…` runs, `[compressor] N/M (P%)` progress ticks, and generic numbered `N of M` lines. Non-spam lines (errors, compressor summary lines, stage markers) break groups and stay visible. **Group rows are only mounted into the DOM while expanded**, so a 20,000-line group costs one `<summary>` node. Individual groups expand on click or all via **Expand progress groups**.
- **Pinned header & full log:** the page uses a fixed `h-screen` flex layout with a `sticky top-0` header so the Back button, filter, and **Download full log** stay pinned while scrolling a long log. The default view shows the latest 5,000 rendered items with a **Show all entries** toggle when more exist. Original 1-based line numbers are preserved across grouping and filtering. **Download full log** always downloads the complete server log file.

### Build labels, notes, and retained history (lab notebook)

- **Files are deleted; records and evidence are not.** Deleting build files (`Remove files` on a candidate card, or `Remove build files` / `Abandon web build` on the active card) removes the folder from disk but keeps the build's metadata (`WebBuildCandidate` row with `removedAt` and `removedReason` set — not hard-deleted — or `Game` build fields plus a `GameArtifactEvent` with your `reason`), its `jobId` link to the retained build log, its SDK target, built date, label, notes, and verdict.
- **Build label:** Build Options has an optional **Build label** input sent as `buildLabel` on `POST /build/:gameId`, snapshotted into job input and stored on the resulting `WebBuildCandidate.label` (candidate) or `Game.webBuildLabel` (active). Each card also has a slim inline **Label / notes** editor (`PATCH /library/:gameId/build-meta` with `{ candidateId | null, label, notes }`; label max 120 chars, notes max 4,000 chars) for recording limitations and what was tried.
- **Promotion carries labels & notes:** promoting a candidate moves its `label`/`notes` onto the active `Game` (`webBuildLabel`/`webBuildNotes`), and moves the previous active build's `label`/`notes` into the candidate slot alongside its swapped build files.
- **Failed build attempts are kept too:** failed candidate builds never produce a `WebBuildCandidate` row, so `GET /library/:gameId` also returns `failedBuilds` (admin only — up to 30 recent `failed` `BuildJob` rows joined with their `WorkJob.input` for `sdkTarget`, `buildLabel`, `slot`, `usePatches`, `error`, and timestamps). These render as a dedicated **Failed build attempts** section in the drawer with a red `Failed` badge, SDK target, label, error text, and **View build log** link. Build Options also shows a compact amber **prior failed attempts** box (top 3 with log links) so you see an SDK target already failed before starting another build against it.
- **Collapsed Build History drawer:** Build Status ends with a collapsed-by-default `Build history (N)` drawer (summary `N — F failed · R removed`) listing failed build attempts, retired candidate builds (`retiredBuilds` from `GET /library/:gameId`, capped at 50, notes still editable), and active-file removal/abandon reasons (`artifactEvents` filtered to `removed`/`abandoned`). Live `candidates` lists (`GET /library/:gameId` and `GET /library/:gameId/candidates`) return only non-removed builds (`removedAt: null`). Promoting a retired candidate is rejected with `409 CANDIDATE_FILES_REMOVED`, and repeated `DELETE` on an already-retired candidate is an idempotent no-op that never deletes the record.

### Library scanner & watcher hardening

- Missing source folders are marked `sourceMissing: true` (`sourceLastSeenAt` tracks last sighting). The scanner **never** deletes `Game`, `GamePatch`, or `BuildJob` database rows or logs for missing sources.
- Mount-empty / unreadable mount guard: if `/games` cannot be read or yields zero projects while the database knows present games, missing-source marking and orphan cleanup passes are skipped (`skipped: true`).
- Ren'Py detection recognizes `.rpy`, `.rpyc`, and `.rpa`-only `game/` folders (plus `renpy/` runtime indicator).
- Orphaned `/web-builds/<dir>` cleanup only removes directories carrying a valid `.vnm-build.json` ownership marker and never touches `.vnm-*` or `logs`. Unmarked unknown entries are preserved and listed in `GET /library/unmanaged-build-entries`, removable only via explicit admin `POST /library/unmanaged-build-entries/cleanup`.
- The directory watcher ignores `.vnm-*` staging/system folders, debounces 12 seconds, and snapshots top-level directory mtimes so content changes inside games also trigger rescans.
- Dedicated build slots do not implement game version update staging/swap; game version updates are tracked separately.

---

## 🩹 Patches and Mods

Administrators can open **Patches** in the game launcher before or after its first
build. Upload a loose `.rpy` file or a ZIP containing scripts and assets, review
the destination folder, replacements, instructions and exclusions, then install.
Wrapped `game/` folders are detected; ambiguous layouts require a folder choice.
Paired source/compiled scripts use the source and are recompiled by the SDK.
Compiled-only patches remain dependent on their original engine version.

Enable, disable, reorder or remove installed packages from the same window.
Later enabled patches take precedence. Changes require a build/rebuild and are
locked while a build is queued or running. Patches are applied in temporary build
overlays before compression; original game files stay untouched and an existing
playable build remains available until replacement succeeds.

Uploads are limited to 256 MiB, with 512 MiB extracted and 10,000 archive entries.
Only `.rpy` and ZIP uploads are supported; installers, nested archives, engine
replacements and patches requiring file deletions need manual handling. Inspection
checks paths, collisions, integrity and limits, but cannot establish game/version
compatibility. Test the rebuilt game before relying on it.

Patch metadata lives in the application database and package files in
`/patches-store/` (`PATCH_STORAGE_PATH`, host `${VNM_ROOT}/patches/`), mounted
read-write on `vnm-api` and **read-only** on `vnm-builder`. On startup, VNoctis
automatically migrates legacy `${VNM_ROOT}/web-builds/.vnm-patches/` packages into
`/patches-store`, verifies manifest sizes and SHA-256 hashes at the destination
before removing legacy copies, and leaves legacy data intact if verification fails.
Package files live outside `/web-builds` and are never served by Nginx. Include both
in a full application backup; save backup ZIPs do not include patches.
Removing a patch removes its package files after the configuration update;
unfinished previews are cleaned on later uploads after 24 hours. Failed build
retries capture the current patch configuration.

---

## 🗜️ Image Compression (Web Builds)

When building a web distribution, the builder can compress images to reduce the final download size served to browsers. A **"Build Options"** dialog appears when you click Build or Rebuild, letting you choose whether to compress assets for each build.

### How It Works

The builder runs SDK work in a temporary overlay. SDK-writable `.rpy`, `.rpyc`,
`.rpym` and `.rpymc` scripts and progressive-download rules are copied locally;
other unchanged assets can be symlinked. Packed assets are extracted into
preparation storage when required. Original imported files are retained.

| Format | Tool | Processing |
|---|---|---|
| JPEG | `jpegoptim` | Lossy re-quantisation and metadata stripping |
| PNG | `pngquant` | Palette quantisation with transparency support |
| WebP | Pillow | Re-encoding at the configured quality and encoder method |
| BMP | Pillow | Conversion to PNG |

Savings and build times depend on source images, hardware and settings. The
quality values in the [compression configuration](#image-compression-web-builds)
are passed to the builder; WebP encoder effort is a separate setting.

### Rebuilds and asset reuse

- With no reusable compression record, **Compress assets** is checked by default.
  Uncheck it for an uncompressed build.
- With reusable optimized images, the dialog shows their count and an unchecked
  **Force recompress assets** option. Leave it unchecked to reuse unchanged
  published images; new/changed images are optimized as needed.
- Checking **Force recompress assets** starts from the original source images.
  Changed settings/tool versions or missing/damaged output also require fresh
  optimization. Older builds need one tracked optimization build to gain reuse.

Reuse checks source/output hashes and settings, using the actual published files
or `game.zip` members. There is no extra permanent cache containing a second full
game. Temporary overlays are removed afterward. The log's “N% of original” is a running output/input size ratio. Its separate
image-count percentage covers compression only, not overall build progress.

Compression failures can fall back to an uncompressed overlay. A failed rebuild
retains the previously validated playable output. See [build recovery and
compression](docs/background-jobs.md) for details.

---

## 📥 Progressive Downloads (Web Builds)

When building for the web, the builder automatically generates a `progressive_download.txt` file in the game's project root before invoking `web_build`. This file tells Ren'Py which assets to stream on demand versus which to bundle into the initial `game.data` payload.

### Default Rules

```text
# RenPyWeb progressive download rules - first match applies
# '+' = progressive download, '-' = keep in game.data (default)
#
# +/- type path
- image game/gui/**
+ image game/**
+ music game/audio/**
+ music game/music/**
+ voice game/voice/**
```

| Rule | Effect |
|------|--------|
| `- image game/gui/**` | GUI images (menus, buttons, overlays) are bundled in `game.data` and available immediately on load |
| `+ image game/**` | All other images (backgrounds, sprites) stream on demand — displayed as pixellated placeholders until loaded |
| `+ music game/audio/**` | Music in `game/audio/` streams on demand — replaced by silence until loaded |
| `+ music game/music/**` | Music in `game/music/` streams on demand |
| `+ voice game/voice/**` | Voice lines stream on demand — replaced by silence until loaded |

First-match applies, so `game/gui/**` is excluded before the broader `game/**` catch-all.

### Preserving Custom Rules

If a `progressive_download.txt` file already exists in the game's project root (e.g. shipped with the original game, or manually placed), the builder **does not overwrite it**. The build log will show:

```
[vnm-builder] progressive_download.txt already exists — keeping existing rules
```

This applies to all build paths: compressed, uncompressed, and rebuilds. The file is copied into the temporary build overlay (if it existed) or generated there — original game files are never modified.

---

## Native Linux Game Streaming

Native streaming runs a game's **bundled Linux build** (`lib/linux-x86_64` + `.sh` launcher) inside a fresh, isolated Docker container on your server and streams its video and audio into the browser over **WebRTC** (H.264 video via NVENC or libx264, Opus audio). It is designed for games whose web build fails, is missing a web runtime, or uses native plugins that cannot run under WebAssembly.

It is **online-only** (never part of the offline web shell) and uses real server GPU/CPU and memory while a session runs.

### Requirements

- **Linux Docker host** (or Linux VM) with Docker Compose v2. The `vnm-native` supervisor mounts `/var/run/docker.sock` to create sibling game containers.
- **Graphics:** any NVIDIA GPU with NVENC support and [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html) configured on Docker for GPU VirtualGL mode (`VNM_NATIVE_GPU=1`, `VNM_NATIVE_GL_MODE=vgl` — verified on a Tesla P40, but no card model or specific host driver version is pinned or required by the code; unavailable NVENC falls back to `libx264` CPU encoding automatically), or CPU OpenGL without a GPU (`VNM_NATIVE_GPU=0`, `VNM_NATIVE_GL_MODE=cpu`).
- **HTTPS (or localhost)** in front of VNoctis for the default `canvas` player mode (`MediaStreamTrackProcessor`); `video` mode is available as a fallback. WebRTC **signaling** travels over authenticated WSS through your normal HTTPS reverse proxy. **Media** travels over UDP directly between browser and game container — HTTP-only reverse proxies (including Cloudflare's orange-cloud proxy) do not carry WebRTC UDP.
- **LAN play:** set `VNM_NATIVE_LAN_IP` to the server's LAN IPv4 so LAN browsers get a direct candidate. **Remote (WAN) play:** forward your configured UDP port range (default `40000-40015`, external = internal) on your router to the server. No public IP needs to be hardcoded: WAN IPv4 is auto-discovered unless `VNM_NATIVE_ADVERTISE_IP` overrides it. Double-NAT setups require forwards on both routers. The `vnm-native` supervisor itself **publishes no host TCP port**.

### Enable and start

1. Back up `${VNM_ROOT}/data` (SQLite DB) before first enabling — native migrations add columns/tables additively and `vnm-api` applies them automatically via `prisma migrate deploy` on startup.
2. Add to `.env` (keep all existing settings):

   ```dotenv
   COMPOSE_PROFILES=native
   VNM_NATIVE_ENABLED=true
   NATIVE_INTERNAL_TOKEN=<output of: openssl rand -hex 32>
   VNM_NATIVE_LAN_IP=<server LAN IPv4>
   # GPU defaults (VNM_NATIVE_GPU=1, VNM_NATIVE_GL_MODE=vgl); or for CPU-only testing:
   # VNM_NATIVE_GPU=0
   # VNM_NATIVE_GL_MODE=cpu
   ```

3. Build and start normally from the repo root (include only your real local `-f` overrides):

   ```bash
   docker compose up -d --build
   ```

   Because `COMPOSE_PROFILES=native` is in `.env`, no `--profile` flag is needed. The **game runtime image** is **not** a Compose service: the supervisor builds it from `./services/vnm-native/webrtc-runtime` automatically and rebuilds it when runtime source files change (`VNM_NATIVE_RUNTIME_AUTO_REBUILD=true` by default), so there is **no manual `docker build` step** after switching branches or pulling updates. Only newly launched containers use a rebuilt runtime image.

   **First cold build takes several minutes** (apt + Python WebRTC packages); the launch modal and player show explicit "Building native game runtime image…" progress text and allow up to 15 minutes rather than timing out at 2 minutes.

### Using native play

- **Per-user access:** User Management has a per-user **Native** checkbox (and Create User checkbox), default on; admins always retain access to avoid lockout. Disallowed users do not see Native buttons or badges, get `403` on create/ticket/WS upgrade, and see a clean "Native streaming is disabled for your account" screen on direct `/play-native/...` URLs.
- **Launching:** open a game card in Manager → **`▶ Native`** in Game Details (admins always see it for testing; disabled with an explanatory tooltip when preflight reports no Linux runtime, `nativeCapable === false`, unless a session is running). The launch dialog defaults to your last-chosen stream preset (**1080p · 30 fps · 12 Mbps** initially) with selectors for resolution (1080p/720p), FPS (30/60), bitrate, Canvas vs. Video (fallback) mode, skip-splash (skips Ren'Py splashscreen only, never `start`), and a one-click **Mobile preset**. Games with enabled VNoctis patches apply them automatically as a temporary per-session overlay (`/patches`) — `/games` is never modified.
- **Resume & library status mark:** if you already have a running or starting native session for that game, the launcher button becomes **`▶ Resume`**. Production status is shown by a single circular status mark immediately to the right of the favorite heart on Manager cards using one color system everywhere (**Web = blue, Native = green, Untested = yellow, Unplayable = red**): **blue ✓** for Web-playable (`auto` Web-qualified or `web`), **green ✓** for Native-only (`native`), **yellow ?** for Untested (`untested` or unqualified `auto`), **red ✕** for `unplayable`. Transient `Building…`/`Queued` pills sit beside it in the same horizontal row; `Unmatched`, `Hidden`, and `● Native running` badges live in a non-overlapping tag row inside the info section below the cover (never stacked on the status mark or covering description text). Production launch modes are managed per game as described next.

- **Admin Build Status section:** Game Details shows a **Build status** panel above **Gallery launch mode** (admin-only) listing every retained web build as its own card with SDK target label, built date, size, verdict, per-build `View build log` link (linked to `activeBuildJob` for the active files), Test Play, Use for Web play (reversible promote), and individual Destroy. Active card also shows patch revision state (`builtPatchRevision` vs `patchRevision`), requested vs. on-disk asset compression (`/library/:id/compression`), and that job's status/duration/error. `GET /api/v1/library/:id` attaches `buildDetails`, `activeBuildJob`, `candidates`, and `artifactEvents` for this panel. Changing `launchMode` never deletes build files or records.

### Production launch modes (Web vs. Native)

Each game has a `launchMode` (`auto` by default), stored on `Game` and edited by admins via the **Gallery launch mode** dropdown in Manager's Game Details modal (`PATCH /api/v1/library/:id`, `launchMode` enum validated). Build success alone does not prove web viability (a game can build cleanly and still loop at runtime), so testing and production are separate: **admins can always test both Web and Native from Manager; Gallery gives everyone else only the decided production mode.**

| `launchMode` | Production behavior | On Gallery |
|---|---|---|
| `auto` (default) | Resolves to **Web** if `buildStatus === 'built'` and the build target SDK meets `MIN_AUTO_WEB_SDK` (`7.6.0`, the native `web_build` toolchain boundary in `services/vnm-api/src/services/launchMode.js` and `src/lib/launchMode.js`); otherwise treated as **Untested**. Once a build passes, preflight risk is an admin hint only. | Web button `Play` if Web-qualified; otherwise hidden |
| `web` | Explicit Web-only verdict from admin testing. Requires `buildStatus === 'built'` to be playable on Gallery. | `Play` (Web) |
| `native` | Explicit Native-only verdict (even if web build failed or was never built). `nativeCapable === false` keeps it off Gallery. | `Play` (Native) / `Resume`; `Native` preset picker on cards |
| `unplayable` | Admin verdict that the game is not viable. Does **not** delete the game; admins can retest and reassign modes in Manager. | Hidden immediately |
| `untested` | Explicitly not ready / not judged yet. | Hidden |

- **Gallery Play vs. Resume:** Gallery cards, hero, and detail modal show a single **`Play`** or **`Resume`** button plus a visible `Web` or `Native` mode pill — never mode controls. If you already have a running/starting native session for that game, the action becomes `Resume` and jumps straight to that session (skipping presets and starting no new session). Otherwise `Play` runs Web in the browser or starts a native session directly using the selected preset.
- **Preset picker on Gallery:** native cards (and native Gallery detail modal / hero) include a preset `<select>` with four presets: `1080p · 30 fps · 12 Mbps` (default), `1080p · 60 fps · 20 Mbps`, `720p · 30 fps · 6 Mbps`, and `720p · 60 fps · 12 Mbps`. The last chosen preset is remembered per user in `localStorage` (`vnm-native-preset:<userId>`) and also pre-fills `NativeLaunchModal`. Clicking Play starts the native session directly with that preset (`POST /native/sessions`, handling `409 SESSION_ALREADY_RUNNING` by resuming `existingSessionId`).
- **Gallery server filtering:** `useGallery` fetches `GET /api/v1/library?forGallery=true`. The API filters out hidden games, `unplayable`/`untested`/unqualified-`auto` games, and — for users with `nativeStreamAllowed === false` — native-only games, and attaches `galleryPlayMode` (`web`/`native`/`null`) to each item. The UI re-applies `galleryPlayMode` once `/native/status` settles so native-only games also disappear when native streaming is globally disabled.
- **Save History hidden for native-only:** because web and native saves are incompatible, **Save History** and `SaveHistoryModal` are hidden on native-only games in both Manager `GameDetailModal` and `GalleryDetailModal` (manual export/import tools for moving saves remain available from non-native-only games or backups).
- **Library `Native` filter chip:** Manager `SearchAndFilter` has a **Play: All / Web / Native** filter group. `Native` filters `effectiveLaunchMode(game) === 'native'` and never writes to `game.tags`.
- **SDK target recording:** successful builds snapshot `builtSdkTarget` on `Game` from the build job's `sdkTarget` input (`/internal/build/:jobId/status`). Builds completed before this field existed (and without a preflight `targetRelease`) remain Web-qualified under `auto` rather than disappearing from Gallery after upgrade. Games whose target build SDK is legacy (`< 7.6`, e.g. a 7.4.11 series target) default to Untested under `auto` until an admin explicitly sets `web` (or `native`) or rebuilds them onto a newer target SDK override. Note that lazy-save server sync still only activates on exact researched 8.5.2 engine fingerprints (`lazy_saves.py`).
- **Manager vs. Gallery route separation:** hiding mode selectors/test buttons for non-admins is enforced in UI (`isAdmin`) and `PATCH` (admin-only server hook), but `/` (Manager Library) itself is still reachable by any signed-in user. Full Manager/Gallery route and API role separation for non-admins is tracked in issue **#14**.
- **Top navbar `Native` admin page** (monitor icon, between **Jobs** and **Users**, `/admin/native`):
  - **Supervisor status card:** online/unreachable state, runtime image tag and state, source-sync mode, active/max sessions and user cap, GPU/GL mode, idle timeout, UDP port range, and a **Rebuild runtime image** button for newly launched sessions.
  - **Sessions view:** all users' native sessions, logs, and confirmed **Stop session** (admin kick).
  - **Benchmarks tab:** admin-only embedded responsiveness benchmark suite (resolution/mode/FPS/bitrate matrices, environment tags, saved runs in the `native-bench-data` volume, JSON/CSV export and import, comparison view). Runs go through authenticated `vnm-api` routes, never directly to the supervisor.

### Session lifecycle and disconnect messages

| Event | What the player sees | Server behavior |
|---|---|---|
| **End session** (player or admin panel) | App-styled confirm dialog, then **immediate return to Library** | Stop runs in the background with retries; user never waits on Docker stop |
| **In-game Quit / game process exits** | **Immediate return to Library** via `game-exit` push (plus 5 s status fallback) | Runtime shuts down cleanly; container exits and is auto-removed after logs are captured |
| **Same account opens stream on another device** | Card: **"Session opened on another device"** with **Back to Library** and **Resume on this device** (no generic disconnect banner) | Container is single-peer: new connection replaces old peer (WS close code `4420`); game container keeps running |
| **Admin stops/kicks session** | Card: **"Ended by administrator"** with **Back to Library** (pushed before container stop, ~sub-second) | `stopReason='admin'` persisted; container stopped and staging cleaned |
| **Idle timeout (no viewers past limit)** | Card: **"Ended after inactivity"** with **Back to Library** | Supervisor reaper stops with `stopReason='idle'` and keeps recent stop reason for status lookups |
| **← Library / closing tab** | Detaches back to Library | Session keeps running on server until resumed, ended, game quit, or idle timeout |
| **Genuine network drop** | Generic disconnect banner with **Reconnect** (only shown when session still active) | `vnm-api` restarts alone do not kill game containers; player re-mints a fresh single-use ticket and retries |

Private WebSocket close codes: `4420` takeover, `4423` admin stop, `4424` idle, `4425` user stop (kept distinct from `4401` auth, `4404` upstream-404/legacy-disabled, `4409` not-ready).

### Saves, security model, and scope limits

- **Native saves are separate from browser web saves.** They live on Docker volume `vnm-native-saves` per user and game (`--savedir`) and survive container restarts. They are not silently merged with browser saves; use **Save History** export/import tools for manual transfer.
- **Isolation & auth:** all native browser traffic goes through JWT-authenticated `vnm-api`. Signaling uses **single-use, 60 s tickets** in `Sec-WebSocket-Protocol` (never in URLs) and is **strictly owner-only** — even admins cannot mint a ticket to attach to another user's stream (no spectator mode). Game containers run with `CapDrop=ALL` (configurable escape hatch `VNM_NATIVE_CAP_DROP`), `no-new-privileges`, `init` (`tini`), `pids_limit=512`, swap-equal memory caps, read-only `/game` bind and library mount, and sit on `vnm-native-games` — a network isolated from `vnm-api` and `vnm-builder`. Standalone supervisor UI/API routes are disabled (`VNM_NATIVE_STANDALONE_UI=0`); only `/internal/*` guarded by `NATIVE_INTERNAL_TOKEN` is reachable by `vnm-api`. Full hardening evidence and optional host firewall rules are in [`docs/vnm-native/security-audit.md`](docs/vnm-native/security-audit.md); full deployment reference is in [`docs/vnm-native/integrated-deploy.md`](docs/vnm-native/integrated-deploy.md).
- **Docker socket trade-off:** `vnm-native` controls the Docker daemon to spawn siblings, so treat supervisor compromise as host-root equivalent. Only `vnm-api` can talk to it over the internal network with the shared token.
- **Deferred items (tracked as GitHub issues):** mobile hover simulation (#8), mobile fullscreen exit ergonomics (#9), safe web-build removal & `Failed` reclassification (#11), investigation of a specific game's video workaround (#12), and Manager/Gallery route separation for non-admin users (#14). Web ↔ native automatic save sync (M3) is also not included.

---

## 💾 Saves, Backups and Offline Play

### Save synchronization and history

Same-origin games synchronize saves by authenticated account and stable game ID.
Saves survive rebuilds and library removal; missing games' saves remain retained
until explicitly deleted. Administrators manage those records from **Orphaned
saves**. Deleting a user deletes that user's saves and history.

Open **Save History** from either launcher to inspect retained versions, restore
progress, delete non-current versions, import native save folders/files, or
export/import a **VNoctis backup ZIP**. Keep backup ZIPs intact for reimport;
VNoctis preserves save bytes; it does not translate saves between Ren'Py
engine versions. Desktop compatibility depends on the game and engine versions. History is separate from Ren'Py's rotating
save slots. Native folder import works before first play when a build has known
save-directory metadata; otherwise run the game once for runtime detection.

Startup waits for save preparation before releasing the engine. Supported builds
load the newest slot and metadata first, then prefetch other slots; loading an
uncached slot waits for that file. Pending offline progress and older builds can
require fuller hydration. The current loading screen can remain at **Downloading
game data… 100%** during this preparation; the toast's dismissal timer does not
control the wait. Detailed sync/recovery limits are in [save synchronization](docs/save-sync.md).

### Personal and administrator backups

Open **Dashboard → Save backups** to export/import your account across games.
Administrators can choose **All users** and review destination account/game
mappings. Existing current progress is kept by default; explicit replacement
preserves the previous version in history. Missing users are recreated as viewers
and need passwords set by an administrator. Missing games retain saves and match
later installations using the same game-directory identity; renamed games need
explicit mapping.

Backups include synced current saves, retained history and required signing data,
with duplicate binary files stored once. They exclude unsynced browser-only
progress, account passwords/roles, settings and game/build files. A save backup
is therefore **not a full application backup**. Preserve deployment data and keys
separately for full migration/rollback. Temporary backup tasks expire after 24
hours; completed imports remain saved. The ZIP limit is 16 GiB and each snapshot
is limited to 128 MiB. See [portable backups](docs/save-sync.md#portable-save-backups).

### Cached downloads versus prepared offline games

Normal launches reuse downloaded game assets where possible. That alone does not
prepare the whole game for offline use. On **Dashboard**, choose **Prepare a game
for offline play** to download and verify the app shell, game assets and your
save checkpoint. Existing builds need rebuilding once to acquire an asset
inventory and the supported save adapter. The dashboard reports readiness and
supports checking, updating and removing downloads.

Save data and offline readiness belong to the signed-in account; public game
asset bytes can be reused across accounts. **Protect downloaded files** requests
browser storage persistence, but the browser can deny it. Quotas, eviction,
clearing site data, changed browser origins and rebuilds can affect readiness.
Check the dashboard before disconnecting. Removing downloaded game assets does
not erase saves or pending uploads. See [game download storage](docs/game-download-storage.md)
and [offline readiness](docs/save-sync.md) for limitations.

---

## 📡 API Reference

All endpoints are prefixed with `/api/v1` and proxied through Nginx. The tables
summarize the primary routes; request schemas, save limits and recovery protocols
are documented in the linked feature guides and route implementations.

### Authentication & Users

| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `POST` | `/auth/login` | — | Authenticate with username/password; returns `{ token }`, containing a JWT with user ID, username and role claims |
| `POST` | `/auth/logout` | — | End session (client removes token) |
| `GET` | `/auth/me` | any | Validate current session, returns `{ userId, username, role }` |
| `GET` | `/users` | admin | List all users with favorite counts |
| `POST` | `/users` | admin | Create a new user (`{ username, password, role?, nativeStreamAllowed? }`) |
| `PATCH` | `/users/:userId` | admin | Update a user's role or native permission (`{ role?, nativeStreamAllowed? }`) |
| `DELETE` | `/users/:userId` | admin | Delete a user and their favorites/saves/history; cannot delete self or last admin |
| `POST` | `/users/:userId/reset-password` | admin | Reset a user's password (`{ password }`) |

### Favorites

| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `GET` | `/favorites` | any | List current user's favorited game IDs |
| `POST` | `/favorites/:gameId` | any | Add a game to the current user's favorites |
| `DELETE` | `/favorites/:gameId` | any | Remove a game from the current user's favorites |

### Library

| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `GET` | `/library` | any | List all non-hidden games with per-user `favorite` field plus `launchMode`, `effectiveLaunchMode`, and `nativeCapable` (`search`, `sort`, `order`, `buildStatus`, `metadataSource`, `includeHidden` query params; `forGallery=true` returns only Gallery-eligible production games for this user with `galleryPlayMode` and never includes hidden games) |
| `GET` | `/library/:gameId` | any | Get full detail for a single game (includes per-user `favorite` field) |
| `POST` | `/library/scan` | admin | Trigger a full directory rescan (returns `202` with job ID) |
| `GET` | `/library/scan/:jobId` | any | Get scan job status |
| `PATCH` | `/library/:gameId` | admin | Update game metadata (manual overrides); also accepts `hidden` (Boolean) and `launchMode` (`auto`\|`web`\|`native`\|`unplayable`\|`untested` — launch-mode-only updates do not set `metadataSource` to `manual`) |
| `POST` | `/library/:gameId/mark-playable` | admin | Manually mark a game as playable (verifies `index.html` exists in `/web-builds/<dir>/`) |
| `POST` | `/library/unhide-all` | admin | Bulk unhide all hidden games; returns `{ unhiddenCount }` |
| `GET` | `/library/:gameId/build-artifact-size` | admin | Measure active web build folder size on disk (`{ exists, bytes, webBuildDirName }`) |
| `DELETE` | `/library/:gameId/build-artifacts` | admin | Remove active web files and record `{ state: "deleted"\|"abandoned", reason? }` without clearing build history |
| `POST` | `/library/:gameId/web-build-zip` | admin | Explicit prebuilt web `.zip` multipart upload (field `file`); validates in staging and swaps atomically into active build |
| `GET` | `/library/:gameId/candidates` | admin | List candidate builds (admin `GET /library/:gameId` also embeds `candidates`, recent `artifactEvents`, and `activeBuildJob` — the build job behind the active web files) |
| `GET` | `/library/:gameId/candidates/:candidateId` | admin | Candidate metadata (used by admin `Test Play` in Player) |
| `POST` | `/library/:gameId/candidates/:candidateId/verdict` | admin | Set candidate `verdict` to `untested`, `working`, or `broken` |
| `POST` | `/library/:gameId/candidates/:candidateId/promote` | admin | Reversibly swap candidate into active web build slot |
| `PATCH` | `/library/:gameId/build-meta` | admin | Update `label`/`notes` on active web build (`candidateId: null`) or a candidate (including retired ones) |
| `DELETE` | `/library/:gameId/candidates/:candidateId` | admin | Delete candidate files from disk and retire record (`removedAt`, `removedReason` from optional `reason`); record, verdict, notes, and `jobId` kept |
| `GET` | `/library/unmanaged-build-entries` | admin | List unmarked, unreferenced entries directly under `/web-builds` |
| `POST` | `/library/unmanaged-build-entries/cleanup` | admin | Explicitly remove listed unmarked entries by `{ names: [...] }` |
| `POST` | `/library/import-folder/:uploadId` | admin | Upload a batch of unpacked folder files as multipart parts (`filename` = URL-encoded relative path) |
| `POST` | `/library/import-folder/:uploadId/complete` | admin | Queue staged folder upload finalization with `{ rootName }` (returns `202` and `jobId`) |
| `DELETE` | `/library/import-folder/:uploadId` | admin | Discard staged folder upload files |
| `DELETE` | `/library/:gameId` | admin | Delete game source, output, patch package files, covers/screenshots and library entry; saves and durable job/log records remain independently managed |
| `POST` | `/library/import` | admin | Upload `.zip`, `.tar.bz2` or `.rar` (multipart field `file`); returns `202` and `{ jobId, status }` after staging the complete upload |
| `GET` | `/library/import-uploads/limits` | admin | Total archive limit, chunk size and retention |
| `GET`, `POST` | `/library/import-uploads` | admin | List own unfinished uploads; create an idempotent upload/job with `{ uploadId, name, size, protocol: 2 }` |
| `GET`, `DELETE` | `/library/import-uploads/:id` | owning admin | Read confirmed offset/pending verified ranges or discard an unfinished upload |
| `PUT` | `/library/import-uploads/:id/chunk?offset=N` | owning admin | Raw chunk with `X-Chunk-SHA256`; acknowledge durable confirmed offset |
| `POST` | `/library/import-uploads/:id/complete` | owning admin | Idempotently queue a complete verified archive for import |
| `POST` | `/library/import-url` | admin | Accept a URL-import job (JSON `{ "url": "..." }`); returns `202` and `{ jobId, status }`, progress via Jobs |

### Metadata & Builds

| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `GET` | `/covers/:gameId` | — | Serve cached cover image for a game |
| `GET` | `/metadata/vndb/search?q=` | admin | Search VNDB by title (min 3 chars) — returns `[{ id, title, alttitle, developer, released }]` for autocomplete |
| `GET` | `/metadata/steam/search?q=` | admin | Search Steam metadata |
| `GET` | `/library/:gameId/compression` | any | Inspect published compression/reuse metadata |
| `POST` | `/metadata/:gameId/refresh` | admin | Re-fetch VNDB metadata (optional body: `{ "vndbId": "v12345" }` to force-link) |
| `POST` | `/build/:gameId` | admin | Accept a background build (`compressAssets`, `forceRecompress`, `slot`: `auto`\|`active`\|`candidate`, `usePatches`, optional `buildLabel`); returns `202` and `{ jobId, status, slot, candidateId?, sdkJobId }` |
| `GET` | `/build/:jobId` | any | Get build job status |
| `GET` | `/build/:jobId/log` | admin | Legacy authenticated SSE build-log stream; current UI uses `/jobs/:id/log` |
| `DELETE` | `/build/:jobId` | admin | Cancel a queued or in-progress build |
| `GET` | `/health` | — | Service health check (database, builder, library stats) |

### Patches (admin)

| Method | Endpoint | Description |
|---|---|---|
| GET | `/games/:gameId/patches` | Installed packages, order, revision and rebuild state |
| POST | `/games/:gameId/patches/preview` | Upload and inspect a `.rpy` or ZIP package |
| POST | `/games/:gameId/patches/:packageId/preview` | Preview a selected package folder |
| POST | `/games/:gameId/patches` | Confirm installation at the reviewed revision |
| PUT | `/games/:gameId/patches` | Confirm complete package order and enabled state |
| DELETE | `/games/:gameId/patches/:packageId` | Discard a draft, or remove an installed package using `?revision=` |

### Native Streaming *(requires `VNM_NATIVE_ENABLED=true` and `COMPOSE_PROFILES=native`)*

| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `GET` | `/native/status` | any | `{ enabled, nativeAllowed, supervisor, maxSessions, userMaxSessions, runtimeImage }` for current user |
| `GET` | `/native/sessions` | any | Own recent sessions (`?all=true` for admins to include all users); reconciled against live supervisor state |
| `GET` | `/native/sessions/:sessionId` | owner | Session status incl. `status` and `stopReason`; other users get uniform `404` |
| `POST` | `/native/sessions` | `nativeStreamAllowed` | Launch session (`{ gameId, resolution?, gameFps?, bitrateMbps?, skipSplash? }`); `409 SESSION_ALREADY_RUNNING` with `existingSessionId` if one exists for this user+game |
| `POST`, `DELETE` | `/native/sessions/:sessionId/stop` | owner | Stop own session (`stopReason='user'`); admin stopping another user's uses the admin route |
| `POST` | `/native/sessions/:sessionId/signal-ticket` | strict owner | Mint single-use 60 s WS ticket (`404` for anyone else, including admins; `403` if `nativeStreamAllowed` revoked); returns `{ ticket, subprotocol, path }` |
| `GET` *(WebSocket)* | `/native/sessions/:sessionId/signal` | ticket | Signaling bridge carrying `Sec-WebSocket-Protocol: ['vnm-native', 'ticket.<hex>']`; rejected pre-upgrade on invalid ticket |
| `GET` | `/native/admin/sessions` | admin | All users' sessions (includes `username`) |
| `POST` | `/native/admin/sessions/:sessionId/stop` | admin | Admin stop/kick (`stopReason='admin'`) |
| `GET` | `/native/admin/supervisor` | admin | Supervisor health, caps, GPU/GL mode, idle timeout, runtime image state |
| `POST` | `/native/admin/runtime/rebuild` | admin | Trigger a source rebuild of the per-session game runtime image |
| `GET`, `POST` | `/native/admin/bench/runs` | admin | List or create stored benchmark runs |
| `GET`, `PUT`, `DELETE` | `/native/admin/bench/runs/:runId` | admin | Read, update (e.g. pin/label), or delete a benchmark run |
| `PUT` | `/native/admin/bench/runs/:runId/cases/:caseId` | admin | Upsert one benchmark case result |
| `POST` | `/native/admin/bench/runs/import` | admin | Import benchmark run JSON |
| `GET` | `/native/admin/bench/export/all`, `/export.csv`, `/runs/:runId/export`, `/runs/:runId/export.csv` | admin | Export all or single benchmark runs as JSON or CSV |

### Background Jobs (admin)

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/jobs` | Paginated retained import/build jobs; `active=1` filters active work |
| `GET` | `/jobs/:id` | Durable status, stage, timestamps and errors |
| `GET` | `/jobs/:id/log` | Cursor-based log reads (`offset`); `download=1` streams the full log |
| `POST` | `/jobs/:id/cancel` | Cancel before final publication/registration |
| `POST` | `/jobs/:id/retry` | Retry failed/cancelled work when required inputs remain available |
| `DELETE` | `/jobs/:id` | Remove terminal job/log records and unneeded staging; keep the game/build |

The viewer retains the latest 5,000 nonempty lines; full downloads contain the
complete log. Closing a launcher does not delete logs. See [background jobs](docs/background-jobs.md).

### Save Sync, History and Storage

These routes require authentication and operate on the signed-in account, except
for the explicitly public build identity and administrator orphan controls.

| Method | Endpoint | Description |
|---|---|---|
| `GET`, `PUT` | `/games/:gameId/saves` | Read current progress/manifest; upload revision-checked changes |
| `POST` | `/games/:gameId/saves/directory` | Record the game's runtime save destination |
| `GET` | `/games/:gameId/saves/files/:hash` | Read an owned current binary save/support file |
| `GET` | `/games/:gameId/saves/files/:hash/preview` | Read a native save's metadata/thumbnail |
| `GET` | `/games/:gameId/saves/versions/:versionId/files/:hash` | Read a file pinned to an owned historical version |
| `GET` | `/games/:gameId/saves/history` | Paginated history and destination metadata |
| `GET` | `/games/:gameId/saves/history/:versionId` | Read a historical snapshot as API data |
| `POST` | `/games/:gameId/saves/history/import` | Import selected native files with revision checks |
| `POST` | `/games/:gameId/saves/history/:versionId/restore` | Restore a version while preserving previous progress |
| `DELETE` | `/games/:gameId/saves/history/:versionId` | Delete a non-current version |
| `GET` | `/games/:gameId/cache-build` | Public build identity only; no private saves |
| `GET` | `/games/:gameId/offline-manifest` | Authenticated build inventory for offline preparation |
| `GET` | `/games/:gameId/offline-file` | Authenticated original asset, pinned to inventory/build |
| `GET` | `/admin/orphaned-saves` | Admin: list saves for games outside the library |
| `GET`, `DELETE` | `/admin/orphaned-saves/:userId/:gameId` | Admin: export or explicitly remove orphaned saves/history |

See [save sync](docs/save-sync.md) and [asset storage](docs/game-download-storage.md).

### Portable Save Backups

Task routes belong to the authenticated owner. Exporting/restoring all users
also requires the current administrator role.

| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/save-backups/exports` | Prepare a snapshot, personal or all-user backup ZIP |
| `POST` | `/save-backups/imports` | Stage one ZIP (multipart field `backup`), then verify it in the background |
| `GET` | `/save-backups/jobs` | List the current account's retained backup tasks |
| `GET` | `/save-backups/jobs/:id` | Read progress, review readiness or results |
| `GET` | `/save-backups/jobs/:id/contents` | Read source identities and available destinations |
| `POST` | `/save-backups/jobs/:id/preview` | Review account/game mappings without importing |
| `POST` | `/save-backups/jobs/:id/apply` | Apply the reviewed plan in the background |
| `POST` | `/save-backups/jobs/:id/download` | Obtain a short-lived, one-use native-download URL |
| `GET` | `/save-backups/download/:ticket` | Stream that prepared ZIP using its capability, without a JWT in the URL |
| `DELETE` | `/save-backups/jobs/:id` | Remove terminal/review task staging, keeping imported saves |

### R2 Settings *(R2 mode only — requires `VNM_R2_MODE=true`)*

| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `GET` | `/settings/r2` | admin | Get current R2 configuration (secret masked as `••••••••••••••••`) |
| `PUT` | `/settings/r2` | admin | Save R2 configuration (`{ accountId, accessKeyId, secretAccessKey, bucketName, publicUrl }`); send the mask sentinel to preserve the stored secret |
| `POST` | `/settings/r2/test` | admin | Test R2 connection with stored or provided credentials; returns `{ ok, message }` |

### Publishing *(R2 mode only — requires `VNM_R2_MODE=true`)*

| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `POST` | `/publish/:gameId` | admin | Start a publish job — uploads web build files to R2 and regenerates the static gallery; returns `202` with `{ jobId }` |
| `GET` | `/publish/:jobId` | admin | Get publish job status (DB record merged with live in-memory progress) |
| `GET` | `/publish/:jobId/progress` | — | SSE stream of publish progress events (`progress`, `snapshot`, `done`, `error`); public progress stream keyed by job ID |
| `DELETE` | `/publish/:gameId` | admin | Unpublish a game — deletes all R2 files under `{bucket}/{gameId}/` and regenerates the static gallery |
| `POST` | `/publish/gallery` | admin | Manually regenerate the static gallery on R2 without republishing any games |

### Internal (service-to-service)

| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `POST` | `/internal/client-error` | — | Report a client-side error for persistent logging (JSON body: `{ message, stack?, componentStack?, url?, userAgent? }`; rate-limited to 100/min) |
| `POST` | `/internal/build/:jobId/status` | — | Builder callback — update build job status (`building`, `done`, `failed`) |
| `POST` | `/internal/build/:jobId/log` | — | Builder callback — append a line to the retained job log |

> **Authentication:** Use `Authorization: Bearer <token>` from `POST /auth/login`. Jobs and build-log endpoints require admin access. Public exceptions include health, login/logout, cover images, build identity and the legacy publish-progress stream. Internal callbacks follow their service routes. `/auth/me` validates a token despite the global auth-prefix exemption. Save-backup downloads validate a short-lived, one-use capability. A game ID or job ID does not replace authentication on private routes.

---

## 🛠️ Development

Use the Docker stack for full player, Nginx and offline integration checks. To
run individual services natively, configure their environment explicitly, including
`VNM_ADMIN_PASSWORD` and isolated data paths; Compose normally supplies these
values. The commands below do not load the root `.env` automatically:

### vnm-api

```bash
cd services/vnm-api
npm ci
npx prisma generate
npm run dev
```

### vnm-ui

```bash
cd services/vnm-ui
npm ci
npm run dev
```

### vnm-builder

```bash
cd services/vnm-builder
pip install -r requirements.txt
cd src
python main.py
```

> **Note:** The Vite dev server is configured with a proxy in [`vite.config.js`](services/vnm-ui/vite.config.js) that forwards `/api` requests to `http://vnm-api:3001`. For local development, update the proxy target to `http://localhost:3001`.

---

### Validation and development scope

Use Node.js 24 and the locked dependencies. API tests need a generated Prisma
client; builder process-group/overlay checks require Linux. Browser integration
checks need Playwright's browser installed (or the supported installed-Chrome
option).

```bash
# From services/vnm-ui
npm test
npm run test:save-worker
npm run test:player

# From services/vnm-api (Prisma client generated)
npm test
python3 -m unittest discover -s test -p test_archives.py -v

# From services/vnm-builder, with requirements installed on Linux
python -m unittest discover -s tests -v
python -m unittest discover -s test -v
```

Native API startup uses container paths such as `/data` and `/games`; use an
isolated development environment rather than pointing tests at live deployment
data. For the main-based branch workflow, release preparation and server migration,
see [fork development](docs/fork-development.md).

---

## 📁 Project Structure

```text
├── .github/workflows/         # Container image publication
├── compose.yml               # Unified published-image/source-build stack; bind-mounted data
├── compose_local_build.yml   # Legacy standalone named-volume stack
├── .env.example              # Compose settings template
├── docs/                     # Fork migration, saves, storage and background jobs
├── services/
│   ├── vnm-api/
│   │   ├── prisma/           # Shared schema and database migrations
│   │   ├── src/routes/       # Library, Jobs, saves, backups, users, metadata, R2
│   │   ├── src/services/     # Durable jobs, archives, save storage and publishing
│   │   ├── templates/        # Static R2 gallery
│   │   └── test/             # API, migration, archive and storage checks
│   ├── vnm-builder/
│   │   ├── src/              # SDK builds, overlays, compression, save adapters
│   │   ├── tests/            # Compatibility, jobs, CPU limits and asset reuse
│   │   └── test/             # Save metadata/adapter and offline inventory checks
│   ├── vnm-native/
│   │   ├── src/              # Optional native supervisor (sessions, WebRTC proxy, caps, idle reaper, bench store)
│   │   ├── webrtc-runtime/   # Per-session game container runtime (Xvfb, VirtualGL/GL, NVENC/x264, entry.py)
│   │   └── tests/            # Supervisor and WebRTC bridge unit tests (Linux)
│   └── vnm-ui/
│       ├── public/           # Save bridge/workers and app/game offline workers
│       ├── src/components/   # Launchers, history/backups and shared controls
│       ├── src/hooks/        # Authentication, library and durable log access
│       ├── src/pages/        # Library, Dashboard, Player, Jobs, BuildLog, Users
│       ├── src/utils/        # Cache verification, offline state and save helpers
│       └── test/             # Unit and built-browser integration checks
├── tools/cache-test/         # Isolated asset-cache acceptance tools
├── extras/screenshots/       # Original interface screenshots
└── README_Security.md        # Historical security audit
```

The locally ignored `test-data/` contains development fixtures/tracking in the
maintainer checkout. It is not supplied by a clone and is not backed up by Git.

---

## 🧱 Tech Stack

| Layer | Technology |
|---|---|
| Frontend | [React 19](https://react.dev/) · [Vite 6](https://vite.dev/) · [Tailwind CSS v4](https://tailwindcss.com/) |
| API Server | [Fastify 5](https://fastify.dev/) · [Node.js 24](https://nodejs.org/) |
| Build Worker | [FastAPI](https://fastapi.tiangolo.com/) · [Python 3.11](https://www.python.org/) |
| Database | [Prisma](https://www.prisma.io/) · [SQLite](https://www.sqlite.org/) |
| Reverse Proxy | [Nginx](https://nginx.org/) |
| Containerization | [Docker Compose](https://docs.docker.com/compose/) |

---

## 🔧 Troubleshooting

| Problem | Solution |
|---|---|
| **"No games found"** | Check `VNM_ROOT` in `.env`. Ensure each game directory inside `${VNM_ROOT}/games/` contains a `game/` subdirectory with `.rpy` files or a `renpy/` directory at the game root. |
| **"VNDB not matching"** | Try lowering `VNDB_MATCH_THRESHOLD` (e.g. `0.5`). You can also manually link a game via its VNDB ID in the detail modal, or use `POST /api/v1/metadata/:gameId/refresh` with `{ "vndbId": "v12345" }`. |
| **"Build failed"** | Verify the configured Ren'Py SDK (default 8.5.2) is installed and `${VNM_ROOT}/renpy-sdk` is writable by the builder. Open **Jobs → View log** for the retained full build log, or run `docker compose logs vnm-builder`. |
| **"Container unhealthy"** | Inspect logs with `docker compose logs <service>` for errors. Ensure volumes are correctly mounted and ports are not in use. |
| **Pre-built ZIP not detected** | Ensure the `.zip` is placed directly inside the game directory (alongside the `game/` folder). Trigger a manual rescan via the UI or API endpoint. |
| **"App won't start — missing VNM_ADMIN_PASSWORD"** | Set `VNM_ADMIN_PASSWORD` in your `.env` file. This variable is required and has no default value. |
| **"Session expired / logged out unexpectedly"** | Increase `VNM_SESSION_TTL_DAYS` in `.env` (default is 30 days). Clearing browser data also removes the session. |
| **"Forgot admin password"** | Use the temporary API environment override described under [Authentication](#authentication); set the desired password, recreate the API with the override, then recreate without it. The base file does not forward `RESET_ADMIN_PASSWORD` from `.env`. |
| **Finding error logs** | Persistent logs are at `${VNM_ROOT}/data/logs/vnm-api.log` and `${VNM_ROOT}/data/logs/vnm-builder.log` (structured JSON, one object per line). You can also use `docker compose logs vnm-api` / `docker compose logs vnm-builder` for recent stdout output. Client-side (browser) errors are forwarded to the API log via the `ErrorBoundary` component. |
| **R2 Settings button not visible** | The R2 button in the navbar only appears when `VNM_R2_MODE=true` and the user is an admin. Verify the env var is set in `.env` and the API was recreated with the updated environment using your normal Compose files. |
| **"R2 mode is not enabled" error in settings modal** | The modal shows this error when the `/settings/r2` endpoint returns `404`, which means the API started without `VNM_R2_MODE=true`. Check the container environment and recreate the API using the updated Compose configuration. |
| **R2 connection test fails** | Verify: (1) account ID matches the Cloudflare dashboard, (2) API token has _Object Read & Write_ permissions on the correct bucket, (3) bucket name is spelled correctly, (4) public URL starts with `https://`. |
| **Publish job stuck or failing** | Check `docker compose logs vnm-api` for upload errors. Common causes: R2 credentials not saved, bucket not found, or network timeout. Re-saving credentials and retrying usually resolves transient errors. |
| **Game download is at 100% but startup waits** | The engine also waits for save initialization. The current asset progress display does not show that phase; the save toast's timeout does not release the game. |
| **Game downloads repeat / offline preparation unavailable** | Use HTTPS or localhost, check Dashboard storage/readiness, and verify the browser supports service workers and has free storage. A rebuild changes cache identity. |
| **Save backup ZIP does not load in a desktop game** | It is a VNoctis reimport package, not a desktop save conversion. Use **Import backup ZIP** in Save History or Dashboard; native compatibility depends on engine versions. |
| **Logs disappear when closing a launcher** | Open **Jobs → View log** or `/build-log/<jobId>`. The durable log remains until its job record is explicitly removed. |
| **Published fork image cannot be pulled** | Verify the fork's Docker Images workflow completed and the GHCR package is public, or authenticate with package access. Use the `.env` source-build configuration until publication is ready. |
| **Static gallery not updating** | Use **Admin → R2 Settings → Regenerate Gallery** (or `POST /api/v1/publish/gallery`) to force a gallery rebuild. This uploads a fresh `index.html` and `gallery.json` without re-uploading any game files. |
| **Native containers won't start — `NATIVE_INTERNAL_TOKEN` error** | Both `vnm-api` and `vnm-native` refuse to start when `VNM_NATIVE_ENABLED=true` without a `NATIVE_INTERNAL_TOKEN` of at least 32 characters. Set `openssl rand -hex 32` output in `.env` and `docker compose up -d`. |
| **Native launch stays "Building native game runtime image" or first launch slow** | First build compiles/pulls the runtime image from source (several minutes). Watch progress in the launch modal or check **Admin Native → Supervisor** card; `vnm-api` allows up to 15 minutes. Subsequent launches with unchanged runtime source are fast. |
| **LAN native session starts but WebRTC fails to connect** | Set `VNM_NATIVE_LAN_IP` to the server's LAN IPv4 in `.env` and recreate `vnm-native`. Ensure browser and server can reach each other on UDP `VNM_NATIVE_UDP_PORT_RANGE` (default `40000-40015`); HTTPS-only proxies do not forward WebRTC UDP. |
| **Remote (WAN) native play fails to reach connected state** | Forward the external UDP range (`VNM_NATIVE_UDP_PORT_RANGE`, external = internal) to the server's LAN IP on every router/NAT hop (external = internal port numbers matter because ICE ports are written into SDP). Verify WAN IPv4 discovery or set `VNM_NATIVE_ADVERTISE_IP`. |
| **Native button missing on a game** | Native streaming must be enabled and allowed for your account (`nativeAllowed`), and preflight `nativeCapable !== false` (game must ship a Linux runtime `lib/linux-x86_64` and `.sh` launcher). Run Web preflight or check account's **Native** permission in User Management. |

---

## 🎯 SDK Selection Policy

Ren’Py SDK selection is declared in `services/vnm-builder/src/sdk_policy.py` (`POLICY_VERSION` and `SERIES_TARGETS`), not in the API, UI, or download cache. Both the build SDK pre-check (`game_sdk_status`) and build execution resolve targets through that module. `sdk_manager.py` remains responsible only for downloading, caching, and reporting exact target releases.

### Declared resolution order

1. **Per-game override** (`game-override`): an optional `Game.sdkTargetRelease` database value naming an exact `major.minor.patch` SDK target. In the game’s `Ren’Py SDK` card (Build Options), an admin can pick from the **Build target SDK** dropdown (**Recommended (8.5.2)**, **Target (game original X.Y.Z)**, or any other already-downloaded SDK) or click **Use original SDK X.Y.Z** when the default policy fails for that game, and clear it with **Default policy** / **Use default SDK policy**. Overrides do not silently rewrite other games.
2. **Pinned series target** (`series-pinned`): `SERIES_TARGETS` maps a `major.minor` series to one reviewed, pinned patch release. The initial entry is `"7.4": "7.4.11"`, so a 7.4.4 game defaults to SDK 7.4.11. Targets are pinned constants, not a live “latest upstream” lookup; changing a target requires a deliberate code change and creates a new SDK target for subsequent builds.
3. **Exact release fallback** (`exact-fallback`): series not yet listed in `SERIES_TARGETS` use the game’s own `major.minor.patch` release. This lets the policy grow one tested series at a time without first testing every historical release.
4. **Configured fallback** (`configured`): when no game engine version can be detected, use the server’s configured fallback SDK.

Ren’Py documents incompatible changes within patch series as well as between series, and `config.script_version` reverts many but not all of them. A pinned series target is therefore a tested default, not a guarantee for every game; exact per-game overrides are the escape hatch. VNoctis does not silently switch SDKs after an arbitrary game or patch error.

### Jobs, snapshots, and display

- `game_sdk_status()` reports both `gameVersion` (the game’s bundled engine) and `targetRelease` (the policy-selected build SDK). `release` remains an alias of the target for compatibility.
- SDK preparation jobs download `targetRelease` through the existing dedicated `sdk` job kind. The Build Options SDK card shows the game engine, target release, policy label, and cache status for that target.
- Build acceptance snapshots the resolved value as `sdkTarget` in the build job input. The builder queue persists it with the job record, including queue recovery. Editing `SERIES_TARGETS` or changing a per-game override therefore affects **new jobs**, never jobs already accepted.
- At build time, `_select_sdk()` uses the job’s snapshotted `sdk_target` (or resolves the same policy for direct builder calls) and verifies that exact target is cached. Build logs show the original game engine, policy target selection, and final SDK used.

SDK selection policy is separate from build capability adaptation: `compatibility.py` still checks capabilities such as native `web_build` registration to choose how a selected SDK packages the game.

## 🔎 Web Preflight (Static Scan and Target-SDK Lint)

Build Options shows a **Web preflight** panel below the Ren’Py SDK status card. It is an advisory pre-publish check, never a build gate: static analysis and `lint` cannot prove that a browser build will run without runtime errors.

- **Layer 1 — Static preflight scan** (`services/vnm-builder/src/preflight.py`): read-only scan of loose files, `.rpa` archive members, and **enabled patch packages** (checksum-verified in memory, exactly like build patch application; pass `usePatches: false` to model an unpatched build), deduplicating `.rpy`/`.rpyc` script pairs. It decodes `.rpyc` compressed blocks without executing game code, simulates `progressive_download.txt` matching using Ren’Py’s own glob rules (`progressive.py`), and checks for native `.pyd/.dll/.so` plugins, videos stripped by legacy RenPyWeb packaging, Live2D Cubism web runtime availability, character/display engine hooks, non-browser APIs (`ctypes`, subprocess/shell, raw sockets, threads), and patch/archive integrity issues. It also models script text with the same pre-parse normalizer used by plugin-mode builds, simulates literal `Movie(play=...)` path resolution under effective `search_prefixes` (matching Ren’Py loader `lower_map` case-insensitive lookup and `Movie` `audio/` fallback), and cross-checks high-confidence `renpy.<module>.<attr>` references against a cached AST symbol index of the build host SDK (advisory only). It also reports whether the game ships a Linux runtime (`lib/linux-x86_64`) as a hint for future native container streaming (`vnm-native`).
- **Layer 2 — Target-SDK `lint`** (`services/vnm-builder/src/lint_check.py`): runs the resolved policy target SDK’s own `renpy.sh … lint` command against a disposable overlay (archives unpacked, enabled patches applied, scripts copied so compilation never writes through symlinks into imported games) with `--savedir` pointed at temporary storage and dummy SDL drivers. Ren’Py `lint` exits `0` even when it reports notes, so VNoctis parses the generated lint report into `issueCount`, sample notes, and statistics; nonzero exit codes report `error` with an engine log tail. Because lint runs synchronously per HTTP request (outside the serial build `jobRunner` queue), it never blocks SDK downloads or game builds. Default timeout is 180 s (clamped 30–600 s); timeouts or client-side timeouts terminate the whole lint process group.
- **Persistence and freshness**: results are stored on `Game` (`webPreflightJson`, `webPreflightAt`, `webLintJson`, `webLintAt` via migration `20261224020000_web_preflight`). The API compares each stored result’s `targetRelease` and canonical build recipe hash (`recipeHash` computed over lane, host SDK release, SDK target override, asset compression, patch set/revision/`usePatches`, `legacyImageLookup`, and plugin overrides) with the game’s current build settings and flags `staleTarget` / `lintTargetStale` with human-readable `staleReasons` and `recipeDiffFields`.
- **Image lookup policy (`legacyImageLookup`)**: per-game `auto` / `on` / `off` setting on `Game` (migration `20270101000000_game_legacy_image_lookup`, managed via `PUT /api/v1/games/:gameId/legacy-image-lookup` or Build Options). `auto` applies native literal `search_prefixes` defaults only when no referenced asset path is shadowed or made unresolvable; `on` forces them (warning on collisions); `off` keeps host defaults. The same collision guard is shared by the `config_profile` plugin and the non-plugin `compatibility.py` shim.
- **Recipe-aware slot safety**: builds snapshot `buildRecipe` and `recipeHash` into `WorkJob.input` and `.vnm-build.json`. When a recipe-stamped active build exists, a build whose `recipeHash` differs routes to candidate under `slot: 'auto'` when the Playwright gate is off, and an explicit `slot: 'active'` request is refused with `409 ACTIVE_RECIPE_DIFFERS` unless the caller passes `confirmActiveRecipeChange: true` (Build Options shows a confirmation button). When the Playwright gate is on, all builds still stage as candidates. Active builds created before recipe tracking (no `recipeHash`) keep existing slot behavior.
- **Access**: any signed-in user can read saved preflight results; only admins can trigger scans/lint or change `legacyImageLookup` (same gating as the SDK controls). Lint returns HTTP 409 if the target SDK is not yet cached — prepare the SDK first. Routes: `GET/POST /api/v1/games/:gameId/preflight`, `POST /api/v1/games/:gameId/preflight/lint`, and `PUT /api/v1/games/:gameId/legacy-image-lookup` on `vnm-api`, backed by `POST /preflight`, `POST /preflight/lint`, and `DELETE /preflight/lint/{jobId}` on `vnm-builder`.

## 🧰 Legacy SDK Build Support

- The builder image includes the Mesa OpenGL runtime (`libGL.so.1`, GLX, and Mesa DRI drivers) required by older Ren’Py Linux binaries such as Ren’Py 7.4.4, even when builds use headless SDL drivers. Its Docker build verifies that `libGL.so.1` is registered, so missing native libraries surface while building the image rather than during a game build.
- Releases that do not register the `web_build` CLI command (such as Ren’Py 7.4.4 and 7.4.11) use a temporary launcher overlay that calls their own `build_web(..., gui=False)` function. The SDK itself is not modified, and newer SDKs continue to use their native `web_build` command.
- In that legacy overlay, a `python early:` block installs an inert `webserver` module before `web.rpy` runs its `init python:` import. Legacy `web.rpy` otherwise imports a local preview server (fixed port 8042) that is useless for CLI builds and fails during initialization on Python 2.7 because python-future’s `SocketServer/` and `queue/` packages shadow the stdlib modules and self-import empty. Stubbing the module leaves the shared SDK untouched and prevents port 8042 contention between builds.
- Legacy RenPyWeb releases using `index.js` retain their native `index.html`. Caches accidentally given a modern `renpy.js` shell are treated as incomplete and are repaired by a normal SDK preparation job.

### Why `7.4` is pinned to `7.4.11` rather than the game’s exact `7.4.x`

Ren’Py 7.4.4’s progressive download calls `renpy.display.render.free_memory()` on every completed image download. On web builds with many progressive assets (and custom Viewport phone UIs), that cache flush can race active render trees and fail inside `Render.subsurface` (`Creating subsurface failed. child size = (455.0, 772.0)`) at runtime even though `web_build` succeeded. Ren’Py 7.4.11 removes that download-triggered `free_memory()` flush and hardens `Render` cache retention. Pointing a per-game override back to an older patch such as `7.4.4` is supported when a game truly needs it, but can re-expose upstream patch-specific runtime bugs like this one.

## 🎭 Live2D Support

Some Ren'Py games use [Live2D Cubism](https://www.live2d.com/) for animated character models. Ren'Py's launcher GUI has a built-in "Install Live2D" button, but in a headless Docker environment you need to manually extract the SDK files into your Ren'Py SDK directory.

### What the GUI installer does

The launcher's "Install Live2D" buttons are simple zip extraction scripts that place platform-specific files into the SDK's `lib/` directories:

- **Native SDK** — Extracts `libLive2DCubismCore.so` (Linux x86_64) into `lib/py3-linux-x86_64/`
- **Web SDK** — Extracts `live2dcubismcore.js` into `lib/web/` (injected into the browser page via Emscripten at runtime)

### Easiest: install once from the Admin Dashboard

Open **Admin → Dashboard → Ren’Py SDK cache**, choose the official Cubism SDK for Web zip (and optionally the Native zip), and click the corresponding Install button. The builder validates the archive, stores it under `/renpy-sdk/.vnm-support/`, and applies it immediately to the configured SDK and every cached release. It persists on the `${VNM_ROOT}/renpy-sdk` host volume and is reapplied automatically on builder startup, SDK preparation, and Live2D builds—no `docker exec`, manual unzip, or SDK re-download is required after container or image deployments.

You can also place conventionally named archives such as `CubismSdkForWeb-5-*.zip` or `CubismSdkForNative-*.zip` directly in `${VNM_ROOT}/renpy-sdk`. They are discovered and extracted automatically on builder startup and when SDK support is needed.

Live2D libraries are licensed separately by Live2D, Inc.; VNoctis therefore does not download or commit them automatically. A completely fresh server volume needs this one-time licensed zip upload.

### Manual installation

1. **Download** the [Cubism SDK for Native](https://www.live2d.com/sdk/download/native/) and [Cubism SDK for Web](https://www.live2d.com/sdk/download/web/) zip files.

2. **Place both zips** in the host SDK directory, `${VNM_ROOT}/renpy-sdk` for the default stack. It is mounted at `/renpy-sdk` inside the builder. Match the SDK versions expected by your Ren'Py release; see the [Ren'Py Live2D documentation](https://www.renpy.org/doc/html/live2d.html) and [installer source](https://github.com/renpy/renpy/blob/master/launcher/game/install.rpy).

3. **Extract the required files** using these commands inside the builder's shell (`docker compose exec vnm-builder sh`, using your normal Compose overrides). Alternatively, replace `/renpy-sdk` with its host path and run them on the host:

```bash
# --- Native SDK (libLive2DCubismCore.so for Linux) ---
unzip -j /renpy-sdk/CubismSdkForNative-*.zip \
  "*/Core/dll/linux/x86_64/libLive2DCubismCore.so" \
  -d /renpy-sdk/lib/py3-linux-x86_64/

# --- Web SDK (live2dcubismcore.js) ---
unzip -j /renpy-sdk/CubismSdkForWeb-*.zip \
  "*/Core/live2dcubismcore.js" \
  -d /renpy-sdk/lib/web/
```

The `-j` flag strips the internal directory structure so each file lands directly in the target directory.

4. **Verify** the files are in place:

```bash
ls /renpy-sdk/lib/py3-linux-x86_64/libLive2DCubismCore.so
ls /renpy-sdk/lib/web/live2dcubismcore.js
```

### Troubleshooting extraction

If the extractions fail, check the actual paths inside the zips first — internal directory structure can vary between SDK versions:

```bash
# Check Native zip structure
unzip -l /renpy-sdk/CubismSdkForNative-*.zip | grep -i "linux.*x86_64.*\.so"

# Check Web zip structure
unzip -l /renpy-sdk/CubismSdkForWeb-*.zip | grep -i "live2dcubismcore.js"
```

### After extraction

Rebuild the affected game after installing the libraries and verify its animations in the target browser. Supplying the libraries does not guarantee compatibility for custom Live2D wrappers or games built against a different engine/SDK version.

Versioned SDK caches inherit these Live2D files from the configured SDK both when they are prepared and when a build starts, so existing caches pick up a later Web SDK installation without being downloaded again. If an imported PC game includes native Cubism libraries but the selected SDK does not, the builder fills the missing native files from that game. The browser runtime is separate and cannot be recovered from a PC-only distribution; builds containing Cubism models stop with an actionable error when `lib/web/live2dcubismcore.js` is unavailable rather than publishing a game that cannot render them.

> **Tip:** If you rebuild your Docker containers frequently, consider adding these extraction commands to a setup script or placing the pre-extracted files directly in your mounted `RENPY_SDK_PATH` on the host so they persist across container recreations.

---

## 📄 License

The upstream README identifies VNoctis as MIT licensed, but this checkout currently has no `LICENSE` file. Recovering the license text from a verified upstream source is tracked in [fork development](docs/fork-development.md#overhaul-roadmap). Original attribution is retained.

---

## 🔒 Security

The [security audit](README_Security.md) is dated March 19, 2026 and predates the fork's Jobs, save sync, backups and offline work. Its findings are useful historical context, not a current audit of those additions or of your deployment.

---

## 🙏 Acknowledgments

- [starrlord/VNoctis](https://github.com/starrlord/VNoctis) — Original VNoctis Manager project
- [Ren'Py](https://www.renpy.org/) — Visual novel engine
- [VNDB](https://vndb.org/) — Visual novel database API
- Built with ❤️ for the visual novel community

