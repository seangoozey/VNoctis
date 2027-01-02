# Web builder pipeline architecture

Status: design specification (not yet implemented in full).
Companion plan: [web-builder-development-plan](web-builder-development-plan.md).
Related existing docs: [save-sync](save-sync.md), [web-startup](web-startup.md),
[background-jobs](background-jobs.md).

This document defines the target architecture for candidate-first, lane-based web
builds in VNoctis. Compatibility rules, hook points, and shell contracts described
here are derived from Ren'Py engine source (`renpy/` lexer, parser, script loader,
presplash, display core, audio, web runtime files, and `launcher/game/web.rpy`)
rather than from anecdotes of individual games.

## 1. Governing principles

1. **A build log is not a built game.** `web_build` exit code 0 proves only that
   Ren'Py produced a package. Playability is a separate, measured result from a
   real browser run (Playwright).
2. **Web is home for Ren'Py games.** Web play is preferred whenever the game can
   actually run and play video on the web. Native play exists for games that
   genuinely require OS access, native binary plugins, or incompatible monkeypatching
   of engine internals, or that fail web verification. Build exit status alone never
   qualifies a game for Gallery Web mode.
3. **Derive rules from engine source, not per-game anecdotes.** Normalizer rules,
   shims, and shell hooks cite specific engine files/methods and release-tag diffs.
   Each rule must have an explicit equivalence or applicability argument. No
   one-off regexes added for a single game without an engine-level rule.
4. **Optimizations are discrete, independently modifiable plugins.** Plugins are
   real self-contained units with their own manifests, files, versioning, and
   declared lane compatibility. They do not share editable snippet files and do not
   break one another when changed independently.
5. **Imported game source and cached SDKs are immutable.** All script changes,
   patches, and shims happen in a disposable overlay. Shell templates are applied
   to staged build output, never by overwriting `web/index.html` inside a cached SDK.
6. **Candidates are never auto-destroyed.** A failed `web_build` or a failed
   Playwright run still produces (or updates) its candidate record with its card in
   the Manager UI. Only an explicit admin destroy action removes a candidate record
   or its artifacts.
7. **Auto-promotion requires passing both gates.** A build that passes both
   `web_build` and the Playwright smoke gate is auto-promoted (to minimize UI
   burden), subject to the candidate's `promoteOnPass` flag. Manual test candidates
   default to `promoteOnPass=False` so experiments never silently replace Gallery's
   production build.

## 2. Terminology and core model

- **Game facts (`GameFacts`)**: static preflight output describing the imported
  game (bundled engine version, derived Python major version, script format mix,
  media codecs, `Movie` usage, monkeypatch risk class, native plugin / Live2D /
  network-OS indicators).
- **Lane**: a named build-and-runtime track with a pinned host SDK generation, a
  shell family, a pre-parse normalizer policy, and an allowed plugin set. Initial
  lanes:
  - `py3-modern`: modern Python 3 Ren'Py host on the `renpy.js` web shell.
  - `py2-pyapp`: Python 2 Ren'Py 7.6.x host on the legacy RenPyWeb `pyapp` shell.
- **Host SDK**: the exact pinned Ren'Py SDK version that executes `web_build` and
  compiles scripts. It is a property of the lane (or an explicit admin candidate
  override), not a free-form matrix of per-game SDK downloads.
- **Shell family**: the browser host shell (`modern` = `renpy.js` + `renpy-pre.js`
  + service worker; `pyapp` = `index.js`/`index.wasm` + `pyapp.data` +
  `pythonhome.data`).
- **Candidate build**: an isolated build result with its own directory (candidate
  staging/candidate directory, isolated from the active production web build), DB
  record, evidence bundle, logs, and optional Playwright report. A candidate record
  exists even if `web_build` failed.
- **Save domain**: a string namespace isolating browser IDBFS and server save
  records across incompatible runtimes or tests (see §7.5). Current saves are keyed
  by `(userId, gameId)` and IDBFS namespace `vnm-saves:<user>:<game>` with only a
  `buildVersion` metadata check; lanes must not share save stores blindly.

## 3. Lane definitions and routing cohorts

All Ren'Py `7.x` releases (7.0 through 7.8, parallel branches to 8.0/8.1/8.2/8.3)
bundle Python 2.7; Python 3 arrived with Ren'Py 8.0. Bundled engine version `< 8.0`
is Python 2; `>= 8.0` is Python 3. Python 3 host builds do not emulate Python 2
division, pickle, or string/bytes semantics (`PyCode.py` is read in `py_compile` but
not used to switch semantics).

| Property | `py3-modern` lane | `py2-pyapp` lane |
| --- | --- | --- |
| Default source cohort | Bundled engine `>= 8.0` (Python 3), plus compatible 7.x games promoted forward if clean | Bundled engine `< 8.0` (Python 2) |
| Pinned host SDK | `8.5.2.26010301` initially (already pinned by existing optimizations); `PY3_MODERN_HOST_SDK` env override supported for one-flip cutover/rollback after 8.6.2 parity sign-off | `7.6.3.23091805` (pyapp web runtime, fixed) |
| Shell family | `modern` (`renpy.js`, `renpy-pre.js`, `service-worker.js`) | `pyapp` (`index.js`, `index.wasm`, `pyapp.data`) |
| Runtime Python | Python 3 (host native) | Python 2.7 (native Py2 semantics) |
| `<video>` bridge | Native in `renpy/audio/webaudio.py` + `renpy/common/_audio.js` | Present in 7.6.3 `webaudio.py` and `_audio.js` (bridge entered Py2 between 7.5.3 and 7.6.3) |
| Video texture path | Browser `<video>` -> `gl.texImage2D` into GL texture | Browser `<video>` -> `gl.texImage2D` via `GL.textures[tex.get_number()]` (requires `renderer` in `('gl2', 'gles2')`) |
| Externalized video layout | `'video -'` entries in `game/renpyweb_remote_files.txt` inside `game.zip`; HTTP files under `./game/` (`web_video_base`) | Same manifest and `./game/` layout (`ProgressiveFilter` in 7.6.3 `launcher/game/web.rpy`) |
| Build CLI command | Native `web_build` | Legacy `build_web()` via `prepare_legacy_web_launcher` adapter + ZIP64 fix |
| Offline cache policy (v1) | Existing `write_offline_manifest` + modern service-worker/offline flow | Online play first; `offlineSupported: false` recorded explicitly until a pyapp offline plugin exists |
| Save domain default (once promoted to active) | `default` (legacy save tables — keeps production saves in the v1.3 schema; candidate test builds always use isolated `cand-<12hex>` sandboxes) | `py2` (isolated sidecar `SaveDomainSnapshot` domain) |

Explicit admin candidate overrides may request the other lane (for A/B comparison).
These are flagged as non-default lane builds on the candidate card and default to
`promoteOnPass=False` unless the admin checks "auto-promote if both pass".

## 4. Pipeline stages

### Stage 0 — Inputs, SDK cache immutability, and build identity

Inputs: imported `game_id` and immutable source snapshot identity, requested patches
(list of patch IDs + revisions), `compressAssets`, lane override (optional), host SDK
override (optional, admin-only), `promoteOnPass` policy.

A candidate record is allocated up front (or bound to its candidate slot/job) with a
monotonic candidate label and stable ID. The candidate record carries basic status
facts (`queued`, `preparing`, `building`, `shell-staging`, `verifying`, `succeeded`,
`failed-build`, `failed-verification`, `promoted`) from the very beginning — failed
jobs still end on a visible candidate card.

### Stage 1 — Preflight and monkeypatch screening

Existing `services/vnm-builder/src/preflight.py` (`scan_game_preflight`) already
extracts `.rpa` members into a temporary overlay and returns `engineVersion`,
`targetRelease`, `policy`, `legacyWebPackaging`, `targetSdkCached`, `riskLevel`,
`findings`, and `counts` (archives, scripts, images, videos, native plugins,
Live2D models), plus structured checks (`video` with `usesMovieApi`,
`strippedCount`, `nativePlugins`, etc.).

Extend preflight with a **static monkeypatch and OS-coupling analyzer** that scans
Python code (`python:` blocks, `init python` blocks, `.py` modules inside `game/`,
and `define`/`default` RHS expressions — non-executing analysis):

1. **Parse into Python AST where syntax permits** (Python 3 `ast.parse` on Python
   blocks extracted by Ren'Py's own `python_block` layout rules or tolerant token
   pass for Python 2-only syntax; fall back to token-level matching on `tokenize`
   tokens rather than raw regex over comments/strings).
2. **Classify engine mutations by target module path** (not mere `renpy.` mention):
   - *Normal script behavior (not flagged):* assignments to `config.<name>`,
     `gui.<name>`, `style.*` customization via normal style properties, `store.*`
     variables, and standard Ren'Py API calls (`renpy.show`, `renpy.play`, etc.).
   - *High-risk engine monkeypatch (breaks cross-SDK / web runtime assumptions):*
     assignment (`ast.Assign` / `AnnAssign` / `AugAssign` target attribute) or
     `setattr(...)` on module attributes of `renpy.core`, `renpy.game`,
     `renpy.script`, `renpy.parser`, `renpy.lexer`, `renpy.python` (`py_exec`,
     `py_exec_bytecode`, `py_compile`), `renpy.loadsave`, `renpy.savelocation`,
     `renpy.audio.audio`, `renpy.audio.renpysound`, `renpy.display.core`,
     `renpy.display.render`, `renpy.display.video`, `renpy.display.interface`,
     or replacing `renpy.__main__` / bootstrap functions; overriding `__getattr__`
     on engine modules; replacing methods on `renpy.*` internal classes (excluding
     game-defined `Character` subclasses or custom displayables that follow public
     APIs); monkeypatching `renpy.emscripten` or `emscripten.run_script*` bridges.
   - *Loader / import-hook mutation (breaks archive/MEMFS loading in WASM):*
     writes to `sys.meta_path`, `sys.path_hooks`, `__import__`, or `builtins.__import__`.
   - *Native code / OS integration (web-incompatible unless already web-compiled):*
     `ctypes` / `cffi` loading of native libraries, references to `.pyd`/`.dll`/`.so`
     shared libraries (native plugins are already counted in preflight `nativePlugins`),
     `subprocess` execution of OS binaries, raw socket scanning or local network
     interfaces not compatible with browser networking (network findings already
     exist for `urllib`/`urlopen`; expand cleanly).
3. **Output `monkeypatchScreen`** on `GameFacts`:
   - `level`: `"none"`, `"review"`, `"high-risk"`, `"native-only"`.
   - `highRisk` / `nativeOnly`: booleans mirroring whether any finding (or native
     plugin count) hit those classes; `nativeOnly` wins when both are present.
   - `totalFindings` / `truncated`: exact finding count and whether the bounded
     `findings` list (max 200) was cut off.
   - `statementNames`: creator-defined statement names from
     `renpy.register_statement` (up to 64), for 8.6+ `strict_expression` review.
   - `summary` / `disclaimer`: per-level count breakdown (`{nativeOnly, highRisk,
     review, customStatements}`) and explicit disclaimer text noting that clean
     static screening does not prove web compatibility.
   - `findings`: list of `{ruleId, file, line, symbol, category, level}` (no full
     source code excerpts required in DB — line and symbol are enough to audit).
   - **Storage contract (implemented):** preflight JSON `schemaVersion` is `2`
     (all `1` keys unchanged; additive `monkeypatchScreen` object). Full report
     lives in `Game.webPreflightJson`; `parseGameJsonFields` also exposes a
     compact `monkeypatchScreen` summary `{level, highRisk, nativeOnly,
     totalFindings, summary, statementNames (≤12), topFindings (≤8)}` on game API
     payloads for cards/modals.
   - Routing effect:
     - `native-only` (native plugins, OS process execution): not eligible for Web
       lane auto-promotion; flagged for Native (or `Untested` until Native verified).
     - `high-risk` (engine core / loader monkeypatch): blocked from automatic Web
       promotion by default. Admin may still run a **test candidate** on a chosen
       lane to try it; it will never auto-promote to Gallery Web unless admin later
       promotes after inspecting Playwright evidence.
     - `review` (custom `renpy.register_statement` creator-defined statements, AST
       hook registration, custom displayable subclasses overriding internals):
       allowed in lane, recorded on candidate card so a Playwright failure is
       interpretable in context. Creator-defined statement `rest()` strictness on
       8.6+ (see `Lexer.strict_expression` in `renpy/lexer.py`) is recorded here.

### Stage 2 — Lane router

Inputs: `GameFacts`, global lane policy, optional admin lane override.

Decision order:
1. Explicit admin lane override (candidate test builds only).
2. If `pyMajor == 2`: default `py2-pyapp`. Exception: none automatic to `py3-modern`
   in v1 — Py2 games that an admin wants tried on modern host can be built as a
   candidate override lane (keeping UI burden low on default imports).
3. If `pyMajor == 3`: `py3-modern`.
4. Unknown `engineVersion`: `Untested` preflight posture; routes to `py3-modern`
   (`lane_for_engine_version` default). Auto-promotion on Playwright pass follows
   the standard `promoteOnPass` policy (default `True` for normal `auto`/`active`
   slot without explicit lane override; `False` for explicit candidate slot, lane
   override, or Playwright gate disabled). Playwright is the behavioral gate for
   unknown-engine games; admins can also force explicit `lane` override from Build
   Options.

Router output (`LaneDecision`): `{lane, hostSdkVersion, shellFamily, saveDomain,
sourceProfile, policyReason}`.

`sourceProfile` is a small named profile (`"py2-7.0-7.5"`, `"py2-7.6-7.8"`,
`"py3-8.x"`, `"unknown"`) computed from `engineVersion` (bundled engine series, not
host SDK version) that drives the pre-parse normalizer and `py_compile` profile
wrapper. Separating `sourceProfile` (from game's original engine) from `lane` (host)
prevents misclassification when testing overrides.

### Stage 3 — Overlay assembly (strict order)

Target module: `services/vnm-builder/src/overlay_builder.py` (extracted from
`builder.py` so stages are testable without a build worker).

Exact order:
1. `create_source_overlay(source_snapshot, overlay_root)` — symlink-based
   disposable tree (`compatibility.py` `create_source_overlay`).
2. Unpack every `.rpa` archive in overlay (`_prepare_archives` logic using `unrpa`
   into an isolated temp directory per archive, then move files into overlay and
   delete overlay `.rpa`; never touch source archives). Note: because `.rpa` files
   inside archives cannot contain loadable `.rpy` (`script.py` `load_file` raises on
   `.rpy` inside an archive directory context), unpacked `.rpyc` become loose
   `.rpyc` files on disk, and any `.rpy` members become loose `.rpy` files.
3. Apply user patches (`apply_patches(overlay_root, patch_storage, game_id,
   patch_specs)`). Patches run before script normalization and before plugin files
   are emitted so patch output is normalized and plugin name collisions with patch
   files are caught by plugin file-ownership validation.
4. Asset compression (if `compressAssets` enabled): `create_compressed_overlay`
   producing the compression overlay from patched overlay; on compression failure
   log warning and fall back to an uncompressed owned copy (existing behavior).
   Fallback overlay must preserve unpacked loose files and applied patches — verify
   `create_source_overlay(prepared_patched_root, ...)` copies from post-patch,
   post-`unrpa` tree (today lines 368–394 do this via `prepared_source`; keep that
   property and cover it with tests).
5. Detach mutable compiler-target symlinks and stale `.rpyc` hygiene (core builder
   invariant, not a plugin — currently `prepare_build_overlay` lines 61–70):
   - Unlink symlinks for `.rpy`, `.rpyc`, `.rpym`, `.rpymc`, `progressive_download.txt`
     and replace with real file copies so SDK compilation never writes back to
     imported source.
   - Also copy-detach `renpy/config.py` and `game/options.rpy` if linked? (Bundled
     engine `renpy/config.py` from imported game is only used by preflight/config
     profile reader, never built into overlay `renpy/` from game — `web_build`
     supplies host `renpy/` files. Keep scope to script/config files VNoctis and
     Ren'Py write in overlay.)
6. Run **pre-parse normalizer** (§5) on owned overlay `.rpy` / `.rpym` text files.

Output: `{buildOverlayRoot, normalizerManifest, overlayFacts}`.

### Stage 4 — Overlay plugins (pre-`web_build` phase)

Run the overlay-phase plugins selected by the plugin registry for this lane and
facts (§6). Each plugin writes only its own declared files. Results and provenance
are appended to `buildManifest.plugins`.

Typical overlay plugins (from existing `builder.py` calls plus new compat plugins):
- `live2d-support` (`sdk_manager.prepare_live2d_support` — lane compatibility
  declared per host SDK; skipped with status `skipped (lane-incompatible)` where
  host does not support web Cubism runtime).
- `legacy-urlopen-imports` (`adapt_legacy_urlopen_imports` — token-based rewrite of
  standalone `from urllib2 import urlopen` to `urllib.request.urlopen`; already
  gated on host SDK major >= 8, declare `supportedLanes: ["py3-modern"]` in manifest
  so Py2 lane skips it explicitly rather than running a no-op).
- `config-defaults-profile` (new; §5.7).
- `py-source-profile` (new; installs early `py_compile` wrapper for Python source
  fixes inside `python:` blocks and `PyExpr` — §5.6).
- `lazy-saves` (`prepare_lazy_saves`), `save-metadata` (`prepare_save_metadata`),
  `progressive-download-policy` (writes `progressive_download.txt` if absent —
  pre-build input to `web.rpy` `ProgressiveFilter`; lane-aware default rules).
- `startup-overlay` portion of current `prepare_startup` (cooperative screen
  preparation Python `.rpy` overlay hook — `py3-modern` lane + host fingerprint
  8.5.2.26010301 only; see §7.1 and §6.5 for why it stays fingerprint-scoped).

After all overlay plugins run, assert:
- Every file written matches a declared `ownsFiles` entry for exactly one plugin.
- No plugin created symlinks pointing outside the disposable overlay.
- Imported source tree hashes (spot-check recorded manifest or full SHA-256 of
  source files touched via link) are unchanged.

### Stage 5 — Build execution (`web_build`)

- Resolve launcher binary (`renpy.sh` on Linux container, `renpy.exe` in local tests).
- Choose build launcher adapter:
  - Native `web_build` if launcher `game/web.rpy` registers `register_command('web_build', ...)`
    (`supports_web_build_command`).
  - Otherwise `prepare_legacy_web_launcher` (`compatibility.py`), updated to add
    the **ZIP64 shim** (§7.4) inside `_LEGACY_WEB_BUILD_SHIM` and retain the
    `python early` `webserver` import stub.
- Run `<sdk>/renpy.sh <launcher_dir> web_build <overlay> --destination <staging>` in
  the build subprocess with current `env` (including `VNM_SAVE_METADATA`).
- Understand the internal two-phase Ren'Py process (from `launcher/game/web.rpy`
  `build_web`):
  1. `p.update_dump(True, gui=gui)` triggers a host-side project launch
     (`--json-dump .../navigation.json`) to dump metadata and compile scripts.
     Script compilation uses host lexer for `.rpy` and unpickled AST for `.rpyc`
     (`renpy/script.py` `load_appropriate_file` / `load_file`), followed by
     `Script.update_bytecode()` at the end of `load_script()`.
  2. `Distributor(..., packages=["web"], noarchive=True, files_filter=ProgressiveFilter(p))`
     packages `game.zip` (placed at web root) and writes progressive files under
     `<destination>/game/...`, writes `game/renpyweb_remote_files.txt` into
     `game.zip` (`ProgressiveFilter.finalize()`).
  3. Copies runtime files from `<sdk>/web/` (excluding `game.zip`, `hash.txt`,
     `index.html`, `pwa_icon.png`) into `<destination>`, writes `index.html`
     (modern replaces `Ren'Py Web Game`; PY2 replaces `%%TITLE%%`).
  4. Modern (`not PY2`) runs `generate_pwa_icons` and `prepare_pwa_files`
     (rewrites `service-worker.js` cache name and `manifest.json`).
  5. Writes redundant outer archive `<destination>.zip` (Py2 `zipfile` defaults
     `allowZip64=False` — hence the ZIP64 shim).
  6. Calls `webserver.start(destination)` (stubbed in legacy shim).
- On non-zero exit: parse diagnostics into a structured `failureSummary`
  `{exitCode, primaryStage, errorCount, firstErrors: [...]}` from overlay
  `errors.txt` and `traceback.txt`, `log.txt`, and staging `log.txt` (engine writes
  parse errors to `errors.txt`; headless launcher error dialogs on `dummy` SDL may
  crash with `KeyError: 'top'` and hide the real error in stdout — so reading
  `errors.txt` first is mandatory). Full stdout/stderr log is retained in full.
- Even on failure: **write candidate result to DB (`buildResult: failed`, stage,
  `failureSummary`, log path, duration, manifest)** and mark
  `artifactsPlayable: false`. Do not run shell plugins or Playwright on a failed
  build; do not delete the candidate or its partial build staging automatically.
  Admin destroys from the candidate card.

### Stage 6 — Post-build shell hooks (shell-staging phase)

Run only if `web_build` returned 0 and staging `index.html` exists.
Applies shell-family template + shell-phase plugins (§7) on the **staging output
directory only**. Produces:
- Lane-appropriate `index.html` with VNoctis shell hooks and exact DOM IDs for that
  shell's JS (`renpy-pre.js` on modern, pyapp `index.html` scripts on pyapp).
- Branding presplash (owned output asset, not `/renpy-sdk/web/` mutation).
- Lazy-save marker in `index.html` (`publish_lazy_marker`) — verify it only relies
  on template structure we own or mark optional on shell mismatch.
- `startup` shell scheduler hook on `py3-modern` only when fingerprint verified
  (§7.1 and §6.5).
- Offline inventory (`write_offline_manifest`) on `py3-modern`; on `py2-pyapp`
  skip with `offlineSupported: false` recorded on candidate metadata.
- Outer `.zip` cleanup (`sibling_zip.unlink()`), optimized asset index
  (`write_assets`), build marker (`write_build_marker` extended with `lane`).

Candidate artifacts remain in candidate storage (not active production web
directory). `Test Play` on candidate card becomes available once candidate shell
output is staged (even before Playwright finishes, for admin interactive testing;
auto-promotion still waits for Playwright pass).

### Stage 7 — Playwright verification gate

Every staged candidate with `verifyInBrowser=True` (default True for normal builds)
runs Playwright verification against its candidate URL served over HTTP with
`Accept-Ranges` byte ranges (nginx `/web-builds/.vnm-candidates/...` route or local
verifier static server with range support).

Design (engine-source-derived contracts):
- **Shared JS-Python bridge**: both 7.6.3 and 8.5.2 `renpy/display/core.py` implement
  `Interface.exec_js_cmd()`, called in the `interact_core` event loop when
  `renpy.emscripten`. It reads `window._renpy_cmd` via
  `emscripten.run_script_string("window._renpy_cmd")`, deletes `window._renpy_cmd`,
  and executes `renpy.python.py_exec(cmd, hide=True)`. The JS helper `renpy_exec`
  wraps `exec` in `try/except` and calls back via `emscripten.run_script` with JSON
  `result` or `error`+`traceback`. Consequently:
  - `window.renpy_exec` and `window.renpy_get` exist on **both** shells (modern
    `renpy-pre.js`/shell and pyapp `index.html` — pyapp's `index.html` implements
    `renpy_exec`/`renpy_get` directly with the same `window._renpy_cmd` protocol).
  - Commands execute only when the game reaches its normal interaction event loop.
    A game trapped in a non-yielding Python `while True:` loop never reaches
    `exec_js_cmd()` — so a `renpy_exec` heartbeat timeout is a genuine signal of
    engine main-loop starvation, not just UI slowness.
  - `py_exec(..., hide=True)` uses fresh local variables per call (`hide=True` sets
    `locals = {}`); probes must be self-contained in one script or store state on
    `renpy.store` / `renpy.game` / JS globals via `emscripten.run_script`.
- **Save isolation during verification**: `save-sync.js` returns early unless URL
  has `vnmGame` and `vnmUser` and `localStorage['vnm-token']` is present, and unless
  it is in a child browsing context (`window.parent !== window` — candidate test
  iframes inside Manager carry those parameters). For automated Playwright runs:
  use a dedicated synthetic verifier user namespace (`vnmUser` = verifier UUID and
  `saveDomain` = `verify:<candidateId>` — or run without `vnm-token` and without
  server sync, doing local IDBFS save/load only). Never run Playwright with a real
  human user's token or save domain. Also never pass real `vnmBridge`/cache-busting
  parameters that would cause `SAVE_BUILD_CHANGED` conflicts with production saves.
- **Check sequence and pass criteria (v1 smoke gate)**:
  1. `boot`: page loads with 0 unhandled `pageerror` events and no uncaught engine
     fatal screen (detect Ren'Py traceback/exception UI via `renpy_exec` state or
     known error screen text on canvas/DOM; filter pyapp `Py_VerboseFlag=1`
     `# ... import ...` stderr traces out of error telemetry).
  2. `script-entry`: within `bootTimeoutSec` (default 180s, lane-tunable), a
     `renpy_exec` heartbeat returns and `renpy.game.context()` exists (game loop
     alive). Capture current label/context name and renderer
     (`renpy.session.get('renderer')`).
  3. `renderer-video-capable` (applies on lanes expecting `<video>` when preflight
     `video.usesMovieApi` or video count > 0): verify `renpy.session['renderer']`
     is GL2-class on pyapp (`'gles2'`/`'gl2'`) and modern equivalent check, and
     `webaudio.video_supported()` is True.
  4. `movie-probe` (when game has local browser-decodable videos and probe is
     enabled): load a probe screen via `renpy_exec("renpy.show_screen(...)")` or a
     probe `.rpy` label installed by the verifier plugin (own probe `.rpy` removed
     or inert on non-verifier runs — see note below) using a representative
     `Movie(play=...)` from game files. Poll DOM `<video>` elements for 8–10s:
     require `videoWidth > 0`, `readyState >= 2`, `currentTime` advancing across
     samples, `video.error === null`, and zero HTTP 4xx/5xx on video URLs. Canvas
     screenshot saved as evidence (non-blank frame diff before/after movie probe).
  5. `menu-smoke` (basic, non-destructive): `renpy_exec` check that main-menu or
     game UI interaction state is responsive (returns a value within per-command
     timeout of e.g. 15s). Optional local save creation into an isolated verifier
     save slot name (`_vnm_verify_<id>`) — cleaned up in the isolated test
     namespace only.
- **Probe injection hygiene (implemented)**: `playwright_verifier.py` uses pure
  runtime `renpy_exec` probe construction — instantiating
  `renpy.display.video.Movie(play=<rel>, size=(640,360), loop=True)` with its own
  `ensure_channels()` + `play(None)` lifecycle methods and stopping the channel
  after sampling. Zero test-only `.rpy` files, labels, or `Movie` overrides are
  added to the staged or promoted artifact. `renpy.jump` is avoided because
  jumping via `renpy_exec` raises `JumpException` through `py_exec`.
  Note on pyapp: `renpy.show_screen` is not bound on the bare `renpy` package
  namespace there (it lives in `renpy.exports`), and scene-list mutations from
  `py_exec` apply on the next interaction cycle — direct `Movie` lifecycle calls
  start real `<video>` playback immediately on both lanes without needing a
  script-level screen jump. Primary pass signal is the `<video>` element's decoded
  dimensions and advancing `currentTime`; screenshots are reviewable evidence
  (saved alongside `report.json` in `/web-builds/.vnm-evidence/<candidateId>/`,
  outside build folders, served only through admin-authenticated API endpoints).
- **Playwright result object**: `{status: "passed" | "failed" | "timeout" | "error",
  checks: {boot, scriptEntry, videoSupported, movieProbe, menuSmoke}, metrics:
  {bootMs, samples, videoCurrentTimeDelta, videoDimensions}, consoleErrors: [...],
  tracebacks: [...], screenshots: [...], startedAt, finishedAt, durationMs,
  verifierVersion}`. Stored on candidate record and written to evidence bundle.

### Stage 8 — Auto-promotion and Gallery launch mode

- Candidate disposition is never destructive:
  - `buildResult == failed`: candidate card remains with red build-failed state and
    failure summary + full log. `Test Play` disabled. Admin may Destroy explicitly.
  - `buildResult == passed` and `playwright.status != passed`: candidate card
    remains with build-passed / verification-failed state, metrics and screenshots
    available, `Test Play` available for admin inspection. Admin may Destroy or
    manually Promote if they judge the smoke gate too strict.
  - `buildResult == passed` and `playwright.status == passed`:
    - If `promoteOnPass` is True (default for normal builds): **auto-promote**
      candidate staging output atomically into production Web build (`publish_build`
      semantics from current `builder.py` — keep previous published build until new
      output validates; write `webBuildPath`, `webArtifactState`, etc.).
    - If `promoteOnPass` is False (manual test candidates): leave in candidate
      storage with `Eligible to promote` badge and an explicit Promote action.
- Gallery launch-mode updates:
  - On auto-promote of a passing Web build: set game's default Gallery production
    mode to Web **unless** the admin explicitly locked mode to `Native` or
    `Unplayable` manually after the last auto-promotion (track `launchModeManual`
    boolean/timestamp so auto-promotion never fights an explicit admin choice).
  - Candidate `Test Play` plays candidate in its lane's shell via candidate URL.
    Note the existing v1.3 candidate note: candidate test-play saves do not traverse
    promotion (and with `saveDomain` separation, lane changes also do not cross
    save formats).

## 5. Pre-parse normalizer — complete engine-source design

### 5.1 What Ren'Py's lexer actually is

Ren'Py's `Lexer` (`renpy/lexer.py`; early methods in `renpy/parser.py` before 7.6)
is a **cursor-based line matcher**, not a token-stream lexer:

- State is `(self.block, self.line, self.pos, self.text, self.subblock)`; `advance()`
  moves to `self.block[self.line]` tuple `(filename, number, column, text, subblock)`.
- Matching methods (`match`, `keyword`, `name`, `string`, `python_string`) match at
  `self.pos` on the current line's text string and advance `self.pos` on success.
- `subblock_lexer()` constructs a new `Lexer` over the indented child line list
  (`self.subblock`). Block presence is `bool(self.subblock)` (see `has_block()` and
  `expect_block()`).
- Python content is extracted differently from Ren'Py script syntax:
  - `python:` / `init python:` blocks call `python_block()` (`_process_python_block`
    over `self.subblock`, inserting blank lines via `LineNumberHolder` so Python
    line numbers match physical `.rpy` line numbers).
  - Inline expressions (`python_expression()`, conditions, `PyExpr` content) use
    `delimited_python(":", False)` which respects nested brackets, strings, and
    escapes to find the terminating colon. The script lexer does not parse Python
    syntax itself.

Consequences for a pre-parse normalizer:
1. **Physical line count must never change**, and **leading indentation of every
   line must never change**. `LineNumberHolder` and AST `location` tuples depend on
   original line indices. Rewrites may only insert horizontal space *inside* a line
   or remove an optional trailing colon at statement end. (Space insertion shifts
   subsequent column positions on that single line by 1; Ren'Py re-lexes that line
   sequentially from `self.pos` after `name()` which calls `skip_whitespace()`, so
   an extra space between `who` and `what` is skipped with zero AST difference.)
2. **Never apply script-line rules inside Python blocks or Python expressions.**
   Inside `python:` blocks or after `:` of `python_expression` (conditions of
   `if`/`while`/`menu if`), quotes and colons follow Python grammar, not Ren'Py say
   grammar. Rewriting `f"x"` or trailing colons there with regexes would corrupt
   code. Python source transformations belong to the `py-source-profile` plugin at
   `py_compile` (§5.6), which has Python `tokenize`/`ast` tools.
3. **Never cross line boundaries** — no line joining and no line splitting, even
   inside multiline `(...)` expressions or triple-quoted strings.

### 5.2 Speaker/string-prefix ambiguity — exact engine facts

`say` statement parsing calls `simple_expression()` for the optional `who` part
before the dialogue string. In `simple_expression()` `python_string()` is attempted
before `name()`. Verified `python_string` implementations by tag:

| Tag | Location | Prefix rule | Delimiters |
| --- | --- | --- | --- |
| `7.4.11.2266` | `parser.py` `python_string` | Loop over single chars `('u', 'r')` — accepts at most ONE `u` or `r`. Rejects `ur"`, `ru"`, `f"`, `fr"` | `"` or `'` (no triple) |
| `7.5.3.22090809` | `parser.py` `python_string` | Loop over `('u', 'r', 'f')` — at most ONE prefix char. Rejects `ru"`, `fr"` | `"` or `'` |
| `7.6.3.23091805` | `lexer.py` `python_string` | Regex `[urfURF]*` — ANY sequence/case of `u,r,f` (e.g. `ru`, `fr`, `uR`, `fRu`) | `"""`, `'''`, `"`, `'` (and backtick handled separately in `string()`/`match` paths — `python_string` 7.6 matches triple quotes explicitly) |
| `8.5.2.26010301` | `lexer.py` `python_string` | Widened prefix handling; `python_string` returns matched string text (truthy) or False/None | Includes single/triple quotes |
| `8.6.2.26112614` | `lexer.py` `python_string` | Uses Cython-backed `renpy.lexersupport.match_logical_word` and `match_string`; explicitly rejects non-`"'` delimiters (`if self.text[delim_pos or start_pos] not in "\"'": return None`) | `"` / `'` families via `match_string` |

Additional fact on 8.6.2 `Lexer.name()`:
`if rv in ("r", "u", "ur") and self.text[self.pos:self.pos+1] in ('"', "'", "`"): self.pos = oldpos; return None`
Upstream guards only `r`, `u`, `ur` in `name()` — `ru"`, `fr"`, `f"` are **not**
guarded. So a speaker variable named `f`, `ru`, `fr` adjacent to a quote (`ru"..."`)
is consumed as a Python string literal by `python_string()` on 7.6+ hosts and fails
`say` parsing with `expected statement.`.

On 7.4 host `ru"` fails `python_string` and falls through to `name()` (`ru` speaker),
which is why 7.4-era scripts containing `ru` speakers are valid on 7.4 and invalid
on 7.6+ without normalization.

### 5.3 Rule `N1-SPEAKER-SEPARATION` (pre-parse text rule)

- **Scope**: Ren'Py script lines in say-statement context (top-level line or menu
  choice body, never inside a Python block, never after `$`, `define`, `default`,
  `if`, `return`, `call`, `jump`, `show`, `scene`, `image`, `transform`, `screen`
  keywords — speaker lines start with an identifier directly followed by a quote
  delimiter).
- **Speaker identifier set**: discovered statically without executing game Python:
  1. Scan all overlay `.rpy` files line-by-line outside Python string literals to
     find `define` / `default` assignment lines (`<name> = <rhs>`). Parse `<rhs>`
     alone with Python `ast.parse(rhs, mode='eval')` (pure AST parse, never eval).
     Include `<name>` when the `Call` function resolves to `Character` (or ends in
     `.Character`), including calls with keyword args and priority wrappers.
     Include `<name>` when RHS is another already-known character name alias.
  2. Collect custom character classes from Python blocks: `ast.parse` on extracted
     Python block text (skip file on Py2-only SyntaxError and fall back to token
     scan for `class X(Character):`) collecting `ClassDef` whose bases include
     `Character` or a known subclass name, then treat calls of `X(...)` in
     `define` RHS as character definitions too.
  3. Always subtract the engine's reserved `KEYWORDS` set (see `lexer.py` `KEYWORDS`)
     plus Python/Ren'Py statement keywords (`if`, `while`, `show`, `scene`, `menu`,
     `call`, `jump`, `return`, `with`, `pass`, `python`, `init`, `label`, `define`,
     `default`, `screen`, `style`, `image`, `transform`, `hide`, `play`, `stop`,
     `queue`, `voice`, `nvl`, `window`, etc.).
- **Match condition**: line matches `^([ \t]*)([A-Za-z_]\w*)(\"\"\"|'''|"|'|`)` and
  captured name is in `discovered_speakers`.
- **Rewrite**: insert exactly one space after speaker name:
  `<indent><speaker> <delim><rest>`.
- **Mode**: default `all-defined-speakers` (space after every verified Character
  speaker, regardless of whether its name currently collides with a prefix — this
  is immune to future string-prefix additions). `collisions-only` (`[uUrRfF]+`
  names) is available as a manifest option.
- **Equivalence proof**: for lines that already parse on the host (non-colliding
  speaker + string), `simple_expression()` parses `who` via `name()` (which calls
  `skip_whitespace()` before and after) and `what` via `string()`; both strip
  surrounding whitespace on token text and advance `self.pos` to the end of the
  string. Inserting one space between `name` token and `string` token leaves the
  same `(who_name, what_string)` token sequence and the same final `self.pos`.
  Line count and indentation are unchanged.
- **Idempotency**: after rewrite there is a space between name and quote, so regex
  (which requires quote immediately after identifier) does not match again.

### 5.4 `expect_block` and optional-colon rules — exact engine facts

`Lexer.expect_block(stmt)` (`renpy/lexer.py`):

```python
if not self.subblock:
    self.error("%s expects a non-empty block." % stmt)
```

It checks only whether the current statement has a non-empty indented subblock
(`self.subblock` line list). `Lexer.expect_noblock(stmt)` is the mirror image
(errors if `self.subblock` is non-empty).

Statements have either a **required** colon (`l.require(':')`) or an **optional**
colon (`l.match(':')`). Only optional-colon statements can have a trailing colon
removed without violating grammar. Exact statement table from `parser.py`:

| Statement | Colon call (7.4.11, 7.6.3, 7.7.3, 8.5.2) | `expect_block` presence change | Text-normalizable empty colon? |
| --- | --- | --- | --- |
| `if` / `elif` / `else` (lowercase script) | `l.require(':')` in all listed tags | `expect_block` already in 7.4 | **No** — colon required in all versions |
| `IF` / `ELIF` / `ELSE` (uppercase variant in `parser.py`) | `l.require(':')` | Added in 7.6 (absent in 7.4/7.5) | **No** — colon required |
| `while` | `l.require(':')` | Already in 7.4 | **No** |
| `python` / `init python` | `l.require(':')` (colon present) | Already in 7.4 | **No** — and inside Python grammar anyway |
| `menu` item with `if` / menu header | `l.require(':')` for item conditionals; `menu` itself `l.expect_block` | Already in 7.4 | **No** |
| `transform` | `l.require(':')` in 7.4.11 and 7.7.3+ | Already in 7.4 for body (`expect_block` on 7.7+) | **No** — colon required in both |
| `show` | `l.match(':')` optional in 7.4.11 and 7.7.3+ | `expect_block` added in **7.7** (7.4–7.6 call `renpy.atl.parse_atl(l.subblock_lexer())`) | **Yes, when block is empty** — remove colon |
| `scene` | `l.match(':')` optional in 7.4.11 and 7.7.3+ | `expect_block` added in **7.7** | **Yes, when block is empty** — remove colon |
| `show layer` | `l.match(':')` optional in 7.4.11 and 7.7.3+ | `expect_block` added in **7.7** | **Yes, when block is empty** — remove colon |
| `camera` | `l.match(':')` optional in 7.7.3+ (not in 7.4 `expect_block` set) | `expect_block` added in **7.7** | **Yes, when block is empty** — remove colon |
| `image` | `l.match(':')` optional in 7.4.11 and 7.7.3+ (`image name:` ATL form; `image name = expr` non-colon form uses `l.require('=')`) | `expect_block` added in **7.7** on ATL branch (`if l.match(':'): l.expect_eol(); l.expect_block(...)`) | **Yes, when block is empty** — remove colon only if next non-blank line is not more indented |
| `testcase` | Changed in 8.5 (no `expect_block` call in 8.5.2 list) | Removed/changed | Leave untouched |
| `style` | `if not l.match(':'): l.expect_noblock('style statement') else: l.expect_block('style statement')` — same in 7.4 and 8.5 | Unchanged across versions | **No** — colon presence itself is meaningful in `style` grammar (`else:` branch means block expected) |

Important precision on `image` vs `show`:
- `image foo = "..."` has no colon and must never be touched.
- `image foo:` with an indented ATL block has a non-empty subblock → do not touch.
- Only a bare `image foo:` (or `image foo: # comment`) whose block has no indented
  lines matches the empty-block rewrite, and removing `:` leaves `image foo` which
  fails grammar (`expect '='` branch — `image_statement` requires either colon ATL
  or `=` expression!). **Correction to prototype rule**: `image foo` *without* colon
  and without `=` is invalid on BOTH 7.4 and 8.5 (`else: l.require('=')`)!
  Therefore `image` must be **excluded** from empty-colon stripping: a bare `image foo:`
  with empty block was never valid in either version, so it is a real script bug,
  not an era difference. (Verified from `image_statement` 7.4 above: `if l.match(':'):
  ... else: l.require('=')`.)
- Similarly verify `scene`: 7.4 has `if l.eol(): ... return ast.Scene(loc, None, layer)`
  (empty `scene` statement with no colon is valid on 7.4 and 8.5 — `scene` alone
  clears master layer). So stripping trailing colon from an **empty-block**
  `scene foo:` → `scene foo` is valid on all versions. `show foo` without colon is
  valid (`else: l.expect_noblock('show statement')`). `show layer master` without
  colon is valid (`atl = None` in `else` branch on 7.4; on 7.7+ `else` branch sets
  no ATL and calls `l.expect_noblock` — verify exact 7.7 `show`/`show layer`/`camera`
  `else` branches in unit test before enabling rule for `show layer`/`camera`).
  **Initial enabled rule set (v1): `N2-EMPTY-SHOW-SCENE-COLON` restricted to `show`
  and `scene` only**, after verifying 7.7.3 and 8.5.2 `parser.py` `else` branches in
  tests. Any expansion to `show layer` or `camera` requires its own source-verified
  equivalence test; `image` and `transform` are explicitly excluded by grammar.

- **Rule `N2-EMPTY-SHOW-SCENE-COLON` details**:
  - Match regex on line: `^([ \t]*)(show|scene)\s+(?!screen\b|layer\b)[^\n:#]+?` ending
    with optional `:`, optional trailing whitespace, optional `#...` comment.
  - Lookahead past blank lines and pure comment lines (comments do not create a
    Ren'Py block — verify `subblock` grouping ignores blank/comment-only lines via
    lexer grouping rules; unit-test with comment-only "block"): if next non-blank,
    non-comment line has indentation <= current line indentation (or EOF), block
    is empty → strip `:`; otherwise leave `:` untouched (non-empty ATL block is
    valid and meaningful on ≥7.7!).
  - Trailing comment: when stripping `:`, reattach comment cleanly (`show foo  # c`)
    — `expect_eol()` skips whitespace and `#` comments (verified by passing build;
    include unit test for colon + trailing comment case).
  - Semantics note: on 7.4 an empty `show foo:` produced `stmt.atl = RawBlock(..., [])`
    whereas colon-less `show foo` leaves `stmt.atl` unset/`None` — both render the
    show statement with no ATL animation (empty ATL block performs no statements).
    Confirm `RawBlock` empty block execution is a no-op in `renpy/atl.py` unit test.

### 5.5 Non-normalizable grammar differences → routing/plugin boundaries

These are **not** handled by pre-parse text regexes; assigning them to text rules
would create cross-file or semantic corruption:

1. **Image-name keywords (`IMAGE_KEYWORDS`)**: modern `Lexer.image_name_component`
   (`renpy/lexer.py`) matches `image_word_regexp` and rejects `rv in KEYWORDS` or
   `rv in IMAGE_KEYWORDS`, where `KEYWORDS = {"as","if","in","return","with","while"}`
   and `IMAGE_KEYWORDS = {"behind","at","onlayer","with","zorder","transform"}`.
   `parse_image_name` uses `l.require(l.image_name_component)`. A game using an
   image tag/component named `at` or `transform` requires renaming **every
   definition and every reference** across files and expressions — not a local
   line rewrite. Classify via preflight static scan of `image`/`show`/`scene` image
   name tokens for `IMAGE_KEYWORDS` membership: record `imageKeywordCollision`
   finding and prefer a host lane whose parser accepts those names, or flag for
   manual review / Native. Never silently rename.
2. **String whitespace collapse (`Lexer.string()` non-raw strings)**: 7.4.11 uses
   `re.sub(r'\s+', ' ', s)`; 7.6.3 and 8.5.2 use `re.sub(r'[ \n]+', ' ', s)`. Thus
   literal tabs, carriage returns, and non-breaking spaces (`\xa0`) inside dialogue
   are collapsed to spaces on 7.4 but preserved on 7.6+ (and `\uXXXX` escapes still
   decode via `dequote`). Text-normalizing dialogue strings to 7.4 semantics would
   alter displayed script text. Default policy: **preserve source text**; record
   `stringWhitespaceMode` difference in compatibility manifest as a known,
   non-fatal engine semantic delta. (Not a build blocker; does not affect parsing.)
3. **`rpy monologue` delimiter `none`**: 7.4 `rpy_statement` accepts only `single` or
   `double`; 8.5.2 `rpy_statement` (`@statement("rpy monologue")`) adds `none`
   (`l.monologue_delimiter = ""`). Forward porting old → new has no conflict; a
   *newer* script using `rpy monologue none` built on a 7.4 host would fail. On our
   lanes (7.6.3 host has `none`? Verify in 7.6.3 `parser.py` during implementation
   and record host support matrix), lane selection prefers host ≥ source grammar
   where lexical features grew, while `N1`/`N2` bridge host grammar strictness
   back to older scripts.
4. **Label grammar / label name rules (`Lexer.label_name`)**: `label_name` is used
   by `label_statement`, `menu_statement`, `call_statement` (8.5 series). Any label
   naming rule difference involves cross-reference label lookups (`jump`/`call`
   names); text-renaming labels is forbidden for the same reason as image tags.
   Preflight flags label statements that fail host `renpy compile` with a clear
   error category; admin can try a closer host lane candidate.

### 5.6 Python-source transform boundary (`py-source-profile` plugin, NOT text normalizer)

Python code inside `python:` blocks, `python early:` blocks, and `PyExpr`
expressions compiles at the host's `renpy.python.py_compile`:

- On `.rpyc` load (`script.py` `load_file` `.rpyc` branch), `read_rpyc_data` slots
  `[2, 1]` unpickles AST via `renpy.compat.pickle.loads`. `PyCode.__setstate__` stores
  `self.source` string and sets `self.bytecode = None` (`py` defaults to 2 for older
  tuple states). `Script.update_bytecode()` runs at the end of `load_script()`
  before `init` code blocks execute.
- `py_compile` calls Python 3 `compile(source, ..., ast.PyCF_ONLY_AST | flags, True)`
  and on `SyntaxError` applies `renpy.compat.fixes.fix_tokens` (`fix_octal_numbers`,
  `fix_spaceship` `<>`→`!=`, `fix_backtick_repr`, `fix_lines`→`fix_print`/`fix_raise`)
  and on compile `SyntaxError` applies `fix_ast` (`ReorderGlobals`).
- `py_compile` reads `py = source.py` but never branches on it — **no Python 2
  division or bytes semantics**. Also `.rpy` sources parsed on Python 3 get
  `PyCode(py=3)` from `PyCode.__init__` even when their Python code is Python 2 style.

Therefore `py-source-profile` plugin design (for `py3-modern` lane on Py2-derived
source profiles):
- Inject its own plugin-owned `.rpy` (`game/_vnm_plugin_py_source_profile.rpy`) with
  an `init -1000 python:` block (priority band for Python/compile hooks, before
  feature plugins) that wraps `renpy.python.py_compile` **at runtime early enough**
  and ensures lazy compilation uses the wrapped path:
  - Wrapper signature must preserve all `py_compile` parameters (`source, mode,
    filename, lineno, ast_node, cache, py, hashcode, column`).
  - Wrapper applies **token/AST-safe transforms on Python source**, never blind
    regex on dialogue strings:
    - Token-level (`tokenize` on candidate Python text — runs on host Python 3
      tokenizer after light preprocessing only if needed): normalize `<>`, octal
      literals, backticks (Ren'Py `fixes.fix_tokens` already attempts these on
      SyntaxError; wrapper can apply them **unconditionally for Py2-profile sources**
      to handle cases Ren'Py only tries after first failure or misses), and
      `except E, e:` → `except E as e:` via token pattern on `NAME except` → `,` →
      `NAME` → `:`.
    - Builtin compatibility installed once in `init -1000 python:` on `store` or
      via a module-level namespace hook? Avoid global builtins pollution of engine
      code: inject a small compatibility module into game store namespace via
      `renpy.python.store_module`? Simplest non-global mechanism: wrap `PyCode`
      evaluation namespace is complex; safer v1 scope is **syntax-level token
      transforms in `py_compile` wrapper + documented non-goals** (division and
      bytes semantics are NOT emulated on `py3-modern` for Py2 games — that is the
      entire point of `py2-pyapp` lane). Keep `py-source-profile` on `py3-modern`
      Py2-overrides narrow and explicit, and set `py2-pyapp` lane's profile to
      **native Py2 (no Python transform needed)** because Python 2.7 compiles the
      original source natively. That is clean, honest, and avoids pretending a
      regex wrapper emulates Python 2.
  - Cache-key correctness: wrapper passes `source=rewritten_source` and a fresh
    `hashcode = renpy.python.hash32(rewritten_source)` into original `py_compile`
    whenever it changes `source`, so entries cached during pre-hook `update_bytecode`
    (keyed by old `hashcode`) are never reused for rewritten code at execution time.

### 5.7 Config-profile derivation (`config-defaults-profile` plugin)

Derived from bundled `renpy/config.py` vs host `renpy/config.py` literal defaults,
generalizing today's `needs_legacy_image_lookup` (which regex-reads one literal key
`search_prefixes` because whole-module Python 3 `ast.parse` fails on Py2 `config.py`):

- Read literal assignments safely without executing imported `config.py` and
  without requiring Python 3 syntax for the whole file: use Python 3 `tokenize` or
  line-anchored assignment matcher `^(\w+)\s*=\s*(.+)$` where RHS `ast.literal_eval`
  succeeds (numbers, strings, lists of strings/numbers, tuples, booleans, None,
  dicts of literals — all engine config defaults are simple literals). Skip dynamic
  expressions (`os.path...`, function calls, `if` conditionals).
- Compare against host `renpy/config.py` parsed the same way.
- Filter diff through a **curated allowlist of source-reviewed semantic config
  keys** — never apply arbitrary diffs (some `config.py` values should follow the
  host engine, e.g. paths, version strings, internal caches). Initial allowlist
  (each verified in `renpy/config.py` diff between bundled era and host):
  - `search_prefixes` (restores `["", "images/"]` when bundled had it and host is
    `[""]` — note plugin must not conflict with legacy `search_prefixes` plugin;
    plugin registry treats `legacy-search-prefixes` and `config-defaults-profile`
    as `conflictsWith` on the same file/key, unified into one `config-defaults-profile`
    plugin with `legacy-search-prefixes` as its compatibility alias in DB or
    migrated cleanly so they cannot double-apply).
  - `context_clear_layers` (host 7.6+ changed `['screens']` to `['screens', 'top', 'bottom']`),
    `top_layers` (`[]` → `['top']`), `bottom_layers` — semantic screen-layer behavior
    defaults; enable per-key only after config.py tag-diff verification in tests.
  - `rtl` (flipped default in 8.4 line — restore bundled literal `False` only when
    game bundled config explicitly/defaulted `False` and host changed default to
    `True`; restore only defaults, not explicit user overrides — we cannot tell
    game's custom `options.rpy` overrides from engine default, which is why reading
    bundled `renpy/config.py` engine default and emitting `if config.<key> == <host_default>:`
    guarded assignment (like existing `_SHIM` `if config.search_prefixes == [""]:`)
    preserves explicit game overrides set in `options.rpy` if plugin init priority
    ordering respects it! Existing `_SHIM` runs at `init -999 python:` — `options.rpy`
    `init` assignments run after `-999` or before depending on priority — document
    exact ordering check in implementation tests so game `options.rpy` `init` values
    win over plugin defaults).
- Emits one plugin-owned `.rpy` file and records the exact `{key: bundledValue}`
  entries applied in `pluginManifest` (not guessing from runtime symptoms).

### 5.8 Normalizer engineering requirements (anti-piecemeal contract)

- Versioned rule catalog (`NORMALIZER_VERSION` integer bumped on any rule change;
  stored in candidate record and manifest).
- Pure functions over text: `normalize_script_text(text, source_profile,
  normalizer_version) -> NormalizerResult` with no filesystem or network I/O; a thin
  filesystem driver walks owned overlay `.rpy` / `.rpym` files, detaches symlinks,
  writes atomically, and deletes matching stale `.rpyc` for rewritten `.rpy` files.
- Manifest per run: `{normalizerVersion, mode, filesRewritten, totalRewrites,
  byRule: {ruleId: count}, byFile: [{path, lineCount, rules: {ruleId: [lineNumbers...]}}]}`.
  Store line numbers and rule IDs in manifest — **do not dump full script dialogue
  lines into job logs or DB** (keeps logs clean and avoids leaking script text into
  job log viewers).
- Unit tests are built from **synthetic grammar fixtures** (written in test files
  from grammar rules, never copied from real games) covering:
  - positive cases per rule and era (`ru"`, `fr"`, `f"`, `ur"`? `u`+`r` combined
    prefixes, uppercase prefixes, triple-quoted strings);
  - negative cases: bare string lines `f"hello"` where `f` is not a Character;
    Python blocks containing `ru"..."` or `show x:` strings; triple-quoted script
    strings spanning lines; `$ ru "x"` Python lines; `image foo = ...`;
    `image foo:` empty block (must NOT strip colon per §5.4); `transform foo:`
    with empty block (must NOT strip colon); `show foo:` with real indented ATL
    block (must NOT strip colon); trailing comments; CRLF and LF endings; BOM files;
    files with tabs.
- Property tests: line count preserved, indentation prefix preserved, idempotent
  (`normalize(normalize(x)) == normalize(x)`), byte-identical output for non-script
  files.
- Differential tests run inside builder test environment with real SDK(s):
  - For snippets valid on host before normalization: parse AST before and after on
    host, assert `who`, `what`, statement type, and block structure identical.
  - For snippets invalid on host before normalization: assert `renpy compile` (or
    launcher `compile` command) succeeds after normalization with 0 parse errors.
- Runs on both lanes' source profiles where safe (`N1` and `N2` are idempotent and
  semantics-preserving, so running them on both lanes keeps one code path and fewer
  surprises; per-lane enable flags still live in lane manifest).

## 6. Discrete optimization & feature plugin system

### 6.1 Physical layout (real independently modifiable packages)

Directory per plugin under `services/vnm-builder/src/plugins/<plugin_id>/`:

```
services/vnm-builder/src/plugins/
  __init__.py
  registry.py                  # loader, validator, topological scheduler, runner
  manifest_schema.py           # strict manifest validation + semver / lane checks
  lazy_saves/
    plugin.json
    apply.py                   # overlay phase entrypoint
  progressive_policy/
    plugin.json
    apply.py
  config_profile/
    plugin.json
    apply.py
  legacy_launcher_shim/        # build-command adapter is core lane config (see §6.4)
  modern_startup_scheduler/
    plugin.json
    overlay.py                 # overlay cooperative screen prep
    shell.py                   # post-build renpy.js / renpy-pre.js verified hook
  modern_offline_manifest/
    plugin.json
    apply.py                   # shell phase: write_offline_manifest
  pyapp_shell/                 # lane base shell plugin (see §6.4)
    plugin.json
    apply.py                   # shell phase: apply pyapp index.html template
    index_template.html
  modern_shell/
    plugin.json
    apply.py                   # shell phase: apply modern index template + branding
    index_template.html
```

A plugin's implementation imports are loaded only by the registry when the plugin
is selected. Optimizations like lazy saves live entirely inside `lazy_saves/` — its
`.rpy` template text, Python adapter logic, and tests (`tests/plugins/test_lazy_saves.py`)
are modified and tested without editing `builder.py`. Changing one plugin's internal
`.rpy` logic does not require touching other plugins or pipeline stage code.

### 6.2 `plugin.json` manifest contract (validated before running)

```json
{
  "id": "lazy-saves",
  "version": "1.0.0",
  "apiVersion": 1,
  "title": "Lazy save hydration",
  "phases": ["overlay"],
  "supportedLanes": ["py3-modern"],
  "supportedHostVersions": ["8.5.2.26010301"],
  "defaultEnabled": true,
  "required": false,
  "requires": ["save-metadata"],
  "conflictsWith": [],
  "priority": 100,
  "ownsOverlayFiles": ["game/_vnm_lazy_saves.rpy"],
  "ownsShellFiles": [],
  "runtimeMarkers": ["game/_vnm_lazy_saves.rpyc"],
  "offlineImpact": "none"
}
```

Field rules:
- `supportedLanes`: explicit list of lane IDs. Plugin never runs on a lane not in
  this list (enforced in code, not left to convention).
- `supportedHostVersions` (optional): exact host SDK releases (or runtime
  fingerprint IDs from `plugin.json` checks) on which the plugin is compatible.
  Use for fingerprint-pinned optimizations (`modern-startup-scheduler` pinned to
  `8.5.2.26010301` runtime hashes). If omitted, plugin declares compatibility
  across all host versions of its `supportedLanes` — a claim its unit tests must
  back across those lane hosts.
- `required`: distinguishes build-prerequisite capabilities from optimizations.
  All current optimizations (`lazy-saves`, startup scheduler, legacy URL rewrite,
  config profile) are `required: false` unless a lane hard-depends on one (e.g.
  `pyapp-shell` is `required: true` for `py2-pyapp` lane because that lane cannot
  render properly in VNoctis without its shell template).
- `priority` and `initPriority`: deterministic ordering. `priority` orders
  execution inside a phase (ascending, tie-broken by `id`). For overlay plugins
  emitting `.rpy` code, `initPriority` comes from **reserved per-plugin bands** so
  plugin A's `init` priority never collides with plugin B's on the same value:
  - `-1000 .. -901`: Python/compile-hook wrappers (`py-source-profile`)
  - `-900 .. -801`: engine config-default profile (`config-profile`)
  - `-800 .. -101`: feature plugins (`lazy-saves`, `save-metadata`, etc.) — each
    plugin gets a reserved band in a central `init_bands.json` registry table so
    two plugins cannot pick `-50` accidentally; within its band the plugin may
    offset per component. (Ren'Py sorts `initcode` by `(priority, file order)`
    — stable bands make cross-plugin execution order deterministic.)
- `ownsOverlayFiles`: exact list of overlay-relative paths the plugin may create
  or modify (every path must be a unique `.rpy` filename owned by that plugin —
  except plugins explicitly modifying existing game config like
  `progressive_download.txt`, which declares that path and is singleton-checked by
  ownership conflict detection). **No two plugins may list the same path.**
  **No shared concatenated snippet file** (e.g. never all plugins appending Python
  into one `_vnm_shims.rpy` — that is how edits break one another).
- `ownsShellFiles`: output-relative paths post-build plugin may create or modify
  (e.g. `modern-offline-manifest` owns `offline-manifest.json`; `modern-shell`
  owns `index.html` and `web-presplash.webp`). Same uniqueness validation.
- `offlineImpact`: declared `"none" | "affects-inventory" | "requires-offline-support"`
  — lets registry detect incompatible offline combinations (e.g. plugin that
  changes asset fetch layout on a lane without matching offline support → validation
  error or skip per `required`).

### 6.3 Compatibility resolution and isolation guarantees

Registry execution algorithm (`registry.py`):

1. **Load & validate manifests at worker startup** (fail fast on malformed manifest
   or duplicate `id` — a packaging bug, caught in CI).
2. **Select candidate plugins for this build** given `(lane, hostSdkVersion,
   runtimeFingerprints, lanePolicyEnabledPlugins)`:
   - Filter by `phases` (run `overlay` phase in Stage 4, `shell` phase in Stage 6).
   - Filter by `defaultEnabled` or explicit per-build plugin toggle (optional admin
     per-build overrides limited to non-required plugins).
   - Check `supportedLanes` and `supportedHostVersions` / fingerprint check:
     - If compatible → mark `selected`.
     - If incompatible and `required == false` → record `{id, status: "skipped",
       reason: "lane-incompatible" | "host-fingerprint-mismatch"}` in manifest;
       **do not fail the build** and do not partially run `apply` (never run half
       of `modern-startup-scheduler` — this replaces today's ad-hoc `if startup
       and not startup_scheduler: raise RuntimeError` behavior for non-default
       hosts while keeping strict fail-on-corruption *within* a compatible pinned
       host).
     - If incompatible and `required == true` → abort build into `failed-build`
       (`failureStage: "plugin-compatibility"`, clear message on candidate card)
       before invoking `web_build` (never produce a silently broken shell).
3. **Dependency & conflict resolution**:
   - For `requires` entries: if a required dependency plugin is `selected`,
     proceed; if dependency was `skipped` due to incompatibility, skip this plugin
     too with `reason: "dependency-skipped: <dep>"` (or fail if this plugin itself
     `required: true`).
   - For `conflictsWith` (symmetric closure): if two selected plugins conflict,
     fail before build with `plugin-conflict` error naming both IDs (registry config
     error — admin fixes plugin toggles; never arbitrarily run one and drop other).
4. **Topological execution order**: Kahn topological sort on `requires` edges,
   stable priority queue by `(priority, id)`. Deterministic order independent of
   filesystem iteration order.
5. **Isolated execution context (`PluginContext`)** passed to `apply(ctx)`:
   - `ctx.lane` (read-only lane config), `ctx.gameFacts` (read-only preflight facts),
     `ctx.sourceProfile` (string), `ctx.params` (validated plugin params from job).
   - `ctx.write_overlay_file(relpath, content_bytes, init_priority=None)`:
     enforces `relpath in manifest.ownsOverlayFiles` (raises `PluginViolation` if
     plugin tries to write undeclared file — enforced at call boundary, not just
     post-hoc!), writes atomically as real owned file (never symlink), records
     SHA-256 in manifest. For binary assets use `write_overlay_bytes`.
   - Shell phase equivalent: `ctx.write_shell_file(relpath, ...)` restricted to
     `ctx.output_dir` staging directory with `relpath` in `ownsShellFiles` and
     path traversal checks.
   - Plugins do not get `sdk_path` as a writable target (context exposes only
     read-only `ctx.read_host_sdk_text(relpath)` helper for source-verified config
     reads). Plugins never modify imported `game_path` or `/renpy-sdk/...`.
   - Exceptions inside an `optional` plugin: catch, record `status: "failed"` with
     error summary in `pluginManifest`. For pure optimizations (`lazy-saves`,
     `config-profile`), optional plugin failure aborts candidate before `web_build`
     with `failed-build` at `plugin-apply`? Decision: **fail candidate build**
     (`failed-build`, no promotion) even for `required: false` plugin *execution
     errors* when plugin was *selected to run*. Rationale: "skipped due to lane
     incompatibility" is planned and safe; a plugin that was supposed to run and
     crashed halfway leaves unknown overlay state — fail visibly on candidate card
     rather than silently shipping half-shimmed build. `required` only controls
     whether **incompatibility** is fatal vs skip; runtime errors of selected
     plugins always fail the candidate build cleanly. This directly serves
     "so they don't break each other."

### 6.4 Core lane invariants vs plugins — what is NOT a plugin

Keep non-optional engine/build mechanics in lane configuration, not optional
toggles that an admin could turn off into a broken build:
- Disposable overlay creation, `.rpa` unpacking (`unrpa`), patch application,
  symlink detachment on script files, stale `.rpyc` cleanup on rewritten scripts.
- Pre-parse normalizer engine (rule catalog versioned in core or a mandatory
  `lane-compat` module — pre-parse normalization is part of the lane contract, not
  an optional optimization).
- Build launcher selection (`native web_build` vs `prepare_legacy_web_launcher`
  adapter with ZIP64 fix + `webserver` early stub). `legacy-launcher` adapter is
  lane build configuration, not a user-toggleable optimization plugin.
- Base shell template plugin per lane IS modeled as a `required: true` shell plugin
  (`modern-shell` for `py3-modern`, `pyapp-shell` for `py2-pyapp`) so it uses the
  same `ownsShellFiles` contract and cannot collide with offline or branding
  plugins.

### 6.5 Migration map from current `builder.py` hardcoded calls

| Current code location / function | Target home | Phase | Lanes & host compatibility |
| --- | --- | --- | --- |
| `_prepare_archives` (`unrpa` extraction) | Core overlay stage (Stage 3) | Pre-plugin | All lanes |
| `apply_patches` | Core overlay stage (Stage 3) | Pre-plugin | All lanes |
| `create_compressed_overlay` | Core overlay stage (compression step) | Pre-plugin | All lanes |
| `prepare_live2d_support` | **Core overlay materialization (Stage 3)** — stays in `sdk_manager.prepare_live2d_support`, not a plugin | Pre-plugin core overlay | Runs identically for legacy and plugin builds right after overlay creation and before overlay plugins. Decision (Phase 7): Live2D support installation is SDK support-file materialization into the overlay (same class as archive extraction and `apply_patches`), not an optional optimization, and must keep working with `WEB_PLUGIN_REGISTRY=false`. Never duplicated by plugins. |
| `prepare_build_overlay` symlink detach | Core overlay stage (Stage 3 step 5) | Pre-plugin | All lanes |
| `prepare_build_overlay` `search_prefixes` shim + `needs_legacy_image_lookup` | `config-profile` plugin (`legacy-search-prefixes` subsumed) | overlay | Both lanes (bundled default read + host default check — host-agnostic logic comparing bundled vs host values) |
| `adapt_legacy_urlopen_imports` | `legacy-urlopen` plugin | overlay | `py3-modern` only (matches its existing SDK major >= 8 guard) |
| `prepare_save_metadata` | `save-metadata` plugin | overlay | Both lanes — verify emitted `.rpy` is Py2-compatible syntax; plugin `version` tracks Py2/Py3 branch internally with unit tests run through host `compile` on 7.6.3 and 8.5.2 |
| `prepare_lazy_saves` / `publish_lazy_marker` | `lazy-saves` plugin (overlay part) + `lazy-saves` shell marker step (or shell hook in `lazy-saves` with `phases: ["overlay", "shell"]` owning its marker integration via `modern-shell` hook API) | overlay + shell | Declare per-lane after verifying lazy-save `.rpy` works on Py2 7.6.3 (`lazy_saves` default lane support starts `py3-modern` until Py2 test passes — honest manifest gating!) |
| `prepare_startup` / `publish_startup_scheduler` (`startup_web.py`) | `modern-startup-scheduler` plugin (`overlay.py` + `shell.py`) | overlay + shell | `py3-modern`, `supportedHostVersions: ["8.5.2.26010301"]`, exact `renpy.js`/`renpy-pre.js` SHA-256/known fingerprints — never patched onto pyapp or unverified SDKs |
| `progressive_download.txt` default rules | `progressive-policy` plugin | overlay | Both lanes with per-lane rule templates (`py2-pyapp` includes video extensions matching 7.6.3 `ProgressiveFilter` list) |
| `write_offline_manifest` | `modern-offline-manifest` plugin | shell | `py3-modern` (until pyapp offline rules are designed) |
| `write_assets`, `write_build_marker`, sibling zip cleanup | Core shell staging step (Stage 6) | Post-plugin | All lanes; `write_build_marker` adds `lane`, `hostSdkVersion`, `manifestVersion` |

**Registry plugin IDs (exact `plugin.json` `id` values, used by `plugin_overrides`
and candidate `pluginSummary`):** `config_profile`, `lazy_saves`, `legacy_urlopen`,
`modern_offline_manifest`, `modern_shell`, `modern_startup_scheduler`,
`progressive_policy`, `pyapp_shell`, `save_metadata`. Human-readable names in the
table above (`lazy-saves`, `save-metadata`, etc.) are documentation labels; override
maps must use the underscore IDs above. Override keys that do not match a discovered
manifest ID are ignored — `select_and_plan` only looks up `overrides[pid]` for known
manifest IDs. `modern_shell` and `pyapp_shell` are `required: true` base-shell plugins
(`modern_shell` owns `py3-modern` `index.html`, `pyapp_shell` owns `py2-pyapp`
`index.html`); they are not independent optional optimizations.

## 7. Post-build shell hooks — complete engine-source design

### 7.1 Why shell hooks must be template-based, not regex string-patching

Current code has three shell-integration mechanisms that conflict with multi-lane
robustness:

1. `services/vnm-builder/docker-entrypoint.sh` (lines 71–80) copies `web-presplash.webp`
   and `index_mod.html` into `/renpy-sdk/web/` at container startup. Consequences
   verified from source:
   - It mutates the shared SDK cache folder (`check_hash_txt("web")` in
     `launcher/game/mobilebuild.rpy` compares only `web/hash.txt` text to
     `launcher/game/web_hash.txt` — so overwriting `index.html` inside `web/` is not
     caught by that hash check, meaning the cache silently diverges from upstream).
   - It only touches `/renpy-sdk/web`, not versioned SDKs in
     `/renpy-sdk/.vnm-sdk-versions/<version>/web` — so default SDK builds get the
     custom page and cached target SDK builds get upstream `index.html`, an
     invisible split-brain behavior.
   - pyapp builds copy `web/index.html` and replace `%%TITLE%%` (upstream pyapp
     placeholder), whereas `index_mod.html` contains `Ren'Py Web Game` (modern
     placeholder) — cross-contaminating templates breaks title substitution or
     shell scripts.
2. `startup_web.py` string-splices exact occurrences in `renpy.js` (`SLEEP` token
   count) and `renpy-pre.js` (`window.presplashEnd = () => {` count). Verified
   `renpy-pre.js` (8.5.2 `-web.zip`) defines:
   `window.presplashEnd = () => { presplash.remove(); cancelStatusTimeout(); hideStatus(); };`
   and starts with `Module = window.Module || { }; Module.preRun = Module.preRun || [ ];`.
   String-splicing is appropriate ONLY for the tightly fingerprint-locked
   `modern-startup-scheduler` plugin on exact verified 8.5.2 files, never as the
   general shell hook mechanism.

**Replacement architecture:** lanes own post-build shell templates and load
post-scripts into staged `output_dir`. Upstream `service-worker.js` and
`manifest.json` on modern lane are left intact from `web.rpy`'s own post-processing
(`prepare_pwa_files` already set cache name and `manifest.json` values during
`web_build`). Templates replace `index.html` and add owned hook JS/CSS or presplash
image files in staging output.

### 7.2 Engine-derived shell contracts (exact, cited)

#### Common contracts across both shells (verified in 7.6.3 and 8.5.2)

- **Presplash end signal**: `renpy/display/presplash.py` executes
  `emscripten.run_script(r"""presplashEnd();""")` immediately before destroying
  the presplash window and clearing references. Global JS function
  `presplashEnd()` is an upstream engine-level contract on both shells.
- **JS → Python command bridge**: `renpy/display/core.py` `Interface.exec_js_cmd()`
  runs in the `interact_core` loop on `renpy.emscripten` (code shown and verified
  in §4 Stage 7). Both pyapp `index.html` and modern web runtime expose
  `renpy_exec` and `renpy_get`. Semantics:
  - Executes via `py_exec(cmd, hide=True)` — fresh local scope per call.
  - `exec` wrapper JSON-serializes `result` (returned to Promise) or catches
    exceptions and calls `_renpy_cmd_callback` with error info — so exceptions
    inside probe code do not hang Promise forever, they reject via callback
    (with `exec_js_cmd` outer `except Exception` as backstop for callback failure).
  - Requires game loop reaching `interact_core` — stalls if engine is in pure
    non-yielding Python loop.
- **Save filesystem mount**: Emscripten `IDBFS` mounted at `/home/web_user/.renpy`.
  - pyapp `index.html` `create_persistent()` runs in `Module.preRun`:
    `FS.mkdir('/home/web_user/.renpy')` (try/catch), `FS.mount(IDBFS, {}, '/home/web_user/.renpy')`,
    `FS.syncfs(true, callback)`.
  - Modern `renpy-pre.js` `initFs()` mounts IDBFS at same path (`docs/save-sync.md`).
  - `save-sync.js` hooks `Module.preInit` (which runs before `preRun`), wraps
    `IDBFS.getDB` to redirect database name `root` to namespaced DB, and wraps
    `FS.syncfs`. Because it delegates to `originalGetDB`, it uses the runtime's
    own IDBFS schema handling rather than hardcoding IndexedDB layout — but IDBFS
    object store names/keys inside records must be verified on pyapp's older
    Emscripten in the integration spike (see plan Phase 1 gate G1).

#### Modern `renpy.js` shell specifics (8.5.2 `-web.zip` verified)

- Load order in `index.html`: `<script src="renpy-pre.js">` then
  `<script async type="text/javascript" src="renpy.js">` (matching existing
  `index_mod.html`). `save-sync.js` is injected by nginx at `<head>` (`sub_filter` in
  `services/vnm-ui/nginx.conf`) before both.
- `renpy-pre.js` executes `Module = window.Module || { }; Module.preRun = Module.preRun || [ ];`
  — so it **preserves** `window.Module` (and `Module.preInit` pushed by `save-sync.js`)
  and appends to `Module.preRun`.
- Required DOM IDs referenced via `getElementById(...)` in `renpy-pre.js` (exact
  verified set of 13):
  `ContextButton`, `ContextContainer`, `ContextMenu`, `canvas`, `inputDiv`,
  `inputForm`, `inputPrompt`, `inputText`, `overlayDiv`, `presplash`,
  `statusDiv`, `statusProgress`, `statusTextDiv`.
  Any modern lane template must contain all 13 IDs (plus whatever elements
  `index_mod.html` adds for VNoctis status/starfield UI).
- `window.presplashEnd` is assigned by `renpy-pre.js`. A shell wrapper that needs
  notification when game starts can wrap it **after `renpy-pre.js` executes**:
  `<script src="renpy-pre.js"></script><script>/* wrap window.presplashEnd calling original */</script><script async src="renpy.js"></script>`
  — no text modification of `renpy-pre.js` needed for loading-UI composition
  (leave `startup_web.py`'s internal fingerprinted patch alone inside its own
  verified plugin, which updates `window.presplashEnd` wrapper chain — order
  between wrapper script and `startup` plugin verified in unit tests).
- Title placeholder: modern `web.rpy` replaces literal `Ren'Py Web Game` with
  `display_name`. When applying a post-build template to `output_dir/index.html`,
  `web.rpy` has already finished — template application must substitute template
  token `__VNM_GAME_TITLE__` itself with **HTML-escaped** title (never inject raw
  unescaped title into HTML). (Modern upstream `web.rpy` raw replacement already
  uses `display_name`; our template substitution HTML-escapes to avoid `</title>`
  injection.)

#### Pyapp shell specifics (7.6.3 `-web.zip` verified)

- Files copied from `<sdk>/web` to output root: `index.html`, `index.js`, `index.wasm`,
  `pyapp.data`, `pyapp-data.js`, `pythonhome.data`, `pythonhome-data.js`,
  `renpyweb-version.txt` (`hash.txt` and `htaccess.txt` excluded/copied per
  `web.rpy` loop — `hash.txt` skipped by `build_web`; `htaccess.txt` copied).
  `game.zip` is written to `<output>/game.zip` (root). Progressive remote files
  (videos `'video -'`, music `'music -'`, voice `'voice -'`, images `'image w,h'`)
  are copied to `<output>/game/<relative path>` and listed in
  `game/renpyweb_remote_files.txt` inside `game.zip`.
- Boot sequence in pyapp `index.html` + `index.js`:
  1. `index.js` top-level `Module["onRuntimeInitialized"]` parses `location.search`
     into global `_GET` object; `DEFAULT_GAME_FILENAME` is `'game.zip'` unless
     `_GET['game']` matches `^[0-9a-z._-]+$`.
  2. `index.html` script tags load `pythonhome-data.js`, `pyapp-data.js`, then
     `<script async type="text/javascript" src="index.js">`. Note `var Module = {...}`
     in `index.html` body script — **if `save-sync.js` in `<head>` set `window.Module`
     and pushed `Module.preInit`, `var Module = { preInit: [], ... }` overwrites
     `window.Module` with a fresh object literal.**
  3. Emscripten runtime downloads and mounts packages, runs `preRun` hooks
     (`create_persistent` mounts IDBFS), then `onRuntimeInitialized` XHR-downloads
     `game.zip` into FS and calls `gameExtractAndRun()`:
     `PyRun_SimpleString("zipfile.ZipFile('game.zip').extractall('.')")` into MEMFS
     root (`renpy/...`, `game/...` extracted), `FS.unlink('/game.zip')`, checks
     `/game` exists, creates `<div id="presplash">` overlay (image from MEMFS
     `web-presplash.png`/`.jpg`/`.webp` or default), and after 200ms calls
     `Module.ccall('pyapp_runmain', '', [], [], {async: true})`.
  4. Engine runs Python 2.7 Ren'Py, calls global `presplashEnd()` when display
     initializes, and polls `exec_js_cmd()` during `interact_core`.
- Pyapp DOM IDs referenced by `index.html` scripts (verified set):
  `ContextButton`, `ContextContainer`, `ContextMenu`, `ID_SavegamesImport`,
  `canvas`, `presplash` (also dynamically created `div.id = 'presplash'`),
  `progress`, `spinner`, `status`, `statusbar`, `statusbar_container`.
  Note difference from modern IDs: pyapp uses `status`, `statusbar`, `progress`,
  `spinner` — NOT modern `statusDiv`, `statusTextDiv`, `statusProgress`.
- `main.c` in `renpyweb` sets `Py_VerboseFlag = 1` (causes `# ... has bad mtime` /
  `import ...` messages on stderr → pyapp `Module.printErr` sends them to
  `console.error`). Template's `Module.printErr` wrapper or post-build verifier
  console filter classifies lines starting with `#` or matching Python verbose
  import trace format as verbose imports, NOT errors, while still capturing real
  Python tracebacks. (Optional template tweak: override `Module.printErr` in
  template script before `index.js` loads? `Module` is defined in template — set
  `printErr` in `Module` object literal in template to route verbose import traces
  to `console.debug` and genuine errors to `console.error` — clean, no WASM change.)

### 7.3 Shell hook implementation contract (post-build plugins)

Base shell plugin per lane runs **first** in shell phase (`priority: 0`, `ownsShellFiles:
["index.html", "web-presplash.webp"]` or configured presplash file) and writes the
lane's complete `index.html` from its owned template with substitutions:
- `__VNM_GAME_TITLE__`: HTML-escaped display name.
- `__VNM_SHELL_CONFIG_JSON__`: JSON-serialized config placed inside a non-executable
  `<script type="application/json" id="vnm-shell-config">` (or safely escaped JS
  string literal via `json.dumps` with `<` escaped as `\u003c`) carrying `{lane,
  shellFamily, hostSdk, gameId, offlineSupported}` so Player UI and verifier can
  query a single authoritative element `document.getElementById('vnm-shell-config')`.

Shell template ownership rules:
- Template files live inside the base shell plugin directory (`plugins/pyapp_shell/index_template.html`,
  `plugins/modern_shell/index_template.html`) and have unit tests that parse the HTML
  (Python `html.parser`) and assert all required DOM IDs for that shell are present
  and unique (`id` duplicates fail test — e.g. avoid static `id="presplash"` if
  `gameExtractAndRun` also creates `div.id = 'presplash'` at runtime without removing
  static one first — pyapp upstream template does NOT include a static `presplash`
  div; it creates one dynamically! Keep static IDs list matching upstream pyapp
  minus runtime-generated `presplash`, and ensure any `presplash` check in VNoctis
  UI tolerates both static/created states — verified against upstream behavior).
- Post-build wrapper script in template runs after runtime preload script on modern
  (`renpy-pre.js`) and before `index.js` on pyapp (for `Module` merge config must
  be **inside** the `var Module = ...` definition itself in pyapp template — modify
  template `var Module = window.Module = Object.assign({}, window.Module || {}, { ...defaults, preInit: ((window.Module && window.Module.preInit) || []) })` so preInit hooks survive).
- Subsequent shell plugins can only touch files they own; none may overwrite
  `index.html` after base shell plugin. Instead plugins needing to add script tags
  to `index.html` declare `requires: ["pyapp-shell"]` or `["modern-shell"]` and use a
  **documented insertion-point API** owned by base shell plugin: base template contains
  named marker comments `<!-- VNM_SHELL_HEAD_HOOKS -->` and
  `<!-- VNM_SHELL_BODY_END_HOOKS -->`; base shell plugin provides a registry helper
  `inject_shell_hook(ctx, position, script_tag_or_html)` that validates `index.html`
  still contains exactly one marker and replaces it with `html + marker` (marker
  retained for next plugin). Marker count assertion (exactly 1 before injection)
  prevents silent broken edits. Recorded in `pluginManifest` so order is deterministic.

### 7.4 Legacy build launcher ZIP64 and early `webserver` shim (build-time, pre-plugin)

Update `_LEGACY_WEB_BUILD_SHIM` in `compatibility.py` (build lane config):
- Keep `python early` `webserver` stub (prevents importing broken `future`
  stdlib SocketServer/queue shims on Python 2 and binds no port).
- Wrap `build_web(p=p, gui=False)` call so `zipfile.ZipFile` defaults
  `allowZip64=True` during `build_web` only, restoring original `zipfile.ZipFile`
  in `finally`:
  ```python
  import zipfile as _vnm_zipfile
  _vnm_orig_zipfile = _vnm_zipfile.ZipFile
  class _VnmZip64ZipFile(_vnm_orig_zipfile):
      def __init__(self, file, mode="r", compression=_vnm_zipfile.ZIP_STORED,
                   allowZip64=True, *args, **kwargs):
          super(_VnmZip64ZipFile, self).__init__(
              file, mode=mode, compression=compression,
              allowZip64=True, *args, **kwargs)
  _vnm_zipfile.ZipFile = _VnmZip64ZipFile
  try:
      ... existing get_web_destination override and build_web(p=p, gui=False) ...
  finally:
      _vnm_zipfile.ZipFile = _vnm_orig_zipfile
      globals()["get_web_destination"] = original_get_web_destination
  ```
  (Passing `allowZip64=True` explicitly also covers callers passing
  `allowZip64=False` default; only used inside temporary build wrapper.)
- Tests: Python 2 unit test inside builder SDK environment (or unit test via
  Python 3 mock verifying constructor call + `finally` restoration on exception),
  plus a real >4GB / high-entry-count archive smoke test (sparse dummy files or
  large dummy text entries in test env — don't commit large fixtures).

### 7.5 Save domains and server save-sync keying (bridge integration)

From `docs/save-sync.md` and `save-sync.js`:
- Current IDBFS local DB namespace: `vnm-saves:${encodeURIComponent(userId)}:${encodeURIComponent(gameId)}`.
- Current server save records: keyed by `(userId, gameId)` (snapshots survive
  rebuilds and build-directory deletion by design), with `directory` and
  `buildVersion` metadata and `SAVE_BUILD_CHANGED` conflict protection on
  `/saves/directory` registration.
- Consequences for lanes and verification:
  1. **Py2 vs Py3 save domains must be separated** (Py2 pickle protocol / save
     structures differ from Py3 protocol 5 saves). Add optional `vnmSaveDomain`
     query parameter (`py2` or `py3` derived from lane) passed by `Player.jsx` and
     candidate Test Play into game iframe URL:
     - Canonical `saveDomain` values: `"default"` (`py3-modern` production builds
       and omitted parameter from legacy clients), `"py2"` (`py2-pyapp` production
       builds), or `"cand-" + 12 hex chars` (candidate Test Play sandbox). `save-sync.js`
       computes namespace `vnm-saves:<user>:<game>` when domain is `default` (preserves
       all existing IDBFS databases and server save rows byte-for-byte without
       migration) and `vnm-saves:<user>:<game>:<domain>` for non-default domains.
       Non-default domains also suffix `localStorage` metadata/revision keys by domain
       so metadata generations do not cross-talk, and each domain's IndexedDB database
       name is distinct — which also prevents pyapp's older Emscripten IDBFS code from
       opening or upgrading IndexedDB databases created by modern Emscripten.
     - Server `/saves/*` endpoints accept optional `saveDomain` (validated short
       slug `[a-z0-9-]{1,32}`, default `"py3"`/legacy default mapped to current
       behavior so existing clients and old tabs work unchanged). Storage key adds
       `saveDomain` component or separate namespace column/table — **additive DB
       migration** (see rollback plan in development plan doc).
     - Never mix Py2 lane snapshots into legacy `py3`/default server save rows.
  2. **Candidate test-play (`Test Play`)**: already uses candidate-specific
     `vnmBuild` parameter (`Player.jsx` comment at line 230 confirms candidate
     test-play carries candidate build identity). Keep candidate test-play isolated
     so candidate experiments never overwrite production save directory metadata
     (the 409 `SAVE_BUILD_CHANGED` observed in practice comes from shared
     `(userId, gameId)` directory rows across different build identities — give
     candidate test play a distinct `saveDomain` like `cand` or candidate-scoped
     directory row rather than sharing the production `directory` slot). Specify
     exact behavior in plan task and test: candidate test-play reads production
     saves read-only on request (optional explicit user action "Copy production
     saves to candidate sandbox" — v2/nice-to-have, not v1) or starts in candidate
     sandbox cleanly, and never mutates production save directory rows. v1 rule:
     candidate Test Play uses `saveDomain = "cand:<shortCandidateId>"`? Careful:
     short candidate ID per candidate means separate sandbox per candidate — clean,
     fully isolated, disposable with candidate when admin deletes candidate
     (delete candidate sandbox saves via explicit cascade only on candidate
     delete — not on build fail!). Validate domain string length ≤32 (`cand-` +
     first 12 hex chars of candidate UUID = 17 chars).

## 8. Candidate records, evidence, and UI contract

### 8.1 Separation of evidence: log vs candidate summary

- **Full build log**: complete, unabridged stdout/stderr from build job is retained
  in build log storage (and streamed during run). Candidate/build modal links to
  the full log and displays it with the existing log viewer. The log is the full
  evidence narrative; it is not the source of truth for status badges.
- **Candidate record (DB)** holds concise structured facts and results used by UI
  cards and modals (never inferred from last log line):
  - Identity & build config: `candidateId`, `label`, `gameId`, `jobId`,
    `lane`, `hostSdkVersion`, `sourceProfile`, `saveDomain`, `promoteOnPass`,
    `isProductionCandidate` (normal build vs manual override test), patch list
    with revisions, `compressAssets`, timestamps (`createdAt`, `buildStartedAt`,
    `buildFinishedAt`, `verifiedAt`), `buildDurationMs`.
  - Basic build facts/result: `buildStatus` (`queued`/`running`/`succeeded`/`failed`),
    `failureSummary` (nullable: `{stage, exitCode, primaryError, errorCount}`),
    `artifactsAvailable` (bool), `sizeBytes`, `videoExternalizedCount` (count of
    `'video -'` lines read from `game/renpyweb_remote_files.txt` inside `game.zip`
    or staging manifest — read once during staging into DB so card/modal does not
    open multi-hundred-MB `game.zip` on every poll!), `offlineSupported`,
    `sdkTargetKind` (lane default vs override), `git`/`manifestVersion`.
  - Normalizer summary: `{normalizerVersion, filesRewritten, totalRewrites,
    byRule}` (full per-line manifest saved as JSON artifact file linked from
    candidate).
  - Plugin manifest summary: array of `{id, version, phase, status
    (applied/skipped/failed), reason?}`.
  - Playwright summary: `playwrightStatus` (`pending`/`running`/`passed`/`failed`/
    `timeout`/`not-run`), `playwrightDurationMs`, `bootMs`, `videoProbe` (`{ran,
    passed, videoWidth, videoHeight, timeAdvanced}`), `failureChecks` (names of
    failed check IDs), `screenshotPaths` (candidate evidence URLs), link to full
    JSON report. Full console tail and tracebacks live in the JSON report file on
    disk, not duplicated into list endpoints (list endpoint returns lightweight
    fields only).
  - Lifecycle: `promotedAt`, `isProductionActive` (or derived from game's active
    web build pointer matching this candidate), `destroyedAt`/`status`
    (`destroying`/`destroyed` explicit only), `notes` (admin free-text field on
    candidate — earlier user request for notes about why builds don't work; keep
    if already in v1.3 `notes` column — reuse it!).
- **Slot-handle promotion contract (implemented):** promotion swaps candidate
  directory contents with the active directory. The candidate row ID stays bound
  to `dirName` (the candidate directory path), so after a promotion that displaced
  an existing active build, that row now describes the **displaced previous build**
  and all build-specific fields (`jobId`, `sdkTarget`, `hostSdkVersion`, `lane`,
  `builtAt`, `sizeBytes`, on-disk marker) are updated to match it, while Playwright
  fields are reset (`playwrightStatus: 'not-run'`, `playwrightSummary: null`) and
  `promoteOnPass` set to `false`. Cards must never show one build's verification
  summary over another build's files. Startup reconciliation repairs pre-fix mixed
  rows by comparing on-disk `.vnm-build.json` against row `hostSdkVersion`, and
  prefers `offlineSupported` from the active build marker over repurposed rows.
- Candidate cards in Manager stack as wide, individually managed rows/cards
  (matches earlier branch direction: multiple candidates visible, each showing
  lane badge, host SDK version, basic build & Playwright result, notes field, and
  actions: Test Play (if `artifactsAvailable`), Promote (if eligible; disabled with
  tooltip if unverified unless admin confirms override), Re-run verification,
  Edit notes, Destroy (confirm dialog)). Destroy never happens automatically.

### 8.2 API and worker responsibilities

- `vnm-builder` orchestrates Stages 0–7 and writes candidate progress/results via
  internal API callbacks (like current `_notify_api_status`) and writes evidence
  files (`manifest.json`, `playwright-report.json`, screenshots, full log) to the
  candidate directory under `/web-builds/.vnm-candidates/<gameId>/<candidateId>/`.
- `vnm-api` owns candidate DB rows, status transitions, promotion transaction
  (atomic DB update after atomic filesystem `publish_build` — coordinate so crash
  mid-promotion recovers on startup reconciliation: on startup, candidates whose
  staging dir contains `promotion-complete` marker but DB `promotedAt` is null get
  reconciled; production active web build marker `write_build_marker` already
  writes `game_id`/`job_id` for reconciliation — extend marker with `candidateId`),
  candidate destroy endpoint (admin-only: deletes candidate files and marks
  `destroyed` or deletes row + preserves audit history summary in build history —
  admin explicit action only), and Playwright trigger/status endpoints.
- Keep candidate Playwright runs inside the build worker (which already has CPU
  budget controls and Python/Node environment) or a dedicated verifier worker in
  the builder container — use bounded concurrency (1 browser verification at a
  time per worker by default, queue others) so Playwright Chromium instances do
  not starve active `web_build` jobs of CPU.

## 9. Non-goals and explicit boundaries for v1

- Monkeypatching-heavy games: detected and labeled, never auto-shimmed by guessing
  internal engine layouts. Admin can test candidates and choose Native.
- Python 2 numeric/bytes semantics emulation on Python 3 hosts: not attempted.
  Python 2 games run on `py2-pyapp` by default; `py3-modern` lane on Py2 sources is
  only an admin candidate override.
- Automatic AST/schema renaming across files (image tags, labels, custom screen
  variables): out of scope for pre-parse normalizer; handled by lane routing or
  reported as findings.
- Full offline asset caching for `pyapp` shell in v1: explicit non-goal unless a
  dedicated pyapp offline plugin is implemented and tested (`offlineSupported:
  false` recorded on pyapp candidates).
- 8.6.2 host cutover is a pinned-host upgrade workstream within `py3-modern` lane
  (gated by ledger diff + smoke suite + real catalog tests), not mixed into initial
  lane plumbing until `py3-modern` on 8.5.2 and `py2-pyapp` on 7.6.3 are both proven.
- `pyapp` games requiring Python < 7.4-only semantics beyond `N1`/`N2`/config shims:
  surfaced by `errors.txt` / Playwright failure on candidate card for admin review,
  not patched one game at a time.
