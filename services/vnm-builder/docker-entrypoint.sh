#!/bin/sh
set -e

PUID=${PUID:-0}
PGID=${PGID:-0}

# ── Ren'Py SDK auto-download (first-time seeding of root SDK) ─
# RENPY_SDK_VERSION ONLY seeds an empty /renpy-sdk root SDK on first start.
# Once renpy.sh exists, recreating the container never upgrades the root SDK.
# Lane builds use pinned host SDKs cached under /renpy-sdk/.vnm-sdk-versions/<X.Y.Z>.
# Accepts X.Y.Z or X.Y.Z.B; Ren'Py serves tarballs at 3-part release URLs
# (https://www.renpy.org/dl/<X.Y.Z>/renpy-<X.Y.Z>-sdk.tar.bz2 — 4-part URLs 404).

SDK_ROOT="${VNM_SDK_ROOT:-/renpy-sdk}"
APP_DIR="${VNM_APP_DIR:-/app}"
RAW_RENPY_VERSION="${RENPY_SDK_VERSION:-8.5.2}"

# Pure POSIX release normalizer: X.Y.Z or X.Y.Z.B -> X.Y.Z (non-zero on invalid input).
vnm_sdk_release_version() {
    # Trim surrounding whitespace and reject internal whitespace.
    trimmed=$(printf '%s' "$1" | tr -d '\r\n' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')
    case "$trimmed" in
        *[!0-9.]*|.*|*.|*..*) return 1 ;;
    esac
    old_ifs=$IFS
    IFS=.
    # Intentional word split on dots.
    set -- $trimmed
    IFS=$old_ifs
    if [ "$#" -ne 3 ] && [ "$#" -ne 4 ]; then
        return 1
    fi
    for part in "$@"; do
        if [ -z "$part" ]; then
            return 1
        fi
    done
    printf '%s.%s.%s' "$1" "$2" "$3"
}

# Read full version string from an installed SDK's renpy/__init__.py.
installed_root_version() {
    python - "$1" <<'PYEOF'
import pathlib, re, sys
init_file = pathlib.Path(sys.argv[1]) / "renpy" / "__init__.py"
text = init_file.read_text(encoding="utf-8", errors="replace") if init_file.is_file() else ""
match = re.search(r"(?m)^\s*version\s*=\s*['\"]([0-9]+\.[0-9]+\.[0-9.]+)", text)
print(match.group(1) if match else "unknown")
PYEOF
}

RELEASE=""
if ! RELEASE=$(vnm_sdk_release_version "${RAW_RENPY_VERSION}"); then
    RELEASE=""
fi

SDK_URL="https://www.renpy.org/dl/${RELEASE}/renpy-${RELEASE}-sdk.tar.bz2"
WEB_URL="https://www.renpy.org/dl/${RELEASE}/renpy-${RELEASE}-web.zip"

# ── Download and extract SDK if not present ────────────────
if [ ! -f "${SDK_ROOT}/renpy.sh" ]; then
    if [ -z "${RELEASE}" ]; then
        echo "[vnm-builder] ERROR: Invalid RENPY_SDK_VERSION='${RAW_RENPY_VERSION}'. Expected X.Y.Z or X.Y.Z.B (for example 8.5.2 or 8.6.2.26112614)." >&2
        exit 1
    fi
    echo "[vnm-builder] Base Ren'Py SDK not found at ${SDK_ROOT} — seeding release ${RELEASE} (RENPY_SDK_VERSION=${RAW_RENPY_VERSION})..."
    echo "[vnm-builder] SDK URL: ${SDK_URL}"

    TMPDIR=$(mktemp -d)
    trap 'rm -rf "${TMPDIR}"' EXIT

    curl -fSL --progress-bar -o "${TMPDIR}/sdk.tar.bz2" "${SDK_URL}"
    echo "[vnm-builder] Extracting SDK to ${SDK_ROOT}/ ..."

    mkdir -p "${SDK_ROOT}"
    # Extract with --strip-components=1 so contents go flat into SDK_ROOT
    tar -xjf "${TMPDIR}/sdk.tar.bz2" -C "${SDK_ROOT}" --strip-components=1

    rm -f "${TMPDIR}/sdk.tar.bz2"
    rm -rf "${TMPDIR}"
    trap - EXIT
    echo "[vnm-builder] ✅ Ren'Py SDK release ${RELEASE} installed into base root"
else
    INSTALLED_ROOT_VERSION=$(installed_root_version "${SDK_ROOT}")
    echo "[vnm-builder] Base Ren'Py SDK already present at ${SDK_ROOT} (installed version ${INSTALLED_ROOT_VERSION}); RENPY_SDK_VERSION=${RAW_RENPY_VERSION} ignored on non-empty root"
fi

# ── Download and extract web platform if not present ───────
if [ ! -d "${SDK_ROOT}/web" ] || [ -z "$(ls -A "${SDK_ROOT}/web" 2>/dev/null)" ]; then
    if [ -z "${RELEASE}" ]; then
        echo "[vnm-builder] ERROR: Invalid RENPY_SDK_VERSION='${RAW_RENPY_VERSION}'. Expected X.Y.Z or X.Y.Z.B (for example 8.5.2 or 8.6.2.26112614)." >&2
        exit 1
    fi
    echo "[vnm-builder] Ren'Py web platform not found — downloading release ${RELEASE}..."
    echo "[vnm-builder] Web URL: ${WEB_URL}"

    TMPDIR=$(mktemp -d)
    curl -fSL --progress-bar -o "${TMPDIR}/web.zip" "${WEB_URL}"
    echo "[vnm-builder] Extracting web platform to ${SDK_ROOT}/web/ ..."

    # The zip creates renpy-X.Y.Z-web/ with contents inside.
    # Extract to temp dir, then move contents to SDK_ROOT/web/
    unzip -q "${TMPDIR}/web.zip" -d "${TMPDIR}"
    rm -f "${TMPDIR}/web.zip"

    mkdir -p "${SDK_ROOT}/web"

    # Move contents from the extracted directory into SDK_ROOT/web/
    EXTRACTED_DIR=$(find "${TMPDIR}" -mindepth 1 -maxdepth 1 -type d | head -1)
    if [ -n "${EXTRACTED_DIR}" ]; then
        cp -a "${EXTRACTED_DIR}/." "${SDK_ROOT}/web/"
    else
        # Fallback: files extracted flat (no wrapper directory)
        cp -a "${TMPDIR}/." "${SDK_ROOT}/web/"
    fi

    rm -rf "${TMPDIR}"
    echo "[vnm-builder] ✅ Ren'Py web platform release ${RELEASE} installed successfully"
else
    echo "[vnm-builder] Ren'Py web platform already present at ${SDK_ROOT}/web"
fi

# ── Web shell: staged templates vs legacy SDK mutation ──────
SHELL_HOOKS_MODE=$(printf '%s' "${WEB_TEMPLATE_SHELL_HOOKS:-false}" | tr '[:upper:]' '[:lower:]')
if [ "$SHELL_HOOKS_MODE" = "true" ] || [ "$SHELL_HOOKS_MODE" = "1" ] || [ "$SHELL_HOOKS_MODE" = "yes" ]; then
    # Staged template shell hooks never modify /renpy-sdk/web or versioned SDKs.
    # Restore upstream web/index.html on volumes mutated by older entrypoints.
    echo "[vnm-builder] Web template shell hooks enabled — leaving SDK web directories pristine"
    if [ -f "${APP_DIR}/src/sdk_pristine.py" ] && [ -d "${SDK_ROOT}/web" ]; then
        INSTALLED_FOR_PRISTINE=$(vnm_sdk_release_version "$(installed_root_version "${SDK_ROOT}")" 2>/dev/null || true)
        PRISTINE_RELEASE="${INSTALLED_FOR_PRISTINE:-${RELEASE:-8.5.2}}"
        python "${APP_DIR}/src/sdk_pristine.py" restore "${SDK_ROOT}" "${PRISTINE_RELEASE}" \
            || echo "[vnm-builder] Warning: pristine web/index.html restore deferred (non-fatal)"
    fi
else
    # Legacy behavior (also what v1.3.0 rollback runs on container startup).
    if [ -f "${APP_DIR}/web-presplash.webp" ] && [ -d "${SDK_ROOT}/web" ]; then
        cp "${APP_DIR}/web-presplash.webp" "${SDK_ROOT}/web/web-presplash.webp"
        echo "[vnm-builder] Custom web-presplash.webp applied"
    fi

    if [ -f "${APP_DIR}/index_mod.html" ] && [ -d "${SDK_ROOT}/web" ]; then
        cp "${APP_DIR}/index_mod.html" "${SDK_ROOT}/web/index.html"
        echo "[vnm-builder] Custom index.html applied (from index_mod.html)"
    fi
fi

# ── Ensure SDK launcher is executable ──────────────────────
if [ -f "${SDK_ROOT}/renpy.sh" ]; then
    chmod +x "${SDK_ROOT}/renpy.sh"
fi

# ── Drop privileges if requested ──────────────────────────
if [ "$(id -u)" = "0" ] && [ "$PUID" != "0" ]; then
    # Ensure writable directories exist
    mkdir -p /web-builds/logs

    # Set ownership using numeric IDs
    chown -R "$PUID:$PGID" /web-builds

    # Use gosu with numeric UID:GID
    exec gosu "$PUID:$PGID" "$@"
fi

exec "$@"
