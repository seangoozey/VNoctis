# vnm-native → VNoctis Integration Architecture & Plan

Status: **M1 and M2 implemented on `feature/native-integration`** (M1 owner-verified on P40 server per D39/D40; M2 implemented per D41 — ephemeral patch overlays, admin session management UI, and integrated admin bench suite). Unmerged; M4 security audit and explicit owner approval required before `main`.
Branches: `feature/native-integration` (PR #5 → `main`, **DO NOT MERGE** until M4 + owner approval); standalone prototype branch `feature/vnm-native` (PR #4 remains open and **unmerged**). Nothing merges to `main` without explicit owner approval and the post-integration security audit (M4).

## 1. Owner-confirmed direction & boundaries (D35, D36)

- Native game streaming (running native Linux Ren'Py games in per-session containers on the server and streaming video/audio/input to browser) becomes a first-class play mode alongside `web_build` in VNoctis.
- **Interim transport = direct UDP port forwarding** (`VNM_NATIVE_UDP_PORT_RANGE` pool on router(s)). TURN VPS / Tailscale transport work is deferred. Port forwards are opened only for native UDP media, never for management ports.
- **Security audit is explicitly sequenced AFTER integration into VNoctis and gating through `vnm-api` + VNoctis web authentication** (M4), and **before** production/`main` merge for general use. Full home-network firewall auditing is out of scope for this project (a few documented origin-IP rules are included in §8 for owner reference).
- **No public DNS record for WebRTC media.** ICE candidate IPs are communicated only over authenticated, encrypted signaling (no grey-cloud `native-media` subdomain, no public IP hardcoded in `.env`).
- **Online-only:** native mode requires live server connectivity. `web_build` remains the offline-capable mode. In R2/offline mode (`isOffline`), native launch is disabled cleanly.

---

## 2. Ground truth from the existing VNoctis codebase (verified before designing)

Facts in current `main` that shape this plan (do not re-invent):

1. **Services & `docker.sock`:**
   - `compose.yml` runs `vnm-api` (Node ≥24, Fastify 5, Prisma/SQLite, port `3001`), `vnm-builder` (Python FastAPI + uvicorn, port `3002`), and `vnm-ui` (React SPA + nginx, host port `HOST_PORT:80`).
   - **Neither `vnm-api` nor `vnm-builder` mounts `/var/run/docker.sock`.** `vnm-builder` runs Ren'Py subprocesses inside its own container.
   - `vnm-builder` has **no auth** and is `expose: ["3002"]` only on internal `vnm-network` (never host-published). `vnm-api` reaches it via `BUILDER_URL` (`http://vnm-builder:3002`) using `fetch` (`services/vnm-api/src/routes/build.js`, `sdk.js`, `services/buildJobs.js`).
   - **Implication:** `vnm-native` supervisor must hold `docker.sock` to spawn sibling game containers, so **unlike `vnm-builder`, it must authenticate internal requests with a shared secret (`NATIVE_INTERNAL_TOKEN`)** even though it is internal-only (`expose` only, never host-published).

2. **Authentication & authorization (`services/vnm-api/src/index.js`, `routes/auth.js`):**
   - Login returns a JWT (`{ userId, username, role }`, TTL `VNM_SESSION_TTL_DAYS` default 30d). UI stores it in `localStorage['vnm-token']` (`hooks/useAuth.jsx`, `hooks/useApi.js`) and sends **`Authorization: Bearer <jwt>`** — **not cookies**.
   - A global `onRequest` hook in `index.js` verifies Bearer JWT, looks up `prisma.user` in DB to confirm account still exists, and replaces `request.user.role` with **authoritative DB role** (`viewer` or `admin`). It maintains an explicit `isAdminRoute` regex list returning 403 for non-admins.
   - Browser `new WebSocket(url)` **cannot attach an `Authorization` header**. Precedent in repo: `routes/saveBackups.js` uses short-lived single-use download tickets (`GET /api/v1/save-backups/download/:ticket`, allowlisted in global auth hook with strict regex). For WebSockets we improve on query tickets by using **`Sec-WebSocket-Protocol`** subprotocol tokens (see §4.3).
   - Admin-only rate-limit middleware exists (`@fastify/rate-limit` configured per-route, e.g. `auth/login` 5/min).

3. **nginx in `vnm-ui` (`services/vnm-ui/nginx.conf`):**
   - `location /api/` proxies to `vnm-api:3001` with SSE settings: `proxy_buffering off` and **`proxy_set_header Connection ''` with no `Upgrade` header**. WebSocket upgrades under `/api/` **will fail** unless we add a dedicated native signal `location` block with upgrade headers.
   - nginx serves `/web-builds/` directly and injects `/save-sync.js` into HTML.

4. **Game identity, preflight, and saves:**
   - `Game.id` is a 32-hex fingerprint string; `Game.directoryName` / `Game.directoryPath` point to game folder; library is shared across all authenticated users (`saves.js` comment; `hidden` is catalog visibility, not per-user ACL).
   - `Game.webPreflightJson` / `webPreflightAt` store the cached preflight JSON. Inside it, `nativeStream` (nested object — `services/vnm-builder/src/preflight.py` line 605) contains **`linuxRuntimeDir`**, **`launchScript`**, **`windowsOnlyNativePlugins`**, and **`suitableForNativeStream`** (`= linux_runtime_dir`). Plan must read `JSON.parse(game.webPreflightJson).nativeStream` (not root-level keys) and surface `windowsOnlyNativePlugins` as a warning even when `suitableForNativeStream` is true.
   - **Saves today (web builds):** per-user records in Prisma SQLite (`SaveSyncState` with `revision` + `checksum`, `SaveCurrentFile`, content-addressed `SaveFileBlob` bytes, `SaveVersion` history, `SaveRuntimeDirectory`, `SaveUploadReceipt`), uploaded/downloaded via `/api/v1/games/:gameId/saves*`. Web saves originate in browser storage via injected `save-sync.js`.
   - Native Ren'Py games use a real OS filesystem `--savedir`. In our prototype this was `/saves/<userId>/<gameId>` on a named Docker volume — naturally per-user on the server, independent of browser storage and independent of web `SaveSyncState` rows.

---

## 3. Target component architecture

```text
 Browser (React SPA in vnm-ui)
   |  1. REST /api/v1/native/* with Authorization: Bearer <JWT>
   |  2. WSS /api/v1/native/sessions/{id}/signal (Sec-WebSocket-Protocol ticket)
   |     (HTTPS/443 via Cloudflare orange proxy or NPM -> vnm-ui nginx)
   v
 vnm-ui nginx :80
   |  /api/ -> vnm-api:3001 (existing REST + SSE)
   |  dedicated WS location -> vnm-api:3001 (Upgrade + Connection upgrade headers)
   v
 vnm-api (Fastify, holds NO docker.sock)
   |  - Global Bearer JWT + DB role check on all native REST routes
   |  - Short-lived single-use WS ticket verification before upgrade
   |  - Owns session metadata & ownership in Prisma (NativeSession table)
   |  - Internal HTTP + WS proxy to vnm-native with header X-VNM-Native-Token
   v  (over internal vnm-network ONLY; vnm-native never host-published)
 vnm-native supervisor (Python FastAPI, holds /var/run/docker.sock)
   |  - Requires X-VNM-Native-Token on EVERY internal HTTP/WS request
   |  - Creates/stops sibling game containers via Docker socket
   |  - Proxies browser signaling WS to game container entry.py /ws
   |  - Assigns UDP pool ports, rewrites SDP with dual LAN + WAN candidates
   v  (over dedicated game bridge network vnm-native-games — SEPARATE from vnm-network)
 Game session containers (vnm-native-webrtc image, one per active session)
   - Xvfb + PulseAudio + OpenGL (VirtualGL optional) + Ren'Py native binary + aiortc
   - Read-only host game directory mount; persistent --savedir per (userId, gameId)
   - Published UDP port host 40000-4000X/udp -> container 10000/udp (interim transport)
```

### 3.1 Why `vnm-native` stays a separate service (not inside `vnm-api` or `vnm-builder`)

- **`vnm-api` keeps zero `docker.sock` access.** If `vnm-api` is ever compromised via a web bug, attacker cannot spawn arbitrary privileged containers. `vnm-api` only has an HTTP API to `vnm-native` that can start/stop **catalog games** (not arbitrary images/mounts/privileged flags — enforce a strict DTO schema at supervisor boundary).
- **Isolation from game processes:** `vnm-builder` runs untrusted Ren'Py build/lint inside itself; native game sessions run arbitrary game binaries inside **their own sibling containers** with cgroup limits and read-only game mounts, isolated from `vnm-builder` build jobs and SDK cache.
- **Independent lifecycle & scaling:** restarting `vnm-api` does not kill active game sessions (same as builds continuing in `vnm-builder` — `buildJobs.js`/`jobRunner.js` pattern). `vnm-native` reconciles running containers from Docker labels (`vnm.native.session`, plus `vnm.native.user`, `vnm.native.game`) on startup.

### 3.2 Networks & socket boundary

- `vnm-native` joins **two** networks:
  - `vnm-network` (existing compose network) — `expose: ["8080"]` (never `ports:` on host). Receives only `vnm-api` traffic.
  - `vnm-native-games` (dedicated bridge network for game containers, `internal: false` so host-published UDP ports work) — used by supervisor to reach game `/healthz` and proxy WS to `entry.py`.
- **Game containers never join `vnm-network`.** A game binary cannot directly reach `vnm-api:3001` or `vnm-builder:3002` or Postgres/other internal services on `vnm-network`. It can only reach `vnm-native` on `vnm-native-games`, where supervisor rejects requests without `X-VNM-Native-Token` (including `/api/*` and `/ws` endpoints; `/healthz` of supervisor restricted or token-checked too). Additional hardening option in M1: bind a separate internal HTTP listener for `vnm-api` on the `vnm-network` interface only so game subnet cannot even TCP-connect to the internal API listener (details in M4 checklist).

---

## 4. Authentication, authorization, and WebSocket bridge design

### 4.1 REST auth (all under `/api/v1/native`)

Routes live in `services/vnm-api/src/routes/native.js`, registered with `{ prefix: '/api/v1' }` in `index.js`. All native REST endpoints pass through the existing global `onRequest` Bearer JWT + DB-user check (`request.user.userId`, authoritative `request.user.role`). **None are added to the global auth skip list.**

Permissions:
- **Authenticated users (`admin` or `viewer`):**
  - List native-capable games & preflight badge (`suitableForNativeStream`).
  - Launch a native session for a catalog `gameId` (subject to per-user & global concurrency limits and optional config `VNM_NATIVE_ALLOW_VIEWERS` — see open decision O1, default `true` to match `web_build` sharing).
  - List/get/stop **their own** sessions (`WHERE userId = request.user.userId` — never accept `userId` from body/query).
  - Mint WS signal tickets for **their own** running session.
- **Admin only** (added explicitly to `isAdminRoute` in `index.js`):
  - `/api/v1/native/admin/*` — list/stop any user's sessions, container/resource summary, bench suite run/export APIs (bench spawns many sequential game containers; keep bench admin-only in integrated mode).

Session lifecycle & ownership model:
- New Prisma model `NativeSession` (`schema.prisma` + migration):
  - `id` (session id from supervisor, String PK), `userId`, `gameId`, `status` (`starting|running|stopped|exited|error`), `resolution`, `gameFps`, `bitrateMbps`, `renderMode`, `skipSplash`, `hostUdpPort Int?`, `createdAt`, `lastViewerAt DateTime?`, `stoppedAt DateTime?`.
  - Purpose: authoritative **ownership** and audit across `vnm-api` restarts, plus an admin dashboard list and cleanup sweep for sessions whose supervisor container disappeared (`status` reconciled from `vnm-native` on read).
  - Live runtime state still comes from `vnm-native` (`GET /internal/sessions`); `vnm-api` merges DB ownership filter + live status on reads and reconciles stale DB rows to `stopped` when supervisor no longer knows them.

### 4.2 Internal authentication between `vnm-api` and `vnm-native`

- New env secret `NATIVE_INTERNAL_TOKEN` (random ≥32 bytes, set in `.env`, **no insecure default** — fail startup of `vnm-native` if unset or empty in integrated mode). Also generate/persist fallback in `/data/.native-internal-token`? **No:** `vnm-native` does not share `/data` with `vnm-api` — set explicit env var in `.env.example` (`openssl rand -hex 32`), document required when `VNM_NATIVE_ENABLED=true`.
- Every request from `vnm-api` to `vnm-native` includes header `X-VNM-Native-Token: <secret>`; supervisor middleware checks it with `secrets.compare_digest` on **every** `/internal/*` HTTP route and WS handshake. Return 401 JSON otherwise. Never log the header.
- Internal supervisor routes use `/internal/...` prefix (or keep `/api/sessions` behind the token middleware — cleaner to add dedicated `/internal/` router with strict Pydantic DTOs and leave standalone dev `/api/...` + `/` static bench UI gated by an explicit `VNM_NATIVE_STANDALONE_UI=1` env flag that is **off** in integrated compose, so integrated `vnm-native` serves **no** unauthenticated HTML/JS test pages and accepts only token-authenticated internal calls).
- Per-session container signaling to `entry.py` continues to use per-session `SIGNAL_TOKEN` injected by supervisor (`entry.py` already checks it on `/ws` — preserve).

### 4.3 Browser WebSocket auth without cookies or JWT in URL: single-use ticket over `Sec-WebSocket-Protocol`

Browser JS cannot set custom headers on `WebSocket`, and putting a 30-day JWT in `?token=` would leak into nginx/Cloudflare/Fastify access logs. Instead:

1. Client calls authenticated REST `POST /api/v1/native/sessions/:id/signal-ticket` (Bearer JWT via normal `useApi`). API verifies `request.user.userId` owns session (and session is `starting|running`) and creates an in-memory ticket entry in `vnm-api`:
   - `ticket = randomBytes(32).toString('base64url')` (not the session ID, not guessable).
   - Stored in a `Map<ticket, { sessionId, userId, expiresAtMs }>` on the Fastify instance; **TTL = 60 seconds**, **single-use** (deleted atomically on first redemption attempt, valid or expired; periodic sweep prunes expired entries; capped at e.g. 10,000 entries to bound memory). Note: tickets live in `vnm-api` memory only — never sent to `vnm-native`.
2. Browser opens:
   ```js
   new WebSocket(`${wsProto}://${location.host}/api/v1/native/sessions/${sessionId}/signal`, ['vnm-native', `ticket.${ticket}`])
   ```
   Browser sets header `Sec-WebSocket-Protocol: vnm-native, ticket.<ticket>` (subprotocol tokens use a safe charset — base64url after prefix `ticket.` avoids `.` ambiguity cleanly, or hex token `t-<64hex>`).
3. `vnm-api` `onRequest` global auth hook: allow **unauthenticated pass-through ONLY for** exact route `GET /api/v1/native/sessions/:id/signal` (strict regex `^/api/v1/native/sessions/[A-Za-z0-9]{8,64}/signal(\?.*)?$`, no other method, no other native path skipped). Auth enforcement happens inside the WS route handler **before opening upstream container stream**:
   - Parse `request.headers['sec-websocket-protocol']`, extract `ticket.<value>`, consume from ticket map (reject if missing, unknown, expired, already consumed, or `entry.sessionId !== request.params.id`).
   - Re-check DB ownership (`NativeSession` row `userId === entry.userId` and `userId === request.user?.userId` — store validated `userId` in ticket entry and verify against session DB row, not client-supplied param). Return/close 4401 on failure before connecting upstream to `vnm-native`.
   - On success, complete WS handshake with `Sec-WebSocket-Protocol: vnm-native` echoed back (`@fastify/websocket` `handleProtocols` callback or manual handshake handling — implement and unit-test that Chrome does not reject handshake with 1002 due to missing echoed subprotocol).
4. **Why subprotocol instead of `?ticket=`:** nginx and Fastify default request/error logs routinely log `request.url` (including query strings); `vnm-api/src/index.js` error handler and Pino request logs would otherwise capture tickets. Subprotocol travels in an HTTP header that access logs do not print. (Also ensure Fastify/Pino request serializers do not log `sec-websocket-protocol` header — verify in M1 tests by grepping test logs after handshake.)

### 4.4 WebSocket bridging in `vnm-api` and `nginx.conf`

- Add `@fastify/websocket` to `services/vnm-api/package.json` (lockfile updated). Register once with `fastify.register(fastifyWebsocket, { options: { maxPayload: 4 * 1024 * 1024 } })` matching supervisor `max_size` for signaling/payload sizes (input events are tiny; SDP ~10 KB). Use Node 24 global `WebSocket` (built-in, already available on `node >=24` engines) or `ws` package for the upstream connection to `vnm-native` (`ws://vnm-native:8080/internal/sessions/${id}/signal?token=<perSessionSignalToken>` or header — header `X-VNM-Native-Token` can be set by Node WebSocket client, unlike browser, so pass `X-VNM-Native-Token` header from `vnm-api` directly to supervisor WS; cleaner than query param).
- Bridge behavior:
  - Bidirectional message forwarding (`text` JSON strings; ignore binary from browser or handle consistently with `entry.py` protocol). Forwarding `input` events and `ping`/`pong` bench/timing messages works unchanged because `main.py`'s current `webrtc_signal_proxy` in `vnm-native` already proxies browser↔`entry.py` WS and does SDP candidate rewrite — **keep that SDP rewrite + candidate logic in `vnm-native`, and make `vnm-api` a transparent authenticated WS pipe** (`vnm-api` ↔ `vnm-native` internal WS ↔ `entry.py` container WS). Two-hop WS adds <1 ms on same-host Docker network.
  - **Track viewer attach/detach reliably:** when browser WS closes/errors or upstream closes, close both sockets and notify `vnm-native` internal session viewer count (supervisor also tracks upstream connection open/close directly). Never leave phantom viewer counts that block idle reaping.
  - Multi-viewer policy per session: default **1 active controller at a time** (a second attach either takes over after explicit confirm or gets 409; spectators read-only can be deferred — decide O2). Ownership rule: only session owner (or admin force-stop) may attach controller WS. This keeps game input deterministic (no two mice fighting).
  - **Offline / `web_build` static serving unaffected:** native WS is strictly live-proxied, never cached by service workers (`game-cache-worker.js` / `app-offline-worker.js` only handle `/web-builds` and GET assets; verify native paths are excluded from service-worker fetch caching if SPA route `/play-native/...` overlaps worker scope).

### 4.5 `vnm-ui/nginx.conf` WebSocket route

Add **above** `location /api/`:

```nginx
# Native stream WebSocket signaling (upgrade headers required; do not inherit SSE Connection '')
location ~ ^/api/v1/native/sessions/[^/]+/signal$ {
    proxy_pass http://vnm-api:3001;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;
    proxy_read_timeout 86400;
    proxy_send_timeout 86400;
}
```

(With `proxy_pass http://vnm-api:3001;` without URI path in a regex `location`, original URI is preserved — exact-match nginx behavior to verify in an automated nginx config test / container smoke test.) Note external layers:
- Cloudflare orange proxy supports WebSockets on 443 by default.
- NPM: "Websockets Support" toggle must be ON on the VNoctis proxy host (already standard).
- Authentik forward auth: WS upgrade passes with Authentik session cookie after login; M4 external smoke test will explicitly verify WS upgrade through full external chain. Direct VNoctis JWT/ticket check in `vnm-api` still runs regardless of Authentik.

---

## 5. WebRTC media transport & ICE policy (interim port-forward model per D35/D36)

### 5.1 Port pool & Docker publishing (already built, retained)

- `VNM_NATIVE_UDP_PORT_RANGE` (default e.g. `40000-40015`, span ≤1024) allocates distinct host UDP ports per active game session, skipping ports used by live sessions and retrying on bind collisions.
- Docker publishes `{"10000/udp": ("0.0.0.0", hostPort)}`; `entry.py` pins aiortc socket to container UDP `10000`. Docker NAT routes each published host port to the right game container automatically.

### 5.2 Dual LAN + WAN candidate advertisement (fixes "WAN works / local fails")

Replace single-`advertiseIp` rewrite with **multi-candidate answer rewrite** in `vnm-native` signaling proxy:

- Collect candidate addresses for the session:
  1. **Server LAN IPv4 address(es):** supervisor auto-detects its non-loopback IPv4 on the host-facing interface — careful: supervisor sees container IPs (`172.x` on Docker bridges, which LAN clients cannot route to!). Server **host LAN IP** must be provided or resolved reliably: in integrated compose pass `VNM_NATIVE_LAN_IP` or discover default-route source IP on host? Supervisor is a container — default route source IP inside supervisor is a Docker bridge IP (`172.x`), NOT host LAN IP! **Practical solution:** pass `VNM_NATIVE_LAN_IP` explicitly via compose `.env` (owner sets `192.168.1.3` once — private LAN IP is not secret and never changes), OR allow clients on same LAN to use browser-reflexive/STUN discovery. Default recommended: `VNM_NATIVE_LAN_IP` in `.env` (documented in `.env.example`; optional — omit if unset and only public candidate advertised when public IP known). Also support browser auto-selection via candidate priority (prefer LAN `192.168.x` candidate with higher `priority` value in SDP so LAN clients pick LAN first without waiting for timeouts!).
  2. **Public WAN IPv4 (dynamic discovery, no `.env` hardcode):** supervisor queries a trusted HTTPS IP-echo endpoint (`https://1.1.1.1/cdn-cgi/trace` parsing `ip=` line, fallback `https://api.ipify.org`), **cached for 60 seconds** and deduplicated in-flight, with 3 s timeout so signaling never stalls. Only used if IP is a valid public IPv4 (not RFC1918/loopback). Also allow `VNM_NATIVE_ADVERTISE_IP` override for static IP setups.
  3. **Rewrite rule in SDP answer from `entry.py`:** keep `typ host` structure but emit up to two host candidates with distinct foundations (`vnm-lan` priority higher, e.g. `2130706431`; `vnm-wan` slightly lower priority, e.g. `2130706400`) both with `rport` and `udp`, each `<candidateAddr> <hostUdpPort>`, dropping unresolvable `.local` mDNS lines and container-private `172.x` addresses (LAN clients cannot route to container's `172.16.26.3`!). Strip non-host candidates as today (direct UDP pool model).
- Result: LAN client checks `<hostLanIP>:hostUdpPort` and connects in ~1 ms **without router UDP hairpin**; WAN client checks `<publicWanIP>:hostUdpPort` and connects over port forwards. Browser `iceServers` left `[]` (no external STUN traffic from clients needed).

### 5.3 Recording network provenance (built into B1)

Every native session's SDP / connection health metadata stores `advertiseCandidates` (LAN/WAN addresses used), negotiated pair types, and ICE RTT so bench/diagnostics can verify whether a client connected over LAN or WAN pair.

---

## 6. Data model, saves, and patch handling

### 6.1 Per-user native saves (M1 scope)

- Named Docker volume `vnm-native-saves` mounted on game containers at `/saves` (`rw`).
- Game launch uses `--savedir /saves/<userId>/<gameId>` (already supported by `entry.py` and supervisor; UID 1000 ownership pre-created as today).
- `userId` passed to supervisor comes **exclusively from `vnm-api`'s authenticated `request.user.userId`** (Prisma UUID validated by regex `^[a-f0-9-]{36}$`), never from browser payload. Supervisor additionally verifies resolved path is inside `/saves` root (`Path.resolve().is_relative_to`).
- **Multi-device native continuity for free:** launching native play of game G as user U from desktop, laptop, or phone attaches to the same server-side `/saves/<U>/<G>` folder. Switching devices just opens a session to that folder (ensure only **one active session per `(userId, gameId)`** by default — if user opens same game on phone while desktop session is running, offer "Resume running session" or "Stop other session and start here" instead of two processes writing the same save files concurrently! This is a critical save-corruption guard: **one active game container per `(userId, gameId)`**, two different games for same user allowed up to per-user cap — default per-user active cap `2` configurable via `VNM_NATIVE_USER_MAX_SESSIONS`, global cap `VNM_NATIVE_MAX_SESSIONS` default `3–4` configurable).
- Save state on stop: Ren'Py saves synchronously when player saves from in-game menu. On explicit "Stop session" or idle reaper, supervisor sends graceful SIGTERM to game process group and waits up to ~5–10 s before SIGKILL (reuse `entry.py` `_watch_game`/process-group logic) to let OS file buffers flush and avoid corrupt half-written `.save`/persistent files.

### 6.2 Web ↔ native save interoperability — staged, never silent merge

- **M1:** Native saves and web saves are **separate namespaces**. UI labels this explicitly ("Native saves (server) — separate from browser web saves" with tooltip). Users are never misled into thinking web saves appear natively or vice versa.
- **M2 (bounded manual bridge):** reuse `saveBackups.js` / `saveBackupFormat.js` (`SaveVersion` / backup export-import infrastructure) or a dedicated native-save archive backup route so user can **manually back up native saves into VNoctis save backups** and **restore into a native savedir** while session is stopped. Verify file layout compatibility (Ren'Py savedir contains `*.save`, `persistent`, `sync/` locks, `.json` metadata — exclude lock files like `sync` or transient `.tmp` from archives, include `persistent` + save slots).
- **M3 (optional live sync, separate milestone after M4 audit):** server-side adapter that converts native `--savedir` files into `SaveSyncState` manifest + `SaveFileBlob` format (`saveManifest.js`, `saves.js`) with **strict `revision`/checksum conflict checks** (HTTP 409 conflict prompts user to choose "Keep server save" vs "Keep native save" — never last-write-wins silently on two diverged branches). Handle Ren'Py `persistent` file sharing semantics and `webSaveDirectory` / `SaveRuntimeDirectory` mapping explicitly before coding M3. M3 is **not required** to merge M1/M2 value.

### 6.3 Game patches and library integrity

- Standalone prototype mounted `/games` read-only and applied **no** VNoctis patches — but games with enabled patches (like AC's `another-chance-ipatch`) may behave differently natively or expect patched scripts.
- M1 default: offer native launch on the **base game directory** with a clear note if game has enabled patches (`GamePatch` rows in Prisma — query `prisma.gamePatch.count({ where: { gameId, enabled: true } })`).
- M2: apply enabled patches into a **per-session ephemeral writable staging overlay** on a native staging volume (copy or overlayfs lower=`/games/<dir>` upper=per-session tmpdir, write patch files per existing patch manifests/extraction logic reused from `services/vnm-builder/src/patches.py` — **never** hand-roll zip extraction without Zip-Slip checks and never write into `/games` or `/web-builds` so library scanner/build cache never sees modified files). Clean staging dir on session teardown.
  - **Implemented in M2 (D41, refined):** staging bundles live in a **hidden dot-directory** `<web-builds>/.vnm-native-stage/<32hex>` (blocked with HTTP 404 by existing nginx `.vnm-` rules, never served publicly), containing only merged patch files (reused `GamePatch` extracted package files, no archive extraction needed) verified by size + sha256 on write. The game container still bind-mounts `/game` **read-only**; inside it, `overlay.py` builds `/tmp/vnm-game-overlay` (symlink forest + real-copied patch files and root `.sh` launchers) and launches Ren'Py from there. Teardown + startup orphan cleanup removes staging dirs.

---

## 7. Backend & UI changes — exact file map

### 7.1 New service files / changes in `services/vnm-native/`

- `src/main.py`:
  - Add `/internal/*` router guarded by `X-VNM-Native-Token` dependency (all session create/list/get/stop, bench admin endpoints, health details).
  - Keep `/healthz` unauthenticated for Docker healthcheck but return minimal `{ ok: true }` without versions/paths; full status only on authenticated `/internal/status`.
  - Gate standalone UI & `/api/*` token login behind `VNM_NATIVE_STANDALONE_UI` (default `false` when `NATIVE_INTERNAL_TOKEN` set; keep `compose.native-local.yml` setting it true so our existing local R&D stack & B1 bench UI keep working unchanged for regression testing!).
  - Add internal `GET /internal/catalog` or session create from VNoctis `gameId` + `launchScript`/`directoryName` metadata supplied by `vnm-api` (validated against `/library` read-only mount). Keep local slug catalog mode for standalone compose compatibility (e.g. `POST /internal/sessions` accepts `{ vnmGameId, librarySubdir, launchScript, userId, resolution, gameFps, bitrateMbps, skipSplash, renderModeDefaults }` — supervisor validates `librarySubdir` has no `..` and resolves inside `/library` mount).
- `src/sessions.py`:
  - `create_session(..., external_user_id=None, external_game_id=None, library_subdir=None)` storing owner metadata in session dict & labels `vnm.native.user=<userId>`, `vnm.native.vnmGame=<gameId>` for startup reconciliation.
  - Pass `RENPY_SKIP_SPLASHSCREEN` as today (already implemented).
  - Add `pids_limit=512` to `run_kwargs` (fork-bomb guard), keep `mem_limit`, `nano_cpus`, `shm_size`, `no-new-privileges:true`, read-only game mount. Audit `cap_drop` (target `cap_drop=["ALL"]` verified against Xvfb/OpenGL/Pulse startup in M1).
  - Startup reconciliation: adopt/list running containers labeled `vnm.native.managed=true` **only for our project label + token namespace** so stale containers from stopped supervisor get cleaned or re-attached cleanly without orphaning ports.
- `webrtc-runtime/entry.py`:
  - External-link bridge: existing `_vnm_web_open` logs URL to `/tmp/vnm-external-links.log`; add an asyncio tailer (or write directly via localhost callback / file tail task in `entry.py`) emitting `{"type":"external-link","url":...}` over the session WS to client. Whitelist `http://`/`https://` URLs only (reject `file:`, `javascript:`, `data:`).
  - Graceful SIGTERM flush handler before process exit; ensure `XCursorWatcher`/capture/audio clean teardown leaves zero processes (already tested).
- SDP multi-candidate rewrite in `src/main.py` (or dedicated helper in `sessions.py` with unit tests — extend `rewrite_sdp_for_loopback` or new `build_dual_candidates_sdp` so LAN+WAN candidates are emitted cleanly; preserve `rewrite_sdp_for_loopback` for legacy standalone tests).
- `Dockerfile`: ensure image runs and exposes `/app/static` cleanly; in integrated mode static UI disabled by config so image serves API only. Keep bench API endpoints for admin `/internal/bench/*` reuse.

### 7.2 `services/vnm-api/` changes

- `package.json` (+ lockfile): add `@fastify/websocket`.
- `prisma/schema.prisma` + `prisma/migrations/...`: add `NativeSession` model (indexed on `(userId, createdAt)` and `(userId, gameId, status)`). Run `prisma generate` in Docker build (check `services/vnm-api/Dockerfile` runs prisma generate/deploy on startup — follow existing migration deploy path used at container entrypoint).
- `src/services/nativeClient.js` (new): small internal HTTP client for `vnm-native` using global `fetch` with `X-VNM-Native-Token` header, 15 s timeouts (except long ops), consistent error mapping (`503 NATIVE_UNAVAILABLE` if supervisor unreachable — never 500 stack trace leak), plus helper `proxyNativeSignal(...)` using Node WebSocket client to `ws://vnm-native:8080/internal/sessions/${id}/signal` with `X-VNM-Native-Token` header.
- `src/routes/native.js` (new):
  - `GET /native/status` — supervisor reachability, enabled flag, active session counts, configured UDP pool, LAN/public candidate mode (no secret IPs beyond what user needs for debugging? LAN IP fine, don't expose internal container IPs to viewers).
  - Include computed `nativeCapable` (`webPreflightJson.nativeStream.suitableForNativeStream`) and `nativeStreamWarning` (`windowsOnlyNativePlugins` non-empty) in existing game serialization in `library.js` (no extra endpoint round-trip needed), with admin "Run preflight" fallback via existing preflight routes when `webPreflightJson` is null.
  - `POST /native/sessions` body `{ gameId, resolution?, gameFps?, bitrateMbps?, skipSplash? }` (strict schema whitelist; `renderMode` default `video` is client-side only). `vnm-api`:
    - Looks up `Game` in Prisma (`id`, `directoryName`, `directoryPath`, `webPreflightJson`). Verifies `nativeStream.suitableForNativeStream` (or live-checks Linux script on disk safely). Derives `librarySubdir = path.relative(GAMES_PATH, path.resolve(game.directoryPath))` and verifies `librarySubdir && !librarySubdir.startsWith('..') && !path.isAbsolute(librarySubdir) && !librarySubdir.includes('\\')` (handles flat or nested library directories safely — never blindly trusts `directoryName` if nested, and passes basename of `nativeStream.launchScript` validated by `launchScript === path.basename(launchScript)`).
    - Enforces one-active-session-per `(userId, gameId)` policy (returns existing session for resume or prompts client conflict `409 SESSION_ALREADY_RUNNING` with existing session summary).
    - Enforces per-user cap and global cap (defense-in-depth both in `vnm-api` and supervisor).
    - Rate limit: e.g. `max: 10, timeWindow: '5 minutes'` per route config (reuse `@fastify/rate-limit` pattern from `auth/login`) to stop container-spawn abuse.
    - Calls `nativeClient.createSession` with server-derived `userId`, validated `librarySubdir` (relative path from `/games`), and validated `launchScript` basename from `nativeStream.launchScript`. Persists `NativeSession` row. Returns public session DTO (never returns `signalToken` or `docker` internals).
  - `GET /native/sessions` (own sessions), `GET /native/sessions/:id` (own or admin), `POST /native/sessions/:id/stop` (own or admin), `POST /native/sessions/:id/signal-ticket` (own, rate-limited e.g. 30/min).
  - WS route `GET /native/sessions/:id/signal` (`websocket: true`) — validates ticket from `Sec-WebSocket-Protocol` as in §4.3, then pipes to `vnm-native`.
  - Admin routes under `/native/admin/*`: list all sessions + Prisma `username` join, stop any, and proxy `/native/admin/bench/*` endpoints for B1 suite inside integrated UI (admin-only, audited).
- `src/index.js`:
  - Register `fastifyWebsocket` **before** routes (note Fastify plugin encapsulation: register native WS routes inside a plugin scope after `@fastify/websocket` registration so `websocket: true` routes work).
  - Add `VNM_NATIVE_URL` (`http://vnm-native:8080`), `NATIVE_INTERNAL_TOKEN` env config. Add `GET /api/v1/health` native subsystem check (non-fatal like builder check in `routes/health.js` — inspect `health.js` builder pattern and mirror it).
  - Update `onRequest` global auth hook:
    - Allow unauthenticated pass-through ONLY for exact regex `^/api/v1/native/sessions/[A-Za-z0-9]{8,64}/signal$` (check `request.url` **without query string** — parse `request.url.split('?')[0]` — and `request.method === 'GET'`).
    - Add `url.startsWith('/api/v1/native/admin')` to `isAdminRoute`.
  - Update `setErrorHandler` / Pino logging to ensure no `sec-websocket-protocol` header logging (Pino default serializers log method/url/headers? Fastify default req serializer logs `method`, `url`, `host`, `remoteAddress`, `remotePort` — headers are NOT logged by default Fastify serializer; verify with test asserting ticket string absent from captured logs).
- Library DTO (`routes/library.js`): include `nativeCapable` (`webPreflightJson.nativeStream.suitableForNativeStream`, default `null` unknown until preflight run) and `nativeStreamWarning` (`windowsOnlyNativePlugins` count), plus `hasEnabledPatches` if cheaply included or fetched via existing patches endpoint.

### 7.3 `vnm-ui/` changes

- `src/components/NativePlayer.jsx` (new React component, or integrated inside `pages/NativePlayerPage.jsx`):
  - Clean React port of the **proven** WebRTC client logic from `vnm-native/static/index.html` (do not wrap the standalone HTML page in an iframe — integrating directly in React avoids iframe/cookie/origin headaches and fits `PlayerChrome` fullscreen style):
    - `<video>` default (per D31) + optional canvas mode toggle, both inside `containerRef` div for fullscreen (call `containerRef.current.requestFullscreen()` — **not** `video.requestFullscreen()` — so Chrome never shows native video play/pause overlay controls; `<video controls={false} playsInline>`). This directly solves the Chrome video-overlay-pauses-stream issue owner reported.
    - Keep **both audio tracks** in `mediaStream` (`videoStream` + `audioStream` handling per D29 fix) — read current `static/index.html` audio track routing code before porting so D29/D27 audio & PTS behavior is preserved faithfully.
    - Input forwarding: port pointer/mouse/wheel/keyboard handlers from supervisor `index.html` with normalized coordinates and button mapping; **capture phase handling** inside player container only when game focused (Esc / Back button handled by `PlayerChrome` — don't trap Escape out of exiting fullscreen); prevent context menu on right click inside stream surface; touch support (tap-to-click, drag for hover/cursor — important for phone play!). Touch-to-mouse mapping: single tap = left click at point (move cursor then click or click directly per Ren'Py — in standalone `index.html` check what pointer events are sent and reuse; phone testing in B1 proved input forwarding works).
    - Fullscreen HUD + settings popover (reusing `PlayerChrome` pattern): resolution selector (720p/1080p — requires session restart or supervisor resize; for v1 apply on session launch from pre-launch dialog, and live-switchable settings = bitrate, renderMode, audio mute/volume, cursor overlay toggle, plus `gameFps` on next launch). Clear separation in UI between "applies live" vs "applies on new session" so clicking doesn't silently spawn duplicate sessions.
    - Handle `external-link` WS message → render non-modal toast/card with clickable `<a href target="_blank" rel="noopener noreferrer">` (user chooses to open — prevents game crash on unhandled popups and avoids popup-blocker issues).
    - Handle disconnects/reconnects gracefully ("Stream disconnected — Reconnect" button reconnects WS + offer without killing game session; "End session" button explicitly stops container via API).
  - Port B1 bench runner for admin use (optional in M1 vs M2): recommend **M2** for embedding bench into admin Dashboard (keep M1 scope focused on play integration; admin can still run standalone local bench or M2 admin bench page). Decision O3.
- `src/pages/NativePlayerPage.jsx` (new) + route in `App.jsx`: `/play-native/:gameId` wrapped in `<RequireAuth>` (same guard as `/play/:gameId` — check `App.jsx` line 169–175 exact wrapper used for `/play/:gameId` and mirror it). Set `isFullscreenPage` in `App.jsx` line 135 to include `/play-native/` so global Navbar hides cleanly like web `Player`. Disable native launch when `isOffline` (from `useAuth`).
- `src/components/GameDetailModal.jsx` & `Library.jsx` / `GameCard.jsx`:
  - Add secondary button `▶ Native` next to `▶ Play` (and show inside GameDetailModal primary/secondary area) when `nativeCapable !== false` (or enabled after preflight). Label clearly ("Stream native" with tooltip "Runs on server GPU; requires internet"). Clicking opens small pre-launch settings modal (resolution 720p/1080p, FPS 30/60, bitrate default 12 Mbps with hint "4–6 Mbps on weak Wi-Fi/cell", skip splash checkbox) → POST `/native/sessions` → navigate `/play-native/:gameId?session=<id>` (or attach existing own running session for that game after prompt).
  - If game has a running native session of mine: show "Resume native session" state.
- `PlayerChrome.jsx`: reuse with `title` suffix `(Native stream)` and pass extra props or custom native toolbar wrapper — avoid breaking web `Player.jsx` and its save-sync status bar.
- Admin Dashboard (`src/pages/Dashboard.jsx`): M2 add Native sessions panel (active sessions per user, stop button, resource/config summary). Reuse M1 API.

### 7.4 Compose, env, and CI/CD (`docker-images.yml`, `.env.example`, docs)

- `.github/workflows/docker-images.yml` matrix: add
  - `service: vnm-native`, `context: ./services/vnm-native`, `dockerfile: ./services/vnm-native/Dockerfile` → publishes `ghcr.io/seangoozey/vnoctis-vnm-native`.
  - `service: vnm-native-webrtc` (runtime game image), `context: ./services/vnm-native/webrtc-runtime`, `dockerfile: ./services/vnm-native/webrtc-runtime/Dockerfile` → publishes `ghcr.io/seangoozey/vnoctis-vnm-native-webrtc`. (Matrix image name pattern `ghcr.io/${{ github.repository_owner }}/vnoctis-${{ matrix.service }}` already supports this naming without extra logic.)
- `compose.yml` additions (read-only `main` `compose.yml` untouched now — plan specifies future change on feature branch after owner approval):
  - Add `vnm-native` service: `image: ${VNM_NATIVE_IMAGE:-ghcr.io/seangoozey/vnoctis-vnm-native:latest}`, `pull_policy: ${VNM_PULL_POLICY:-missing}`, `build` context `./services/vnm-native`, `expose: ["8080"]` (**no `ports:`**), volumes `/var/run/docker.sock:/var/run/docker.sock` (required rw for container lifecycle; noted in audit) + `native-saves:/saves` + `native-config:/vnm-config` (FPS overlay dir) + optional `native-bench-data:/bench-data` (admin bench M2).
  - Environment: `NATIVE_INTERNAL_TOKEN: ${NATIVE_INTERNAL_TOKEN:?Set NATIVE_INTERNAL_TOKEN in .env}`, `VNM_NATIVE_STANDALONE_UI: "0"`, `VNM_NATIVE_LIBRARY_HOST_PATH: ${VNM_ROOT}/games` (host path for sibling container binds — crucial because Docker daemon resolves bind paths on host, not inside `vnm-native`), `VNM_NATIVE_GAMES_MOUNT: /library`, `VNM_NATIVE_NETWORK: vnm-native-games`, `VNM_NATIVE_WEBRTC_IMAGE: ${VNM_NATIVE_WEBRTC_IMAGE:-ghcr.io/seangoozey/vnoctis-vnm-native-webrtc:latest}`, `VNM_NATIVE_UDP_PORT_RANGE`, `VNM_NATIVE_ICE_BIND_IP: 0.0.0.0`, `VNM_NATIVE_ADVERTISE_IP` (optional override, default empty), `VNM_NATIVE_LAN_IP` (recommended LAN IP for dual candidate mode), GPU settings matching proven P40 server (`VNM_NATIVE_GPU: ${VNM_NATIVE_GPU:-1}`, `VNM_NATIVE_GL_MODE: vgl`, `NVIDIA_DRIVER_CAPABILITIES` compute,utility,graphics, plus NVIDIA Container Toolkit prerequisite documented), resource defaults (`VNM_NATIVE_MEM_LIMIT` 4g, `VNM_NATIVE_CPUS` 4, `VNM_NATIVE_MAX_SESSIONS` 3).
  - Networks: attach `vnm-native` to `vnm-network` AND `native-games-net` (`name: vnm-native-games`, `driver: bridge`, `internal: false`); game containers spawned only on `native-games-net`. Also set supervisor's compose `networks:` with IPAM subnet documented so M4 firewall rule can target game subnet (`172.30.x.0/24` example — pick non-colliding subnet or let Docker assign and firewall via interface name `br-...`/compose network name — plan avoids hardcoding colliding subnets, uses explicit config env `VNM_NATIVE_GAME_SUBNET`).
  - Runtime game image auto-pull: on `vnm-native` startup (or first session create if missing) call `docker_client.images.pull(VNM_NATIVE_WEBRTC_IMAGE)` if not present locally (or always check/pull when `VNM_PULL_POLICY` != `never`? Do non-blocking background pull at supervisor startup with status in `/internal/status` so first launch isn't a 2 GB surprise stall; UI shows "Preparing native runtime image…" state). In source-build mode (`VNM_PULL_POLICY=never` / local dev script) build `vnm-native-webrtc` locally first — update `scripts/` build helper so `docker compose build` builds both supervisor and runtime images (`docker compose build` only builds `vnm-native` service, not sibling images it spawns!). **Provide `vnm-native` container entrypoint/build step or documented `scripts/build-native-images.sh` that builds/pulls both images on host** — critical detail, otherwise fresh deployments fail with `ImageNotFound` when starting first game session.
  - `vnm-api` service env: `NATIVE_INTERNAL_TOKEN`, `VNM_NATIVE_URL: http://vnm-native:8080`, `VNM_NATIVE_ENABLED: ${VNM_NATIVE_ENABLED:-false}` (feature flag default `false` initially so existing deployments that pull `main` without configuring native stack aren't broken — owner enables it explicitly; note `depends_on` condition only if flag always on — avoid hard `depends_on: vnm-native` when feature flag off? Compose allows `depends_on` but if profile-gated `vnm-native` behind `profiles: ["native"]` and `vnm-api` hard-depends on it compose errors. **So do NOT put `depends_on` from `vnm-api` on `vnm-native` if `vnm-native` is profile-gated — `vnm-api` connects lazily and health checks gracefully.** Recommend either `profiles: ["native"]` + `VNM_NATIVE_ENABLED=true` documented pair, or always-on service with `VNM_NATIVE_ENABLED` controlling feature exposure. Open decision O4, recommend compose profile `native` + `VNM_NATIVE_ENABLED` for clean opt-in deployment and to avoid forcing `docker.sock` + GPU users on pure web-build deployments.)
  - `.env.example`: document `VNM_NATIVE_ENABLED`, `NATIVE_INTERNAL_TOKEN` (generate command), `VNM_NATIVE_UDP_PORT_RANGE`, router UDP forward note, `VNM_NATIVE_LAN_IP`, `VNM_NATIVE_ADVERTISE_IP` (leave blank normally), GPU/VirtualGL notes. Never edit owner's root `compose.yml` on local working copy as part of R&D test commits without staging cleanly on feature branch (note: in repo main branch tracked `compose.yml` is the upstream product compose — editing it in feature branch commit is expected for integration, distinct from owner's local uncommitted server `compose.yml` changes).

---

## 8. Network exposure & origin-IP protection (reference for owner — full network audit out of scope)

Per owner scope ("full network security is out of scope"), integration plan bakes in these defaults and documents them for owner's `.env`/Cloudflare settings without taking over router administration:

1. **No grey-cloud DNS record for WebRTC media.** Public domain(s) for VNoctis HTTPS (`vnoctis.ghostsserver.com` etc.) can stay orange-cloud or grey-cloud per owner preference — native WS rides HTTPS 443 like all VNoctis API calls. ICE candidate IPs are delivered only inside authenticated SDP answers (§5.2).
2. **Direct UDP forwards only for pool range** (`VNM_NATIVE_UDP_PORT_RANGE`, e.g. `40000-40015` UDP → server LAN IP same external/internal ports on both NAT devices when testing WAN; closed/parked when not needed). Only `vnm-native` supervisor internal port 8080 is `expose`-only (never forwarded).
3. **Origin 443 protection note for owner (documented in README/security notes):** if any grey-cloud DNS record (including temporary `ren-bench` test bench domain) exposes home public IP, an attacker who knows that IP could try connecting directly to home `IP:443` bypassing Cloudflare. Recommended owner firewall config (owner applies outside app scope): restrict router/NPM inbound TCP 443 to Cloudflare published IP ranges (plus LAN ranges if local access needed), or run orange-cloud hostnames via `cloudflared` outbound tunnel with inbound 443 closed at router. Since our native WS ticket auth in `vnm-api` runs **regardless** of proxy layer (defense in depth), even direct-to-origin WS hits still require valid VNoctis-issued ticket.
4. **Subdomain names assumed public** (CT logs) — no secrets embedded in subdomains or session URLs (`/play-native/:gameId` contains only non-secret `Game.id`; session capability comes from authenticated API + single-use WS ticket).
5. **B1 test subdomain retirement:** `ren-bench.ghostsserver.com` remains only for temporary bench testing on standalone branch; integrated product uses main VNoctis domain + `/play-native/...`. Document retirement checklist so grey-cloud DNS record and both-NAT forwards get cleaned up after migration.

---

## 9. Milestones, acceptance criteria, and effort estimates

Estimates are engineering-effort ranges (not calendar promises), grounded in what already exists vs. what must be ported.

### M1 — Core integration: compose service, `vnm-api` auth gateway, WS signaling bridge, React native player, server-side per-user native saves

**Status: implemented and verified on `feature/native-integration` — local E2E (D38) and owner P40 server smoke (D39: AnotherChance plus a second web-build-incapable game both launched and played without trouble via the integrated Native launch). PR #5 opened against `main`, unmerged pending M4 security audit and explicit owner approval.**

Scope:
- `vnm-native` internal-token guard + `/internal/*` API + standalone UI flag + VNoctis `gameId`/userId binding + `pids_limit` + startup reconciliation.
- `vnm-api` `NativeSession` Prisma model + migration, `nativeClient.js`, `routes/native.js` (REST + ticket + WS proxy), global hook `isAdminRoute`/WS path rules, health integration, `@fastify/websocket` dep, log redaction check.
- `vnm-ui` `NativePlayer.jsx` / `NativePlayerPage.jsx` + `/play-native/:gameId` route + `GameDetailModal` Native button & pre-launch settings modal + nginx WS `location` block.
- `compose.yml` / `.env.example` / `docker-images.yml` CI matrix entries (both images) + runtime image pull/build helper + `VNM_NATIVE_ENABLED` feature flag.
- Per-user native saves on server volume (separate from web saves, clearly labeled); one active container per `(userId, gameId)` guard + graceful stop flush. No VNoctis patch application yet (M2).

Acceptance criteria & tests (must pass before proposing M1 review):
- `vnm-api` `node --test` new tests (`test/native.test.js`): global auth rejects no-Bearer on all native REST routes; viewer cannot access/stop/mint-ticket another user's session (404/403 consistently, don't leak other user's session existence); admin can stop any session via admin route; non-admin gets 403 on `/native/admin/*`; WS ticket mint → upgrade succeeds once → replay same ticket rejected → expired ticket rejected → wrong sessionId with valid ticket rejected; global hook only bypasses exact `/signal` path (test `/signal/anything`, `/signal-ticket` GET, `/signal%2f` traversal attempts still 401); `NATIVE_INTERNAL_TOKEN` present on every `vnm-api`→`vnm-native` request (mock upstream); captured Pino logs contain neither full ticket nor internal token.
- `vnm-native` Python `unittest` (existing 39+ tests kept green): `X-VNM-Native-Token` required on all `/internal/*` and internal WS; `userId`/`librarySubdir` traversal strings (`../`) rejected 400; `pids_limit` in `run_kwargs`; dual-candidate SDP rewrite unit tests (LAN + WAN candidates both present with correct ports/priorities, mDNS & container 172.x dropped, domain not leaked as IP when IP provided, fallback behavior when public IP lookup times out); standalone local compose (`VNM_NATIVE_STANDALONE_UI=1`) bench suite still works (regression check B1 `Quick` locally).
- `vnm-ui` production build (`npm run build`) passes; Playwright E2E against local compose with `VNM_NATIVE_ENABLED=true`: admin login via UI → Library → GameDetailModal → `▶ Native` → lands on `/play-native/:gameId`, video renders non-black frames, click/key input reaches game (verify cursor/hover change on AC menu), settings toggle renderMode canvas reconnects and plays; close tab/navigate back detaches stream without immediately killing game, "Resume native session" reattaches to same session and saves persist; second browser user cannot attach to first user's session WS (ticket mint for other user's session id returns 403/404); explicit "End session" removes game container (`docker ps --filter label=vnm.native...` empty after stop); `vnm-api` restart mid-session keeps game container running and user can resume after re-login/reload.
- nginx WS upgrade verified through `vnm-ui` nginx container (not just direct Fastify port) using real browser WebSocket connection — proves `location` block upgrade headers correct.
- Effort estimate: ~3–5 focused engineering sessions (supervisor isolation + `vnm-api` bridge/tickets ~35%, React player port + chrome/settings ~35%, compose/CI/migrations/tests ~30%).

### M2 — Lifecycle polish, external-link bridge, patch parity, admin visibility & embedded admin bench

Scope:
- Graceful session switcher / resume UX, idle viewer reaper verification with no phantom viewers, admin Dashboard native sessions panel, `VNM_NATIVE_USER_MAX_SESSIONS` UI handling.
- External-link WS event from `entry.py` → non-modal link card in player.
- Enabled `GamePatch` application into per-session ephemeral overlay/staging (reuse builder patch logic safely, Zip-Slip-safe, cleanup on teardown).
- Embedded admin **Bench suite** page in VNoctis (port B1 UI from `bench.js` into React or admin-scoped bundle loaded on admin page only — recommend wrapping B1 runner logic into a React component reusing its pure runner functions or loading `/api/v1/native/admin/bench/static/bench.js` script tag dynamically from authenticated admin component with `Cache-Control: no-store`; admin API routes under `/api/v1/native/admin/bench/*` proxied through `vnm-api` with `X-VNM-Native-Token`). Manual "Backup native saves to VNoctis save backups" export (M2 save bridge, restore optional once verified).
- Effort estimate: ~2–4 focused sessions. Acceptance: patch-enabled game native session runs with patch applied (verify marker file/behavior) and `/games` untouched (`sha256`/mtime unchanged); external link in AC menu produces safe UI toast and no container network egress side effects; admin bench run completes and saves into native bench store via authenticated API only; non-admin cannot access bench endpoints (403).

### M4 — Post-integration Security Audit (required by D35 before production/`main` merge for WAN)

**Status: application & container audit implemented and locally verified on stacked branch `feature/native-security-audit`** (full report: [`security-audit.md`](./security-audit.md), decision D42). Fixed WS pre-connect memory DoS, upstream socket-abort/FD linger, local admin handler role checks, `/api/login` standalone guard, ≥32-char token fail-closed on both services, `CapDrop=ALL`/`init`/swap cap hardening, FQDN candidate fallback, WS rate limit & 4 MiB caps, `exited`-state patch staging leak, and dependency advisories (`npm` + `pip-audit`). Remaining before merge: **owner P40 GPU/VirtualGL `CapDrop=ALL` smoke + WAN auth smoke + explicit owner approval** (see `security-audit.md` §6).

Sequenced **after M1 (+M2 if included in initial release)** once integrated and gated by `vnm-api` + VNoctis auth. Scope is **application & container security audit** (not a full home-network pentest). Original checklist:

1. **Auth boundary & global hook audit:**
   - Exhaustive `vnm-api` route-table audit of every path added to global skip list (`/native/.../signal` exact regex) and `isAdminRoute` (`/api/v1/native/admin`). Fuzz tests for encoded characters (`%2e%2e`, `%2f`, double-encoded `%252f`, backslashes, trailing `.`/`/`, duplicate slashes `//api/v1/native/...`, mixed case) verifying Fastify/router URL normalization cannot bypass Bearer JWT or admin check. Confirm `request.user` in WS handler never trusts client input.
   - JWT secret storage (`/data/.jwt-secret` or `VNM_JWT_SECRET`) untouched and permissions 0600; internal `NATIVE_INTERNAL_TOKEN` ≥32 random bytes, required at startup (fail-closed if missing/short), constant-time compare, never logged, never returned in `/health`.
   - WS ticket audit: single-use, 60 s TTL, bound to `(sessionId, userId)`; test token-reuse race (two concurrent WS handshakes with same ticket — exactly one must succeed via atomic map delete); confirm `Sec-WebSocket-Protocol` never logged in Fastify/nginx error logs (test 401/500 paths specifically — error logs can print headers on malformed requests if serializer config includes headers; explicitly configure `redact` paths in Fastify logger `redact: ['req.headers.authorization', 'req.headers["sec-websocket-protocol"]']` — add explicit Fastify `logger.redact` config as belt-and-braces!). Also `X-VNM-Native-Token` redaction in supervisor logger middleware.
   - Rate limits: session launch (per user/IP), signal-ticket mint, WS connection attempts per session/user. CSRF: native REST uses `Authorization: Bearer` header (not cookies), which is inherently CSRF-resistant unless we later add cookie auth — keep it Bearer-only.
2. **`docker.sock` & container boundary audit:**
   - Confirm only `vnm-native` mounts `/var/run/docker.sock` in compose; `vnm-api` and `vnm-ui` do not. Confirm `vnm-native` has **no published host port** (`docker port vnm-native` empty).
   - Verify `vnm-native` internal token cannot be reached from **game containers**: from inside a running game container, attempt HTTP/WS connection to supervisor's IP on `vnm-native-games` port 8080 → must get 401 without token. Verify game container cannot reach `vnm-api:3001` or `vnm-builder:3002` (different Docker network — attempt TCP connect from game container should fail/timeout).
   - Verify game container hardening flags via `docker inspect`: read-only game mount (`RW: false` on `/library` or game bind), `no-new-privileges`, `pids_limit`, `mem_limit`, `nano_cpus`, `cap_drop`, `security_opt`. Audit whether `cap_drop: ['ALL']` works with Xvfb/OpenGL/Pulse (test on P40 with VirtualGL & direct X11 capture).
   - Input validation fuzzing on supervisor `/internal/sessions` body (extra keys ignored by strict Pydantic model `extra="forbid"`, `resolution` strict regex, `bitrateMbps` bounds 1–40, `gameFps` 15–60, `userId` UUID regex, `librarySubdir` normalized relative path with containment assertion, `launchScript` basename/no-slash check — a game launch script must be a root-level script name in that game folder, never `../../bin/sh`!). **Highlight:** `launchScript` must be restricted to a validated single filename inside the game folder, never a path from user input.
   - Audit resource exhaustion paths: malicious user loops "create session" requests (rate limit + global/per-user caps); loops WS connect/disconnect (viewer count & upstream cleanup within seconds; no file descriptor leak in `vnm-api` after 100 connect/disconnect cycles — test open FD count / active handle count before/after); oversized WS messages (`maxPayload` cap closes connection cleanly).
3. **Network & egress verification (container-level, not router audit):**
   - Document game bridge (`vnm-native-games`) outbound NAT exposure: non-internal bridge required for host UDP port publishing (verified constraint R7). Propose optional iptables/nftables rules to block `vnm-native-games` subnet from initiating connections to RFC1918 LAN ranges and to supervisor's `vnm-network` IP (documented owner-level firewall snippet + test script) so a compromised game binary cannot pivot onto home LAN or hit internal API even with leaked token.
   - Verify SDP answer does not leak container `172.x` IPs or internal tokens and does not use FQDN when IP intended; verify public IP discovery failure falls back cleanly (LAN-only candidate + explicit error/WAN-unavailable flag rather than sending stale/wrong IP).
   - Verify `/bench` and standalone UI routes return 404/401 on integrated `vnm-native` (with `VNM_NATIVE_STANDALONE_UI=0`).
4. **Dependency & CI/CD audit:**
   - `npm audit` review for `@fastify/websocket` + lockfile integrity; `pip` pinned versions in `services/vnm-native/requirements.txt` (audit requirements pin policy matches `vnm-builder` requirements).
   - GHCR images for `vnm-native` and `vnm-native-webrtc` build reproducibly in `docker-images.yml` and tagged with release/tag convention consistent with repo (`docker-images.yml` tags/digests — verify `VNM_NATIVE_WEBRTC_IMAGE` tag matches `VNM_PULL_POLICY` pinning so pulling a release doesn't mix `:latest` runtime with pinned supervisor — **pin runtime image tag to same release tag as supervisor in compose** via `${VNM_NATIVE_VERSION:-latest}` variable so a user pulling release `vX.Y.Z` gets matching runtime image! Good catch — avoid tag skew between supervisor protocol and `entry.py` protocol. Use one env var `VNM_NATIVE_IMAGE_TAG` for both images).
5. **External end-to-end security smoke (owner's environment, supervised):**
   - From authenticated LAN and (temporarily enabled) WAN UDP forwards: unauthenticated REST → 401; forged/expired WS ticket → handshake rejected; valid login → native play works; after audit passes and owner approves, merge `feature/...` (or `feature/vnm-native` via non-squash merge commit per AGENTS.md) to `main`. **No merge without explicit owner approval.**

Effort estimate: ~1–2 focused audit/fix sessions + owner's external chain smoke.

### M3 — Optional web ↔ native save sync (post-audit, separately scheduled)

- Not required for M1/M4 value. Only design/schedule after owner has used M1/M2 native saves and decided whether cross-mode save sharing is wanted vs keeping native saves native-only (which avoids the hardest conflict/edge cases of Ren'Py `persistent` vs slots across 7.4/8.x engines). Estimate: ~2–4 sessions + migration/conflict tests.

---

## 10. Locked owner decisions (D37, confirmed 2026-12-25 — M1 started on `feature/native-integration`)

Owner confirmed defaults with specific overrides:

- **O1 — Per-user capability flag:** native streaming is a **per-user capability option in User Management**, default **enabled for all users** in v1 (`User.nativeStreamAllowed Boolean @default(true)`). Admin can toggle it per user in User Management (and set default on create-user form). `vnm-api` enforces it server-side (403 `NATIVE_STREAMING_DISABLED` when `false`, admin role always allowed or admin toggle applies uniformly — implement check `dbUser.nativeStreamAllowed` from global auth DB lookup for non-admins; admin bypass configurable, simplest: admins also respect flag unless role admin bypass — choose non-admin gated, admins allowed so owner can't accidentally lock self out, documented). Rationale by owner: native launch uses substantial real resources; subscribers/multi-tenant deployments need limits, own deployment likely won't use it much. Global `VNM_NATIVE_ENABLED` flag still gates feature availability server-wide.
- **O2 — No spectator mode:** 1 controller per session (session owner); concurrent attach returns conflict / explicit takeover handled via session reuse prompt; no spectator mode. *(Implemented as strict session-owner-only `signal-ticket` minting — even admins receive 404 on another user's signal ticket — because the game runtime enforces single-peer by closing the active peer when a new WebRTC peer connects; a non-owner ticket could otherwise hijack/kick the active player. Admins retain cross-user list/stop for lifecycle management.)*
- **O3 — Bench suite in product at M2:** diagnostic bench UI appears in integrated product in **M2** (admin-only). Standalone local compose bench remains usable on branch for dev regression.
- **O4 — Deployment gating:** `vnm-native` in `compose.yml` under `profiles: ["native"]` plus `COMPOSE_PROFILES=native` in `.env` so plain `docker compose up -d` includes it once enabled, `VNM_NATIVE_ENABLED` flag on `vnm-api` (`VNM_NATIVE_ENABLED=true`), and **no hard `depends_on`** from `vnm-api` on `vnm-native`.
- **O5 — Canvas default & launch defaults:** integrated native player defaults to **`canvas`** render mode (owner's latency analysis: `<video>` buffers a longer action stream which aligns better with subjective timing tests while adding input delay; canvas reports truer response). **`video` remains selectable as fallback** (and automatic fallback if `MediaStreamTrackProcessor` unavailable on non-secure plain HTTP context, clearly labeled). Pre-launch defaults: **1080p · 30 fps · 12 Mbps**, with **clear pre-launch selectors** for resolution (1080p/720p), FPS (30/60), bitrate (Mbps slider/select), render mode, skip-splash checkbox, and a one-click **Mobile preset** button (`720p · 30 fps · 6 Mbps`, canvas).
- **O6 — Branch:** fresh **`feature/native-integration`** branched from `origin/main`, bringing over proven `services/vnm-native` code + `docs/vnm-native` docs; PR #4 (`feature/vnm-native`) left separate/unmerged as R&D archive. PR for `feature/native-integration` targets `main` in `seangoozey/VNoctis`, **never merges without explicit owner approval and post-integration M4 security audit**.

## 11. Explicit non-goals for this integration

- No Windows-only game support (`.exe`-only without Linux `lib/linux-x86_64` / `.sh` runtime) in v1 — `suitableForNativeStream` gates on Linux runtime. Wine/Proton native containers are a separate future evaluation, not assumed.
- No offline native play (impossible by design; `web_build` covers offline).
- No TURN relay / WebRTC codec reinvention / Ren'Py engine modification (D10 boundary) and no `loopRtt` B2 probe required for integration.
- No full home-network/router security audit (owner scope); M4 covers application, auth, Docker, and container-network boundaries and documents owner-side firewall recommendations.
