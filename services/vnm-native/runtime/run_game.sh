#!/usr/bin/env bash
# Launch a native Ren'Py Linux executable inside the Kasm desktop session.
set -u

GAME_DIR="/game"
LOG_FILE="/tmp/vnm-game.log"
EXIT_FILE="/tmp/vnm-game-exit-code"

rm -f "$EXIT_FILE"
: > "$LOG_FILE"

script_name="${GAME_LAUNCH_SCRIPT:-}"
if [ -z "$script_name" ]; then
    script_name="$(basename "$(ls "$GAME_DIR"/*.sh 2>/dev/null | head -n 1)" 2>/dev/null || true)"
fi

# Never allow path traversal out of /game via launch script name.
if [ -z "$script_name" ] || [ "$(basename "$script_name")" != "$script_name" ] || [ "$script_name" = ".." ]; then
    echo "[vnm-native] Invalid or missing GAME_LAUNCH_SCRIPT: '$script_name'" >> "$LOG_FILE"
    echo "2" > "$EXIT_FILE"
    exit 2
fi

launch_path="$GAME_DIR/$script_name"
if [ ! -f "$launch_path" ]; then
    echo "[vnm-native] Launch script not found: $launch_path" >> "$LOG_FILE"
    echo "3" > "$EXIT_FILE"
    exit 3
fi
chmod u+x "$launch_path" 2>/dev/null || true

save_dir="${GAME_SAVE_DIR:-/saves/default/game}"
mkdir -p "$save_dir" /tmp/vnm-home
export HOME="${HOME:-/home/kasm-user}"
export PYTHONUNBUFFERED=1

# Maximize the game window once it maps (best effort; does not block game start).
(
    for _ in $(seq 1 45); do
        wid="$(wmctrl -l | awk '$2 != -1 && tolower($4) !~ /openbox/ {print $1; exit}')"
        if [ -n "$wid" ]; then
            wmctrl -i -r "$wid" -b add,maximized_vert,maximized_horz 2>/dev/null || true
            xdotool windowactivate "$wid" 2>/dev/null || true
            break
        fi
        sleep 1
    done
) >> "$LOG_FILE" 2>&1 &

echo "[vnm-native] Starting $launch_path --savedir $save_dir" >> "$LOG_FILE"
cd "$GAME_DIR" || exit 4

"$launch_path" --savedir "$save_dir" >> "$LOG_FILE" 2>&1
code=$?
echo "[vnm-native] Game process exited with code $code" >> "$LOG_FILE"
echo "$code" > "$EXIT_FILE"
exit "$code"
