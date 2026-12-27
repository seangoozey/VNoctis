# AGENTS.md

These instructions apply to the entire VNoctis repository. See `CLAUDE.md` for
architecture and development commands, and `docs/fork-development.md` for the
independent-fork baseline and deployment notes.

## Repository and remote baseline

- VNoctis is independently maintained in `seangoozey/VNoctis`.
- `origin` is `https://github.com/seangoozey/VNoctis.git` and is the canonical
  remote for branches, pull requests, tags, and releases.
- The original `starrlord/VNoctis` project is historical context, not an active
  integration target. Do not add an `upstream` remote, synchronize with it, or
  open pull requests against it unless the owner explicitly requests that work.
- `main` is the stable integration branch. Keep it releasable; do not commit
  feature development directly to it.
- Preserve published history. Never force-push `main`, reuse/move release tags,
  or rewrite shared history.

## Start every unit of work on a branch

Start from the current `origin/main`, with unrelated local changes left alone:

```bash
git status --short
git switch main
git pull --ff-only origin main
git switch -c feature/short-feature-name
```

Use lowercase kebab-case names and the appropriate prefix:

| Prefix | Use |
| --- | --- |
| `feature/` | A cohesive user-facing capability or internally significant enhancement |
| `fix/` | A standalone defect fix, including an urgent fix to `main` |
| `refactor/` | Behavior-preserving code restructuring |
| `docs/` | Documentation-only work |
| `chore/` | Dependencies, tooling, or repository maintenance |
| `release/` | Version/changelog updates and release-blocking fixes only |

Existing `codex/*` and unprefixed branches are historical; do not use them as the
naming convention for new work.

Push the branch with its upstream tracking configured once work is ready to save
or share:

```bash
git push -u origin feature/short-feature-name
```

### What belongs on one feature branch

- Include the implementation, tests, documentation, configuration examples, and
  database migrations needed for one cohesive feature.
- Include refactors and fixes that are required to complete that feature.
- Split work when it delivers an independently testable capability or requires
  unrelated product decisions. A large feature may use several sequential
  feature branches rather than one long-lived branch.
- Put unrelated defects or improvements on their own `fix/*`, `chore/*`, or
  `docs/*` branch. Mention a discovered issue to the owner instead of silently
  expanding scope.
- Do not create a separate branch for every commit, small subtask, test file, or
  follow-up fix belonging to the same feature.

## Commits and branch maintenance

- Keep commits atomic and understandable; use concise Conventional Commit
  subjects such as `feat:`, `fix:`, `docs:`, `refactor:`, `test:`, or `chore:`.
- Stage intended files explicitly. Review `git status` and the staged diff before
  committing; do not use a blanket add that could include local artifacts.
- Never commit secrets, `.env`, databases, game content, generated build output,
  local logs, test-bed data, or machine-specific settings.
- Update a long-lived branch with `git fetch origin` followed by
  `git merge origin/main`, then rerun relevant validation. Do not rebase or
  force-push a published/shared branch without explicit owner approval.
- Do not amend published commits, run history-rewriting commands, delete
  branches, or clean untracked files without explicit owner approval.

## Feature completion and merge approval

A feature is ready to propose for merge only when:

1. Its agreed acceptance criteria are implemented, including error and edge
   cases relevant to the feature.
2. Relevant automated tests and production builds pass. Add or update regression
   tests for changed behavior; perform a focused UI/API/runtime smoke test when
   automation does not cover the change.
3. There are no known unresolved defects within the feature's scope and no known
   regressions in affected workflows. Report test evidence and remaining risk;
   never claim absolute bug-freedom based only on a green test run.
4. Documentation, configuration examples, and migrations are complete, and the
   diff contains no unrelated or generated files.
5. The branch has been pushed to `origin` and a pull request targets `main` in
   `seangoozey/VNoctis`, never the historical upstream repository.

The owner decides when the feature is functionally complete and explicitly
approves merging. Passing tests alone are not merge authorization. Agents must
not merge a pull request or merge into local `main` without that approval.

After approval:

- Use a non-squash merge commit (equivalent to `git merge --no-ff`) so the
  feature boundary and commit history remain visible.
- Resolve and validate any new conflicts with `main` before merging.
- Delete local and remote feature branches only after confirming the merge and
  receiving owner approval for the deletion.
- Deployment is a separate decision; merging does not authorize deployment.

## Versioning and releases

Use Semantic Versioning `MAJOR.MINOR.PATCH` for the application:

- **MAJOR**: incompatible API/configuration changes, required manual migration,
  or removal of supported behavior.
- **MINOR**: backward-compatible features and enhancements.
- **PATCH**: backward-compatible defect fixes and maintenance.

The user-visible application version is in `services/vnm-ui/package.json`, and
Vite exposes it to the UI. That file and its lockfile are the canonical release
version source until a dedicated release-tooling change establishes a single
root version source. `services/vnm-api/package.json` is private service metadata,
not a second application version; do not use its version for release tags.

Do not bump application versions on ordinary feature branches. Prepare a release
after the intended features are merged:

1. Branch from updated `main` as `release/vX.Y.Z`.
2. Update the UI manifest and lockfile together, for example with
   `cd services/vnm-ui && npm version X.Y.Z --no-git-tag-version`.
3. Create/update `CHANGELOG.md` with notable changes, migration requirements,
   and known issues. Include only version/changelog updates and release-blocking
   fixes on the release branch.
4. Run the full relevant regression/build suite and obtain explicit owner
   approval, then merge the release branch into `main` with a merge commit.
5. Tag the exact merged `main` commit with an annotated tag and push only that
   tag to `origin`:

   ```bash
   git tag -a vX.Y.Z <merged-main-commit> -m "VNoctis vX.Y.Z"
   git push origin vX.Y.Z
   ```

Version tags trigger the existing Docker image workflow. Tags are immutable: if
a release is defective, publish a new patch version rather than deleting or
moving its tag. Deploy immutable version tags or image digests rather than
relying on `latest` for reproducibility.

## Git hygiene safeguards

- Prefer `git pull --ff-only` on `main`; stop on divergence rather than creating
  an accidental merge or rewriting history.
- Use `git fetch --prune origin` to refresh remote-tracking state. Pruning does
  not authorize deleting local branches.
- Keep unrelated worktrees and local experiments out of the branch's diff.
- Do not publish private library game titles (especially adult game names) or
  machine-specific private paths in commits, public repo docs, issues, or PR
  text/comments; use abbreviations or code names (e.g. LTA, AC).
- Preserve `pre-independent-main-2026-10-18` and release tags as historical and
  deployment rollback references.
- Before any cleanup or destructive operation, explain what will be affected and
  obtain owner confirmation. When uncertain, stop and ask rather than guessing.
