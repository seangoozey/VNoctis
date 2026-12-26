# M4 Security Audit Report — vnm-native Integrated Streaming

Date: 2026-12-26
Branch: `feature/native-security-audit` (stacked on `feature/native-integration`, which carries M1 + M2; PR against `feature/native-integration`).
Scope per `integration-plan.md` §9 M4 and D35: **application, authentication, Docker/container, and container-network security audit** of integrated native streaming. Full home-network / router / ISP perimeter auditing is out of scope per owner decision. **No merge to `main` without explicit owner approval.**

## 1. Executive summary

The integrated architecture has a sound security baseline: `vnm-api` holds **no** `docker.sock`, `vnm-native` has **no** published host port and fails closed on a missing/weak `NATIVE_INTERNAL_TOKEN`, browser WebSockets authenticate via single-use 60-second tickets carried in `Sec-WebSocket-Protocol` (never query strings), ownership is strictly bound to the verified JWT user (even admins cannot mint a ticket to attach to another user's session), and game containers run as non-root `gameuser` with read-only `/game` and `/patches` mounts on a separate bridge network.

The audit found and **fixed real issues** — one memory-exhaustion vector in the WS bridge queue, a socket-abort hang that could strand upstream FDs, missing local role checks on two admin handlers, an unguarded standalone `/api/login` in integrated mode, a shorter-than-required internal token floor, lack of `cap_drop` / PID-1 zombie reaping / swap cap on game containers, an invalid-FQDN fallback in SDP candidate rewriting, missing WS handshake rate limiting, terminal (`exited`) session staging-bundle leaks, and vulnerable pinned dependencies (`fastify` chain, `starlette`, `aiohttp`, `react-router-dom`, `vite`). Several issues were caught **only** by live E2E tests, not by unit tests or code review alone.

### Findings register

| ID | Severity | Area | Finding | Status / Fix |
| --- | --- | --- | --- | --- |
| M4-01 | **High** | `vnm-api` WS bridge | Pre-connect message queue capped only message count (64), not bytes; with `maxPayload` 4 MiB a client could buffer **up to ~256 MiB per socket** in `vnm-api` RAM while upstream connects. `up.send` / `socket.send` also lacked exception guards. | **Fixed:** 32-message **and 2 MiB aggregate byte cap** (closes `1009` on overflow), exception-guarded sends, cleared queue on close. Unit-tested against a blackhole peer. |
| M4-02 | **Medium** | `vnm-api` WS bridge | Aborting a `CONNECTING` upstream `ws` client via `terminate()`/`req.abort()` left the underlying TCP socket half-open against a non-reading peer (`abortHandshake` only triggers graceful handle close after pending write flush; reproduced remote socket still open >3 s after terminate). Graceful `up.close()` could also linger 30 s without force timeout. | **Fixed:** hard socket abort via raw socket **`resetAndDestroy()` before `up.terminate()`** on CONNECTING aborts (verified closes peer in ~16 ms), 20 s upstream connect guard timer, 3 s force-close timer after graceful `up.close()`. Verified 75 real WS connect/disconnect cycles through nginx with **0 FD growth on `vnm-api`**. |
| M4-03 | **Medium** | `vnm-api` admin auth | `/native/admin/sessions` and `/native/admin/sessions/:id/stop` relied solely on global `pathname.startsWith('/api/v1/native/admin')` hook (unlike `benchProxy`, which also checks `role === 'admin'` locally). No bypass found via encoding fuzzing (`find-my-way` raw matching), but single-point reliance on prefix strings is brittle. | **Fixed:** added explicit local `request.user?.role !== 'admin'` → `403` checks on both handlers. Extensive raw-path fuzz matrix (encoded dots/slashes, double-encoding, `//`, case, trailing chars, encoded `admin` letters) verified unauthenticated requests never reach 200/201/101 and viewer requests never reach 200/201. |
| M4-04 | **Medium** | Supervisor routes | `POST /api/login` lacked `_standalone()` guard: with `STANDALONE_UI=0` it still checked `settings.token` (which defaults to a known local dev token if unset) and set an auth cookie. The cookie was already unusable elsewhere because `_request_authenticated` and all proxies check `_standalone()` first, so impact was nil — but the endpoint should not exist in integrated mode. | **Fixed:** returns `404` when `STANDALONE_UI=0`. Verified from inside a live game container (receives HTTP `404` for `/api/login`). |
| M4-05 | **Medium** | Internal token policy | Supervisor required `NATIVE_INTERNAL_TOKEN` ≥16 chars; `vnm-api` did not fail closed on missing/short token at startup. | **Fixed:** both `vnm-api` (`VNM_NATIVE_ENABLED=true`) and `vnm-native` (`VNM_NATIVE_STANDALONE_UI=0`) require **≥32 characters** and fail startup otherwise (uvicorn exits code 3 with explicit message; `vnm-api` module throws before listen). Constant-time `secrets.compare_digest` confirmed. Live container logs verified to contain **neither** token nor WS tickets. |
| M4-06 | **Medium** | Game container hardening | `run_kwargs` had `pids_limit`, `mem_limit`, `no-new-privileges`, read-only mounts, non-root `USER gameuser`, but **no `cap_drop`** (default Docker capabilities granted), no `init` PID 1 reaper (zombie risk under long game sessions), and default swap (2× `mem_limit`) allowing swap-thrash stalls. | **Fixed:** `cap_drop=["ALL"]` (configurable via `VNM_NATIVE_CAP_DROP`, default `ALL`), `init=True` (Docker `tini` PID 1), `memswap_limit == mem_limit` (`MemorySwap == Memory`). Verified live in E2E: AnotherChance boots and streams over WebRTC canvas with patch overlay under `CapDrop: ["ALL"]`. **Owner P40 GPU/VirtualGL check still required on server.** |
| M4-07 | **Medium** | SDP fallback rewrite | `rewrite_sdp_for_loopback` wrote `advertise_ip` verbatim into candidate address field with no IPv4 validation. In `_run_webrtc_proxy`, when LAN IP and WAN IP were both unavailable it fell back to the WS `Host` header — which for a normal domain (`vnoctis.example.com`) would write an **FQDN into `a=candidate:` lines** and set `session["advertiseIp"]` to a domain string. | **Fixed:** `valid_ipv4_literal()` validates candidate IPs (IPv4 only, non-multicast, non-unspecified, loopback allowed only for loopback mode). Integrated mode never uses WS `Host` domain for candidates: uses only verified LAN/override IPv4 or **omits host candidates cleanly** with server warning and non-breaking `"wanAvailable": bool` field on `answer` messages. `session["advertiseIp"]` is never a domain. Unit-tested with FQDN/malformed inputs and public-IP discovery failure/non-global IP responses. |
| M4-08 | **Medium** | WS rate limits & frame size | `/native/sessions/:id/signal` WS upgrade route had no rate limit on ticket-guessing attempts. Supervisor browser-facing uvicorn default WS message cap was 16 MiB (higher than the 4 MiB cap used on `vnm-api` and container WS). | **Fixed:** `rateLimit` `60/min` on `/signal` route; supervisor uvicorn launched with `--ws-max-size 4194304` (4 MiB); upstream `websockets.connect(..., max_size=4 MiB, open_timeout=15)`. Live E2E through nginx: 5 MiB frame closed (`1009`) with game container surviving and fresh WS ping/pong succeeding afterward; burst on `/signal` produced `429` rate-limit responses after the allowed window. Ticket mint `30/min` and session create `10 / 5 min` rate limits also confirmed live. |
| M4-09 | **Medium** | Patch staging lifecycle | **Found by E2E:** when supervisor reported `status: 'exited'` (or `'error'`), `reconcileRows` updated DB row to `exited` **without deleting its `patchStageToken` bundle**, and since `isSessionLive(row)` then returned false, subsequent reconciles skipped it forever — orphaning staging bundles until >15 min age sweep on a future API restart. | **Fixed:** `reconcileRows` removes staging bundle and clears `patchStageToken = null` on **every** transition to terminal (`stopped`/`exited`/`error`) and on already-terminal rows still holding a token. All explicit stop paths also set `patchStageToken: null`. Throttled orphan sweep (every 10 min during reconcile, plus startup) cleans unreferenced >15-min-old bundles without needing an API restart. Unit + live E2E verified. |
| M4-10 | **High (deps) → Low residual** | Dependencies (`npm`) | `vnm-api` had **18 npm advisories (1 critical, 12 high, 5 moderate)** — `fastify` (incl. malformed-URL auth bypass & Content-Type schema validation bypass advisories), `@fastify/busboy` (multipart DoS/CRLF), `cross-spawn` (critical Windows command injection), `fast-uri` (host confusion/path traversal), `brace-expansion` (DoS), etc. `vnm-ui` had **11 advisories (1 critical, 7 high, …)** — `vite`, `react-router-dom`, `postcss`, `source-map-js`, etc. | **Fixed (non-breaking `npm audit fix` within semver ranges):** `vnm-ui` now has **0 vulnerabilities** (`vite@6.4.6`, `react-router-dom@7.18.8`); UI build and **133 tests** pass. `vnm-api` upgraded to `fastify@5.12.10` and patched busboy/fast-uri/cross-spawn chains and **removed unused `@fastify/static` dependency** (zero imports in `src/`), dropping to **4 high** solely in the `prisma` **CLI devDependency** chain (see residual section). Full API suite passes (113 pass, 0 fail, 1 skipped). `@fastify/websocket@11.3.8` and `ws@8.23.4` themselves have **0 advisories**. |
| M4-11 | **High (deps) → Fixed** | Dependencies (Python) | `pip-audit` found **14 advisories in `starlette 0.41.3`** (transitive of `fastapi==0.115.6`) on supervisor, and **dozens of PYSEC advisories in `aiohttp==3.11.11`** pinned in the game runtime (which serves `/ws` via `aiohttp.web`). | **Fixed:** supervisor pins upgraded to `fastapi==0.168.5`, `starlette==1.11.2` (explicit pin), `uvicorn[standard]==0.58.0`, `pydantic==2.14.4` (with `httpx==0.28.1`, `docker==7.1.0`, `websockets==14.1`) — `pip-audit -r` **"No known vulnerabilities found"** and all 56 unit tests pass on it. Runtime upgraded `aiohttp==3.14.5` (`aiortc==1.18.0` has no `aiohttp` constraint — verified wheel metadata) — `pip-audit` reports **0 library vulnerabilities** for the runtime set. Live E2E ran game container on new runtime cleanly. |
| M4-12 | **Low** | JWT secret & log hygiene | Pre-existing `0600` write on new `/data/.jwt-secret`, but existing file was not chmodded if host permissions were wider. Pino `redact` covered `authorization`, `sec-websocket-protocol`, `x-vnm-native-token`, not cookies. Supervisor logged `websockets` exception strings on upstream connect failure (which could embed query `?token=<signalToken>`). | **Fixed:** best-effort `chmodSync(0o600)` on loading existing JWT secret (live `stat` mode verified `600`); added `req.headers.cookie` and `res.headers["set-cookie"]` to Pino redact; supervisor logs only exception **class name** on WS upstream failure (never URL or exception string containing query token) and redacted generic proxy close logging. |

## 2. Verified security invariants (checked in code and/or live tests)

### 2.1 Auth boundary and global hook
- Only exact `GET /api/v1/native/sessions/[A-Za-z0-9]{8,64}/signal` (path compared after stripping `?query`) skips global Bearer auth. It authenticates in route `preHandler` **before HTTP 101 upgrade** via `Sec-WebSocket-Protocol` (`vnm-native` + `ticket.<48hex>`).
- Tickets: 24 random bytes hex (192 bits), TTL 60 s, map cap 5,000 with oldest-eviction, **deleted atomically before any validation** (replay, mismatch, or expired all consume/reject), bound to `(sessionId, userId)`. `signal-ticket` mint requires `row.userId === request.user.userId` (**even admins get 404 on someone else's session**) and `isSessionLive(row)`. Simultaneous two-connection race test passes: exactly 1 WS opens.
- Global hook loads `dbUser.role` from SQLite per request, so role demotions and account deletions take effect immediately. Native `userId` always comes from verified DB/JWT user, never body (AJV `additionalProperties: false` on launch body).
- `index.js` logger `redact` covers `authorization`, `sec-websocket-protocol`, `x-vnm-native-token`, cookies, and `set-cookie`. Live `docker logs` on `vnm-api` and supervisor after hundreds of 401/429/close events contained neither `NATIVE_INTERNAL_TOKEN` nor a captured real ticket.
- CSRF: native REST uses `Authorization: Bearer` from `localStorage` (never ambient cookies), so cross-site form requests cannot authenticate. (Pre-existing global `@fastify/cors` `origin: true` is unchanged for other features; Bearer header auth is not CSRF-reliant on Origin.)
- Bearer-only admin routes under `/api/v1/native/admin` are protected by global `isAdminRoute` **and** local handler role checks.

### 2.2 `docker.sock` and container boundary (verified on live containers)
- `vnm-api` and `vnm-ui` have **no** `/var/run/docker.sock` mount; only `vnm-native` mounts it.
- `docker port vnm-native` is **empty** (supervisor publishes zero host TCP ports).
- Game containers run with `CapDrop: ["ALL"]`, `no-new-privileges:true`, `Init: true`, `PidsLimit: 512`, `MemorySwap == Memory`, non-root `gameuser` UID 1000, `no` restart policy, `/game` and `/patches` `RW: false`, and only on the dedicated `native-games` bridge (never `vnm-network`, never `host` network mode).
- Supervisor Pydantic `InternalCreateSessionBody` has `extra="forbid"`, UUID `userId`, 32-hex `gameId` and `patchBundleId`, strict `resolution` pattern, `gameFps` 15–60, `bitrateMbps` 1–40, `patchCount` 0–500, `title` 1–200; `launchScript` validated as a single root `.sh` filename (no `/`, `\`, leading `.`, or non-`.sh` extension); `librarySubdir` relative path with no `.`/`..`/backslash/colon/NUL and verified inside container `/library` mount. Host bind paths for `/game` and `/patches` come only from server-side configured root paths + validated names (never client-supplied paths).

### 2.3 Network & egress verification (live E2E results)
From **inside** a running AnotherChance game container:
- `GET http://vnm-native:8080/internal/sessions` (no token) → **401**.
- `GET http://vnm-native:8080/` → **404**; `GET /bench.js` → **404**; `POST /api/login` → **404**.
- DNS lookup of `vnm-api` and `vnm-builder` → **`gaierror` (fails)** — service discovery across bridges is impossible.
- Raw TCP connect from game container to `vnm-api`'s `vnm-network` IP (`172.28.x:3001`) and supervisor's `vnm-network` IP (`172.28.x:8080`) → **timed out (blocked)** under the daemon's default Docker bridge isolation rules.
- Even if an administrator disables Docker iptables isolation on their host (or a custom FORWARD policy permits cross-bridge traffic), unauthenticated HTTP still receives **401** from both `vnm-api` and supervisor internal endpoints.

### 2.4 Dependency & CI/CD audit
- `@fastify/websocket@11.3.8` and `ws@8.23.4` have no advisories; lockfiles pass `npm ci` cleanly in Docker production builds (verified by building both API and UI images from scratch).
- Python `requirements.txt` pins every package with `==` (now also explicitly pinning `starlette` and `pydantic` alongside `fastapi` so transitive upgrades cannot drift between builds), matching `vnm-builder`'s pinning policy. Game runtime pip packages (`aiortc`, `numpy`, `aiohttp`) are `==` pinned.
- CI `docker-images.yml` matrix builds both `vnoctis-vnm-native` (supervisor) and `vnoctis-vnm-native-webrtc` (runtime). `compose.yml` tags both with the **single shared variable `VNM_NATIVE_IMAGE_TAG`** (default `latest`, or `sha-<commit>` / release `vX.Y.Z` matching CI metadata tags), preventing supervisor/runtime protocol version skew.

## 3. Residual risks and deferred items (explicitly accepted or owner-verifiable)

1. **`prisma` CLI devDependency chain — 4 high advisories (owner decision: deferred to a separate Prisma 8 audit, out of scope for native-integration):**
   - `npm audit` on `vnm-api` after non-breaking fixes shows only `prisma`, `@prisma/config`, `deepmerge-ts` (stack exhaustion merging recursive config), and `effect` (ReDoS / AsyncLocalStorage context advisory). Installed versions are `prisma@6.19.2` / `@prisma/client@6.19.2` and `@prisma/config@6.19.2`.
   - Owner decision (2026-12-26): leave Prisma deferred in native-integration and audit a Prisma upgrade (likely targeting 8) separately after native work is out of the way. Do **not** mix into native PRs.
   - **Never run `npm audit fix --force` in `services/vnm-api`:** npm currently resolves that to `prisma@8.0.1`, which is Prisma's new next-generation ORM toolchain (`@prisma/orm-*`, composer packages) — **not** a continuation of classic `@prisma/client`. Classic client versions stop at **`@prisma/client@7.10.1`** (`@prisma/client@8.0.1` does not exist; installing it fails with `ETARGET`). Any Prisma migration must pin matched classic versions (e.g. `prisma@7.10.1` + `@prisma/client@7.10.1`) or explicitly evaluate the new 8.x ORM architecture on its own.
   - Also verified via isolated lockfile-only `npm audit`: even classic `prisma@7.10.1` still reports CLI-only `effect` ReDoS (`effect@3.20.0` ≤3.22.0) and `mysql2` (`3.24.4` ≤3.24.6 `NO_BACKSLASH_ESCAPES` SQLi — MySQL-only introspection dep, unused on our SQLite stack). Prisma 7 also requires `prisma.config.ts`, `prisma-client` generator with explicit `output` path (Dockerfile Stage 2 must `COPY` generated output), and SQLite driver adapter (`@prisma/adapter-better-sqlite3`). Any future upgrade needs real SQLite DB migration + raw SQL/`PRAGMA` schema-guard regression tests on a copy of a live DB.
   - Exposure analysis: `@prisma/client` runtime (used to serve HTTP requests) has **zero advisories** and is unaffected. `deepmerge-ts` and `effect` execute inside the Prisma CLI when loading local Prisma config; there is no HTTP request input path into them. `prisma` CLI is present in production because `src/index.js` runs `npx prisma migrate deploy` at startup and Dockerfile copies full `node_modules`.

2. **Base image `pip` binary (`python:3.12-slim`):** `pip-audit` full-environment runs flag the bundled `pip` wheel-installer version inside the official base image (not application libraries). `pip` only executes during `docker build` to install pinned wheels from PyPI and is never invoked by the running services. Can be addressed opportunistically in future base-image refreshes.

3. **Owner P40 GPU / VirtualGL verification of `CapDrop=ALL` — PASSED on server (2026-12-26):** Sean verified on the Tesla P40 production server that game containers boot and run under `CapDrop=ALL` with VirtualGL (`Tesla P40/PCIe/SSE2`) and NVENC (`h264_nvenc`), including enabled patch overlay. Full `scripts/native-egress-check.sh` run on server against active session container (`c11606c8f4c648b1`) passed **all checks**: `CapDrop=ALL`, `no-new-privileges`, `Init=true`, `PidsLimit=512`, `MemorySwap=Memory`, `/game` read-only, network/mount isolation, supervisor `/internal/sessions` → `401` from game container without token, root UI `/` → `404`, `/api/login` → `404`, `vnm-api` and `vnm-builder` DNS unresolvable from game network, and raw TCP from game container to `vnm-api` (`172.20.13.2:3001`) and supervisor main-network IP (`172.20.13.4:8080`) **blocked**. Owner confirmed "everything I've tested works" on the server after updating/recreating stack. Default `VNM_NATIVE_CAP_DROP=ALL` is validated on P40; no capability override needed.

4. **Cross-bridge raw IP routing on custom hosts:** default Docker bridge isolation blocked raw IP TCP from game subnet to `vnm-api` and supervisor in our tests. Hosts with `iptables=false`, permissive UFW routes, or custom FORWARD policies may behave differently. Because `vnm-api` and supervisor still require JWT/internal token on every request, impact is defense-in-depth loss rather than auth bypass. Optional owner firewall rules below further harden container egress.

5. **IPv4-only WebRTC host candidates:** `rewrite_sdp_dual_candidates` emits literal IPv4 candidates only (LAN + WAN). Pure-IPv6 client networks without IPv4 cannot connect to native streams (clean ICE failure, never a wrong-address route).

6. **Global `vnm-api` error handler / CORS defaults (pre-existing, out of native scope):** global error handler returns `error.message` on unhandled errors across the whole API, and `@fastify/cors` is `origin: true`. Neither is native-specific and neither exposes tokens (Pino redaction verified); native routes use Bearer headers so reflected CORS does not enable CSRF. Changing global API-wide behavior on this feature branch was intentionally avoided.

## 4. Optional owner egress firewall rules (apply on Linux server only if desired)

Game containers need outbound UDP NAT for WebRTC ICE, so `vnm-native-games` is non-internal. If you want to additionally block game containers from initiating connections to RFC1918 LAN ranges (including other Docker bridge subnets and the host's LAN IP) while still allowing internet ICE traffic and established return flows, apply rules in `DOCKER-USER` and `INPUT` on the **host**:

```bash
# 1) Find the game bridge interface name (e.g. br-xxxxxxxxxxxx for vnm-native-games)
GAME_NET=vnm-native-games
BR_IF=$(docker network inspect "$GAME_NET" --format '{{index .Options "com.docker.network.bridge.name"}}')
[ -z "$BR_IF" ] && BR_IF="br-$(docker network inspect "$GAME_NET" --format '{{.Id}}' | cut -c1-12)"

# 2) Block NEW outbound forwards from game subnet to private/metadata ranges, keep established replies and public ICE.
iptables -I DOCKER-USER 1 -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
for NET in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16; do
  iptables -I DOCKER-USER 2 -i "$BR_IF" -d "$NET" -j DROP
done

# 3) Also block NEW packets from game subnet to the Docker host itself on private addresses (INPUT chain).
for NET in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16; do
  iptables -I INPUT 1 -i "$BR_IF" -d "$NET" -m conntrack --ctstate NEW -j DROP
done
```

Notes:
- These rules affect **all** containers on that bridge (only native game containers should be there).
- Persist with your distro's mechanism (`iptables-persistent` / nftables ruleset) if you want them to survive reboot — Docker recreates its chains on daemon restart, which can flush non-persistent rules.
- Never apply broad DROP rules without keeping `ESTABLISHED,RELATED` for replies or you will break WebRTC media.
- Verification script: `bash scripts/native-egress-check.sh [project_label]` (read-only; default project label `vnm-native-integrated`, or `all`) inspects game container hardening flags and probes supervisor auth, DNS isolation, and cross-subnet reachability from inside a running game container. Env overrides `VNM_API_CONTAINER` and `VNM_NATIVE_CONTAINER` support custom container names.

## 5. Verification evidence summary

### Automated unit & build suites (all run on final branch code)
- **`vnm-api` `npm test`:** **113 pass, 0 fail, 1 skipped** (114 total), on `fastify@5.12.10` — includes:
  - M4 raw `node:http` request-line fuzzing (un-normalized `%2e%2e`, `%2f`, `%252f`, `%5c`, `//`, dot segments, mixed case, trailing `.`/`/`, short/long session IDs, query-string ticket attempts) across methods: no unauthenticated 200/201/101/403; viewer never 200/201 on admin paths including `/native/%61dmin/sessions`.
  - Concurrent ticket race → exactly one WS opens; oversized >4 MiB frame closed and never forwarded upstream; pre-connect byte-cap flood closes cleanly and aborts upstream TCP against a blackhole server (`0` lingering sockets); 100 unit-level WS connect/disconnect cycles leave `0` open upstream clients; startup fail-closed subprocess spawn tests on short/missing `NATIVE_INTERNAL_TOKEN`; terminal `exited` staging cleanup tests; all prior M1/M2 auth, ticket, ownership, staging, and bench proxy tests.
- **`vnm-native` Python `unittest` (Linux container, rebuilt supervisor image):** **56 tests OK** — includes strict DTO bounds (`resolution`, `gameFps`, `bitrateMbps`, `patchCount`, `title`, `userId`, `launchScript` CRLF, `librarySubdir` NUL), `/api/login` 404 in integrated mode, 32-char token floor (rejects 20-char token lifespan), `cap_drop`/`memswap_limit`/`init` in `run_kwargs`, FQDN/invalid-IP fallback SDP rejection, and public-IP discovery failure/non-global IP rejection tests.
- **`vnm-ui`:** `npm run build` passes; `npm test` **133 pass, 0 fail**.
- **`npm audit`:** `vnm-ui` **0 vulnerabilities**; `vnm-api` **4 high** (all in `prisma` CLI dev chain only; `@fastify/websocket` and `ws` clean).
- **`pip-audit`:** supervisor `requirements.txt` → **No known vulnerabilities found**; runtime library set (`aiortc==1.18.0`, `numpy==2.2.1`, `aiohttp==3.14.5`) → **0 library vulnerabilities**.
- **Compose:** `COMPOSE_PROFILES=native docker compose config --quiet` passes.

### Live isolated Docker + Chrome security E2E (`AnotherChance` 1.69, through `vnm-ui` nginx)
- Short `NATIVE_INTERNAL_TOKEN` supervisor container refused startup (`RuntimeError: NATIVE_INTERNAL_TOKEN (>=32 characters)...`, exit code 3).
- `/data/.jwt-secret` persisted mode **`600`**.
- Live game container under **`CapDrop: ["ALL"]`**: WebRTC canvas stream connected and drew non-black frames; enabled patch overlay applied (`patchCount: 1`) and `/game` untouched; `Init: true`, `MemorySwap == Memory`, `PidsLimit: 512`, `no-new-privileges` all verified via `docker inspect`.
- All in-container and cross-subnet probes above passed; `scripts/native-egress-check.sh` passed all check groups (`0 failed`).
- 75 real WS connect/disconnect cycles through nginx paced in 3 batches of 25 (respecting 30 tickets/min rate limit) left `activeStreams = 0` and FD deltas **0 (`vnm-api`: 32→32)** and **-2 (`supervisor`: 30→28)**.
- 5 MiB oversized WS message through nginx closed client with **1009**; game container stayed `running` and fresh WS `ping`/`pong` succeeded immediately after.
- `/signal` burst produced **35 HTTP 429** responses alongside allowed-window 401s.
- `vnm-api` and supervisor logs contained neither `NATIVE_INTERNAL_TOKEN` nor captured WS tickets.
- Final session stop removed game container and staging directory; E2E teardown left 0 project containers/volumes/networks and left the standalone `vnm-native-local` container untouched.

## 6. Owner external smoke checklist (P40 server + WAN, before merge approval)

M4 application/container audit and local external-proxy E2E are complete. Before merging PR #5 to `main`, run this final owner-supervised smoke on the P40 server:

1. Pull `feature/native-security-audit` (or after PR to `feature/native-integration` merges, `feature/native-integration`). Rebuild **all four** images (`vnm-api`, `vnm-ui`, supervisor `vnm-native`, runtime `webrtc-runtime`) — supervisor requirements, runtime `aiohttp`, and both Dockerfiles changed. Ensure `NATIVE_INTERNAL_TOKEN` is ≥32 chars (`openssl rand -hex 32`).
2. Verify GPU path with default `CapDrop=ALL` (P40 container startup under `CapDrop=ALL` already confirmed on server: VirtualGL `Tesla P40/PCIe/SSE2`, `h264_nvenc`, and patch overlay all succeeded):
   - Update to the latest `feature/native-security-audit` commit so you get the `vnm-ui` nginx upstream DNS fix (fixes the `502` / `no live upstreams` / `[fdd0:...]` connection-refused errors seen after recreating `vnm-api` while `vnm-ui` stayed up) and the runtime `tini -s` warning cleanup. Rebuild **`vnm-ui` and `vnm-native-webrtc` runtime** (plus pull `vnm-native`/`vnm-api` only if behind `36af89f`).
   - From Game details → `▶ Native`, launch AnotherChance and a second game at 1080p 30fps on **canvas** and confirm interactive play (not just container boot).
   - ~~Run `bash scripts/native-egress-check.sh vnm-native-integrated` on the server during an active session → expect `0 failed`.~~ **Done on P40 server — all checks PASS (2026-12-26).**
3. Auth & session boundary smoke from another LAN device (or authenticated browser):
   - `curl -i https://<domain>/api/v1/native/admin/sessions` without token → `401` (or `403` for viewer).
   - Start a native session on Device A, keep it open, and try `POST /api/v1/native/sessions/<DeviceA-session-id>/signal-ticket` using a **viewer** account → `404` (even if viewer is another user; non-admin). Confirm Device B cannot attach.
   - Verify User Management **Native** toggle off → `nativeAllowed: false` and launch blocked with 403.
4. WAN play over your existing HTTPS proxy + temporary UDP `40000–40015` forward:
   - Connect from WAN/cell (`https://` domain) and verify ICE connects (relay/direct over forwarded UDP port in Stats HUD — no TURN needed on direct NAT path).
   - Park/remove temporary UDP forwards when not testing (as before).
   - Once satisfied, explicitly approve or decline merge of PR #5. Only merge with explicit owner approval (`--no-ff` non-squash merge per `AGENTS.md`).
