# Independent VNoctis development

## Baseline

The independently maintained fork is `seangoozey/VNoctis`. The VNoctis name and
upstream attribution are retained. Its `main` starts from the integrated
`server-combined` commit `6f02d0d`, including save sync/history/backups, browser
asset caching and offline preparation, legacy Ren'Py lookup compatibility,
background imports/builds and compression improvements.

The annotated tag `pre-independent-main-2026-10-18` preserves the previous fork
`main` at `bf7a871`. Promotion preserves the full commit/merge history; it does
not rewrite or squash it. Existing feature branches and upstream PRs are left
intact. Their review status does not gate work on this fork.

## Branch and remote workflow

The independently maintained repository is the canonical remote:

- `origin`: https://github.com/seangoozey/VNoctis.git

The original `starrlord/VNoctis` repository is historical context, not an active
integration target. An `upstream` remote is not required; do not synchronize
with it or open new pull requests against it unless explicitly requested.
Remote names are local Git settings, and an older server checkout may use
`fork` for the independent repository. Check `git remote -v` before copying
commands that name a remote.

New work starts from this fork's `main` on a dedicated branch:

```bash
git switch main
git pull --ff-only origin main
git switch -c feature/feature-name
# Make and validate the change, then commit it.
git push -u origin feature/feature-name
```

Use `fix/`, `refactor/`, `docs/`, or `chore/` instead of `feature/` where those
better describe the work. Existing `codex/*` and unprefixed branch names are
historical. Follow [the repository agent instructions](../AGENTS.md) for feature
scope, validation, explicit merge approval, branch cleanup, and release policy.

Merge owner-approved, reviewed/tested features into this fork's `main` with a
non-squash merge commit. Deploy tested commits or release tags from there;
merging alone does not authorize deployment. `server-combined` remains as a
historical integration branch; it does not need another parallel stream of new
feature merges. Old PR branches remain available for historical review, but new
work does not have to be split across them or offered to the original project.

## Images and source builds

`compose.yml` defaults to this fork's image namespace:

- `ghcr.io/seangoozey/vnoctis-vnm-api:latest`
- `ghcr.io/seangoozey/vnoctis-vnm-builder:latest`
- `ghcr.io/seangoozey/vnoctis-vnm-ui:latest`

The existing Docker Images workflow uses the repository owner for publication
and runs on `main` pushes, version tags and manual dispatch when GitHub Actions
is enabled. Verify its first successful run and package visibility before using
anonymous image pulls. This change does not establish that those packages are
already published. Prefer immutable image tags/digests for a tested deployment.

Source builds need no published package. The unified `compose.yml` keeps the same
bind mounts and environment for builds and published-image deployments. Set these
values in `.env`:

```dotenv
VNM_PULL_POLICY=never
VNM_API_IMAGE=vnoctis-vnm-api:local
VNM_BUILDER_IMAGE=vnoctis-vnm-builder:local
VNM_UI_IMAGE=vnoctis-vnm-ui:local
```

Then run:

```bash
sudo docker compose config --quiet
sudo docker compose build vnm-api vnm-builder vnm-ui
sudo docker compose up -d --no-build --force-recreate vnm-api vnm-builder vnm-ui
```

The older standalone `compose_local_build.yml` uses named data volumes. Existing
installations using it must keep those volumes or migrate them explicitly; it
is not an interchangeable replacement for the bind-mount deployment above.

## Existing server transition

Promoting a development branch does not migrate or redeploy the TrueNAS server.
Before changing that checkout:

1. Record its current commit, Compose files, project name, `.env` settings and
   resolved mount locations. Preserve local Compose edits and permission/resource
   overrides before switching branches. Do not commit secrets, game files, data
   backups or server-only overrides to the public repository.
2. Export an all-user save backup, and take a consistent backup/snapshot of the
   deployment data. The save ZIP is not a complete application backup: it excludes
   account passwords/roles, settings, game files and web builds. Quiesce writers
   before copying SQLite data; include any WAL/sidecar state required by the
   backup method. Preserve `.env`, persisted signing/session keys and user IDs.
3. Keep the same data mounts, game directory names and browser origin where
   possible. The server root can change if the data is moved intentionally;
   directory-derived game identities and browser origin/account namespaces
   still determine automatic save/cache reuse. Renamed games need explicit
   mapping during save-backup restore. See [portable backups](save-sync.md#portable-save-backups).
4. Update to this fork's tested `main` commit. Standard deployments run from
   `compose.yml` with settings in `.env` (`docker compose up -d`).
   `compose.save-sync.yml` is a deprecated leftover from work that was already
   merged — do not pass `-f compose.save-sync.yml` (delete the local file once
   you are satisfied nothing references it). If the server still has other
   deliberate local overrides, review and keep passing only those override
   files via `-f`, retaining any custom volume, port, or permission settings.
5. Build/pull the chosen images, recreate the services and verify users, library,
   save ownership/history, imports, animations, Jobs and storage behavior before
   treating the transition as complete. Keep the pre-transition data backup for
   rollback; after schema migrations, an old application image alone may not be
   a sufficient rollback.

A fresh deployment can restore all-user saves before games are installed. Review
account mappings; newly created users are viewers and need passwords set by an
administrator. Missing games retain their saves until matching game identities
return. That remains separate from preserving an existing application's database.

## Overhaul roadmap

Keep changes small enough to test and roll back independently. This records the
next discussion and implementation order, not authorization for every item:

1. **Loading experience:** integrate save initialization into the game's progress
   display. After asset downloads finish, show “Preparing saves…” while the
   existing startup gate completes; do not make the toast control execution.
2. **Deployment and release foundation:** verify fork-owned image publication,
   add an automated regression gate, implement release tooling around the
   [version policy](../AGENTS.md#versioning-and-releases), reconcile the two
   older Compose layouts, and resolve the README's missing license-file link
   from verified upstream licensing before changing license text.
3. **Product/interface inventory:** agree the navigation, dashboard, library,
   launcher, Jobs and settings changes before redesigning them. Preserve
   admin/viewer boundaries, mobile layouts, accessibility and offline behavior.
4. **Implementation audit:** review startup/sync/storage boundaries and the
   background-job lifecycle, separate product decisions from refactoring, and
   keep migrations compatible with real existing libraries and save history.

The local ignored `test-data/feature-tracker` contains detailed investigation and
validation history; it is not part of a clone or a Git backup. This tracked guide
is the shared baseline for independent development. Detailed redesign scope and
priorities still need to be agreed.
