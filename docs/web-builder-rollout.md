# Web builder rollout runbook (staged cutover and rollback)

Applies to the lane-based web builder on `feature/web-compat-precompiler` and its
eventual release. The owner runs all server pulls, container recreates, and
promotions. Feature flags default to `false` (legacy v1.3 behavior).

## 0. Invariants and safety guarantees

- **Flag pair invariant:** `WEB_PLUGIN_REGISTRY` and `WEB_TEMPLATE_SHELL_HOOKS` must
  always be set to the same value. A mismatched pair is refused:
  - API `POST /build/:gameId` returns `409 FLAG_MISMATCH`.
  - Builder startup (`lifespan`) raises before accepting jobs; a mismatched pair
    reaching `build_game` fails immediately with `failure_stage="config-flags"`.
  - `py2-pyapp` lane override when plugin registry is off is rejected at queue time
    (`400 LANE_REQUIRES_PLUGIN_REGISTRY`) — no pointless 7.6.3 download.
- **Pinned lane hosts in plugin mode:**
  - `py2-pyapp` always compiles with pinned host SDK `7.6.3` (pyapp runtime, Python 2.7,
    online play only, `offlineSupported: false`, default save domain `py2`).
  - `py3-modern` compiles with lane default host `8.6.2` (`PY3_MODERN_HOST_SDK` sets the
    server default; **not** the game's target dropdown). Per-game host is resolved
    upfront via `resolve_lane_and_host` + API `resolvePy3HostDecision` with precedence:
    manual Build Options `hostRelease` override (supported hosts `8.5.2`, `8.6.2`)
    > preflight Auto host (`laneResolution.autoHostRelease`, stored when preflight is
    rescanned) > `PY3_MODERN_HOST_SDK` default. Preflight Auto picks `8.5.2` when its
    Python `tokenize` keyword-speaker scan finds `define`/`default` speakers named with
    Python keywords (e.g. `class`) that 8.6.2 strict expression precompilation rejects.
    In Auto mode only (`allowHostFallback=true`), a `py3-modern` `web_build` failure
    caused by a `SyntaxError`/`invalid syntax` retries **once** on cached host `8.5.2`
    (when the game engine is `<= 8.5.2`) with clean staging/overlay state and a single
    final API status callback; manual overrides never auto-retry. Production saves use
    the legacy `default` save domain once promoted; candidate test builds always use
    isolated `cand-<12hex>` sandbox domains so test saves never touch production saves.
- **Candidate safety:** with `WEB_PLAYWRIGHT_GATE=true`, every build stages into a
  candidate slot first. Existing active web builds are never overwritten by
  unverified output. Candidates are never auto-destroyed — only explicit admin
  Remove/Destroy deletes candidate build files (and candidate `cand-*` sandbox
  saves), keeping the candidate record, label/notes, logs, and evidence bundle.
- **Monkeypatch guard:** preflight `schemaVersion: 2` includes `monkeypatchScreen`.
  `high-risk` and `native-only` results never auto-promote (even if `promoteOnPass: true`
  was sent). Admin may still Test Play or manually Promote after inspecting findings
  and Playwright evidence. Clean static screening never proves a game is safe.
- **Rollback to v1.3.0 without DB downgrade:** verified by testing a Prisma client
  generated from `origin/main`'s schema against a database migrated by this branch
  (sidecar `SaveDomainSnapshot` and candidate columns are additive; legacy tables
  are untouched for `default` domain). Still back up `data/` before any deploy as
  standard practice (and before any rollback).

## 1. Staged flag sequence

Edit `.env` on the server and recreate the services named for each step
(`docker compose up -d` recreates containers whose config/env changed; include
`--build` when pulling a new branch build for the first time).

### Baseline (legacy — also the instant global rollback)

```dotenv
WEB_PLUGIN_REGISTRY=false
WEB_TEMPLATE_SHELL_HOOKS=false
WEB_LANE_ROUTING=false
WEB_PLAYWRIGHT_GATE=false
WEB_AUTO_PROMOTE_REQUIRES_PASS=true
PY3_MODERN_HOST_SDK=8.6.2
```

Recreate `vnm-api` and `vnm-builder`. Builder startup restores/uses legacy SDK
template path (`docker-entrypoint.sh` copies `index_mod.html` into `/renpy-sdk/web`)
when `WEB_TEMPLATE_SHELL_HOOKS=false`. No existing promoted builds are rebuilt.

### Step A — Plugin registry + staged shell + Playwright evidence soak

Turn on registry and template shell hooks **together**. Keep lane routing off for
the first soak so all new builds run `py3-modern` (host `8.6.2`), and initially set
`WEB_AUTO_PROMOTE_REQUIRES_PASS=false` if you want Playwright to record verdicts on
candidate cards while still auto-promoting build-passed candidates during the soak:

```dotenv
WEB_PLUGIN_REGISTRY=true
WEB_TEMPLATE_SHELL_HOOKS=true
WEB_LANE_ROUTING=false
WEB_PLAYWRIGHT_GATE=true
WEB_AUTO_PROMOTE_REQUIRES_PASS=false   # soak only: observe Playwright verdicts vs manual play
PY3_MODERN_HOST_SDK=8.6.2
```

After inspecting several games' Playwright badges/metrics on candidate cards and
comparing against Test Play, tighten the gate so auto-promotion requires a Playwright pass:

```dotenv
WEB_AUTO_PROMOTE_REQUIRES_PASS=true
```

Note: even during Step A soak with `WEB_AUTO_PROMOTE_REQUIRES_PASS=false`, monkeypatch
`high-risk`/`native-only` games still never auto-promote (hard safety guard).

### Step B — Enable Py2 lane routing for new builds

```dotenv
WEB_PLUGIN_REGISTRY=true
WEB_TEMPLATE_SHELL_HOOKS=true
WEB_LANE_ROUTING=true
WEB_PLAYWRIGHT_GATE=true
WEB_AUTO_PROMOTE_REQUIRES_PASS=true
```

Effect: games whose bundled engine version is `< 8.0` default to `py2-pyapp`
(host `7.6.3`, Python 2.7 native semantics, online play + server save-sync in
isolated `py2` domain once promoted); games `>= 8.0` or unknown engine version
default to `py3-modern` (host `8.6.2`). Explicit admin lane override in Build
Options always wins, and its lane/host SDK are recorded on the candidate at queue time.

Already-promoted production builds are **not** rebuilt on flag changes. Rebuild
specific games from Manager → Build Options when you choose.

### Per-step rollback table

| Step | Symptom | Rollback action | What survives |
| --- | --- | --- | --- |
| A (Playwright) | Playwright false-negatives block good games | Set `WEB_AUTO_PROMOTE_REQUIRES_PASS=false` (keeps evidence recording) or both `WEB_PLUGIN_REGISTRY=false` and `WEB_TEMPLATE_SHELL_HOOKS=false` for full legacy | Candidate records, logs, evidence bundles; active builds untouched |
| A (templates/plugins) | Shell or plugin overlay regression | Set both `WEB_PLUGIN_REGISTRY=false` and `WEB_TEMPLATE_SHELL_HOOKS=false` (must stay paired) and recreate `vnm-builder` + `vnm-api` | Active builds, DB rows; next legacy build uses v1.3 path |
| B (Py2 lane) | Py2 lane builds failing broadly on catalog | Set `WEB_LANE_ROUTING=false` (plugin registry and shell hooks remain paired as before) | Previously promoted Py2 builds remain playable; their `py2` save domain and saves are untouched |

## 2. SDK cache and disk hygiene during rollout

- Required host SDKs (`8.6.2` for `py3-modern` by default, `7.6.3` for `py2-pyapp`, or `PY3_MODERN_HOST_SDK` value) live under the
  managed `.vnm-sdk-versions/<release>` cache on the SDK volume, separate from
  `/renpy-sdk` (`8.5.2` image/default SDK). Admin Dashboard → SDK section lists cached
  releases and sizes; removing a cached SDK is admin-only and protected for active
  in-use builds. Build Options shows host SDK cache status and lane preview before
  Start Build, and queues a dedicated SDK Job automatically when missing.
- Candidate directories live under `web-builds/.vnm-candidates/<gameId>/<candidateId>`;
  Playwright evidence and screenshots live outside build dirs under
  `web-builds/.vnm-evidence/<candidateId>/` so retiring or promoting a candidate
  never deletes its evidence.
- Because candidates are never auto-destroyed, large-game catalogs should watch
  disk usage and retire unneeded test candidates explicitly from the candidate card
  (Remove button, with reason/notes) once experiments conclude.

## 3. Catalog validation matrix (`catalog_matrix.py`)

Script: `services/vnm-builder/src/catalog_matrix.py` (packaged into the builder image
at `/app/src/catalog_matrix.py` via the existing `COPY . .` Dockerfile rule).

Privacy: reports emit **only** your manifest labels (or `sample-01` codenames if
omitted) and numeric/boolean facts. Source paths, folder names, patch names, and
error path strings are never emitted (paths redacted). Keep your real manifest JSON
in a gitignored/local folder (e.g. `.web-compat-research/` locally, or a private
admin folder on the server) — never commit a manifest containing private folder names
or titles.

### Manifest format (`samples.json`)

```json
{
  "options": { "compressAssets": false },
  "samples": [
    { "label": "GameA", "path": "/games/GameFolderA" },
    { "label": "GameB", "path": "/games/GameFolderB", "lane": "py2-pyapp" },
    { "label": "GameC", "path": "/games/GameFolderC" }
  ]
}
```

`lane` is an optional explicit lane override for that sample. Baseline runs use no
admin patches so results reflect the game + lane + compatibility profile alone
(`compressAssets` default `false` keeps compression CPU time out of `web_build` timing;
set `true` per sample or in `options` to measure compressed builds).

### 3a. Static read-only matrix (preflight v2, normalizer dry-run, plugin plan, lane)

Runs in a few seconds per sample, never modifies source folders, never runs `web_build`:

Inside the builder container (Linux, recommended):
```bash
docker compose exec vnm-builder python /app/src/catalog_matrix.py \
  --manifest /tmp/catalog-samples/samples.json \
  --out /tmp/catalog-samples/report-static
```
(Copy `samples.json` into the container or mount a local folder read-only if needed.)

Locally on a dev checkout (venv with `httpx`, `unrpa` etc. installed):
```bash
WEB_PLUGIN_REGISTRY=true WEB_TEMPLATE_SHELL_HOOKS=true WEB_LANE_ROUTING=true \
python services/vnm-builder/src/catalog_matrix.py \
  --sdk-path /path/to/renpy-8.5.2-sdk \
  --manifest samples.json --out report-static
```
Outputs `<out>.json` and `<out>.md` with a summary table and per-sample details:
engine version, source profile, resolved lane, pinned host release, monkeypatch level
and top findings (ruleId, symbol, line — no source excerpts), video counts, normalizer
rewrites by rule ID, plugin applied/skipped IDs and reasons.

### 3b. Isolated build + Playwright matrix (run inside Linux `vnm-builder` container)

```bash
docker compose exec \
  -e WEB_PLUGIN_REGISTRY=true -e WEB_TEMPLATE_SHELL_HOOKS=true \
  -e WEB_LANE_ROUTING=true -e WEB_PLAYWRIGHT_GATE=true \
  -e PY3_MODERN_HOST_SDK=8.6.2 \
  vnm-builder python /app/src/catalog_matrix.py \
  --manifest /tmp/catalog-samples/samples.json \
  --out /tmp/catalog-samples/report-build-852 --build
```

How `--build` isolation works:

- Constructs its own `RenPyBuilder` rooted at a private scratch `web_builds_path`
  inside a temp directory — never writes into `/web-builds` active slots, candidate
  dirs, or `.vnm-evidence` production folders.
- Stubs `_notify_api_status` in-process so **no HTTP calls to `vnm-api` are made**
  and **no database rows (`Game`, `BuildJob`, `WebBuildCandidate`) are created**.
- Uses `lane_host_release` pinning in plugin mode and runs `web_build` + Playwright
  verification (`run_web_build_verification`, service workers blocked, throwaway
  browser context, no real user token or save domain) when `WEB_PLAYWRIGHT_GATE=true`.
- Records per-sample build status, `web_build` exit code and seconds (parsed from
  the builder log line), total build elapsed, failure stage and path-redacted error
  text, host SDK version, normalizer summary, plugin summary, externalized video
  count, and Playwright status/check summary.
- By default deletes each isolated build output directory after collecting its
  metrics (pass `--keep-builds` and `--work-dir /path/to/persist` to retain them for
  manual debugging). Required host SDKs must be present/cached (in container, `/renpy-sdk`
  default SDK is present; pre-cache lane host `8.6.2` and/or `py2-pyapp` `7.6.3` via the Dashboard SDK section
  first — matrix script does not itself run the API's SDK job queue).

`py3-modern` default host is `8.6.2` (see `docs/web-builder-862-parity.md` §6). Preflight and
`POST /build` refuse Py3 games whose engine release exceeds the resolved host (against
both the lane default and `8.5.2` where applicable) and `.rpyc` games whose `PyExpr`/protocol
schema the host cannot unpickle. Per-game host override is `hostRelease` on
`POST /build/:gameId` and `/games/:gameId/preflight` (preflight `hostOverride` in the builder
`/preflight` payload); `hostRelease` is rejected (`400`) on `py2-pyapp`. To roll back the
server-wide default host only, set `PY3_MODERN_HOST_SDK=8.5.2` and recreate `vnm-api` and
`vnm-builder`.

## 4. Rollback below the database migration (full release rollback)

Only if rolling back application code all the way to `v1.3.0`:

1. Set feature flags to baseline (`false` for all four `WEB_*` feature flags) and
   deploy the `v1.3.0` release image/code.
2. The additive migration (`WebBuildCandidate` table additions, `Game`/`BuildJob`
   candidate columns, `SaveDomainSnapshot` table) is ignored by `v1.3.0` Prisma client
   (verified automatically against `origin/main` schema). Default-domain saves use
   the unchanged legacy tables.
3. Caveats: `py2` or `cand-*` save-domain snapshots written during testing live in
   `SaveDomainSnapshot` and will not be visible to `v1.3.0` until re-deploying the
   newer version (they are not lost on disk/DB). Promoted `py2-pyapp` builds on disk
   remain playable via v1.3 web serving, but rebuilding on v1.3 reverts them to v1.3
   target SDK behavior.
