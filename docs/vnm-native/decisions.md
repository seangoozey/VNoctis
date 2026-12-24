# vnm-native Decision Log

Format: each decision records status (`Decided` by owner, `Proposed` by agent pending owner confirmation, `Rejected` by owner, `Open`) and rationale.

## Decided (owner-confirmed)

### D1. Native Linux streaming is a complement to `web_build`, not a replacement — Decided
`web_build` remains primary where it works because of offline/cached play and save resync. `vnm-native` serves games that can never feasibly run via `web_build` and accepts the requirement of always being connected to the server.

### D2. Streaming stack: KasmVNC; Selkies and Sunshine/Moonlight not used — Decided
- Owner prefers KasmVNC. Owner has used Selkies previously and judged it not right for this job.
- Sunshine/Moonlight were not needed after Kasm was chosen.
- Plain unmodified VNC without Kasm audio support is insufficient unless audio is solved separately (see D3).

### D3. Audio is desirable, exact sync is not mission-critical — Decided
Owner: "audio sync is not mission critical here." Slight audio start delay on voice lines is acceptable. Start with KasmVNC audio over WebSocket; if Kasm audio is unreliable in Phase 0 PoC, a separate PulseAudio HTTP/WebSocket Opus stream into browser `<audio>`/WebAudio is an acceptable simpler fallback.

### D4. GPU optional, owner wants it enabled on their headless server first — Decided
- Optional at deploy time; do not bake GPU into the image as mandatory.
- **Implementation clarification recorded:** GPU passthrough is a **container runtime / Compose** concern (devices, env vars, runtime reservations), **not a Dockerfile build arg**. Same image should support software `llvmpipe` fallback and GPU GL.
- Use `.env` + optional Compose override file (e.g. `compose.native-gpu.yml`) or profiles for devices/runtime selection.
- Local Windows Docker Desktop uses WSL2 (no `/dev/dri` directly; `/dev/dxg` for WSL GPU). Server Linux GPU is the primary target for GPU testing.

### D5. Low concurrency target; sequential A → close → B → close → A flow — Decided
Owner does not expect many concurrent users and cannot easily test concurrent-user scenarios live. Primary flow is sequential opening/closing of different games and returning to earlier ones. Design for **one active game per `vnm-native` slot** with clean teardown between games (409 Busy if occupied by another session), rather than complex multi-session multiplexing inside one container.

### D6. Dedicated `vnm-native` container; `vnm-api` is its only control client — Decided
Game code must not run inside `vnm-api` or `vnm-builder`. Put game execution in its own `vnm-native` container, with `vnm-api` communicating with it (supervisor HTTP on internal Docker network). Game container must be isolated from VNoctis data/secrets and from damaging the rest of the server.

### D7. Same VNoctis auth route and seamless embedded interface — Decided
Native stream must sit behind VNoctis's auth and embed inside the existing interface (not a separate raw VNC port the user opens outside VNoctis). Proposed mechanism (`auth_request` in `vnm-ui` nginx → `vnm-api` auth-check, plus same-origin iframe to KasmVNC client) is `[Proposed]` until ticket/cookie details are settled.

### D8. Layer 1 (static pre-flight) and Layer 2 (`lint`) approved for immediate build on `feature/web-preflight` — Decided
Layer 1 and Layer 2 are sensible and slot into the engine build interface. Build them on branch `feature/web-preflight` off `origin/main`. They are separate from and do not block `vnm-native` design.

### D9. Another Chance web-specific game-script chasing is out of scope — Decided
Making Another Chance specifically playable via Emscripten `web_build` is outside project scope. Native 7.4.4 runs it fine; chasing its custom Python script/runtime bugs under web is unbounded. General accommodations for older engines (SDK policy, packaging adapters) remain in scope.

## Rejected (do not re-propose as default architecture)

### R1. Layer 3 pre-publish headless browser smoke test gate — Rejected
Owner judged pre-publish automated browser smoke testing between packaging and publishing ("Layer 3") to be "probably insane" for this project. Do not add an automated browser playthrough gate to the build pipeline. (Using Playwright/browser manually for one-off verification and tests is fine and separate.)

### R2. Selkies / Sunshine+Moonlight as primary streaming stack — Rejected
See D2.

### R3. Running native game processes inside `vnm-api` or `vnm-builder` — Rejected
See D6.

## Proposed defaults (pending owner confirmation during implementation)

- **P1. Process-group kill + read-only container rootfs instead of Docker restart per switch:** supervisor inside `vnm-native` kills the whole process group (`killpg`) on stop/switch and uses per-session tmpfs `HOME`/`TMPDIR`, so switching games does not require Docker socket access to restart the container. Validate no zombie processes in Phase 0.
- **P2. Short-lived stream ticket exchanged for an HttpOnly cookie scoped to `/native-stream/`:** needed only if VNoctis's current JWT lives in `localStorage` (`Authorization: Bearer`) and therefore does not automatically accompany `<iframe>` or nginx `auth_request` requests. Check `useAuth.jsx` and API auth middleware first; prefer existing HttpOnly cookie if one already exists.
- **P3. Native saves in a dedicated bind/volume (`/saves` or `data/native-saves/...`):** keep mapping to VNoctis save metadata so existing backup/export tooling can cover them.
- **P4. Optional Compose profile for `vnm-native`:** allow deployments that only want `web_build` to skip running `vnm-native`. Owner's deployment will enable it.

## Open questions

1. **VNoctis auth transport for iframe/WebSocket:** confirm in `services/vnm-ui/src/hooks/useAuth.jsx` and API middleware how JWT is stored/sent today and pick P2 accordingly.
2. **KasmVNC packaging source:** official KasmVNC release `.deb` packages vs distro packages; verify headless server install without heavy desktop bloat and check KasmVNC audio package requirements (`kasmvncserver_audio` or built-in).
3. **Save directory semantics:** per-user vs shared native save directory per game (who owns a native save when multiple VNoctis accounts play the same game?). Default proposal: per-user subfolder (`/saves/<userId>/<gameId>`) so users do not overwrite each other's saves — confirm with owner.
4. **Viewer vs admin permission to launch native sessions:** builds are admin-only; should viewers be allowed to start native-stream sessions (like playing web builds), or admin-only initially?
5. **Idle disconnect timeout:** default 30 minutes without an attached stream client before supervisor stops the game process? Confirm value during implementation.
