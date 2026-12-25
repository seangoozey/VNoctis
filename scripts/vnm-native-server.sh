#!/usr/bin/env bash
# Convenience wrapper for the standalone vnm-native intranet/server R&D stack.
# Usage:
#   ./scripts/vnm-native-server.sh up       # build images + start (default)
#   ./scripts/vnm-native-server.sh build    # build images only
#   ./scripts/vnm-native-server.sh status   # show container and game status
#   ./scripts/vnm-native-server.sh logs     # tail supervisor logs
#   ./scripts/vnm-native-server.sh down     # stop supervisor AND all native game containers

set -euo pipefail
cd "$(dirname "$0")/.."

ACTION="${1:-up}"
COMPOSE_FILE="compose.native-server.yml"

env_val() {
  local key="$1"
  if [[ ! -f .env ]]; then return 0; fi
  local line
  line="$(grep -E "^[[:space:]]*${key}=" .env | tail -n 1 || true)"
  [[ -z "$line" ]] && return 0
  local val="${line#*=}"
  val="${val%$'\r'}"
  if [[ ( "$val" == \"*\" && "$val" == *\" ) || ( "$val" == \'*\' && "$val" == *\' ) ]]; then
    val="${val:1:${#val}-2}"
  fi
  printf '%s' "$val"
}

VNM_ROOT_VAL="${VNM_ROOT:-$(env_val VNM_ROOT)}"
VNM_GAMES_HOST_VAL="${VNM_GAMES_HOST_PATH:-$(env_val VNM_GAMES_HOST_PATH)}"
GAMES_SRC="${VNM_GAMES_HOST_VAL:-${VNM_ROOT_VAL:+$VNM_ROOT_VAL/games}}"
PORT="${VNM_NATIVE_PORT:-$(env_val VNM_NATIVE_PORT)}"
PORT="${PORT:-8310}"

resolve_games_dir() {
  if [[ -z "${GAMES_SRC}" ]]; then
    echo "ERROR: Games directory not set. Set VNM_ROOT (or VNM_GAMES_HOST_PATH) in .env or environment." >&2
    exit 1
  fi
  if [[ ! -d "${GAMES_SRC}" ]]; then
    echo "ERROR: Games directory does not exist on host: ${GAMES_SRC}" >&2
    exit 1
  fi
  GAMES_ABS="$(cd "${GAMES_SRC}" && pwd)"
  export VNM_GAMES_HOST_PATH="${GAMES_ABS}"
  export VNM_ROOT="${VNM_ROOT_VAL:-$(dirname "${GAMES_ABS}")}"
}

stop_game_containers() {
  local ids
  ids="$(docker ps -aq --filter label=vnm.native.project=vnm-native-server || true)"
  if [[ -n "${ids}" ]]; then
    echo "Removing native game containers: ${ids}"
    docker rm -f ${ids} >/dev/null || true
  fi
}

case "${ACTION}" in
  build)
    resolve_games_dir
    docker build -t "${VNM_NATIVE_WEBRTC_IMAGE:-vnm-native-webrtc:local}" ./services/vnm-native/webrtc-runtime
    docker build -t vnm-native-supervisor:local ./services/vnm-native
    ;;
  up)
    resolve_games_dir
    echo "Using games library: ${VNM_GAMES_HOST_PATH}"
    docker build -t "${VNM_NATIVE_WEBRTC_IMAGE:-vnm-native-webrtc:local}" ./services/vnm-native/webrtc-runtime
    docker build -t vnm-native-supervisor:local ./services/vnm-native
    docker compose -f "${COMPOSE_FILE}" up -d --build
    echo ""
    TOKEN_SHOW="${VNM_NATIVE_LOCAL_TOKEN:-$(env_val VNM_NATIVE_LOCAL_TOKEN)}"
    echo "vnm-native supervisor is starting on LAN port ${PORT} (token: ${TOKEN_SHOW:-vnm-native-local-dev})"
    echo "Open from another LAN device:"
    for ip in $(hostname -I 2>/dev/null); do
      echo "  http://${ip}:${PORT}/"
    done
    echo "  (or http://127.0.0.1:${PORT}/ on the server itself)"
    ;;
  down)
    stop_game_containers
    docker compose -f "${COMPOSE_FILE}" down
    ;;
  status)
    docker ps -a --filter name=vnm-native --format 'table {{.Names}}\t{{.Status}}\t{{.Ports}}'
    ;;
  logs)
    docker logs -f --tail 100 vnm-native
    ;;
  *)
    echo "Unknown action: ${ACTION} (expected up|build|down|status|logs)" >&2
    exit 1
    ;;
esac
