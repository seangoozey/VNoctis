# Web Builder Plugin Contract and Plugin Manager Plan

Status: design proposal (audits `apiVersion: 1` as implemented; defines the external
`apiVersion: 2` target for third-party plugins). Tracked in GitHub issue #28.
Multi-playable build variants and their save-domain policy are tracked separately
in GitHub issue #27. No code changes to the plugin runtime are made by this document.

## 1. Goal

Plugins are self-contained packages that modify a web build's script overlay or
post-build HTML/JS shell without editing the core builder. Two classes exist:

- **Lane-wide feature plugins** — optimizations or runtime services applied to
  any compatible game on a lane (e.g. progressive download rules, lazy saves,
  startup scheduler, offline manifest, shell selection).
- **Game-targeted compatibility plugins** — narrow, explicitly scoped shims that
  monkeypatch a specific game's known quirk (by game ID, source fingerprint, or
  engine version), defaulting to **off** unless targeting matches or an admin
  opts in per build.

Third-party developers must be able to build a plugin package against a stable,
documented contract and install it into a running VNoctis instance through an
admin **Plugin Manager** without rebuilding Docker images or editing core files.

## 2. Current state (`apiVersion: 1`, verified in code)

Source of truth: `services/vnm-builder/src/plugins/` (`manifest_schema.py`,
`context.py`, `registry.py`).

### 2.1 Package layout and discovery

- A plugin lives in a subdirectory of `src/plugins/` whose directory name equals
  its `id`. Subdirectories starting with `_` are ignored.
- Required files: `plugin.json` and `apply.py` (plus optional `__init__.py`).
- Loaded via `importlib.import_module(f"plugins.{plugin_id}.apply")` — **in the
  same Python process as the builder**.
- Discovery scans **only** the bundled `src/plugins/` directory inside the image.
  There is no external plugin directory, no install/uninstall API, and no
  admin UI for plugins.
- `initPriority`, when non-null, must fall inside a band allocated to that exact
  plugin ID in `src/plugins/init_bands.json`. Today only four bundled plugins
  have bands (`modern_startup_scheduler`, `config_profile`, `lazy_saves`,
  `save_metadata`). Any external package setting a non-null `initPriority` fails
  discovery unless core `init_bands.json` is edited. Most bundled plugins leave
  `initPriority: null` and write explicit `init <n> python:` headers inside the
  `.rpy` files they own.

### 2.2 Manifest fields (`apiVersion: 1`)

| Field | Required / default | Constraint |
| --- | --- | --- |
| `id` | required | `^[a-z][a-z0-9_]{0,63}$`, must equal directory name |
| `version` | required | semver-ish `x.y.z` (optional prerelease suffix) |
| `apiVersion` | required | must be `1` |
| `title` | default `id` | non-empty string |
| `phases` | required, non-empty | subset of `["overlay", "shell"]` |
| `supportedLanes` | required, non-empty | subset of `["py3-modern", "py2-pyapp"]` |
| `supportedHostVersions` | default `null` (any) | non-empty list of SDK version/release strings |
| `defaultEnabled` | default `true` | boolean |
| `required` | default `false` | if `true`, cannot be disabled by override and incompatibility aborts the build (on a lane it targets) |
| `modifiesExistingScripts` | default `false` | allows changing pre-existing overlay `.rpy` files |
| `requires` | default `[]` | plugin IDs that must also be enabled |
| `conflictsWith` | default `[]` | symmetric conflict closure; conflict aborts pre-build |
| `priority` | default `100` | integer; topological order over `requires` uses `(priority, id)` min-heap |
| `initPriority` | default `null` | integer in `[-1000, 9999]` and inside `init_bands.json` band for `id` |
| `ownsOverlayFiles` | default `[]` | safe relative POSIX paths (no `..`, leading `/`, `\`, `:`, NUL, duplicates) |
| `ownsShellFiles` | default `[]` | safe relative POSIX paths |
| `runtimeMarkers` | default `[]` | list of strings |
| `offlineImpact` | default `"none"` | `none`, `affects-inventory`, or `requires-offline-support` |

Cross-plugin checks at discovery time:
- Two plugins on overlapping `supportedLanes` cannot declare the same
  `ownsOverlayFiles` path or `ownsShellFiles` path (hard `ManifestError`).
- Unknown `requires` or `conflictsWith` IDs fail discovery (a plugin referencing
  an uninstalled plugin cannot even be discovered today).

### 2.3 Entrypoints and return values (`apply.py`)

- `check(ctx) -> (ok: bool, reason: str | None)` (optional): called during
  `select_and_plan`, **before** `web_build`. Returning `False` skips the plugin
  with `reason` (required plugins abort instead). Exceptions are caught and
  treated as skip reason `compatibility-check-error: ...`.
- `apply_overlay(ctx)` (required if `"overlay"` in `phases`): runs after the
  pre-parse normalizer and before `web_build` compiles/copies the overlay.
- `apply_shell(ctx)` (required if `"shell"` in `phases`): runs after `web_build`
  produces `output_dir`. If a plugin declares both `overlay` and `shell`, shell
  is skipped with reason `overlay-not-applied` when overlay did not return
  `applied`.
- Accepted return values from `apply_*`: `None` (applied), `True`/`False`
  (applied / skipped `"declined"`), or `{"status": "applied"|"skipped",
  "reason": "..."}`.
- Any uncaught exception in `apply_*` raises `PluginExecutionError` and **fails
  the build candidate**. Half-shimmed overlays are never silently promoted.

### 2.4 `ctx` surface (`PluginContext`)

Read-only context attributes/properties:
- `ctx.plugin_id`, `ctx.lane`, `ctx.host_version`, `ctx.host_release`
- `ctx.host_sdk_path` (`Path`), `ctx.sdk_path` (alias), `ctx.sdk_version` (alias)
- `ctx.overlay_dir` (`Path`), `ctx.output_dir` (`Path | None`, `None` in overlay phase)
- `ctx.source_game_path` (`Path | None`), `ctx.source_profile` (e.g. `py2`, `py3`)
- `ctx.game_facts` (dict), `ctx.params` (dict), `ctx.manifest` (normalized dict),
  `ctx.provenance` (dict), `ctx.shared` (per-plugin dict persisted across that
  plugin's own phases in the same build — not shared between plugins)
- `ctx.read_host_sdk_bytes(relpath) -> bytes` (returns `b""` on miss),
  `ctx.read_host_sdk_text(relpath) -> str | None`
- `ctx.read_source_game_bytes(relpath) -> bytes | None`

Checked write methods (enforced by `_check_owner`):
- `ctx.write_overlay_bytes(relpath, data)` / `ctx.write_overlay_file(relpath, str_or_bytes)`
  — `relpath` must be listed in `ownsOverlayFiles`; atomic write; symlink-parent
  escape check; records SHA-256 in `ctx.provenance`.
- `ctx.write_shell_bytes(relpath, data)` / `ctx.write_shell_file(relpath, str_or_bytes)`
  — `relpath` must be listed in `ownsShellFiles` (shell phase only).
- `ctx.inject_shell_hook(position, snippet)` — inserts HTML/JS into a named
  marker slot in base-shell `index.html` via `base_shell.inject_html_marker`.
  Markers are retained so multiple plugins compose in deterministic order.
  Plugins using hooks should leave `ownsShellFiles` empty so they do not collide
  with the required base-shell plugin (`modern_shell` or `pyapp_shell`).

In-process escape hatches (used by bundled wrappers):
- `ctx.apply_overlay_wrapper(fn, *args, **kwargs)` and
  `ctx.apply_shell_wrapper(fn, target_arg, *args, **kwargs)` run a Python callable
  `fn(overlay_or_output_dir, ...)` and then diff files on disk to verify that
  only owned paths were added/changed and (when `modifiesExistingScripts` is
  false) no pre-existing `.rpy` changed. This **post-hoc file diff check** is a
  strong primitive we can reuse for out-of-process plugins.

### 2.5 Per-plugin selection and reporting

- `select_and_plan(..., enabled_overrides=..., params_by_plugin=...)` already
  supports per-build enable/disable overrides (non-`required` plugins only) and
  per-plugin parameter dicts (`ctx.params`).
- Builder `main.py` accepts `pluginOverrides` from job input and passes it to
  `build_game(plugin_overrides=...)`.
- Results are recorded per plugin (`id`, `version`, `status`:
  `applied`/`skipped`/`failed`/`not-run`, `reason`, and per-phase status when a
  plugin has multiple phases) in `pluginSummary` (`plugin_summary(plan)`),
  persisted on candidate metadata and written into the promoted active marker
  (`.vnm-build.json`). The UI already renders applied plugins and skip reasons
  on both active and candidate cards.

## 3. Honest gap analysis vs. the portable goal

Today the system is a **clean internal modular architecture**, not yet a
third-party plugin ecosystem. Specifically:

1. **In-process code runs with full container privileges.** `vnm-builder` runs as
   root (`PUID: "0"`) with `/games`, `/renpy-sdk`, and `/web-builds` mounted.
   `_check_owner` restricts `ctx.write_*`, but a plugin's Python code can call
   `open()`, `os.remove()`, `subprocess`, or `socket` directly. Uploading or
   importing third-party Python into this process would be arbitrary root code
   execution. Never run third-party plugins inside `vnm-api` either (it holds
   database credentials and JWT secrets).
2. **Python callables cannot cross a process boundary.**
   `apply_overlay_wrapper` / `apply_shell_wrapper` accept live Python functions,
   and `ctx.shared` is an in-memory Python dict. An out-of-process plugin
   contract must expose only serializable data and filesystem operations.
3. **Discovery is bundled-only and brittle to partial installs.** Packages are
   imported by `plugins.<id>.apply` (so `id` cannot contain dots without breaking
   module paths), directory must equal `id`, non-null `initPriority` requires
   editing core `init_bands.json`, and `requires`/`conflictsWith` referencing an
   absent plugin fail global discovery — meaning uninstalling a dependency
   breaks discovery of every other plugin.
4. **Per-game monkeypatch targeting is ad-hoc.** A plugin can inspect
   `ctx.game_facts` (`gameId`, `engineVersion`, etc.) in `check()` or
   `apply_overlay()`, and `modifiesExistingScripts: true` permits editing
   existing overlay scripts. But the manifest has no declarative `targeting`
   block, `defaultEnabled` defaults to `true` globally, and there is no
   game-scoped enable rule — so shipping a game-specific monkeypatch as a normal
   default-on plugin risks leaking its shims into unrelated games.
5. **API/UI plumbing for overrides and params is incomplete.** Although
   `select_and_plan` and builder `main.py` support overrides and params, API
   `build.js` does not map request-body `pluginOverrides` / `pluginParams` into
   `jobInput`, and Build Options has no per-plugin toggles or parameter inputs.
6. **Phase surface is deliberately narrow.** Only `overlay` (post-normalizer,
   pre-`web_build`) and `shell` (post-`web_build`) exist. There are no plugin
   hooks for preflight, normalization, source translation, or post-build
   verification. This is a feature for v1 portability (small, stable contract),
   and new hook phases should be added only deliberately.

## 4. Proposed external contract (`apiVersion: 2` draft)

`apiVersion: 1` remains valid for bundled in-process plugins (marked
`trust: "bundled"`). External installed plugins use `apiVersion: 2` and run
**out of process** in a sandbox. Bundled plugins may also be migrated to the
sandboxed runner later if desired, without changing their visible behavior.

### 4.1 Package layout and manifest v2

```
<namespace>.<plugin_name>/
  plugin.json
  main.py                # entry script (configurable via "entrypoint")
  vnm_plugin_sdk.py      # optional vendored client helper (or injected by runner)
```

Example `plugin.json`:

```json
{
  "id": "acme.title_video_compat",
  "version": "1.2.0",
  "apiVersion": 2,
  "title": "Title screen video compatibility",
  "entrypoint": "main.py",
  "phases": ["overlay"],
  "supportedLanes": ["py3-modern", "py2-pyapp"],
  "supportedHostVersions": null,
  "defaultEnabled": false,
  "required": false,
  "modifiesExistingScripts": true,
  "requires": [],
  "conflictsWith": [],
  "priority": 100,
  "initPriority": null,
  "ownsOverlayFiles": ["vnm_ext_acme_title_video.rpy"],
  "ownsShellFiles": [],
  "shellHooks": [],
  "runtimeMarkers": ["acme-title-video-v1"],
  "offlineImpact": "none",
  "targeting": {
    "gameIds": [],
    "gameFingerprints": [],
    "engineVersionPrefixes": ["7."],
    "onMatch": "enable"
  },
  "paramsSchema": {
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "searchPrefixes": {
        "type": "array",
        "items": { "type": "string" },
        "default": ["", "images/"]
      }
    }
  }
}
```

Rules and changes vs. v1:

- **Namespaced IDs:** `id` matches
  `^[a-z][a-z0-9-]{0,31}\.[a-z][a-z0-9_]{0,63}$`. Directory name on disk no
  longer has to equal `id` for external roots, and `entrypoint` is executed as a
  script path (`subprocess`), never `import_module("plugins.<id>...")`.
  Bundled v1 flat IDs remain a reserved namespace (an external plugin cannot
  claim an un-namespaced `id`).
- **Declarative game targeting (`targeting`):** optional. Match dimensions
  (`gameIds`, `gameFingerprints`, `engineVersionPrefixes`) are ANDed when more
  than one non-empty list is present; an empty list means wildcard on that
  dimension (at least one dimension must be non-empty). Selection precedence:
  1. `required: true` → always enabled (cannot appear with `targeting`).
  2. Explicit per-build `pluginOverrides[id]` (`true`/`false`) → wins over everything.
  3. Explicit game-level plugin opt-in/opt-out setting (admin-saved per game) →
     wins over `targeting` and `defaultEnabled`.
  4. If `targeting` is present and matches → apply `targeting.onMatch`
     (`"enable"` or `"disable"`). If `targeting` is present and does **not**
     match → **skip** (`reason: "target-not-matched"`), even if
     `defaultEnabled` is `true`. This guarantees a game-specific monkeypatch can
     never leak into a non-target game.
  5. Otherwise → `defaultEnabled`.
  Validation rejects a game-targeted plugin (`targeting != null`) that declares
  `defaultEnabled: true` without `onMatch` semantics — in fact, because rule 4
  already skips non-matches, `targeting` alone confines it safely. External
  game-targeted plugins should also omit `modifiesExistingScripts` unless truly
  needed, or scope script edits to files matching a declared
  `modifiesScriptAllowlist` (new optional list of globs, narrower than all
  `.rpy`). When absent and `modifiesExistingScripts` is `true`, existing
  post-run hash checks still apply, and `targeting` confines which games are
  exposed to those edits.
- **`initPriority`:** keep `null` for external plugins. Plugins emit their own
  `init <n> python:` blocks inside owned `.rpy` files (same pattern as
  `lazy_saves`, `progressive_policy`, `legacy_urlopen`). If an external plugin
  needs an early priority, the sandbox validator allows `initPriority` only from
  a reserved external band (e.g. `[2000, 2999]`) without consulting core
  `init_bands.json`, and the host — not the plugin — enforces it on generated
  `.rpy` headers or via a host-owned `zz_external_init_order.rpy` wrapper.
  Recommendation for contract v2: **do not support non-null `initPriority` for
  external plugins**; document explicit `init <n>` headers instead.
- **Unknown `requires`/`conflictsWith`:** validate against the **installed**
  catalog at selection time per build (producing a per-plugin skip or
  `plugin-conflict` failure), never as a global `discover_plugins()` crash that
  breaks unrelated plugins. Missing `requires` for a selected plugin →
  `dependency-missing: <id>` skip (or build abort only if `required: true`).
- **`shellHooks` (declarative allowlist):** list of base-shell marker keys from
  `base_shell.SHELL_HOOK_MARKERS` this plugin may write into via
  `inject_shell_hook`. Valid keys today are `VNM_SHELL_HEAD`,
  `VNM_SHELL_AFTER_PREJS`, and `VNM_SHELL_END`. If declared, plugin may not also
  list `index.html` in `ownsShellFiles`.

### 4.2 Out-of-process execution model (no live `ctx` callables)

Each external plugin invocation (`check`, `apply_overlay`, `apply_shell`) runs
as a fresh sandboxed subprocess:

- **Inputs** are passed as a single JSON document on stdin (or a read-only file
  mounted at `/input/request.json`):
  - `apiVersion: 2`, `hook` (`"check" | "overlay" | "shell"`), `phase`
  - `manifest` (normalized, including `paramsSchema` defaults already merged
    with validated `params`)
  - `lane`, `hostVersion`, `hostRelease`, `sourceProfile`, `gameFacts` (sanitized
    dict: `gameId`, `engineVersion`, `fingerprints`, video/monkeypatch summary —
    no server filesystem paths outside sandbox mount points)
  - `paths` (container-internal mount points inside the sandbox):
    `sdkDir` (read-only), `sourceGameDir` (read-only), `overlayDir` (private
    read-write copy or shared overlay mount scoped to this build step),
    `outputDir` (shell phase only, private read-write)
- **Client helper (`vnm_plugin_sdk.py`):** a tiny pure-Python stdlib-only module
  placed on `PYTHONPATH` by the runner (and also documented so developers can
  vendor it). It exposes an ergonomic `ctx`-like API backed by local filesystem
  reads/writes and a `ctx.hooks` list:
  - `ctx.read_host_sdk_text(relpath)` / `bytes` — reads under `sdkDir`
  - `ctx.read_source_game_bytes(relpath)` — reads under `sourceGameDir`
  - `ctx.read_overlay_text(relpath)` — needed by `modifiesExistingScripts`
    plugins that patch existing scripts
  - `ctx.write_overlay_file(relpath, content)` / `bytes`
  - `ctx.write_shell_file(relpath, content)` / `bytes`
  - `ctx.inject_shell_hook(position, snippet)` — appends
    `{"position": position, "snippet": snippet}` to the result's hook list
    rather than editing `index.html` directly
- **Outputs:** script exits `0` and writes/prints a JSON result (last line of
  stdout or `/output/result.json`):
  `{"status": "applied"|"skipped", "reason": "...", "shellHooks": [...],
  "check": {"ok": true, "reason": null}}`. Non-zero exit or invalid JSON =
  plugin failure → candidate build fails with `PluginExecutionError`
  (`plugin-id`, phase, stderr tail truncated to e.g. 2,000 chars, full log kept
  in the job build log). Stdout/stderr during execution is streamed into the
  job's build log under `[plugin <id>]` lines so plugin authors can debug with
  ordinary `print()` — never return huge base64 blobs through stdout.
- **Host-enforced write boundary (reusing the v1 diff verifier):**
  Because filesystem permissions alone cannot stop a subprocess from modifying
  *unowned* files inside a writable overlay/output dir, the runner snapshots
  file hashes (and directory entry sets) before invocation and verifies after
  invocation — **the exact logic already proven in `apply_overlay_wrapper` and
  `apply_shell_wrapper`**:
  - New/changed/deleted overlay paths must be in `ownsOverlayFiles`.
  - Changed pre-existing `.rpy` files require `modifiesExistingScripts: true`.
  - Changed/new/deleted shell paths must be in `ownsShellFiles`; `shellHooks`
    entries are validated against `shellHooks` allowlist positions and snippet
    size cap (e.g. 256 KiB per hook) and inserted by the **trusted host** via
    `inject_html_marker` with symlink checks on `index.html`.
  - Any violation raises `PluginViolation` and fails the build.

### 4.3 Sandbox requirements (non-negotiable for external code)

Run external plugin processes with OS/container isolation, **not** bare
`subprocess` inside the root builder container:

- Dedicated unprivileged user (non-root UID), `no-new-privileges`, drop all Linux
  capabilities, `RLIMIT_CPU` / `RLIMIT_AS` (memory) / `RLIMIT_NPROC` / file-size
  limits, hard wall-clock timeout per hook (default 60s for `check` and
  `overlay`, 60s for `shell`, configurable per manifest up to a hard max like
  300s for heavy AST plugins).
- Read-only bind mounts for `sdkDir` and `sourceGameDir` (mounted **without**
  write permission and with a private mount namespace so symlinks cannot reach
  the real `/games` write mount). Prefer exposing a **staged read-only snapshot
  or per-plugin sandbox copy of overlay files** rather than the live shared
  overlay, so a crashing/malicious plugin cannot corrupt other plugins' work
  mid-build; copy back only verified owned changes. (For very large overlays,
  stage via hardlinks into a scratch dir + copy-on-write semantics or
  `overlayfs` upperdir per plugin — verify owned changes from the upperdir,
  discard upperdir on failure. `overlayfs` upperdir is the clean fit here and
  makes post-run diff verification trivial and O(changes).)
- **No network access** (`network_mode: none` or isolated namespace with no
  egress) and scrubbed environment (only `PATH`, `HOME=/tmp`, `LANG`, `LC_ALL`,
  `PYTHONHASHSEED=0`, `VNM_PLUGIN_SDK_VERSION=2` — never pass `DATABASE_URL`,
  JWT secrets, tokens, or proxy env vars).
- Never mount the Docker socket into the sandbox, and never run plugin code in
  `vnm-api`. Orchestration lives in `vnm-builder` or a dedicated locked-down
  runner service/sidecar.

### 4.4 External storage, versioning, and reproducibility

- Persist external plugins on a named volume mounted at `/vnm-plugins` in the
  builder (read/write only for a privileged installer step in API or a small
  manager helper — **never writable by the sandboxed plugin process**, which
  only gets its own package dir read-only).
- On-disk layout: `/vnm-plugins/<namespace>.<name>/<version>/` (immutable once
  installed) plus a small JSON pointer `/vnm-plugins/index.json` mapping plugin
  `id` → active version. Atomic update = write `index.json.tmp` + `os.replace`.
- Install pipeline (admin-only):
  1. Upload `.zip` (cap compressed and uncompressed size; reject symlinks,
     absolute paths, `..` traversal — zip-slip check).
  2. Unpack into staging dir on the same volume.
  3. Validate `plugin.json` against schema v2; require `entrypoint` file exists;
     require no `initPriority` non-null; check `ownsOverlayFiles`/`ownsShellFiles`
     conflicts against installed + bundled manifests for overlapping lanes;
     reject `index.html` ownership when `shellHooks` used.
  4. Move to `<id>/<version>/` and atomically update `index.json`.
  - Upload/install **never executes** `check()` or `apply_*()` on the host.
    Running a plugin is only ever done inside the build sandbox (or an explicit
    admin "sandbox dry-run check" that uses the same sandbox).
- **Build pinning & history:** when a build job is queued, the API resolves the
  effective plugin plan IDs to concrete versions and stores
  `resolvedPlugins: [{ id, version, manifestSha256, enabled, params }]` in
  `jobInput`. The builder executes **those exact versions**, failing clearly
  (`plugin-version-unavailable: id@version`) if a pinned version was uninstalled
  rather than silently swapping in a newer version. Candidate `pluginSummary`
  continues to record `id` + `version` + `status` + `reason` per plugin, so build
  history always answers "which plugins and versions were baked into this build?".

## 5. Plugin Manager & API plan (phased)

### Phase P1 — Build-time override & parameter plumbing (no external code yet)

- API `build.js` / `buildJobs.js`: accept optional `pluginOverrides` (map of
  `id` → boolean; reject toggling `required: true` plugins off) and
  `pluginParams` (map of `id` → object validated against that plugin's
  `paramsSchema` subset). Persist in `jobInput` alongside existing lane options.
- Builder `main.py`: read `pluginParams` from job input (it already reads
  `pluginOverrides`) and pass `params_by_plugin` into `select_and_plan` (which
  already threads `params` to `ctx.params`). Extend `pluginSummary` items with
  optional `params` (sanitized to JSON-safe values, size-capped) or keep params
  on the candidate metadata record only — do not leak secrets (params schemas
  may mark fields `"secret": true` → redact from logs/summaries).
- Catalog endpoint `GET /api/v1/plugins` (admin): returns manifest metadata only
  (parsed from `plugin.json` files on disk, never importing/executing `apply.py`)
  plus per-lane support and declared `paramsSchema`.
- Build Options UI (plugin mode): collapsible "Lane plugins" section listing
  plugins compatible with the selected lane/host, checkboxes honoring
  `defaultEnabled`, per-plugin parameter fields from `paramsSchema` (small
  supported subset: string, number, boolean, enum, string-list, JSON), and a
  note showing which plugins are required/base-shell.

### Phase P2 — Sandboxed runner and `apiVersion: 2` contract

- Implement `plugin-sandbox` runner (isolated container or hardened subprocess
  launcher with mount namespaces + `overlayfs` upperdir per invocation), the
  pre/post ownership diff verifier (extracted from `context.py` so both v1
  wrappers and v2 runner share one tested verifier), and `vnm_plugin_sdk.py`.
- Extend `manifest_schema.py` for `apiVersion: 2` (namespaced `id`, `targeting`,
  `paramsSchema`, `shellHooks` allowlist, `entrypoint`), per-build installed-set
  resolution (no global crash on missing deps), and `targeting` precedence.
- Keep bundled v1 plugins working unchanged; run the full existing builder
  test suite plus adversarial plugin tests:
  - writes to an unowned overlay file / deletes a file / edits an existing
    `.rpy` without permission → `PluginViolation`
  - tries to read host secrets/env or reach network → sandbox blocks
  - infinite loop / memory bomb → timeout / `RLIMIT_AS` kill without hanging
    the build worker permanently
  - symlinked overlay path pointing outside overlay root → rejected
  - `shellHooks` snippet containing `</script>` escaping / disallowed marker →
    policy checked and test-run by Playwright verifier before promotion.

### Phase P3 — Admin Plugin Manager UI & game-level targeting

- Admin → **Plugins** section (dashboard/admin area):
  - Table of bundled + installed plugins: ID, version, source (bundled/external),
    lanes, default enabled, params configured, status.
  - Upload `.zip` / update version / uninstall (uninstall refuses while any
    queued/running job pins that version; warns about historical candidate
    records that reference it — those records keep displaying `id@version` from
    their stored `pluginSummary`).
  - Per-game plugin policy UI (on the game Build Options page or Game detail):
    lists game-targeted plugins (`targeting != null`) that **match this game**,
    lets admin enable/disable them for this game (stored in DB, e.g. game plugin
    policy JSON column or small table `GamePluginSetting(gameId, pluginId,
    enabled, paramsJson)`), with clear label: "Game-specific compatibility shim
    — applies only to builds of this game with overrides enabled."
- Cross-references:
  - Build history / notes (`BuildHistory` drawer and failed-build records) show
    the resolved plugin set so admins comparing attempts can see "this attempt
    used game-shim X v1.1.0 on lane `py2-pyapp`" vs "shim disabled".

## 6. Design guardrails (avoid piecemealing)

1. **No new global flags per plugin.** A plugin is a package with a manifest,
   `params`, `targeting`, and per-build overrides — not a new env var + API
   branch per feature.
2. **Plugins never modify other plugins' owned files.** Extend via new owned
   overlay files and `inject_shell_hook` slots. Cross-plugin data passing uses
   explicit versioned contracts (not mutable shared dicts in v2). If two
   plugins conflict functionally (e.g. two save hooks), express it with
   `conflictsWith` so planning fails fast pre-build with a readable message.
3. **Determinism and provenance:** same manifest + params + source inputs +
   host SDK must produce the same owned file outputs. Record SHA-256 provenance
   for every owned file written by external plugins (host computes it during
   the post-run diff verification and stores it in `provenance`).
4. **Verifier remains the gate:** plugin `status: "applied"` only means the
   plugin ran and respected its file boundaries. Only Playwright verification
   (plus optional video/save checks) establishes browser playability, and
   auto-promotion policy continues to respect `playwrightGate` and monkeypatch
   screening rules.
