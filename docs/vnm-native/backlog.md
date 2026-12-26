# vnm-native backlog (post-v1 items)

Deferred items tracked on GitHub Issues for `seangoozey/VNoctis` (Issues were enabled by owner on 2026-12-26). None are in scope for `feature/native-integration` v1 / PR #5.

## Mobile touch UX (backlog, post-v1)

- **Issue #8 — Hover simulation for mobile touch play**
  Touch devices lack native mouse hover; needs real touch UX design and physical phone/tablet testing (tap-to-hover mode, virtual pointer mode, or long-press hover).
- **Issue #9 — Mobile fullscreen exit ergonomics (lower priority)**
  Exiting fullscreen currently relies on OS back gesture/button (may navigate away). Fullscreen API support also differs on mobile Chrome and iOS Safari. Direction: mobile touch HUD pass with persistent small exit control or edge-tap reveal.

## Post-PR #5 feature branches (Bucket 2, branch from updated `main`)

- **Issue #10 — Per-game Web/Native mode & web→native reconciliation (`feature/native-launch-mode`)**
  Reconciliation = managing games that were intended for web build but couldn't reliably be web-built/run, and converting them to Native games instead. Today preflight/lint only *suggest* viability; there is no per-game mode override. Admin workflow during setup (switchable back and forth during testing): judge preflight + lint → optionally attempt a web build → set per-game mode Web or Native directly. Per-game launch preference (`auto` | `web` | `native`, Prisma column); running session shows `▶ Resume` first. System filter chip in `SearchAndFilter` backed by mode + `nativeCapable` (never inject synthetic tags into VNDB/user `game.tags`); refine PR #5's simple card/modal badges. Must not overload web `buildStatus` or auto-delete working web builds — coordinate with Issue #11.
- **Issue #11 — Web build cleanup and Failed build reclassification (`feature/web-build-cleanup`)**
  Non-destructive default: never auto-delete working web builds when native runs; surface native-ready on `buildStatus === 'failed'` games without overloading web `buildStatus`; explicit confirmed Remove web build action handling files, `.zip`, caches, R2 publish state, and clean `buildStatus` reset.
- **Issue #12 — Investigate LTA video workaround vs preflight scan (investigation)**
  Compare on-disk workaround on server with `services/vnm-builder/src/preflight.py` (`VIDEO_EXTENSIONS`, `_MOVIE_API_RE`) using read-only inspection commands in the issue. Open a fix branch only if a general video compatibility/preflight improvement emerges.
