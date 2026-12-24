# Changelog

All notable changes to VNoctis are documented in this file. The format is based
on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and release versions
follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.1.0] - 2026-12-24

The first feature release of the independently maintained VNoctis project since
version 1.0.2.

### Added

- Per-user save synchronization, save history, orphaned-save management, and
  portable save backup import/export across users and devices.
- In-game save import/export, incremental save caching, browser asset caching,
  offline preparation, and storage management controls.
- Durable background imports and builds with progress, diagnostics, reusable
  assets, and resumable game uploads.
- Managed game patches with reusable import dialogs and patch validation.
- Cloudflare R2 publication settings, static gallery generation, and published
  game links.
- Game-specific Ren'Py SDK management, versioned SDK caches, per-game overrides,
  and a reviewed pinned-series SDK selection policy.
- Persistent Live2D support for cached SDK versions and deployments.
- GitHub Container Registry image publication and independent-fork deployment
  defaults.

### Changed

- Moved save preparation into a Web Worker and improved startup responsiveness,
  background loading, and pipelined imports.
- Consolidated Compose build configuration while preserving the documented
  deployment overlays and existing data-mount requirements.
- Expanded regression coverage and operational documentation for saves,
  background jobs, imports, startup, storage, and SDK behavior.

### Fixed

- Autosave rotation/catalog races, rejected upload retries, duplicate uploads,
  and save restoration reliability.
- Legacy Ren'Py web build compatibility, including URL loading, OpenGL runtime
  requirements, legacy preview-server handling, and Ren'Py 7.4 SDK selection.
- Patch storage preservation during startup cleanup and SDK-related build
  regressions.

### Migration notes

- Back up the application database, persisted configuration, signing/session
  keys, game data, and save data before upgrading an existing deployment.
- Apply the included Prisma migrations and follow the existing-server transition
  guidance in `docs/fork-development.md`; a save backup ZIP is not a complete
  application backup.
- Preserve the existing Compose overlays, data mounts, game directory names, and
  browser origin unless an intentional migration is planned.
