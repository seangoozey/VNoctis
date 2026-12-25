# vnm-native — Local-Only Prototype (Phase 0)

This is a **standalone, local-only** test bed for running a Ren'Py game's native Linux executable inside a KasmVNC container and playing it in a browser. It is meant for evaluating whether native streaming feels good enough to justify deeper integration into VNoctis (`vnm-api` + `vnm-ui`).

It does **not** touch `vnm-api`, `vnm-builder`, `vnm-ui`, your `compose.yml`, or any imported game directory.

## Quick start (from repo root)

```bash
# 1. Build the shared KasmVNC + Ren'Py native runtime image
docker build -t vnm-native-runtime:local ./services/vnm-native/runtime

# 2. Build and start the local supervisor (127.0.0.1 ONLY)
docker compose -f compose.native-local.yml up -d --build
```

Open **http://127.0.0.1:8310/** in your browser.

- **Default local token:** `vnm-native-local-dev` (override with `VNM_NATIVE_LOCAL_TOKEN` in your shell/environment before `docker compose ... up`).
- Click **Launch game** on the *Another Chance* card. The UI stages the game volume automatically on first start (~10–30 s for a 564 MB game) and opens the player once KasmVNC is ready.
- Click **Enable sound** (or `Mute sound`) in the player bar if browser autoplay policy blocks sound automatically; clicking **Open player** or **Launch game** already counts as a user gesture in normal browsers.
- Click **Fullscreen** for full-window play. Click **← Launcher** to leave the stream running in the background (auto-stops after idle timeout with no viewers) or **Stop session** to end the container immediately.

Stop the whole local stack:

```bash
docker compose -f compose.native-local.yml down
```

Saves and staged game volumes survive `down` (named volumes `vnm-native-saves` and `vnm-native-game-ac`). Removing those volumes with `docker volume rm vnm-native-saves vnm-native-game-ac` deletes native saves and forces re-staging.

## Configuration (`compose.native-local.yml` environment)

| Variable | Default | Purpose |
|---|---|---|
| `VNM_NATIVE_PORT` | `8310` | Host port published **only** on `127.0.0.1` |
| `VNM_NATIVE_LOCAL_TOKEN` | `vnm-native-local-dev` | Local access token (stored in HttpOnly cookie for iframe/WS) |
| `VNM_NATIVE_MAX_SESSIONS` | `2` | Maximum simultaneously active game containers |
| `VNM_NATIVE_IDLE_TIMEOUT_SECONDS` | `900` | Stop a session when it has had **zero** connected stream viewers for this long |
| `VNM_NATIVE_RESOLUTION` | `1280x960` | Default virtual display resolution (`WxH`; 4:3 matches AC without letterboxing; use `1280x720`/`1920x1080` for 16:9 games) |
| `VNM_NATIVE_MEM_LIMIT` | `4g` | Per-game container memory limit |
| `VNM_NATIVE_CPUS` | `4` | Per-game CPU limit |

Adding another local game for testing: mount its folder into the supervisor at `/library/<name>:ro`, add a volume mount for `/game-cache/<id>`, and pass `VNM_NATIVE_GAMES_JSON` (a JSON array of `{id, title, launchScript, volume, sourceDir}`). Entries are strictly validated (no path traversal, `.sh` basename only, named volumes only).

## Architecture and security boundaries

```
Browser (http://127.0.0.1:8310)
  ├─ / (launcher HTML/JS) ── token cookie (HttpOnly)
  ├─ /api/...              ── session lifecycle + audio.pcm stream
  └─ /s/<sessionId>/...    ── HTTP + WebSocket reverse proxy ──► wss://<container-ip>:6901
                                                                (Authorization: Basic injected by supervisor)
Docker socket (/var/run/docker.sock) is mounted ONLY into the vnm-native supervisor container.
Game containers:
  - attach ONLY to internal Docker network vnm-native-local-net (no internet egress)
  - mount game named volume READ-ONLY at /game
  - mount saves named volume at /saves and launch with --savedir /saves/<userId>/<gameId>
  - get random per-container VNC_PW (never sent to the browser)
  - run with no-new-privileges, mem/cpu limits, and are removed on stop/idle-timeout
```

Notes from real testing on Ren'Py 7.4.4 (Another Chance):
- Kasm `core-ubuntu-jammy:1.16.0` runs KasmVNC with `-sslOnly` on port `6901` and HTTP Basic Auth user `kasm_user`. The supervisor uses an unverified SSL context internally because containers use self-signed certificates on an internal-only network.
- Do **not** set `KASM_SVC_SEND_CUT_TEXT=0` — Kasm's startup script interpolates that variable as raw `vncserver` flags, so literal `0` crashes Xvnc with `Unrecognized option: 0`.
- Kasm's standalone web client (`index.html`) does **not** include Kasm Workspaces' audio player. Instead we use decision D3's fallback: `ffmpeg -f pulse -fragment_size 2000 -i default -f s16le -ac 1 -ar 44100 pipe:1` from PulseAudio's monitor, **base64-encoded over a raw `Tty: true` Docker exec HTTP stream** (Unix socket, no hijack), decoded back to raw PCM in the supervisor, and played by an **AudioWorklet ring buffer** (`static/audio-worklet.js`) in the browser (~88 KB/s mono 44.1 kHz PCM).
  - **Why base64 + AudioWorklet:** raw binary PCM over a PTY gets corrupted by terminal output processing (`onlcr` rewrites byte `0x0A` into `0x0D 0x0A`), shifting Int16 sample alignment into full-scale white noise. And scheduling `AudioBufferSourceNode` chunks with manual `nextTime` resets stacks overlapping buffers. Base64 makes transport immune to newline rewriting, and the AudioWorklet ring buffer consumes one continuous sample stream with linear resampling, a 70 ms prebuffer, a 200 ms backlog cap, and clean digital silence on underruns.
  - **Resolution sharpness:** Kasm's default `video_quality=2` (Medium) caps video regions at 960×540 JPEG q5. The launcher passes `video_quality=4` (Extreme: up to 1920×1200, JPEG/WebP q9, 60 fps) so the stream is sharp on modern displays.
- Game files are staged once into a named Docker volume rather than bind-mounted by host path. This avoids Docker-out-of-Docker host path translation bugs on Windows Docker Desktop and works identically on Linux. Executable bits on `.sh` and `lib/linux-x86_64` are restored after staging.

## Tests

Run unit tests inside the Linux supervisor image (no Docker socket needed):

```bash
docker build -t vnm-native-supervisor:test ./services/vnm-native
docker run --rm \
  -v "$PWD/services/vnm-native/tests:/tests:ro" \
  -e PYTHONPATH=/app/src \
  vnm-native-supervisor:test python -m unittest discover -s /tests -t /tests
```

## Known limitations (deliberate for Phase 0)

- Standalone launcher page, not yet inside VNoctis React UI or behind VNoctis user accounts (`userId` is fixed to `local-user` locally; code already namespaces saves per `userId`).
- Docker socket in the supervisor is root-equivalent on the host. Acceptable on loopback for a trusted local test; before LAN/public or multi-user deployment, put a filtered Docker socket proxy (or rootless Docker) in front of it and integrate VNoctis auth via `vnm-api`.
- Sessions are tracked in supervisor memory; supervisor restarts clean up orphaned game containers labeled for this project (saves persist on the volume).
- Software OpenGL (`llvmpipe` via Mesa) inside the container by default; GPU pass-through is a later runtime/Compose profile step on the Linux server.
