# Host SDK 8.6.2 parity ledger (`py3-modern` lane)

Status: **cutover enabled — `py3-modern` default host is now `8.6.2`** (owner go-ahead 2026-12-30; rollback via `PY3_MODERN_HOST_SDK=8.5.2`).

This ledger is derived from Ren'Py engine source tags `8.5.2.26010301` and
`8.6.2.26112614` (public `renpy/renpy` GitHub tags) plus the official web runtime
archives `renpy-8.5.2-web.zip` and `renpy-8.6.2-web.zip` from `renpy.org`.
It does not derive conclusions from individual game anecdotes.

## 1. One-flip host cutover and rollback knob (implemented)

In plugin mode (`WEB_PLUGIN_REGISTRY=true` and `WEB_TEMPLATE_SHELL_HOOKS=true` —
these two flags are a matched pair and must always match), the `py3-modern` lane
pins its build host SDK to:

- default: `8.6.2` (`DEFAULT_PY3_MODERN_HOST_RELEASE` in `lanes.py`, full version `8.6.2.26112614`,
  staged into managed `.vnm-sdk-versions/8.6.2` via SDK Job; pristine `/renpy-sdk` default SDK
  is not replaced);
- override: `PY3_MODERN_HOST_SDK=<major.minor.patch>` (wired to both `vnm-api` and
  `vnm-builder` in `compose.yml`).

How it works end to end:

1. API `POST /build/:gameId` computes `effectiveLane` and requests the lane host
   target (`flags.py3ModernHostSdk`) from `prepareGameSdk` / `gameSdkStatus`.
   If that host SDK is not yet cached in the managed `.vnm-sdk-versions` store,
   a **dedicated SDK preparation Job** downloads and stages it (pristine
   `/renpy-sdk` `8.5.2` is never replaced or overwritten).
2. `jobInput.lane` carries the resolved lane explicitly so API and builder cannot
   disagree on routing (even when `engineVersion` is unknown or `laneRouting` is off).
3. Builder `build_game` in plugin mode calls `lane_host_release(effective_lane)`
   for **both** lanes: `py2-pyapp` → `7.6.3` (fixed pyapp runtime), `py3-modern` →
   `lane_host_release('py3-modern')`. Legacy non-plugin mode keeps the existing
   per-game/policy SDK target selection.
4. **Rollback of host is one env flip to `PY3_MODERN_HOST_SDK=8.5.2`** (or removing
   the line from `.env`) and recreating `vnm-api` + `vnm-builder`. No database
   change, no active web build rebuilt automatically, and any candidate built on
   `8.6.2` keeps its recorded `hostSdkVersion` and lane metadata.

## 2. Plugin gate matrix on real 8.5.2 vs 8.6.2 trees (verified by running `select_and_plan`)

Ran production `discover_plugins()` + `select_and_plan` (including plugin `check(ctx)`)
against an SDK 8.5.2 tree and an assembled SDK 8.6.2 tree (`renpy/` files from the
`8.6.2.26112614` tag and `web/` files from `renpy-8.6.2-web.zip`), lane `py3-modern`:

| Plugin | 8.5.2 result | 8.6.2 result | Cutover note |
| --- | --- | --- | --- |
| `modern_shell` (required) | selected | selected | Template DOM check passes (see §4); needs live Chrome boot check before go. |
| `modern_startup_scheduler` | selected | **skipped** `host-fingerprint-mismatch` | Clean skip — never half-patches `renpy.js`/`renpy-pre.js`. Port SHA pins + scheduler token if startup yield is wanted on 8.6.2. |
| `lazy_saves` | selected | **skipped** `host-fingerprint-mismatch` | Clean skip — falls back to complete hydration save flow. Re-derive `loadsave`/`savelocation` adapter boundaries and SHA pins for 8.6.2 to restore lazy hydration. |
| `modern_offline_manifest` | selected | selected | Host-agnostic staged inventory writer; `service-worker.js` is byte-identical (see §4). |
| `config_profile` | selected | selected | Allowlist currently `("search_prefixes",)`; guarded literal comparison against host `config.py` at build time. |
| `legacy_urlopen` | selected | selected | Host-agnostic import adaptation (`urllib2` → `urllib.request` on `py3` hosts). |
| `progressive_policy` | selected | selected | Writes explicit `progressive_download.txt` overlay rules. |
| `save_metadata` | selected | selected | Py2/Py3-compatible overlay metadata script; works on both. |
| `pyapp_shell` | skipped (`lane-incompatible`) | skipped (`lane-incompatible`) | Only on `py2-pyapp`. |

Net effect: on 8.6.2 today, builds stay on the standard (non-scheduler) startup and
full-hydration saves. That is safe but loses two performance optimizations until
re-pinned — an explicit trade-off for the owner go/no-go.

## 3. Engine source diff ledger (`8.5.2.26010301` → `8.6.2.26112614`)

Line counts are diff insertions/deletions computed with `difflib` on tag sources:

| File | Diff (+/−) | What changed (source-verified) | Impact on `py3-modern` |
| --- | --- | --- | --- |
| `renpy/lexer.py` | +512/−375 | Adds `strict_expression: bool = True` on `Lexer` (`__init__` and class default for older pickled lexers); `strict` arg on `PyExpr` creation (`None` → lexer's `strict_expression`); parser sub-blocks always parse strictly ("Ren'Py statements are always checked strictly, even inside a lenient creator-defined statement"); `expect` / subparse updates. | **Largest grammar/runtime semantic change.** Fresh `.rpy` parsed on 8.6.2 reports expression syntax errors at **script load** rather than deferred evaluation. Custom creator-defined statements (`renpy.register_statement`) with `rest()` / subparse expressions are affected (`monkeypatchScreen.statementNames` surfaces these). Our `N1` speaker spacing and `N2` colon rules should be re-checked against the new `lexer.py` on a stratified sample. |
| `renpy/astsupport.pyx` (`PyExpr`) | small (`pyx` 5555→5637 bytes) | Adds `PY_STRICT = 0x80` flag bit stored in high bit of `py` unsigned char (`py` low bits = python version 2 or 3, masked via `py & ~PY_STRICT`); adds `.strict` property; `make_pyexpr(..., strict: bool = False)`; removes unused `checkpoint`/`revert` helpers. | **Pickle format unchanged**: `__reduce__` still returns `(PyExpr, (str, filename, linenumber, py, hashcode, column))`. Old 8.5.2 `py=3` pickles have `PY_STRICT` unset → load as lenient (`strict=False`). Builder never calls removed `PyExpr.checkpoint`/`revert`. |
| `renpy/parser.py` | +82/−72 | Strictness propagation into sub-parse lexer instances; small parser cleanups. | Re-parse fresh on host; verify custom statement `rest()` behavior in live build tests. |
| `renpy/ast.py` | +94/−18 | `PyCode` class itself is **byte-identical**; changes are `Python`/expression AST strict handling and node updates. | Compiled AST structure compatible; host recompiles overlay scripts anyway. |
| `renpy/python.py` | +282/−289 | `CompileCache` class consolidated here; `py_compile` positional signature unchanged (`source, mode, filename, lineno, ast_node, cache, py, hashcode, column`); Python 2 compatibility cleanup in places. | No builder call signature breakage (`py3-modern` plugins don't call `py_compile` directly). |
| `renpy/script.py` | +130/−161 | `BYTECODE_VERSION` module constant removed (bytecode cache handled via `renpy.python.CompileCache.BYTECODE_FILE`); `.rpyc` payload still written via `write_rpyc_data(..., 1, ...)` and slot `2`. | Host compiles fresh scripts into overlay staging; cross-version `.rpyc` cache reuse is not relied upon. |
| `renpy/savelocation.py` | +129/−31 | Location implementation updates; SHA differs from pinned lazy-save fingerprint. | `lazy_saves` cleanly skips (see §2); save-sync bridge must be smoke-tested (save directory report + slot roundtrip). |
| `renpy/loadsave.py` | +109/−13 | Save/load internals updated; SHA differs from pinned fingerprint. | `lazy_saves` skips cleanly; `save_metadata` directory mapping and `save-sync.js` still apply — verify in Chrome. |
| `renpy/config.py` | +161/−19 | New config options / assignments (mostly conditional blocks); literal `config.*` defaults extracted via AST showed **0 literal default value changes** across identical keys (allowlist key `search_prefixes` not a literal top-level change; host `config.py` still defines its default). | `config_profile` guarded comparison compares bundled `config.py` vs host `config.py` at build time — safe. |
| `renpy/audio/webaudio.py` | +60/−11 | Web audio channel updates. | `<video>` browser bridge still present; `modern_shell` script load order unchanged. Re-verify `videoSupported` + `movieProbe` in Playwright gate. |
| `renpy/display/video.py` | +135/−65 | Movie/display video changes. | Host engine supplies its own `Movie`; builder probe injects runtime probe via `renpy_exec` (no game `.rpy` shipped). Verify on 8.6.2 in Playwright gate. |
| `launcher/game/web.rpy` | +91/−53 | Refactors image placeholder generation to `io.BytesIO` (no `tempfile` dir); `json` PWA manifest handling updates; Wavedash platform export support added (`wavedash_id` — not used by standard web build); `write_rpyc` / build flow same. **`ProgressiveFilter` and `renpyweb_remote_files.txt` unchanged in format.** | Externalized video format identical: `'video -'` entries in `game/renpyweb_remote_files.txt` for extensions `('.ogv', '.webm', '.mp4', '.mkv', '.avi')`. Default `progressive_download.txt` rule content identical (indentation only). |

## 4. Shell, DOM, and service-worker parity (verified against release web files)

Comparing `8.5.2` SDK `web/` files against extracted `renpy-8.6.2-web.zip`:

- **Upstream `web/index.html` is byte-identical** (`+0/−0`): script load order is still
  `<script src="renpy-pre.js">` then `<script async type="text/javascript" src="renpy.js">`.
- **`web/service-worker.js` is byte-identical** (2,573 bytes in both; `cacheName =
  'renpy-web-game'`). VNoctis offline inventory + offline flow assumptions are unchanged.
- **`renpy-pre.js` DOM ID contract is unchanged**: all **13** `getElementById('...')`
  IDs present in 8.5.2 are the exact same set in 8.6.2 (0 removed, 0 added). Every
  DOM ID in `modern_shell/index_template.html` that 8.5.2 `renpy-pre.js` references
  still exists in 8.6.2 `renpy-pre.js`, and `window.presplashEnd` is still defined
  by `renpy-pre.js`.
- **Scheduler hash pins**: `startup_web.FINGERPRINTS` (`renpy.js`, `renpy-pre.js`)
  and `startup.SCREEN_SHA256` match 8.5.2 and do not match 8.6.2 (verified by
  `select_and_plan` skip reason `host-fingerprint-mismatch`). Re-deriving scheduler
  on 8.6.2 requires re-locating the `_emscripten_sleep` string and checking
  `Module.preInit`/`presplashEnd` flow against 8.6.2 `renpy.js` — separate task.

## 5. Verdict and checklist before enabling `PY3_MODERN_HOST_SDK=8.6.2`

Static parity is **more favorable than expected** (upstream shell HTML and service
worker identical, DOM IDs unchanged, `PyExpr` pickle unchanged, `web_build`
externalization format unchanged). The real risks are behavioral, not packaging:

1. `strict_expression=True` load-time strictness on older Py3 games that relied on
   lazy expression syntax acceptance (and creator-defined statement `rest()` cases).
2. Loss of `modern_startup_scheduler` and `lazy_saves` unless re-pinned for 8.6.2
   (both are optional optimizations; clean skip verified).

Required before owner go on flipping the lane default:

1. Run real 8.6.2 host builds on a stratified local sample (e.g. 8.0–8.4 and 8.5–8.6
   cohorts, plus at least one creator-defined statement game) using candidate
   slots with `WEB_PLAYWRIGHT_GATE=true` (builds route to candidate staging; nothing
   auto-overwrites production until verification passes and promotion policy allows).
2. Record `web_build` rc/time, normalizer rewrites by rule, plugin skips, and
   Playwright checks (`boot`, `scriptEntry`, `videoSupported`, `movieProbe`,
   `menuSmoke`) + manual admin spot-check of save slot roundtrip and save-sync.
   Use `catalog_matrix.py` (see `docs/web-builder-rollout.md`) to capture results.
3. Decide whether to re-pin `lazy_saves` (recommended — save UX matters on large
   catalogs) and whether to re-derive `modern_startup_scheduler` (optional).
4. Only then flip `PY3_MODERN_HOST_SDK=8.6.2` in `.env` for a soak window. Rollback
   at any time is `PY3_MODERN_HOST_SDK=8.5.2` and recreating `vnm-api` + `vnm-builder`.

## 6. Host policy and `.rpyc` guards at 8.6.2 cutover (owner-approved policy)

Policy summary (plugin lane mode):

- **Py2 games → `py2-pyapp` lane, pinned host `7.6.3`** (mileage varies by game; preflight
  flags OS/stdlib risks and Playwright gate verifies boot/menu/video/save).
- **Py3 games with engine release `<=` pinned `py3-modern` host** (default `8.6.2`) → build
  on that pinned host SDK and **use their existing `.rpyc`** (no `--compile` flag and no
  forced deletion of `.rpyc`; mixed `.rpy`+`.rpyc` pairs use Ren'Py's own `RPYC_MAGIC`
  MD5 source fallback when digests differ).
- **Py3 games with engine release `>` pinned `py3-modern` host** (e.g. future `8.7.x` on
  `8.6.2` host) → **refused up front, never built on an older host**:
  - Preflight (`scan_game_preflight`) returns `buildBlocked: true` with finding
    `py3-host-below-game-engine` and `riskLevel: "incompatible"`.
  - API `POST /build/:gameId` returns `409` with `code: "PY3_HOST_BELOW_GAME_ENGINE"`
    **before** queuing an SDK preparation Job or Build Job.
  - Builder `build_game` also refuses before SDK selection (`failure_stage="host-sdk-guard"`).
  - Lifting the cap is explicit: set `PY3_MODERN_HOST_SDK` to a newer compatible release
    (`major.minor.patch`) and let its SDK Job cache it. Build Options shows the refusal
    banner and disables Start Build while a game exceeds the selected host.
  - **Per-game host selection (implemented):** manual `hostRelease` override (`8.5.2` or
    `8.6.2`) > preflight Auto host (`laneResolution.autoHostRelease`) > `PY3_MODERN_HOST_SDK`.
    Auto host detects Python-keyword character/speaker names (e.g. `define class = ...`
    followed by `class "..."` say lines, which fail 8.6.2 strict `PyExpr` precompilation on
    source re-parse) via pure `tokenize` scanning in `keyword_speaker.py`, so preflight
    targets `8.5.2` upfront and Build Options shows `8.5.2 (auto from preflight)` plus a
    manual Host SDK override dropdown. An uncached override queues the SDK download Job
    first. Safety-net fallback: Auto builds on `py3-modern` (`allowHostFallback=true`) that
    fail `web_build` with a `SyntaxError` retry once on cached `8.5.2` when the game engine
    is `<= 8.5.2`; explicit overrides never auto-fallback. Both `py3HostBlocksGame` and
    `.rpyc` `hostCompatible` guards still run against the resolved host.
- **Non-executing `.rpyc` AST/pickle fingerprint** (`src/rpyc_ast.py`, `checks.rpycAst`):
  - Inspects loose `game/` `.rpyc`, `.rpa` archive entries, and enabled patch scripts via
    `pickletools.genops` stack modeling (never imports game classes or executes code).
    Bounded zlib decompression, strided sample of up to 500 scripts and a 3M-opcode budget;
    `maxProtocol` read O(1) from each slot's `PROTO` header.
  - Reports `compiledOnlyCount` (`.rpyc` without sibling `.rpy`/`._ren.py`),
    `pyExprArgLengths`, `pyValues` (`py` values seen, e.g. `2`, `3`, and `130`/`131` from
    Ren'Py 8.6's `PY_STRICT = 0x80` bitflag), `maxProtocol`, and `hostCompatible` against
    the scanned host's `PyExpr_new` / Python pickle rules.
  - When `.rpyc` AST/protocol is incompatible with the build host (e.g. `py=131` on `8.5.2`,
    or pickle protocol 5 on Python 2 host `7.6.3`): preflight sets `buildBlocked: true` and
    finding `rpyc-ast-host-incompatible`; API refuses `409` with code
    `RPYC_HOST_INCOMPATIBLE` only when that cached report is fresh for the selected lane and
    host (stale reports never block); and builder runs `scan_game_tree_rpyc` on the fully
    unpacked/patched overlay `game/` right before `web_build` and raises before `web_build`
    starts if incompatible (`failure_stage="host-sdk-guard"`).
- Build Options Web preflight panel shows the `.rpyc` summary line (`py` values, protocol,
  compiled-only count); Start Build disables with an inline banner when a fresh preflight
  report or engine check blocks the selected host.
- On `8.6.2` host, `modern_startup_scheduler` and `lazy_saves` still cleanly skip
  (`host-fingerprint-mismatch`), so builds use standard startup and full-hydration saves
  until re-pinned; `modern_shell`, `progressive_policy`, `save_metadata`, and
  `modern_offline_manifest` apply as verified in §2 and §4.
