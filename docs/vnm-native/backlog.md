# vnm-native backlog (post-v1 items)

Items deliberately deferred out of initial `native-integration` v1 scope (tracked here because GitHub Issues are disabled on `seangoozey/VNoctis`; migrate to GitHub Issues if enabled).

## Mobile touch UX (backlog, post-v1)

1. **Hover simulation for mobile touch play**
   - Touch devices have no native mouse hover, which hurts games with hover-to-inspect or hover-to-preview menus.
   - Needs real touch UX design and testing on physical phones/tablets (candidates: tap-to-hover mode toggle, virtual pointer mode, long-press hover).

2. **Mobile fullscreen exit ergonomics (lower priority)**
   - On mobile, exiting a fullscreen native game currently relies on OS back gesture/button (inelegant, may navigate away / disrupt stream view).
   - Fullscreen API support also varies on mobile Chrome and iOS Safari (non-video element fullscreen unsupported on iOS).
   - Direction: mobile touch HUD pass with a small persistent exit control or edge-tap HUD reveal and graceful fallback when `requestFullscreen` is unavailable.

## Post-PR #5 feature branches (Bucket 2, branch from updated `main`)

3. **`feature/native-launch-mode` — single Play or Native button + Native system tag/filter**
   - Add per-game launch mode preference (`auto` | `web` | `native`, small Prisma migration) combined with existing preflight `game.nativeCapable` (`nativeStream.suitableForNativeStream`).
   - Default proposal for `auto`: web `▶ Play` unless web build failed/unbuilt or native-only plugin warning indicates native need (then Native); active running session always shows `▶ Resume` first.
   - Add a **system filter chip** (`Native` / `Native-ready`) in `SearchAndFilter` backed by `game.nativeCapable`, plus an optional Native badge on `GameCard`. Do **not** inject synthetic tags into `game.tags` (that array holds VNDB + user tags and is written back on tag edits).

4. **`feature/web-build-cleanup` — web build cleanup + Failed build reclassification**
   - Never auto-delete a working web build merely because native ran — that breaks web play on other devices and R2-published builds.
   - Games with `buildStatus === 'failed'` that pass native validation should surface as native-ready (badge/filter) without corrupting `buildStatus` web-build semantics (`built`/`stale`/`failed`).
   - Provide an explicit confirmed **Remove web build** action that cleans `/web-builds/<dir>`, `.zip`, related patch build cache/logs, handles R2 published state (unpublish first or block with warning), and resets `buildStatus` to `unbuilt`/null rather than overloading `failed`.

5. **Investigation — LTA video workaround vs preflight scan**
   - LTA had broken videos in web builds and was made to work via an unrecorded workaround. Game is not on dev PC (only LI is).
   - Compare on-disk workaround against `services/vnm-builder/src/preflight.py` (`VIDEO_EXTENSIONS = {.ogv, .webm, .mp4, .mkv, .avi}`, `_MOVIE_API_RE` matching `Movie(` and `movie_cutscene`).
   - Read-only server inspection commands:
     ```bash
     G=/path/to/LTAGame/game
     ls -la "$G"/*.rpy "$G"/*.rpyc 2>/dev/null
     find "$G" -type f \( -iname "*.avi" -o -iname "*.mkv" -o -iname "*.mpg" -o -iname "*.mpeg" -o -iname "*.wmv" -o -iname "*.webm" -o -iname "*.ogv" -o -iname "*.mp4" \) | head -40
     grep -rn -i -E "movie_cutscene|class Movie|renpy\.movie|Movie\(" "$G"/*.rpy 2>/dev/null | head -30
     ```
   - Only open a `fix/` branch if findings reveal a general video compatibility/preflight improvement; otherwise document as a per-game patch note.
