# Web builder pipeline — development plan

Architecture spec: [web-builder-pipeline](web-builder-pipeline.md).
Existing related docs: [save-sync](save-sync.md), [web-startup](web-startup.md),
[background-jobs](background-jobs.md).

This plan implements the lane-based, candidate-first pipeline with discrete
plugins, engine-derived pre-parse normalization, template-based post-build shell
hooks, monkeypatch screening, and a Playwright smoke gate. It is organized so
each phase lands on its own reviewable commit(s) on feature branches and can be
validated independently before production cutover.

## 1. Delivery rules and rollback strategy

We are working toward a migration-aware upgrade, not a one-way door (owner asked
for rollback to be planned from the start).

### 1.1 Branch and commit structure

- `feature/web-compat-precompiler` currently holds research/design docs only.
  Keep all engine downloads, SDK extractions, prototype scripts, logs, and test
  web outputs in gitignored `.web-compat-research/` (already gitignored on branch).
- Never commit real game titles, game scripts, `.rpa` contents, private URLs, or
  build logs. All committed test fixtures are **synthetic `.rpy` strings** written
  for grammar/shim tests plus minimal synthetic generated images/videos (or
  generated programmatically at test runtime via Python/Pillow/ffmpeg test
  pattern — no checked-in binary media blobs from games).
- Each phase below merges into the feature integration branch via small atomic
  Conventional Commits (`feat(builder): ...`, `feat(api): ...`, `feat(ui): ...`,
  `test(builder): ...`, `fix(builder): ...`, `docs: ...`), explicit `git add <paths>`
  only, never pushing or merging to `main` without explicit owner approval.
- AGENTS.md branch naming for subsequent sub-branches (optional short-lived
  feature sub-branches off the integration branch, never separate branch per tiny
  task): `feature/web-lane-plumbing`, `feature/web-plugin-registry`,
  `feature/web-shell-templates`, `feature/web-pyapp-lane`,
  `feature/web-verifier-gate`. Or sequential commits on one integration branch if
  owner prefers — default recommendation: one long-lived integration branch
  (`feature/web-compat-precompiler` or renamed `feature/web-builder-lanes` via new
  branch + PR from it, keeping original untouched per no-branch-delete rule).

### 1.2 Database changes — additive and rollback-safe

Rules for all new columns/tables:
1. **Only additive migrations in rollout phases** (`ALTER TABLE ... ADD COLUMN`
   with nullable defaults or safe constants; new tables/columns for `saveDomain`
   defaults). No column drops, renames, type narrowings, or backfill updates that
   destroy v1.3 data in the same release.
2. Rolling back application code to `v1.3.0` while the new schema is present must
   work: old code ignores extra nullable columns/tables. Verify by running a
   rollback smoke test in CI/compose: apply new migrations → start `v1.3.0` API +
   UI + builder → import/build/list games → confirm existing endpoints work.
3. Where `saveDomain` is added to server save storage (see Phase 0), keep legacy
   uniqueness/lookup path for `saveDomain IS NULL` or `saveDomain = 'default'`
   (map both to legacy rows in queries) so existing `v1.3.0` rollback still reads
   production saves at original keys. New-domain rows (`py2`, `cand-*`) are
   invisible to old code (old queries filter to their legacy key or `directory`
   lookup — verify exact SQL in `services/vnm-api` before migration; if old
   `SELECT` lacks a `saveDomain` predicate and would mix rows, isolate new-domain
   rows in a **new sidecar table** `game_save_domain_snapshots` keyed by
   `(user_id, game_id, save_domain, ...)` instead of adding rows into the legacy
   table! That guarantees old code never sees Py2 or candidate sandbox bytes.)
   **Decision:** use a **new sidecar table for non-default save domains** and
   leave the legacy save tables 100% untouched in key structure and row semantics.
   Default domain (`py3-modern` production saves) keeps using existing tables
   unchanged. Rollback is then trivially safe by construction.

### 1.3 Feature flags and staged cutover

Server environment flags (read in API/builder config with safe defaults):

| Flag | Default during dev | Cutover default | Purpose |
| --- | --- | --- | --- |
| `WEB_PLUGIN_REGISTRY` | `false` then `true` in tests | `true` | Routes overlay/shell feature application through plugin registry instead of hardcoded `builder.py` sequence |
| `WEB_LANE_ROUTING` | `false` then `true` in tests | `true` | Enables `py2-pyapp` lane routing for `pyMajor == 2`; when `false`, behavior matches current SDK target policy on `py3-modern` |
| `WEB_TEMPLATE_SHELL_HOOKS` | `false` then `true` in tests | `true` | Applies lane shell templates to staged output instead of SDK-cache mutation via `docker-entrypoint.sh` |
| `WEB_PLAYWRIGHT_GATE` | `false` then `true` in tests | `true` | Runs Playwright verification on staged candidates |
| `WEB_AUTO_PROMOTE_REQUIRES_PASS` | `true` whenever gate on | `true` | Auto-promotion only when `web_build` succeeds AND Playwright passes |

Emergency toggle-off behavior: turning flags off restores legacy build/publish
behavior for *new* jobs without dropping any candidates already recorded in DB
(candidate UI shows stored facts from DB columns that v1.3-compatible API also
serializes safely; if API rolled back to v1.3 code, v1.3 simply lists the active
production build and any v1.3-format candidates).

### 1.4 SDK cache hygiene and rollback

- Today `docker-entrypoint.sh` overwrites `/renpy-sdk/web/index.html` and
  `web-presplash.webp` in place on the shared SDK mount.
- Phase 3 stops overwriting `web/` in `/renpy-sdk`. Because the existing server
  volume's `/renpy-sdk/web/index.html` is already modified, Phase 3 includes a
  **one-time idempotent cache-repair step** in `docker-entrypoint.sh`:
  - Compute/repair default SDK `web/index.html` and `web-presplash.webp` from the
    pristine SDK `web.zip` / cached archive or re-extract just those files from
    the official web package if present locally; never download over the network
    at container start unless SDK manager already owns download flow (prefer
    restoring from a pristine copy kept in image or via existing SDK manager).
  - Guard with marker file `/renpy-sdk/web/.vnm-pristine-web-restored` keyed to
    SDK version so repair runs once and never fights a running build.
  - Keep all other `web/` files untouched. This repair is idempotent and harmless
    to rollback (v1.3's `docker-entrypoint.sh` would simply re-copy its `index_mod.html`
    back into `/renpy-sdk/web` on start — which is exactly why rollback works
    cleanly!).

### 1.5 Candidate disk growth vs "never auto-destroy"

Keeping failed candidates is an explicit product requirement, which means disk
usage grows monotonically without manual action:
- Candidate list API returns `sizeBytes` per candidate and game-level total
  candidate disk usage so Manager UI shows real cost.
- Add an explicit **admin-only manual cleanup action** ("Delete selected failed
  candidates" with confirmation listing count and total GB freed) — user-initiated
  only, no background timer that deletes failed candidates behind admin's back.
- Partial staging cleanup: if build fails *during* `web_build` (staging output is
  incomplete/non-playable), we still keep candidate record, log, error summaries,
  and manifest; partial staging directory is preserved for debugging until admin
  destroys candidate (or an explicit manual "clear partial staging files on failed
  candidates" cleanup button). State clearly on card: `artifactsAvailable: false`
  → card keeps log & evidence; admin can also choose to clear bulky partial
  staging files via the same explicit delete flow.

## 2. Phase overview and dependency order

| Phase | Milestone | Depends on | Size | Gate to move on |
| --- | --- | --- | --- | --- |
| P0 | Candidate schema additions, sidecar save-domain storage, feature flags | None | M | Migration + v1.3 rollback smoke pass; existing suites green |
| P1 | Engine-derived pre-parse normalizer, config-profile derivation, legacy ZIP64 shim | None (parallel with P0) | L | Differential host `compile` tests on pinned SDKs + invariants green |
| P2 | Discrete plugin registry & migration of existing optimizations on `py3-modern` | P0, P1 (config-profile plugin) | L | Parity with legacy builder output on 8.5.2 lane (flag on vs off) |
| P3 | Lane shell templates + template post-build hooks + stop SDK `web/` mutation | P2 | L | Modern lane shell UI parity tests + entrypoint cache repair tests |
| P4 | `py2-pyapp` lane end-to-end build + pyapp shell + save-sync on pyapp | P0–P3 | L | Headless/local real build on 7.6.3 boots in Chrome; `<video>` and IDBFS save sync verified |
| P5 | Playwright verifier stage + auto-promotion/disposition rules + candidate cards/modal | P0–P4 | L | Integration tests prove failed build/verification never auto-delete or auto-promote; passing pair auto-promotes |
| P6 | Preflight monkeypatch screening & routing guards | P1 (script block extraction), P5 | M | Synthetic monkeypatch AST/token fixtures classified correctly; false-positive tests pass |
| P7 | Staged production rollout, catalog verification, 8.6.2 host parity evaluation (separate follow-on) | P0–P6 | M–L | Owner sign-off per cohort; explicit go/no-go for 8.6.2 host swap |

P0 and P1 can run concurrently; P2 depends on both; P3–P5 are the core pipeline
cutover chain; P6 plugs into preflight before P7 rollout. Do **not** bundle 8.6.2
host switch into initial cutover — prove lanes on 8.5.2 and 7.6.3 first.

## 3. Phase details

### Phase 0 — Candidate schema, save domains, feature flags (Size M)

Scope:
1. Inspect current candidate model in `services/vnm-api` (introduced/expanded in
   v1.3: candidates, artifact history, `notes`, `sdkTarget`, promotion flow).
   Reuse existing candidate table and columns wherever they exist; do not create
   a parallel candidate table if v1.3 already has one.
2. Additive nullable columns on candidate table (exact names matched to existing
   model conventions — snake_case in DB / camelCase in API serializers):
   - `lane` (`String`, null for legacy candidates → API serializes legacy rows
     with computed `lane: "legacy"` or inferred from `sdkVersion` so old rows
     render cleanly without backfill).
   - `source_profile` (nullable string), `save_domain` (nullable string, default
     mapped to `'default'` in serializer).
   - `build_failure_summary` (JSON/JSONB nullable), `artifacts_available`
     (boolean nullable — null interpreted via existing active-dir check for
     legacy rows), `offline_supported` (boolean nullable).
   - `normalizer_summary` (JSON nullable), `plugin_manifest_summary` (JSON nullable).
   - `video_externalized_count` (integer nullable), `build_manifest_path`
     (string nullable), `evidence_dir` (string nullable).
   - `playwright_status` (string nullable, default `'not-run'`), `playwright_summary`
     (JSON nullable), `verified_at` (datetime nullable).
   - `promote_on_pass` (boolean nullable — null maps to legacy behavior for old
     rows, explicit true/false for new jobs).
   - `destroy_state` / `is_destroyed` if v1.3 deletes rows immediately today:
     **keep existing v1.3 explicit-destroy behavior** (admin delete removes files
     and candidate row or marks deleted per existing v1.3 history semantics — do
     not break v1.3's history retention; the new rule is only **no automatic
     deletion**, which requires no DB change on its own).
   - Game-level launch-mode manual-lock tracking if not already present from v1.3:
     check `launchMode` / manual setting field on game row; add only if needed
     (`launch_mode_manual` boolean default false) so auto-promotion respects
     admin's explicit `Native`/`Unplayable` lock.
3. Save-domain server storage (**sidecar design**):
   - New table `game_save_domain_snapshots` with primary key `(user_id, game_id,
     save_domain, filename_or_record_key)` matching current snapshot schema
     structure — inspect exact current server snapshot schema in `vnm-api` first
     and mirror its storage mechanism (R2/filesystem volume keys — use path
     prefix `/saves/<user>/<game>/domains/<saveDomain>/...` for new domains so
     filesystem objects and R2 keys are isolated by directory prefix without
     touching legacy object keys!). Prefer **key-prefix isolation** if snapshots
     are stored as files in a save directory tree: keep legacy path layout for
     `saveDomain == "default"` and append `domains/<domain>/` prefix for
     non-default domains. Then DB schema for saves may need **zero** table changes
     or only a directory-namespace string parameter — confirm against
     `services/vnm-api` save routes before writing migration (update plan task
     notes with exact paths when read). Rule stands: legacy keys untouched.
   - Update `save-sync.js` namespace computation:
     `const saveDomain = validatedSlug(params.get('vnmSaveDomain')) || 'default';`
     `namespace = saveDomain === 'default' ? legacyNamespace : legacyNamespace + ':' + saveDomain`.
     Local IDBFS uses different database name per domain via existing `IDBFS.getDB`
     redirect — zero change to browser storage format.
   - Update `services/vnm-api` `/saves/directory` conflict logic so non-default
     `saveDomain` rows maintain their own `directory`/`buildVersion` records in
     their own namespace instead of raising `409 SAVE_BUILD_CHANGED` against the
     production domain's `directory` row. Validate `saveDomain` strictly:
     allow only `'default'`, `'py2'`, or `'cand-' + 12 hex chars` (or generic
     regex `^(?:default|py2|cand-[0-9a-f]{12})$`) so user-supplied paths cannot
     traverse storage keys.
   - `Player.jsx` passes `vnmSaveDomain` into game iframe URL:
     - Normal production play (`py3-modern` active build): omit or `'default'`
       (identical URL behavior to today — existing saves untouched).
     - Normal production play when active build lane is `py2-pyapp`: `'py2'`
       (Py2 lane gets its own clean save store — never collides with Py3 saves).
     - Candidate `Test Play`: `'cand-<first12hex>'` per candidate so repeated
       candidate tests get a persistent-per-candidate sandbox and never cause
       production `SAVE_BUILD_CHANGED` conflicts. Candidate destroy action also
       offers (or automatically performs as part of explicit admin destroy)
       deletion of that candidate's `cand-*` sandbox saves — document and confirm
       in destroy dialog ("also deletes candidate sandbox saves; production
       saves unaffected").

Tests & verification (Gate P0):
- `pytest` API tests: migrations apply cleanly; legacy default-domain save
  upload/download/conflict behavior unchanged; `py2` and `cand-*` domains write
  to disjoint paths/records and cannot collide with `default`; invalid domain
  strings rejected 400.
- `node --test` / existing `save-sync.test.js` tests updated: default namespace
  unchanged byte-for-byte; non-default namespace suffix appended; IDBFS redirect
  works for both.
- **Rollback drill** in Docker compose (temp stack, never touching owner's
  running production containers — follow client rule to stop any test containers
  afterwards): run P0 migrations, then start v1.3.0 images/containers against the
  migrated DB and verify games list, library build status, save sync, and existing
  v1.3 candidates work.

### Phase 1 — Pre-parse normalizer, config profile, legacy ZIP64 shim (Size L)

Goal: deliver the compatibility engine with complete unit and differential tests
**before** connecting it to lane switching. Engine-source citations and rules are
specified in `web-builder-pipeline.md` §5.

Deliverables:
1. New module `services/vnm-builder/src/script_normalizer.py` (pure core + overlay
   driver), versioned `NORMALIZER_VERSION = 1`:
   - `sourceProfile` canonical strings: `"py2-7.0-7.4"`, `"py2-7.5"`,
     `"py2-7.6-7.8"`, `"py3-8.x"`, `"unknown"` — mapped from bundled engine
     version (`< 7.5` → `"py2-7.0-7.4"`, `7.5.x` → `"py2-7.5"`, `>= 7.6` and `< 8.0`
     → `"py2-7.6-7.8"`, `>= 8.0` → `"py3-8.x"`, unknown → `"unknown"`). Additional
     finer sub-windows are added only when a specific source-verified rule needs them.
   - Static speaker discovery:
     - Extract `define`/`default` assignments outside Python blocks with careful
       line tokenizer (not regex matching inside quoted strings); RHS parsed via
       `ast.parse(rhs, mode='eval')` to find `Call` to `Character` / `*.Character`
       and `Character` subclasses collected from `ClassDef` ASTs of Python blocks
       (fallback token scan on Py2 syntax error).
     - Two-pass resolution: first pass collects class names + base Character
       names, second pass resolves character variable names and simple aliases
       (`b = a` where `a` is already a character).
   - State-machine walker tracking Python block context (`python:` / `init python:`
     headers at indentation `py_col`; exit Python block on first non-blank,
     non-comment line whose expanded indentation <= `py_col`) and multiline
     triple-quoted string delimiters (`"""`/`'''`) in both Python and script
     contexts. Handle BOM (`utf-8-sig`) and preserve original newline sequence
     per line (`splitlines(keepends=True)` — never convert CRLF file to LF or
     strip final newline absence!). Existing prototype normalized newline suffix
     via `rstrip("\r\n")` and kept `raw[len(body):]` — keep that exact suffix
     preservation.
   - Rule `N1-SPEAKER-SEPARATION`: `all-defined-speakers` default mode, backtick
     delimiter included in match set (speaker followed by backtick expression).
   - Rule `N2-EMPTY-SHOW-SCENE-COLON`: restricted to `show` and `scene` only
     (excluding `show screen` and `scene`? `scene` has no `screen` keyword conflict
     — keep `(?!screen\b|layer\b)` for `show` specifically: `show screen foo:`
     is a screen statement with `show screen` grammar — do not strip `show screen`
     colons! For `scene`, `scene onlayer ...` is valid; regex `[^\n:#]+?` handles
     `onlayer master bg` fine, but `scene` followed by `:` with nothing after
     (`scene:` empty scene clear with colon — on 7.4 `l.eol()` check happens
     before `:` so `scene:` is not empty-eol path — exclude bare `scene:` with no
     image name to be safe). Rules:
       - `show` pattern excludes `screen` and `layer` tokens after `show`.
       - Require non-empty image spec between keyword and colon (no bare `scene:`
         or `show:`).
       - Block emptiness lookahead ignores blank and comment-only lines (verify
         Ren'Py grouping treats comment-only lines as non-block — write unit test
         with comment-only indented block).
       - Preserve trailing `# comment` on same line.
       - Explicitly do NOT match `image`, `transform`, `show layer`, `camera`,
         `if`, `menu`, `python` in v1 (tests assert no-rewrite on each).
2. Config profile module `services/vnm-builder/src/config_profile.py`:
   - Line-anchored literal assignment reader for `renpy/config.py` (safe
     `ast.literal_eval` on literal RHS strings only — never executes Python 2
     `config.py`, works across Py2/Py3 syntax).
   - Compare bundled `renpy/config.py` vs host SDK `renpy/config.py`.
   - Curated allowlist table in code with source tag citations: `search_prefixes`
     initially (with exact guard `if config.search_prefixes == [<host_literal>]:`
     emitting Py2/Python3-compatible literal `repr` — Python 2.7 `repr` of string
     lists works cleanly), plus `context_clear_layers` / `top_layers` only after
     tag-diff verification test confirms exact bundled-vs-host default values.
   - Emits guarded early-init assignments in plugin-owned file with `init -900`
     priority band. Verify ordering relative to game's `options.rpy` `init` blocks
     in differential tests (game's explicit `options.rpy` settings must win where
     intended; document behavior).
3. Legacy launcher ZIP64 shim in `compatibility.py` `_LEGACY_WEB_BUILD_SHIM`
   (§7.4 of pipeline doc) + unit tests (including `finally` restoration of
   `zipfile.ZipFile` and `get_web_destination` on exception). Also add unit test
   for `webserver` stub still loaded in `python early` (runs before `web.rpy`
   `init python` imports `webserver` — verify init order in Ren'Py: `python early`
   executes before `init python`! Confirm via a real 7.6.3 local build or launcher
   `compile` run in Docker builder env — our local 7.6.3 build already passed
   `web.rpy` import with this shim, so verified empirically).

Synthetic fixture & differential tests:
- Fixture suite `services/vnm-builder/tests/fixtures_script_rules.py` containing
  programmatically constructed strings (no external game files) covering every
  positive and negative case listed in pipeline §5.8.
- Invariants tested on every fixture: line count equal, leading indent unchanged,
  idempotent, only ASCII spaces inserted on matched lines, BOM/newline preserved.
- Host differential tests (run in `vnm-builder` container image or CI builder
  service with pinned SDKs mounted/installed via test fixture — check existing
  `services/vnm-builder/tests/` how SDK-dependent tests run; skip cleanly with
  explicit marker when SDK binaries absent locally, never fake a pass):
  - Host 7.6.3 SDK: compile synthetic scripts containing `ru"`, `fr"`, `f"`
    speakers before normalizer (expect parse failure on ≥7.6 prefix strings)
    and after normalizer (expect `renpy.sh ... compile` exit 0 and 0 `errors.txt`
    entries).
  - Host 8.5.2 SDK: same + `show`/`scene` empty colon cases; AST equivalence test
    on already-valid scripts comparing parsed `Say` `(who, what)` tuples before
    vs after normalization via host Ren'Py Python (`renpy/python.py` test runner
    or `renpy.sh` script invocation).
  - Py2 syntax compatibility check of all emitted `.rpy` shims (run `compile` on
    Python 2.7 inside 7.6.3 SDK container or parse with `lib2to3`/Py2 compile via
    SDK python binary so emitted shims never contain f-strings or Python 3-only
    syntax).

Gate P1: all unit tests pass locally; builder container differential tests pass
on both 7.6.3 and 8.5.2 SDKs; imported-source non-modification verified by hashing
fixture directory before/after overlay driver.

### Phase 2 — Discrete plugin registry & migration on `py3-modern` (Size L)

Goal: introduce the real plugin system specified in pipeline §6 and migrate all
existing hardcoded optimization/feature hooks on the current `py3-modern` lane
without changing behavior when lane is 8.5.2.

Deliverables:
1. Directory package `services/vnm-builder/src/plugins/` with:
   - `manifest_schema.py`: strict manifest validator (`jsonschema` if already a
     project dependency — check `requirements.txt` first; if not present, write a
     small explicit validator function with clear error messages rather than
     adding a dependency unnecessarily). Validates types, enums, semver-ish
     `version` string, `supportedLanes` non-empty subset of known lanes,
     `apiVersion == 1`, non-empty `id` matching directory name (kebab-case
     directory names or map folder underscore ↔ manifest kebab id consistently —
     standardize directory name = manifest `id` using kebab-case or snake_case
     consistently; Python packages prefer snake_case directories with manifest
     `id` equal to directory name snake_case for simplicity).
   - `registry.py`:
     - `discover_plugins(plugins_root)` loading manifests and checking global
       uniqueness of `id`, `ownsOverlayFiles`, `ownsShellFiles`, and
       `init_priority` band allocations from `init_bands.json`.
     - `select_and_plan(manifests, lane_config, game_facts, host_fingerprints,
       enabled_overrides)` implementing exact skip/conflict/dependency rules in
       pipeline §6.3: lane/host/fingerprint mismatch → `skipped` (optional) or
       `plugin-compatibility` failure (required); `requires` skipped-dependency
       propagation; symmetric `conflictsWith` → error; topological sort by
       `requires` with `(priority, id)` tie-break.
     - `PluginContext` enforcing `ownsOverlayFiles` / `ownsShellFiles` at write
       time, atomic real-file writes (no symlinks), path-traversal rejection
       (`..` or absolute path or backslash traversal rejected), and read-only
       `read_host_sdk_text` helper.
     - Records ordered `pluginManifest` with `{id, version, phase, status,
       reason}` and per-file SHA-256 for provenance.
   - Shell hook marker injection helper in `base_shell` plugin API for later
     Phase 3 (`inject_shell_hook` checking exactly one marker comment per file).
2. Migrate existing features into plugin packages (code moved/called from thin
   wrappers initially so existing tested logic stays intact):
   - `lazy_saves/` (`prepare_lazy_saves`, lazy marker shell hook), initially
     `supportedLanes: ["py3-modern"]` until pyapp lane test in Phase 4 passes.
   - `save_metadata/` (`prepare_save_metadata`), `supportedLanes` tested per lane
     (gate by real Py2 `compile` test of its emitted `.rpy`).
   - `legacy_urlopen/` (`adapt_legacy_urlopen_imports`), `supportedLanes: ["py3-modern"]`.
   - `config_profile/` (Phase 1 `config_profile.py` — replaces `search_prefixes`
     portion of `prepare_build_overlay`, including `needs_legacy_image_lookup` +
     bundled literal read). Ensure `compatibility.py` symlink detach stays in
     core Stage 3 so no plugin can accidentally reintroduce symlink write-through.
   - `progressive_policy/` (default `progressive_download.txt` rules — existing
     `DEFAULT_PROGRESSIVE_RULES` moved into plugin's owned default file for
     `py3-modern`; plugin declares `ownsOverlayFiles: ["progressive_download.txt"]`
     and only writes when file not already present from game/patches — encode
     `respectExisting: true` in plugin logic with manifest record `status:
     "applied"` or `"skipped", reason: "existing-rules-present"`).
   - `modern_startup_scheduler/` (`prepare_startup` overlay portion +
     `startup_web.py` post-build hook portion). Manifest:
     `supportedLanes: ["py3-modern"]`, `supportedHostVersions: ["8.5.2.26010301"]`,
     `required: false`. Internal fingerprint check of `renpy.js` and `renpy-pre.js`
     (existing SHA-256 checks) stays inside plugin; if fingerprint mismatches on
     an otherwise allowed version, plugin returns clean skip or fails per its
     `required` flag (`false` → skip with explicit `reason: "runtime-fingerprint-mismatch"`
     instead of builder crashing after `web_build` — note: pipeline must run
     fingerprint check **before `web_build`** in selection phase so staging
     doesn't half-fail after a 10-minute build!). **Key design improvement:**
     `select_and_plan` runs all plugins' `check_compatibility(ctx)` preflight
     hooks (reading host SDK JS files — read-only, fast) during Stage 4 plugin
     planning *before* `web_build`, caching result in `planned_plugins` for
     execution in overlay phase and shell phase. That guarantees `web_build`
     never succeeds and then fails on a post-build plugin fingerprint mismatch
     (`builder.py:508` currently raises *after* build!). Preserve that safety
     guarantee explicitly.
3. `builder.py` refactor behind `WEB_PLUGIN_REGISTRY` flag:
   - `false`: legacy hardcoded sequence (kept untouched for parity testing and
     emergency rollback).
   - `true`: Stage 3 core overlay steps → plugin overlay phase → `web_build` →
     plugin shell phase (`startup` hook, lazy marker, offline manifest via plugins)
     → core `write_assets` / `write_build_marker` / sibling zip cleanup.
4. Parity tests (`py3-modern` lane, 8.5.2 host):
   - Build synthetic fixture game (small script with `Movie`, images, screens,
     save flow) with flag off vs flag on and compare:
     - Set of files produced in `game/` overlay and shell output directory.
     - Contents of emitted `.rpy` files and shell `index.html`/`renpy-pre.js`
       modifications byte-for-byte (except `pluginManifest`/marker timestamp
       differences explicitly excluded and documented).
     - Manifest records all expected plugins `applied` on 8.5.2 and on a fake
       non-8.5.2 host version metadata test records `skipped` without running
       overlay or shell steps.
   - Non-interference unit tests:
     - Two plugins both declaring same `ownsOverlayFiles` → registry raises at
       discovery/startup.
     - Plugin calling `ctx.write_overlay_file` with undeclared path or symlink
       target outside overlay → `PluginViolation` raised and candidate marked
       `failed-build` (not half-applied).
     - Two plugins with `requires` chain reorder input manifest list in all
       permutations → identical execution order every time.
     - Plugin A crashes in `apply` → plugin B scheduled after A never executes;
       candidate records failure cleanly; no partial promotion.

Gate P2: `py3-modern` parity suite green in builder tests; existing builder test
suite (`services/vnm-builder/tests/`) passes with both flag values; plugin
isolation fault-injection tests pass.

### Phase 3 — Post-build shell templates & pristine SDK cache (Size L)

Goal: replace SDK-directory `index.html` mutation with template-based shell
application on staged output, while preserving modern lane startup optimizations
and player integration.

Deliverables:
1. `plugins/modern_shell/` (`required: true` shell base plugin for `py3-modern`):
   - `index_template.html`: derived from existing `services/vnm-builder/index_mod.html`
     (preserving its VNoctis styling and status panel IDs) plus required modern
     `renpy-pre.js` DOM IDs (all 13 verified IDs listed in pipeline §7.2 — unit
     test parses template with `html.parser` and asserts all 13 exist once each
     or as upstream expects; note `presplash` handling in `renpy-pre.js` — verify
     how `presplash` element is referenced in `renpy-pre.js` — earlier snippet
     showed `presplash.remove()` using a variable `presplash` defined in
     `renpy-pre.js` `initFs`/UI block; test in Chrome in real build to be sure).
   - Includes marker comments `<!-- VNM_SHELL_HEAD_HOOKS -->` and
     `<!-- VNM_SHELL_BODY_END_HOOKS -->` (or head-hook insertion before `renpy-pre.js`
     vs after — document exact marker positions: head hooks for scripts needing
     `Module.preInit` run before `renpy-pre.js`; post-preload wrapper hooks run
     after `renpy-pre.js` and before `renpy.js` — provide **three** explicit named
     slots: `VNM_SHELL_HEAD` (before `renpy-pre.js`), `VNM_SHELL_AFTER_PREJS`
     (between `renpy-pre.js` and `renpy.js`), `VNM_SHELL_END` (end of body)).
   - Template script load order: head marker → `<script src="renpy-pre.js">` →
     after-prejs marker → `<script async type="text/javascript" src="renpy.js">`
     — exact order verified from existing `index_mod.html` and `renpy-pre.js`
     (`Module.canvas = canvas` set synchronously by `renpy-pre.js` — `renpy.js`
     must load after).
   - `apply.py`: writes `output_dir/index.html` with HTML-escaped title substituted
     for `__VNM_GAME_TITLE__` and JSON config blob in `<script type="application/json"
     id="vnm-shell-config">` (`<` escaped as `\u003c`); writes presplash branding
     asset into staging output (`web-presplash.webp` — verify modern `web.rpy`
     `if not PY2` presplash handling: `web.rpy` copies `web-presplash.png`/`jpg`/`webp`
     from project root to output if present and unlinks `web-presplash.jpg` — if
     template references a specific presplash filename, shell plugin ensures that
     exact filename exists in `output_dir` by copying its owned asset last so
     filename referenced by HTML/JS exists on disk — unit test + Chrome check).
2. `modern_startup_scheduler` shell hook moved onto slot API:
   - Existing `startup_web.py` modifies `renpy.js` and `renpy-pre.js` (verified
     hashes). It is NOT template-based (it patches engine runtime JS for scheduler
     behavior). Keep its exact verified hash checks and file outputs as the
     plugin's `shell.py` implementation running in shell phase **before** any
     post-preload wrapper that inspects `window.presplashEnd` (or document exact
     composition order — run `modern_startup_scheduler` shell step *before*
     `modern_shell` template? No: `modern_shell` writes `index.html` only, while
     `modern_startup_scheduler` edits `renpy.js` and `renpy-pre.js` files on disk
     — disjoint `ownsShellFiles` (`renpy.js`, `renpy-pre.js`) vs `index.html`!
     They touch **different files**, so they never conflict at all — that's the
     clean separation! `index.html` loads `renpy-pre.js` and `renpy.js` by filename
     unchanged. Verify `ownsShellFiles` reflect that: `modern-shell` owns only
     `index.html` + presplash asset; `modern-startup-scheduler` owns `renpy.js` +
     `renpy-pre.js` — zero overlap, and string-splicing stays confined to its
     fingerprint-verified plugin as designed in `docs/web-startup.md`).
3. Stop `docker-entrypoint.sh` from mutating `/renpy-sdk/web`:
   - Remove unconditional `cp /app/index_mod.html /renpy-sdk/web/index.html` and
     `cp /app/web-presplash.webp ...` under `WEB_TEMPLATE_SHELL_HOOKS` (or
     unconditionally in Phase 3 once template is applied in builder — keep legacy
     path only under flag `false` for rollback parity).
   - Add idempotent one-time pristine restoration block (§1.4) for `/renpy-sdk/web/index.html`
     and `web-presplash.webp` on existing volumes (and ensure `/renpy-sdk/.vnm-sdk-versions/*`
     `web/` dirs are never modified by entrypoint either — check no other script
     modifies them; grep repo for `web/index.html` writes across `services/`).
4. Modern shell Playwright checks in builder tests (or compose integration test):
   - Build minimal synthetic game on `py3-modern` with plugins on: confirm
     `index.html` loads, `#vnm-shell-config` present with `lane == "py3-modern"`,
     loading UI reaches `window.presplashEnd()` cleanly (assert `presplash`
     element removed after load and zero page errors), save sync hook still
     intercepts `IDBFS.getDB` (default save domain namespace matches v1.3).
   - Build with SDK target override on a *non-default cached SDK version* path in
     a test fixture (or unit-test staging function on both upstream and custom
     template inputs) proving every build now gets the intended template —
     fixing today's split-brain where only `/renpy-sdk` had `index_mod.html`.
5. Update `docs/web-startup.md` deployment section to describe plugin packaging
   and shell phase (fingerprint checks unchanged on 8.5.2; clean skip on other
   hosts instead of silent SDK mutation).

Gate P3: DOM/template unit tests, startup scheduler parity tests on 8.5.2,
entrypoint repair idempotency tests, real headless Chrome boot of `py3-modern`
staged build with loading UI and saves working.

### Phase 4 — `py2-pyapp` lane end-to-end + save-sync on pyapp (Size L)

Goal: make `py2-pyapp` a first-class lane producing runnable candidate builds
with working `<video>` playback and verified save behavior.

Deliverables:
1. Lane configuration registry (`services/vnm-builder/src/lanes.py`):
   - `LANES = {"py3-modern": LaneConfig(...), "py2-pyapp": LaneConfig(...)}` with
     pinned default host release (`8.5.2.26010301` and `7.6.3` — exact release
     string `7.6.3.23091805` vs `sdk_manager.release_version` convention: check
     `sdk_policy.release_version` format — earlier server log showed directory
     `.vnm-sdk-versions/7.6.3` and `Build SDK version: 7.6.3`, so use existing
     release normalization helper `release_version()` and resolve exact SDK
     build metadata inside lane config — do not hardcode mismatched string
     formats).
   - Host SDK resolution & download: lanes request **their lane's pinned host
     SDK** through the existing `sdk_manager` / SDK cache infrastructure (same
     `/renpy-sdk/.vnm-sdk-versions/` cache and dedicated SDK download Jobs added
     in the earlier SDK management feature — admin sees lane host SDKs in
     Dashboard SDK section as normal cached SDKs with size on disk; no separate
     hidden download mechanism!).
   - Note: 7.6.3 SDK `web/` platform package (`7.6.3-web.zip`) must also be
     present in `<sdk>/web` (`find_web()` checks `<sdk>/web` + `check_hash_txt`).
     Extend SDK manager preparation so installing a lane's host SDK for web
     builds also fetches/unpacks the matching `-web.zip` platform runtime into
     that cached SDK's `web/` directory if `web/hash.txt` missing — via existing
     SDK web-runtime install logic (check how `docker-entrypoint.sh` and
     `sdk_manager` install `web/` today — earlier entrypoint line 64 installed
     Ren'Py web platform into `/renpy-sdk/web`; reuse that exact mechanism inside
     SDK manager as a job step with progress reporting, never ad-hoc shell curl
     inside game build job).
2. Pre-build overlay behavior for `py2-pyapp`:
   - Pre-parse normalizer (`N1` + `N2`) runs on overlay `.rpy` (fixes `ru`/`fr`/`f`
     speaker collisions relative to 7.6.3's `[urfURF]*` `python_string`).
   - `config-profile` compares bundled `config.py` to host 7.6.3 `config.py`
     (`search_prefixes` included when bundled had `["", "images/"]`).
   - Plugins filtered by `supportedLanes` (`lazy-saves` only enabled on
     `py2-pyapp` after its emitted `.rpy` passes Py2 `compile` test — otherwise
     `py2-pyapp` v1 starts with `save-metadata` + `config-profile` +
     `progressive-policy` and `lazy-saves` marked `supportedLanes: ["py3-modern"]`
     with explicit skip on Py2. Keep Py2 lane minimal and proven before piling
     optimizations onto it).
   - `prepare_legacy_web_launcher` adapter with ZIP64 shim + `webserver` early
     stub. Confirm `web_build` produces complete `output_dir` even on multi-GB
     builds; verify redundant sibling `.zip` (now ZIP64-capable) is written and
     deleted by builder cleanup as today — better: shim **skips writing outer
     `.zip` entirely**? Skipping `zipfile` outer archive by intercepting only
     `destination + ".zip"` open and returning a dummy context manager is fragile;
     forcing `allowZip64=True` and letting builder delete it (or wrapping
     `build_web` cleanly) is simpler and already designed. Note multi-GB outer zip
     costs disk I/O + time — optional optimization inside legacy shim: monkeypatch
     `zipfile.ZipFile` only for path `== destination + ".zip"` to skip? Leave
     as allowZip64 in v1 (simple, deterministic), measure time on multi-GB test,
     consider upstream-free skip later only if measurable overhead matters.
3. `plugins/pyapp_shell/` (`required: true` shell base plugin for `py2-pyapp`):
   - `index_template.html` derived from **upstream pyapp 7.6.3 `index.html`**
     (preserving all boot mechanics: `DEFAULT_GAME_FILENAME`, `_GET` parsing in
     `index.js`, `Module.print`/`printErr`/`setStatus`/`monitorRunDependencies`
     status functions, `ContextMenu` button handlers, `gameExtractAndRun`
     `zipfile.extractall('.')` + `FS.unlink('/game.zip')` + `/game` check +
     presplash `<div>` creation + `Module.ccall('pyapp_runmain', ..., {async:true})`,
     `presplashEnd` function, `renpy_exec`/`renpy_get` command bridge script,
     `create_persistent()` IDBFS mount at `/home/web_user/.renpy` in `preRun`).
   - Exact modifications from upstream pyapp template (enumerated so review is
     easy):
     a. `var Module = window.Module = Object.assign({}, window.Module || {}, { ... })`
        preserving incoming `preInit` array (`preInit: (window.Module && window.Module.preInit) || []`)
        and `preRun` if pre-seeded, so `save-sync.js`'s `Module.preInit` hook survives.
     b. `%%TITLE%%` placeholder inside template's `<title>` handled: post-build
        `apply.py` substitutes template's own `__VNM_GAME_TITLE__` (HTML-escaped)
        since post-build runs after `web.rpy` — template uses `__VNM_GAME_TITLE__`
        directly (not `%%TITLE%%`) so there's no double-replacement ambiguity.
     c. VNoctis loading/branding polish (optional CSS + brand title on status
        overlay; keep upstream status element IDs `status`, `statusbar`, `progress`,
        `spinner`, `statusbar_container` intact — never remove elements upstream
        scripts write `innerHTML` or `.value` into).
     d. `Module.printErr` wrapper (defined inside template `Module` literal or
        right after it before `index.js` loads): if first argument string starts
        with `#` or matches Python verbose import lines (`^import [a-zA-Z0-9_.]+ #`),
        forward to `console.debug` instead of `console.error`; otherwise
        forward to original error logging. Keep real tracebacks (`Traceback (most
        recent call last):`, `  File ...`) on stderr visible — note multi-line
        tracebacks arrive line-by-line via `Module.printErr` so don't drop
        indented `  File "` lines.
     e. `vnm-shell-config` JSON script element in `<head>` + shell hook slot
        markers (if needed for `lazy-saves` later).
     f. Preserve upstream `onSavegamesImport` global or allow `save-sync.js` to
        override `window.onSavegamesImport` as on modern shell (`save-sync.js`
        assigns `window.onSavegamesImport = ...`; pyapp's inline handler
        references `onSavegamesImport(input)` inside `onclick` attribute — check
        whether inline handler resolves `window.onSavegamesImport` dynamically:
        inline `onclick="onSavegamesImport(this)"` looks up global on `window` at
        click time → `save-sync.js` override works cleanly!).
4. Pyapp save-sync verification (critical integration gate G1):
   - Run Playwright against a locally staged `py2-pyapp` build served over HTTP
     with `save-sync.js` loaded, `Module` merge in template, `vnmSaveDomain` set
     to test domain (`cand-...`):
     1. Assert `save-sync.js` initialized (its status flag / DB namespace redirect
        active — check `save-sync.js` exposed status indicator; add non-intrusive
        read-only diagnostic state on `window.__vnmSaveSyncDebug` if needed for
        tests, small and clean).
     2. Verify `renpy_get('config.savedir')` returns a string starting with
        `/home/web_user/.renpy/` (if pyapp `savedir` differs, e.g. different
        mount root in `config.savedir` — fix `save-sync.js` root handling to
        derive mount root from `IDBFS` mount table `FS.mounts` or config check
        tested on both shells, never hardcode blindly).
     3. Perform a real in-game save via `renpy_exec` (call `renpy.save("vnm_verify_1")`
        — check `renpy.save` signature in 7.6.3 `loadsave.py` vs 8.5.2 — engine
        API is `renpy.save(slotname)` — verify in tests), then `fs.syncfs(false, ...)`
        flush, assert `save-sync.js` uploaded snapshot bytes to local stub HTTP
        save API (for automated test use local stub API or compose API test
        container), wipe page reload fresh context with same test user/domain,
        verify restore puts file bytes back into IDBFS before Python starts
        (`Module.preInit` ordering) and save slot is loadable in game.
     4. Verify `py2` and `default` domains for same `(userId, gameId)` stay
        completely separate (write save A in `default`, save B in `py2`, confirm
        neither overwrites the other on disk and on stub server).
   - Handle pyapp IDBFS Emscripten version quirks (e.g. IndexedDB `version`
     upgrades between two different runtimes sharing origin DB names — because
     namespace includes domain and legacy `default` is only used by modern lane,
     `py2` domain gets its own IndexedDB database name `vnm-saves:...:py2` opened
     only by pyapp runtime → avoids cross-version IndexedDB schema upgrade
     conflicts between Emscripten versions!). **Important insight to highlight
     in implementation:** separate `py2` IDBFS database names also prevent
     pyapp's older Emscripten IDBFS code from trying to open/modify IndexedDB
     databases created by modern Emscripten with different internal store
     layout/version. Also namespace `py2` localStorage metadata keys in
     `save-sync.js` by `saveDomain` (currently `metaKey` in `localStorage`
     — check `metaKey` includes game/user only; append domain for non-default
     domains so metadata revisions don't cross-talk either!). Add that to Phase 0
     or Phase 4 task — put in Phase 0 `save-sync.js` task so it's atomic.

Gate P4:
- `py2-pyapp` lane builds synthetic test game via real `web_build` on 7.6.3 in
  builder container: `web_build` exit 0 (ZIP64 shim active), `game.zip` valid and
  contains `game/renpyweb_remote_files.txt` and `renpy/common/_audio.js`, externalized
  video exists under `game/...`.
- Playwright on staged `py2-pyapp` output: boots to script loop within timeout,
  `renpy.session['renderer']` in `('gl2', 'gles2')`, `webaudio.video_supported()`
  True, probe `Movie` `<video>` `currentTime` advances, canvas screenshot differs
  from pre-probe frame, zero Python tracebacks.
- Save-sync on pyapp: local save → stub/server upload → fresh browser context →
  IDBFS restore → load works; domain isolation verified.
- Python 2 compatibility verified for every overlay `.rpy` emitted on `py2-pyapp`.

Implementation notes (Phase 4 verified):
- `pyapp_shell/index_template.html` adds a Python 2.7-compatible pre-`bootstrap`
  hook around `renpy.bootstrap.bootstrap` that sets `renpy.config.savedir` to
  `/home/web_user/.renpy/<name>` before `main.py` computes it. Stock pyapp falls
  back to `/game/saves` (RAM-only MEMFS) when a game has no `config.save_directory`,
  outside the IDBFS mount. Placing `savedir` under `/home/web_user/.renpy/` keeps
  `save-sync.js` on its standard single-root contract on both lanes and namespaces
  IDBFS IndexedDB names per `saveDomain` (`default`, `py2`, `cand-<12hex>`), avoiding
  cross-Emscripten IndexedDB schema/version collisions.
- `RenPySDKManager.cached()` and `ensure()` treat 7.x SDKs as complete for web only
  when `web/index.js`, `web/index.wasm`, and `web/hash.txt` exist alongside the
  launcher/shell; `ensure()` repairs a partial `web/` in place from `renpy-<release>-web.zip`
  inside the existing SDK preparation Job (API `/sdk/status` then reports
  `cached: false` until repaired).
- `detect_renpy_version` accepts Python 2 string prefixes (`u'...'`, `ur'...'`).
- Gate P4 passed in real headless Chrome on locally staged builds:
  - Synthetic bundled 7.4.6 game with no `config.save_directory` and an unseparated
    `r"..."` speaker string auto-routed to `py2-pyapp` (pinned host 7.6.3 even when
    SDK target 7.4.11 was requested); `<video>` 1920×1080 `readyState 4` advanced
    and canvas frames changed; save uploaded only to `cand-<12hex>` domain (0 writes
    to `default`), IDBFS DB namespaced accordingly, and a fresh browser context
    restored the slot into `savedir` with `renpy.loadsave.can_load` True; `py2`
    domain on a production URL stayed isolated from both `default` and `cand-*`.
  - Unmodified Cult (bundled 7.4.x, 7,869 pre-parse normalizer rewrites) built on
    `py2-pyapp` with `offlineSupported: false`, 735 externalized videos, and
    `config_profile` restoring `search_prefixes = ['', 'images/']`. In Chrome it
    reached the command bridge in 7 s with 0 HTTP/console/page errors, played its
    own `Movie` `Animaciones/Adelanto1.webm` (the bare path that raised `IOError` on
    7.4.11) at 1920×1080 `readyState 4` advancing 15.2 s, and persisted a save only
    to the `py2` sidecar domain.

### Phase 5 — Playwright verifier, candidate lifecycle, auto-promotion & UI (Size L)

Goal: make verification and candidate evidence authoritative, and never
auto-destroy candidates.

Deliverables:
1. Verifier module `services/vnm-builder/src/playwright_verifier.py` using Python
   Playwright (check `services/vnm-builder/requirements.txt` — add pinned
   `playwright` package) and Chromium in builder image, with concurrency capped
   by env (`PLAYWRIGHT_CONCURRENCY=1` default) and local static server with Range
   support bound to `127.0.0.1` on an ephemeral port inside the builder container
   (no external network path, no Cloudflare/service-worker cache interference;
   exact same static file semantics verified with `Range` byte ranges for video).
   - Check `services/vnm-builder/Dockerfile` base image early (P0 task): install
     Python Playwright and Chromium (`playwright install --with-deps chromium`
     or pinned system Chromium package) with reproducible pinned version in
     `requirements.txt` and Dockerfile layer. Builder container size increases;
     no new public port or extra container is needed. Keep existing builder
     behavior unchanged when `WEB_PLAYWRIGHT_GATE=false`.
   - Playwright `browser.new_context(service_workers="block", viewport={"width": 1280, "height": 720})`
     so modern PWA service workers cannot serve stale cached assets from another
     candidate into verification. Context launched with args
     `['--autoplay-policy=no-user-gesture-required', '--use-gl=angle', '--use-angle=swiftshader', '--enable-webgl']`
     (same flags verified for WebGL video decode in research).
2. Probe implementation via `renpy_exec` (no label jumps, no URL-query overrides):
   - Shared JS helper in runner calls `window.renpy_exec(script)` and awaits its
     Promise with a per-call timeout (`Promise.race` + timer — on timeout record
     stall and keep browser context for screenshot/cleanup).
   - Boot wait: navigate to local server `http://127.0.0.1:<port>/index.html`
     (no `vnmUser`/`vnm-token` → `save-sync.js` early-returns and never contacts
     real save endpoints). Poll `renpy_exec` heartbeat until game loop responds
     (budget `bootTimeoutSec`, default 180s) with smaller timeout per probe call
     (e.g. 5s while booting, 15s once bridge is alive). Record `bootMs`.
     Capture `renpy.session.get('renderer')` and `webaudio.video_supported()`
     (via `import renpy.audio.webaudio as wa` on `renpy.emscripten`).
   - Construct and display probe `Movie` at runtime via `renpy_exec`: execute
     Python that builds `renpy.display.video.Movie(play=<relpath>, size=(640, 360), loop=True)`
     and passes it to `renpy.show_screen("_vnm_verify_movie_screen", m)`. `Movie`
     arguments (`play`, `size`, `loop`) are present in both 7.6.3 and 8.5.2
     `renpy/display/video.py` `Movie.__init__`. Choose `<relpath>` as a local
     `.webm` file found in overlay `game/` during staging (relative path to
     `game/` without `game/` prefix — verify loader resolution with the lane's
     `search_prefixes` profile; use path including `images/` subpath when present
     so lookup is unambiguous). If preflight finds zero local `.webm` files,
     mark `movieProbe.ran = false` and record reason (do not fail solely for lack
     of testable `.webm` unless game has only non-browser video codecs — report
     codec finding explicitly on card).
   - Passive probe screen `.rpy` (owned by verifier-support overlay plugin with
     `ownsOverlayFiles: ["game/_vnm_verify_screen.rpy"]`, `supportedLanes` both
     lanes, recorded in `pluginManifest` with `containsVerifierHook: true`):
     contains only `screen _vnm_verify_movie_screen(m): add m`. It has no label
     overrides, no URL checks, and is never shown during normal play — promoted
     production build is unaffected. Hide it after sampling via
     `renpy.hide_screen("_vnm_verify_movie_screen")` in cleanup.
   - Sample `<video>` elements 4 times over 6 seconds: check `src` (must include
     expected video path under `game/`), `readyState >= 2`, `videoWidth > 0`,
     `currentTime` advancing between samples (`timeAdvanced` = last - first > 0.5),
     `video.error is None`. Save canvas screenshots before and during probe and
     assert pixel difference between them (non-trivial frame change — use simple
     PNG byte difference plus average luma check via Python `Pillow` already used
     for build tooling, avoiding raw screenshot byte inequality false-positives
     from blinking cursor only — require video dimensions check as primary signal
     and screenshot as reviewable evidence).
   - Collect console/page errors (filter pyapp `Py_VerboseFlag` import traces
     matching `^#` or `^import <dotted> # `), HTTP responses with `status >= 400`
     (ignore `/favicon.ico`), and tracebacks. Write full JSON report and screenshots
     into candidate evidence directory; return concise summary for DB.

3. Candidate lifecycle & DB integration:
   - Normal Build request → creates candidate record immediately (`promoteOnPass`
     defaults `True` for normal Build clicks; manual lane/SDK override or explicit
     test-candidate intent defaults `promoteOnPass=False` with a visible checkbox
     in Build Options "Auto-promote if build and verification pass").
   - Failed `web_build`: candidate row updated with `buildStatus="failed"`,
     `buildFailureSummary`, `playwrightStatus="not-run"`; full log linked;
     candidate card remains visible in game modal's candidate list. Partial
     staging files are not auto-deleted (admin can clear/destroy explicitly).
   - Successful build, Playwright running: candidate card shows "Built ·
     Verifying…" and disables manual Promote until verification finishes
     (or requires explicit confirm — default disable for clarity).
   - Playwright failed: candidate row `playwrightStatus="failed"`, summary metrics
     + screenshots linked; not auto-promoted; candidate kept; admin can Re-run
     verification or Promote manually (confirm dialog "Verification failed —
     promote anyway?").
   - Playwright passed + `promoteOnPass=True`: API promotion path runs existing
     atomic `publish_build` semantics into production Web directory, updates game
     active web build pointer and `promotedAt` on candidate, and sets Gallery
     default launch mode to `Web` unless `launchModeManual` is true (admin's
     explicit `Native`/`Unplayable` lock respected). Coordinate filesystem swap
     and DB commit with idempotent startup reconciliation (check production build
     marker candidateId vs candidate DB `promotedAt` on API start).
4. UI updates (`services/vnm-ui` — Manager game modal & Build Options):
   - Candidate list in game modal rendered as wide, individually managed cards
     (building on v1.3 candidate cards; basic facts and results on card, full
     evidence in log/report links):
     - Candidate label + lane badge (`Modern Py3` vs `Py2 Native Runtime` — styled
       distinctly from Gallery blue/green Web/Native play badges).
     - Host SDK version text ("Built with SDK 7.6.3 · py2-pyapp lane" vs "Built
       with SDK 8.5.2 · py3-modern lane") and target type (`lane default` vs
       `admin override`).
     - Build result badge (Built ✓ / Build failed ✗) + Playwright badge
       (Verified ✓ / Verification failed ✗ / Verifying… / Not run) + concise
       facts (duration, externalized video count, size on disk, patches rev
       count, normalizer total rewrites). `saveDomain` isolation note for
       candidate test play ("Candidate saves isolated from production").
     - Expandable Playwright / failure details: failed check names, boot time,
       video time delta & resolution, first few console errors (bounded), error
       screenshot thumbnails, and link to full JSON report.
     - Full build log button (existing log viewer modal).
     - `notes` inline edit on card (admin forward-testing notes — reuses v1.3
       candidate notes support if present, else column added in Phase 0).
     - Actions: Test Play (enabled when `artifactsAvailable`), Promote (with
       explicit confirm if unverified/failed), Re-run Playwright, Destroy
       (confirmation modal: deletes candidate files and candidate sandbox
       `cand-*` saves; production build and production saves unaffected).
   - Build Options window: shows resolved lane preview from preflight
     `engineVersion` → Python major and lane default pinned SDK version, plus
     SDK cache status of that lane's host SDK (cached / missing → download job).
     Lane/SDK overrides placed under collapsed "Advanced lane override" with
     `promoteOnPass` defaulting to unchecked when override selected. Keep normal
     workflow one-click ("Start Build").

Tests & gates for Phase 5:
- API integration tests (fake/stub build & verifier results injected or run with
  fast tiny fixture): prove 4 outcome combinations:
  - build fail → candidate exists, not promoted, files not auto-deleted;
  - build pass + Playwright fail → candidate exists, artifacts kept, not
    auto-promoted, production build untouched;
  - build pass + Playwright pass + `promoteOnPass=True` → auto-promoted atomically,
    production pointer updated, prior build history record intact;
  - build pass + Playwright pass + `promoteOnPass=False` → candidate promoted
    only on manual Promote call.
- Reconciliation crash-recovery test (simulate marker without DB commit and vice
  versa → startup reconciliation yields consistent state).
- UI unit tests (`vitest`/existing UI test setup) + real Playwright end-to-end test
  of candidate card actions and Build Options default `promoteOnPass` behavior.

Implementation notes (Phase 5 verified):
- `playwright_verifier.py` uses Python Playwright `1.63.0` (aligned with UI's
  Playwright version) and Chromium installed into `PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright`
  (world-readable so `gosu $PUID` non-root users can launch it). Local static
  server binds `127.0.0.1` on an ephemeral port with byte-range support and runs
  in a thread; `service_workers="block"`; no `vnm-token` or real user save domain
  is used. Probe constructs `renpy.display.video.Movie` at runtime via `renpy_exec`
  (`ensure_channels()` + `play(None)`) — zero test-only `.rpy` files or labels are
  shipped into production builds (pipeline §Stage 7 preferred hygiene). Primary
  pass signal is `<video>` `videoWidth > 0`, `readyState >= 2`, `currentTime` delta
  `> 0.5s`, and `error === null`; screenshots are saved as reviewable evidence.
  Without local `.webm` assets `movieProbe` is `skipped` (`no-webm-assets`) rather
  than failing. Menu smoke includes an isolated local save roundtrip into
  `config.savedir` flushed via `FS.syncfs(false)`. Full `report.json` + PNG
  screenshots are written to `/web-builds/.vnm-evidence/<candidateId>/` — outside
  both build folders and nginx-served routes — and exposed only via admin API
  evidence endpoints. `PLAYWRIGHT_CONCURRENCY` (default 1) caps concurrent runs.
- When `WEB_PLAYWRIGHT_GATE=true` (default false):
  - API `POST /build` routes every slot request into candidate staging
    (`.vnm-candidates/<gameId>/<candidateId>`), so unverified builds never touch
    active production files or `Game.buildStatus`. `promoteOnPass` defaults to
    true for normal `auto`/`active` requests without explicit `lane` override and
    false for explicit `candidate` slot or explicit `lane` override.
  - Builder publishes staged output into the candidate directory, sends a
    `building` callback with `stage="verifying"` (candidate becomes
    `buildStatus: 'succeeded'`, `playwrightStatus: 'running'`, Test Play enabled),
    runs Playwright verification, and sends final `done` with `playwrightStatus`,
    `playwrightSummary`, and `videoExternalizedCount`. Failed `web_build` records
    a failed candidate card and never runs verification. Verifier exceptions map
    to `playwrightStatus: 'error'` without failing an already completed build.
  - API auto-promotes only when `playwrightStatus === 'passed'` and
    `promoteOnPass` is true, via `promoteCandidateOnce` (per-candidate async lock
    + fresh DB re-checks + `game.activeBuildJobId !== jobId` idempotency guard).
    Existing reversible `promoteCandidateBuild` swap preserves prior active files
    and leaves manual `Game.launchMode` unchanged. Promoted active `.vnm-build.json`
    carries `candidateId` and `lane` for startup reconciliation.
  - Manual `promote` returns `409 CANDIDATE_VERIFICATION_RUNNING` while
    verification is running. Candidate `verify` endpoint (admin) queues builder
    `/verify-candidate` re-verification and reports via
    `POST /internal/candidates/:candidateId/verification`. Candidate destroy
    (`DELETE`) is blocked while queued/building, deletes build files and the
    candidate's `cand-*` `SaveDomainSnapshot` rows (never `default`/`py2` saves),
    and keeps the retired record, label/notes/reason, logs, and evidence bundle.
  - Startup `reconcileCandidatePromotions` restores leftover
    `.vnm-staging/promote-<cid>` folders into missing active/candidate slots
    (never deleting build folders) and syncs `Game` pointers from active
    `.vnm-build.json` markers when disk swap completed before DB commit.
  - Auto lane routing: when `WEB_PLUGIN_REGISTRY` and `WEB_LANE_ROUTING` are on
    and no explicit lane is given, API inspects `gameVersion` and prepares pinned
    host SDK `7.6.3` via the SDK Job for `< 8.0` games so builder's `py2-pyapp`
    host lookup is satisfied. Build Options shows lane preview, pinned host SDK
    cache status, advanced lane override, and `promoteOnPass` checkbox (auto-default
    via `defaultPromoteOnPass` until manually touched). Candidate cards render
    lane badge (`Modern Py3` indigo / `Py2 Native Runtime` purple — distinct from
    Gallery Web blue/Native green badges), host SDK, build and Playwright badges,
    normalizer/video facts, sandbox save note, failure summary, expandable
    verification details, evidence report/screenshot modal, and independent
    Test Play / Re-run verify / Use for Web play / Remove files actions. Active
    card shows lane badge and online-only note; `Player.jsx` skips game-cache
    preparation when `activeWebOfflineSupported === false`.
- Verification run locally:
  - API: 147 tests (146 pass, 1 skip, 0 fail), including 4 candidate-verification
    integration tests covering the 4 outcome combinations, promote-during-verify
    block, re-run verify flow, evidence admin auth, sandbox save cleanup on
    destroy, 7.6.3 auto-host preparation, and idempotent crash reconciliation.
  - UI: 182 tests pass and `npm run build` succeeds.
  - Builder: 85 feature unit tests pass in a full dependency venv; real Python
    Playwright verifier passed in Chrome on staged pyapp build (`bootMs` ~3.2s,
    1080p Movie probe advancing 5.0s, local save roundtrip true) and modern 8.5.2
    build (`bootMs` ~3.1s, GL2 videoSupported, `movieProbe` cleanly skipped for
    zero `.webm`, local save roundtrip true); full `build_game` with
    `WEB_PLAYWRIGHT_GATE=true` and `candidate_id` completed in ~14s build + real
    Playwright pass, writing `.vnm-evidence/<cid>/report.json` + screenshots and
    sending `verifying` stage + `done` with `playwrightStatus: 'passed'`.

### Phase 6 — Monkeypatch screening in preflight & routing (Size M)

Deliverables:
1. `services/vnm-builder/src/monkeypatch_screen.py` implementing AST/token rules
   from pipeline §4 Stage 1:
   - Extract Python blocks from `.rpy` files using same indentation/triple-string
     state machine helpers as normalizer (share helper module
     `script_blocks.py` so Python-block extraction logic is written once and used
     by both normalizer and monkeypatch scanner — avoid two divergent Python
     block detectors!).
   - Analyze `.py` files under `game/` and `python:` block code via `ast.parse`
     with token fallback for Python 2-only syntax (token-level AST-like pattern
     on `tokenize` tokens for `setattr` / `.` assignment target chains).
   - Explicit allow rules to prevent false positives:
     - `config.foo = ...`, `gui.foo = ...` assignments: never flagged.
     - Standard `Character` subclass definitions (`class MyChar(Character):`) and
       `Displayable` subclasses implementing public `render`/`event` methods:
       level `review` at most (not `high-risk` merely for subclassing).
     - `renpy.register_statement` (creator-defined statements): category
       `custom-statement`, level `review`, records statement names — links to
       8.6 `strict_expression` / `rest()` concern on modern host.
   - Integrate into `scan_game_preflight` output: add `monkeypatchScreen` key
     alongside existing `checks` and `riskLevel` (additive JSON field in
     preflight result JSON — check DB column type storing preflight results:
     if JSON column, zero migration needed; schemaVersion bump from `1` to `2`
     with backward-compatible reader).
2. Routing & promotion guard integration:
   - `lane-router` consults `monkeypatchScreen.level` and `nativePlugins` counts:
     - `native-only` → candidate allowed on Web lane only as manual test
       (`promoteOnPass` forced False unless admin explicitly overrides with
       confirm), card shows "Native-only indicators detected (native plugins)".
     - `high-risk` monkeypatch → `promoteOnPass` defaults False and auto-promotion
       blocked unless explicit admin force-promote after inspection; card shows
       "Engine monkeypatch detected" badge + top findings (ruleId, symbol, file:line).
     - `none`/`review` → normal lane routing (still Playwright-gated).
   - Never claim monkeypatch screening proves a game is safe — it flags known
     risk classes from engine coupling; Playwright remains the behavioral gate.

Tests: synthetic Python blocks covering every rule (assignments to `renpy.audio.audio`
functions, `sys.meta_path` append, `__import__` assignment, `ctypes.CDLL`, `.pyd`
load, `setattr(renpy.core, ...)` vs benign `config.screen_width = 1920`,
`Character` subclass, `renpy.register_statement`), false-positive regression
fixtures with normal Ren'Py script code, API serialization tests.

**Phase 6 implementation & verification notes (complete):**
- `script_blocks.py` now exports `extract_python_block_spans` (exact physical
  start line numbers) and `extract_inline_python_expressions` (`$` statements
  and `define`/`default` RHS); `extract_python_blocks` delegates to the shared
  extractor so normalizer and screener never drift.
- `monkeypatch_screen.py` parses with `ast` and falls back to `tokenize` for
  Python 2-only syntax. Benign `config.*` / `gui.*` / `store.*` / `style.*` /
  `renpy.config` assignments, `Character` / public `Displayable` subclasses, and
  standard `renpy.*` API calls are unflagged. Engine module / bootstrap /
  import-hook / `emscripten` mutations are `high-risk`; `ctypes` library loads,
  `.pyd`/`.dll`/`.so` references, and `subprocess`/`os.system`/`spawn`/`exec`
  calls (plus `nativePlugins` count > 0) are `native-only`. Precedence:
  `native-only` > `high-risk` > `review` > `none`. Findings are capped at 200
  (`truncated` flag set, `totalFindings` always exact); `statementNames`
  collects `renpy.register_statement` names (capped at 64). Non-executing only.
- Preflight JSON `schemaVersion` bumped `1` → `2` (additive key
  `monkeypatchScreen`; all v1 keys unchanged). `.py` sources are gathered from
  loose files, overlays/patches, and `.rpa` archives. Stored in existing
  `Game.webPreflightJson` column — no DB migration needed.
- **Auto-promotion guard (stricter and simpler than per-request override):**
  `high-risk` and `native-only` results never auto-promote, even if a request
  passes `promoteOnPass: true`. `build.js` defaults `promoteOnPass` false in
  Build Options and disables the checkbox with a warning banner; the server
  independently enforces `monkeypatchBlocksAuto(game.webPreflightJson)` inside
  `autoPromoteIfEligible` (returns `{promoted: false, reason: 'monkeypatch-screen-blocked'}`).
  `review` / `none` games promote normally when the Playwright gate passes.
  The admin override path is explicit manual **Promote** on the candidate card
  after reviewing Playwright evidence and findings (and promoting to Web is a
  separate deliberate act from Gallery launch mode). Candidate Test Play is
  never blocked by screening level.
- UI: Build Status renders a screening banner with native/high-risk badges and
  top findings (`ruleId`, `symbol`, `file:line`) plus a promote-dialog warning;
  Build Options disables `promoteOnPass` with an inline explanation; Preflight
  summary shows screening level and top findings.
- Verification: API 149 tests (148 pass, 1 host symlink skip); builder 37 tests
  across monkeypatch/preflight/normalizer (1 skip); UI 185 tests pass and
  production Vite build passes. Read-only real-data false-positive check on
  five local catalog games (AC, LI, Cult, plus two additional era-mixed titles,
  scanning loose + `.rpa` `.rpy`/`.py` via full preflight) reported
  `level: "none"`, `totalFindings: 0` on all five — zero false positives.

### Phase 7 — Staged rollout, catalog validation, and 8.6.2 host parity (Size M–L)

Rollout sequence on owner's test server (owner runs deploy pulls manually — we
never touch production containers without explicit instruction):

1. **Step A — Deploy with feature flags in advisory/dark mode first:**
   - `WEB_PLUGIN_REGISTRY=true`, `WEB_TEMPLATE_SHELL_HOOKS=true` (after verifying
     pristine SDK repair in staging compose),
     `WEB_LANE_ROUTING=false` (all builds still run on 8.5.2 `py3-modern` lane),
     `WEB_PLAYWRIGHT_GATE=true`, `WEB_AUTO_PROMOTE_REQUIRES_PASS=false` initially
     (Playwright runs and records results on candidate cards without blocking
     auto-promotion for first soak) — lets owner compare Playwright verdicts
     against their own manual play on a handful of games before letting it gate
     auto-promotion. Then turn `WEB_AUTO_PROMOTE_REQUIRES_PASS=true`.
2. **Step B — Enable Py2 lane routing (`WEB_LANE_ROUTING=true`) for new builds:**
   - Py2 games imported or rebuilt go to `py2-pyapp` lane by default (candidate
     build → Playwright → auto-promote on double pass).
   - Existing already-promoted Web builds in production are **not** rebuilt
     automatically on deploy (no surprise multi-hour mass rebuild or save churn).
     Owner chooses specific games to rebuild on their best lane from Manager.
3. **Step C — Catalog validation matrix (run locally or on test server, records
   evidence, never public GitHub game titles — use codenames on GitHub issues):**
   - Select a stratified local sample across eras (e.g. 7.4–7.5 Py2 games with
     `.rpy` scripts, `.rpyc`-only Py2 games, 7.6–7.8 Py2 games, 8.0–8.4 Py3 games,
     8.5–8.6 Py3 games, one or two known monkeypatch/heavy-API games to confirm
     screening labels them rather than pretending to fix them).
   - For each sample, build on recommended lane and record: `web_build` time & rc,
     normalizer rewrites by rule ID, applied/skipped plugins, Playwright check
     metrics, manual admin spot-check notes. Feed results back into:
     - Allowlist of `config-defaults-profile` keys (only add keys with engine
       `config.py` source diff justification, never game-specific keys).
     - Candidate `defaultEnabled` for plugins on lanes (only promote a plugin to
       `py2-pyapp` `supportedLanes` after Py2 compile + runtime test passes).
   - Adjust rules only via new versioned rule IDs + synthetic fixtures derived
     from engine source (`NORMALIZER_VERSION` bump recorded on new candidates).
4. **Step D — 8.6.2 host parity (separate workstream after lanes stabilize):**
   - Diff ledger from `8.5.2` → `8.6.2` on `renpy/lexer.py`, `parser.py`,
     `config.py`, `ast.py`, `savelocation.py`, `audio/webaudio.py`, `web.rpy`, and
     `-web.zip` shell DOM/JS IDs (`renpy-pre.js` DOM IDs list, `presplashEnd`,
     `Module` initialization, `service-worker.js` format).
   - Validate `modern-startup-scheduler` compatibility with 8.6.2 `renpy.js` /
     `renpy-pre.js`: it is fingerprint-locked to 8.5.2, so on 8.6.2 it will either
     be re-derived from 8.6.2 engine source (own versioned fingerprint profile in
     its plugin, tested independently) or cleanly skipped until ported — never
     run half-matched.
   - Verify `py_compile` / `PyExpr` behavior on 8.6.2 (`renpy/ast.py` `PyCode`
     serialization and `strict_expression` default) via host differential tests.
   - Only after explicit owner go/no-go on parity report: add 8.6.2 as selectable
     pinned host version on `py3-modern` lane (lane config `defaultHostSdk` change
     controlled by setting/env default so cutover is one config flip and rollback
     is flipping back to `8.5.2.26010301`).

**Phase 7 implementation & verification notes (complete within repo boundary; server
deploy/soak runs are owner-executed):**
- **Lane host pinning fix (real bug caught in Phase 7 audit):** previously
  `py3-modern` in plugin mode used `sdk_target` (game target/policy SDK, e.g.
  `7.4.11` or `8.2.0`) instead of its pinned lane host `8.5.2`, and an explicit
  `py3-modern` override on a `<8.0` game caused API to prepare `7.6.3` via SDK job.
  Fixed: in `plugin_mode`, builder pins `lane_host_release(effective_lane)` for both
  lanes; API `build.js` resolves `effectiveLane` (`requestedLane` → lane router
  default when `laneRouting` on → `py3-modern` in plugin mode) and passes that exact
  lane in `jobInput.lane` and candidate row `lane`/`hostSdkVersion`. API prepares the
  matching host release via dedicated SDK Job. Legacy non-plugin builds are unchanged.
- **`PY3_MODERN_HOST_SDK` cutover knob (implemented):** exact `major.minor.patch`
  release, default `8.5.2`, validated in Python (`lanes.py`) and normalized in JS
  (`featureFlags.js`), wired through `compose.yml` to both services and shown in
  Build Options lane preview/host cache status. Flipping back to `8.5.2` is the
  one-flip rollback.
- **Flag coherence guard:** `WEB_PLUGIN_REGISTRY` and `WEB_TEMPLATE_SHELL_HOOKS`
  must match. Enforced fail-closed in builder `lifespan` startup, `build_game`
  (`failure_stage="config-flags"`), and API `/build` (`409 FLAG_MISMATCH`);
  `py2-pyapp` override with plugin registry off returns `400 LANE_REQUIRES_PLUGIN_REGISTRY`.
- **Plugin mapping audit:** `live2d_support` intentionally remains a core overlay
  materialization step (`sdk_manager.prepare_live2d_support`), documented in
  pipeline §6.5 with rationale (works identically with flags off, not an optional
  optimization, never double-applied). Exact registry manifest IDs documented for
  `plugin_overrides` (underscore IDs, unknown keys ignored). `live2d_support` never
  double-runs; plugin mode runs it once in core before overlay plugins.
- **Catalog validation matrix tool (`src/catalog_matrix.py`):** codename-safe JSON +
  Markdown reports; read-only static mode (preflight `schemaVersion: 2`, disposable
  overlay normalizer dry-run with exact `byRule` counts, plugin `select_and_plan`
  with skip reasons, lane/host resolution); optional `--build` mode inside Linux
  builder container using a private temp `web_builds_path` and in-process stubbed
  API callback (zero DB rows, zero HTTP to `vnm-api`, never touches production
  `/web-builds` slots) with Playwright gate integration. Windows non-privileged
  hosts use a `.rpy`/`.rpa`-only copy/hardlink overlay fallback. Source immutability
  and path/title non-leakage covered by unit tests. Real read-only run on 5 local
  games succeeded: in lane mode AC (7.4.4) and Cult (7.4.6) routed `py2-pyapp`
  host `7.6.3` (Cult normalizer dry-run measured 7,869 speaker/colon rewrites);
  LI and two `.rpa`-only/unknown-version samples reported unknown engine version
  and defaulted to `py3-modern` host `8.5.2` (all MP screen `none` / 0 findings).
- **8.6.2 parity ledger (`docs/web-builder-862-parity.md`):** computed directly from
  tag `8.5.2.26010301` vs `8.6.2.26112614` sources and official `8.6.2` web zip.
  Upstream `index.html` and `service-worker.js` are byte-identical; `renpy-pre.js`
  uses the exact same 13 DOM IDs; `PyExpr` pickle tuple unchanged (`PY_STRICT=0x80`
  packed in `py` byte); `web_build` `'video -'` externalization format unchanged.
  On 8.6.2 `select_and_plan`, `modern_startup_scheduler` and `lazy_saves` cleanly
  skip with `host-fingerprint-mismatch` (never half-patch). Main behavioral risk is
  new `Lexer.strict_expression=True` default (load-time expression syntax errors).
  Owner approved `8.6.2` default host cutover (2026-12-30): `py3-modern` default pin is now
  `8.6.2` (`PY3_MODERN_HOST_SDK` still overrides / rolls back), with preflight + API +
  builder guards refusing Py3 games whose engine or `.rpyc` AST exceeds the pinned host.
  See `docs/web-builder-862-parity.md` §6.
- **Operator runbook & verification:** full staged rollout/rollback procedures,
  manifest format, container commands, and post-`v1.3.0` rollback caveats in
  `docs/web-builder-rollout.md`. Prisma migration SQL contains no `;` in comments.
- **Phase 7 test evidence:** API `node --test test/*.test.js` 153 tests (152 pass,
  1 Windows symlink skip, 0 fail); UI 185/185 pass and production `vite build` OK;
  builder non-POSIX module suite 130 tests OK (4 optional skips; full discovery's
  22 non-passing tests are all confirmed Windows host environment-only cases:
  8 `os.sched_getaffinity`, 4 symlink privilege `WinError 1314`, 6 shell launcher
  `WinError 2`, 4 `renpy.sh` `WinError 193`); `docker compose config` passes;
  rollback verification script passes (`v1.3.0` Prisma client reads/writes migrated
  DB cleanly and ignores sidecar tables).

**Field-test fixes from owner's first server run (branch PR feedback):**
- **Promotion slot metadata contamination fixed:** promotion swaps folders and
  keeps candidate row ID bound to candidate directory (slot-handle model), so
  after promotion that row describes the displaced previous build. Previously
  `hostSdkVersion`, `playwrightStatus`, and `playwrightSummary` from the promoted
  build stayed attached to the displaced build's files (making a 7.4.11 card
  display 7.6.3 / Verified ✓ and launch 7.4.11 on Test Play). Fixed to reset all
  verification fields and set `hostSdkVersion`/`lane` from pre-swap marker. Startup
  reconciliation repairs pre-fix mixed rows idempotently and reads
  `offlineSupported` from active marker.
- **Evidence bundle access:** builder now normalizes shared permissions on
  `.vnm-evidence/<candidateId>` (root builder vs non-root API); API distinguishes
  ENOENT (404 with expected relative path) from read errors (500 with real error
  code); evidence modal displays server error message instead of generic
  "verification may not have run". Active card can open promoted build's evidence
  via marker `candidateId`.
- **Active card + plugin visibility + wide candidate cards:** active card shows
  full `hostSdkVersion`, its own Verified/Playwright badge and verification details
  (read from active `.vnm-build.json` marker exposed on detail API — no schema
  change); both active and candidate cards list applied plugins (plus expandable
  skipped reasons from `pluginSummary`). Candidate cards now use full-width stacked
  content with action buttons in a bottom row instead of a squeezed left column.
- **Auto-promote default policy updated (owner decision):** `promoteOnPass` now
  defaults **false whenever an active web build is already present** (in addition
  to candidate slot, explicit lane override, monkeypatch block, or gate off); it
  defaults true only for a first build with no active artifact. Server and UI use
  the same rule; explicit checkbox opt-in still promotes.
- **Legacy SDK dropdown and preflight/lint lane host alignment:** Build Options
  hides `<GameSdkStatus>` when `pluginRegistry` is on (lane host is pinned; lane
  preview shows host SDK + cache status and points to Dashboard SDK section).
  Preflight and engine lint now resolve their target SDK via `lane_scan_target_override`
  (lane host release in plugin lane mode, legacy target override otherwise), so
  preflight `targetRelease` and video `strippedCount` checks and lint SDK match the
  lane build's actual compile host.
- **Target-SDK lint section hidden in plugin mode:** Build Options still shows
  static preflight findings and monkeypatch/OS screening, but hides the
  Target-SDK lint runner UI when `pluginRegistry` is on (`WebPreflight` receives
  `pluginMode`). Lane builds already run compile-time script compilation on the
  pinned lane host and Playwright post-build verification; the backend lint
  route remains available and lane-host-aware for API callers.
- **Plugin portability & multi-build roadmap:** external `apiVersion: 2` plugin
  contract and phased Plugin Manager plan are specified in
  `docs/web-builder-plugin-contract.md` (tracked in GitHub issue #28). Multiple
  playable build variants with explicit save-domain/save-sync design are tracked
  in GitHub issue #27.

## 4. Rollback playbook (for each cutover step)

| Failure scenario | Rollback action | Why it is safe |
| --- | --- | --- |
| New plugin refactor or template regression on `py3-modern` | Set flags `WEB_PLUGIN_REGISTRY=false` **and** `WEB_TEMPLATE_SHELL_HOOKS=false` **together** in `.env` and recreate `vnm-api` and `vnm-builder` containers | Legacy code path retained during cutover release; legacy `docker-entrypoint.sh` path re-applies `index_mod.html` to `/renpy-sdk/web` (v1.3 behavior) without DB downgrade. Mismatched pairs are refused by API `/build` (`409 FLAG_MISMATCH`) and builder startup/build (`config-flags`) so half-legacy shells cannot be produced |
| Py2 lane builds failing on catalog broadly | Set `WEB_LANE_ROUTING=false` | New builds use prior SDK policy; previously promoted Py2 builds and candidate records remain intact and playable; no production rows deleted |
| Playwright gate false-negatives blocking good builds | Set `WEB_AUTO_PROMOTE_REQUIRES_PASS=false` (keeps verification running for evidence, restores auto-promote on build pass) or `WEB_PLAYWRIGHT_GATE=false` | Instant policy rollback via env without schema change |
| Full application rollback to previous release tag | Switch `main`/image tags back to previous release and `docker compose up -d --build` | P0 migrations are additive; non-default saves live in separate storage prefixes/sidecar namespace; legacy save tables and `/renpy-sdk` layout untouched; candidates from new schema are ignored or listed gracefully by v1.3 code (verified in P0 rollback drill) |

## 5. Test strategy summary (all layers)

1. **Unit tests (Python `unittest`/`pytest` matching repo conventions — check
   `services/vnm-builder/tests/` and `services/vnm-api` test runner first):**
   - Normalizer state machine, rules, invariants, idempotency, newline/BOM handling.
   - Config profile literal reader (malformed/Py2 `config.py` lines skipped safely,
     literal lists parsed, dynamic expressions skipped).
   - Plugin manifest schema, registry planning (lanes, host versions, fingerprints,
     requires, conflicts, priorities), file ownership enforcement, failure
     propagation.
   - Monkeypatch scanner AST/token classifications and false-positive cases.
   - `compatibility.py` ZIP64 shim wrapper behavior and restoration in `finally`.
2. **Engine differential tests (real pinned SDKs, run in builder test image):**
   - `renpy compile` / parse tests on 7.6.3 and 8.5.2 hosts for normalized `.rpy`
     fixtures and all emitted plugin/shim `.rpy` files (verifies Py2 and Py3
     syntax compatibility of every generated `.rpy`).
3. **API & worker integration tests:**
   - Candidate lifecycle state machine and no-auto-delete guarantees.
   - Save-domain isolation and legacy compatibility; rollback drill against
     previous release schema/code.
4. **Real browser Playwright tests (headless Chrome, SwiftShader WebGL2 flags and
   autoplay flag matching our verified research setup):**
   - Modern `py3-modern` lane staged build: boot, `presplashEnd` hides presplash,
     `renpy_exec` heartbeat, movie probe `<video>` progression, IDBFS save-sync
     namespace isolation.
   - Pyapp `py2-pyapp` lane staged build: same plus `Module.preInit` survival,
     verbose-import console filtering, renderer `'gles2'`, video `<video>` decode,
     full server save upload/restore roundtrip.
5. **UI tests:** candidate card badges, actions, confirmation dialogs, `promoteOnPass`
   default behavior in Build Options, Gallery launch-mode manual lock behavior.

## 6. Open decisions (with recommended defaults for owner sign-off)

1. **Default routing of all `7.x` Python 2 games to `py2-pyapp` (7.6.3 pyapp)**
   instead of trying 8.5.2 first.
   - Recommendation: Yes. Avoids Python 2→3 semantic drift and native `<video>`
     bridge is already proven on 7.6.3.
2. **Offline caching on `py2-pyapp` lane in v1:** record `offlineSupported: false`
   and support online web play + server save-sync first (offline plugin for pyapp
   deferred).
   - Recommendation: Yes as explicit v1 scope boundary — candidate card and
     Player UI must read `offlineSupported` and not offer offline caching button
     for builds with `offlineSupported == false`.
3. **Candidate Test Play save sandbox (`cand-xxxxxxxxxxxx` domain per candidate)**
   instead of sharing production `(userId, gameId)` saves.
   - Recommendation: Yes. Eliminates cross-build `409 SAVE_BUILD_CHANGED` errors
     and prevents admin tests on Py2/other SDK candidates from corrupting
     production saves. Production saves remain untouched unless admin explicitly
     promotes a candidate and plays production mode.
4. **Sidecar / path-prefix isolation for non-default save domains** (`py2` and
   `cand-*`) so legacy save tables/keys remain byte-compatible for rollback.
   - Recommendation: Yes. Makes rollback to `v1.3.0` safe without DB downgrade.
5. **Plugin execution error policy:** planned lane/host incompatibility skips
   optional plugins cleanly (`status: "skipped"`, shown on card), but a plugin
   selected to run that throws an error **fails the candidate build** rather than
   continuing half-shimmed.
   - Recommendation: Yes — half-shimmed builds violate "don't break each other"
     and produce misleading build-passing candidates.
6. **8.6.2 host upgrade timing:** defer host switch on `py3-modern` until after
   lane pipeline + plugins + Playwright gate are proven on 8.5.2 and 7.6.3.
   - Recommendation: Yes — keeps two independent variables (lane architecture vs
     host engine version) from changing simultaneously.
