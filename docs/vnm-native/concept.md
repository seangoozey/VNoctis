# vnm-native Concept

> **Latest status (2026-12-25, M1 in progress on `feature/native-integration`):** M1 integration into VNoctis (`vnm-api` + `vnm-ui`) is implemented on `feature/native-integration` with locked defaults D37 (O1–O6). See `integrated-deploy.md` and `integration-plan.md` §10. Still unmerged; M4 security audit required before `main` merge. The D34/D35 history below is retained for context.
>
> **Prior status (2026-12-25, D34 — R&D pause by owner):** Technical feasibility is proven end-to-end on the Tesla P40 server over LAN and cellular WAN (direct non-relayed WebRTC UDP, NVENC, VirtualGL GPU OpenGL, audio, saves, deterministic latency benchmark suite). Owner's return-on-effort verdict: **middling at best — technically "very doable, if not legitimately smart", but only barely clears the "can we do it / should we do it" bar.** Owner's personal alternative on fixed locations is native local installs with Syncthing-synced save folders (impractical on phone). Unmerged on `feature/vnm-native` (PR #4 open, do **not** merge without explicit owner approval and post-integration security audit). **Updated direction (D35, 2026-12-25):** owner wants to pursue VNoctis integration (`vnm-api` + web auth gating), keeping direct UDP port forwards as interim transport and deferring the full security audit until after API/web integration. See `decisions.md` D34 and `services/vnm-native/README.md` for full measured findings and teardown instructions.

## Problem

Ren'Py `web_build` is a great distribution format when a game supports it: it produces static web assets that run on desktop, mobile, or tablet browsers and can be cached for offline play with save resync to VNoctis when reconnected.

However, Ren'Py games do not share a sealed, uniform engine:

- Games override or monkeypatch engine classes and methods from `game/` scripts (`BaseChar`, `ADVCharacter`, `renpy.character`, custom `__call__` actions), or ship custom Python modules and native plugins (`.pyd`/DLL/`.so`).
- Some games are large and complex (tens of thousands of images, heavy custom UIs, custom phone/viewport systems) built against native-only assumptions and never tested on Emscripten.
- Ren'Py 7.x `web_build` imposes its own web-only behavior: progressive-download remote file loading and render-cache flushes, placeholder swaps, no real threads, stripped video files, and a sandboxed Emscripten Python runtime.
- Consequently, a game can work flawlessly on native desktop Ren'Py and still hit an endless sequence of web-only runtime exceptions. Making every such game work in `web_build` is out of scope and unbounded.

## Proposal

Run the **native Linux Ren'Py executable** inside a dedicated container (`vnm-native`) on the server, and stream video/audio/input between that container and the user's browser using **KasmVNC** (WebSocket transport + HTML5 client).

The browser presents the VNoctis library interface and embeds the KasmVNC client in the existing game player experience. Game pixels, engine execution, save files, and CPU/RAM usage live on the server; the browser is a remote window and input device.

## Relationship to existing `web_build` mode

Two complementary runtime modes per game, not a replacement:

| Mode | Runtime | Offline play | Build step | Server cost | Save location |
|---|---|---|---|---|---|
| **Web Build** (existing) | Ren'Py `web_build` output in browser (WASM) | Supported (inherited from upstream; **owner does not use or require offline play**) | Required (can be long) | Static file serving after build | Browser storage synced to server |
| **Native Stream** (`vnm-native`) | Native Linux Ren'Py binary in container | No — requires live connection to server | **None** (uses game files directly, or bundled Linux runtime) | Live container CPU/RAM while session is active | **Per-user, per-game server-side save directory** (simpler, user-bound persistence) |

Owner's actual access pattern: connect from a browser on whatever device is in use. Native streaming keeps that exact experience; offline capability is not a deciding factor.

## Primary user experience

The owner's target usage is **personal / low-concurrency** (one user at a time on a headless server with a GPU, with sequential sessions across multiple games):

1. Open game A → click **Play (Native)** (or choose native mode on the game page).
2. Play in the embedded VNoctis player view (keyboard, mouse, audio; touch supported on mobile browsers).
3. Close game A → backend stops game A's process tree cleanly. Saves persist on disk.
4. Open game B → game B starts in its own save directory.
5. Close game B, reopen game A → game A starts fresh and resumes from its saved games/autosave/persistent data (reopening restores from disk saves, **not** frozen live RAM state).

Non-goals:

- Offline play in native mode (inherently requires server connectivity).
- Proving arbitrary games are bug-free before running them (Layer 3 pre-publish headless browser smoke gating was explicitly rejected by the owner).
- Maintaining game-specific patches to make individual games (e.g. Another Chance) work under Emscripten `web_build`.
- High-concurrency public MMO-style session hosting (though auth and basic resource limits still apply so streams are private and bounded).

## Why this works for games like Another Chance

- The PC distribution of Another Chance already contains `AnotherChance.sh` and `lib/linux-x86_64/librenpython.so`, so it launches with **zero packaging or SDK download** on its exact shipped 7.4.4 runtime.
- It bypasses `webloader`, progressive download placeholders, Emscripten Python 2 differences, and video stripping.
- Native saves on the server are ordinary Ren'Py save files, so VNoctis's existing save backup/export machinery can back them up and users can export or cross-load them elsewhere.

## Role of pre-flight (Layer 1 & Layer 2)

Static pre-flight (`feature/web-preflight`) and target-SDK `lint` remain valuable independently:

- Tell the admin *before* spending time on `web_build` whether a game will lose videos, fail to load native plugins or Live2D, externalize thousands of progressive images, or monkeypatch engine internals.
- Recommend (not force) a runtime mode per game: `web_build` for clean games where offline mode matters, or `native-stream` for native-compatible games that are poor `web_build` candidates.
- For `native-stream`, Layer 1 can verify Linux native binary presence (`lib/linux-x86_64` / `.sh`) and flag Windows-only native `.pyd` plugins that would break on Linux too.
