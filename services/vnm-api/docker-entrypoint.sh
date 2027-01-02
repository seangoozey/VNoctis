#!/bin/sh
set -e

PUID=${PUID:-0}
PGID=${PGID:-0}

if [ "$(id -u)" = "0" ] && [ "$PUID" != "0" ]; then
    permission_started=$(date +%s)

    # Ensure writable directories exist
    mkdir -p /data /covers /screenshots /games /web-builds /patches-store

    # Set ownership using numeric IDs (no user creation needed)
    # Use -R for small dirs (including patches-store), top-level only for large dirs (games/web-builds)
    phase_started=$(date +%s)
    echo "[vnm-api] Ensuring ownership of data, covers, screenshots, and patches..."
    chown -R "$PUID:$PGID" /data /covers /screenshots /patches-store
    chown "$PUID:$PGID" /games /web-builds
    echo "[vnm-api] Base directory ownership finished in $(( $(date +%s) - phase_started ))s"

    # Ensure game subdirectories are writable (for delete support)
    phase_started=$(date +%s)
    echo "[vnm-api] Recursively ensuring game directory ownership..."
    find /games -maxdepth 1 -mindepth 1 -type d -exec chown -R "$PUID:$PGID" {} + 2>/dev/null || true
    echo "[vnm-api] Game directory ownership finished in $(( $(date +%s) - phase_started ))s"

    phase_started=$(date +%s)
    echo "[vnm-api] Recursively ensuring web-build ownership..."
    find /web-builds -maxdepth 1 -mindepth 1 -type d -exec chown -R "$PUID:$PGID" {} + 2>/dev/null || true
    echo "[vnm-api] Web-build ownership finished in $(( $(date +%s) - phase_started ))s"
    echo "[vnm-api] All startup permission checks finished in $(( $(date +%s) - permission_started ))s"

    # Use gosu with numeric UID:GID — no passwd entry required
    exec gosu "$PUID:$PGID" "$@"
fi

# Running as root with PUID=0, or already non-root
exec "$@"
