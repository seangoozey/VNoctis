#!/usr/bin/env bash
# Kasm core executes /dockerstartup/custom_startup.sh after X and window manager startup.
export DISPLAY="${DISPLAY:-:1}"

for _ in $(seq 1 60); do
    if xdotool getdisplaygeometry >/dev/null 2>&1; then
        break
    fi
    sleep 1
done

xset -dpms >/dev/null 2>&1 || true
xset s off >/dev/null 2>&1 || true

exec /usr/local/bin/vnm-run-game.sh
