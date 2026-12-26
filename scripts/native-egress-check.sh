#!/usr/bin/env bash
# vnm-native integrated security boundary check (read-only).
# Run on the Docker host while at least one integrated native game session is running:
#   bash scripts/native-egress-check.sh [project_label|all]
#
# Checks container hardening flags and, from inside a game container, verifies:
#   - unauthenticated requests to the supervisor internal API are rejected (401)
#   - standalone UI / login endpoints are disabled (404)
#   - vnm-api / vnm-builder / supervisor-internal-interface reachability over IP
#
# Note on cross-bridge IP reachability: Docker bridge isolation hides service DNS names,
# but default Docker FORWARD policy may still route raw RFC1918 packets between bridge
# subnets. Optional host iptables/nftables hardening rules are documented in
# docs/vnm-native/security-audit.md and integrated-deploy.md.
set -u

PROJECT_FILTER="${1:-${VNM_NATIVE_PROJECT:-vnm-native-integrated}}"
API_CONTAINER="${VNM_API_CONTAINER:-vnm-api}"
SUP_CONTAINER="${VNM_NATIVE_CONTAINER:-vnm-native}"
PYTHON_BIN="$(command -v python3 || command -v python || true)"
if [ -z "$PYTHON_BIN" ]; then
  echo "python3 (or python) is required on the Docker host for JSON inspection." >&2
  exit 2
fi
failures=0
passes=0

ok()   { echo "  PASS: $*"; passes=$((passes + 1)); }
bad()  { echo "  FAIL: $*"; failures=$((failures + 1)); }
info() { echo "  INFO: $*"; }

filter_args=(--filter "label=vnm.native.managed=true" --filter status=running --format '{{.ID}}')
if [ "$PROJECT_FILTER" != "all" ] && [ -n "$PROJECT_FILTER" ]; then
  filter_args+=(--filter "label=vnm.native.project=$PROJECT_FILTER")
fi

mapfile -t containers < <(docker ps "${filter_args[@]}")
if [ "${#containers[@]}" -eq 0 ]; then
  echo "No running native game containers found (project filter: '$PROJECT_FILTER')." >&2
  exit 2
fi

echo "Checking ${#containers[@]} running native game container(s)…"

for cid in "${containers[@]}"; do
  name=$(docker inspect --format '{{.Name}}' "$cid" | sed 's#^/##')
  echo ""
  echo "Container $name (${cid:0:12})"

  docker inspect "$cid" | "$PYTHON_BIN" -c '
import json, sys
c = json.load(sys.stdin)[0]
hc = c["HostConfig"]
name = c["Name"].lstrip("/")
fails = []
def check(cond, msg):
    if not cond: fails.append(msg)

cd = hc.get("CapDrop") or []
check("ALL" in cd, f"CapDrop should contain ALL (got {cd})")
so = hc.get("SecurityOpt") or []
check(any("no-new-privileges" in s for s in so), f"SecurityOpt missing no-new-privileges (got {so})")
init_val = hc.get("Init")
pids_val = hc.get("PidsLimit")
swap_val = hc.get("MemorySwap")
nm_val = hc.get("NetworkMode")
check(init_val is True, f"Init should be True (got {init_val})")
check(pids_val == 512, f"PidsLimit should be 512 (got {pids_val})")
mem = hc.get("Memory") or 0
check(mem > 0 and swap_val == mem, f"MemorySwap should equal Memory (got {mem}, {swap_val})")
check(nm_val != "host", f"NetworkMode must not be host (got {nm_val})")
nets = list((c.get("NetworkSettings", {}).get("Networks") or {}).keys())
check(not any(n == "vnm-network" or n.endswith("_vnm-network") for n in nets), f"Game container attached to main vnm-network: {nets}")
mounts = {m["Destination"]: m for m in c.get("Mounts", [])}
check("/game" in mounts and mounts["/game"]["RW"] is False, "/game mount missing or not read-only")
if "/patches" in mounts:
    check(mounts["/patches"]["RW"] is False, "/patches mount not read-only")

for m in fails:
    print("  FAIL: " + m)
if not fails:
    print("  PASS: CapDrop=ALL, no-new-privileges, Init=true, PidsLimit=512, MemorySwap=Memory, /game ro, network/mount isolation")
sys.exit(1 if fails else 0)
'
  if [ $? -eq 0 ]; then passes=$((passes + 1)); else failures=$((failures + 1)); fi

  # Collect target IPs on host for cross-subnet reachability tests (main-network IPs only).
  mapfile -t ips < <(docker inspect "$API_CONTAINER" "$SUP_CONTAINER" 2>/dev/null | "$PYTHON_BIN" -c '
import json, sys
try:
    a, s = json.load(sys.stdin)
except Exception:
    print(""); print(""); sys.exit(0)
api_ip = next((n.get("IPAddress", "") for n in (a.get("NetworkSettings", {}).get("Networks") or {}).values() if n.get("IPAddress")), "")
sup_ip = next((n.get("IPAddress", "") for k, n in (s.get("NetworkSettings", {}).get("Networks") or {}).items() if "native-games" not in k and n.get("IPAddress")), "")
print(api_ip)
print(sup_ip)
')
  api_ip="${ips[0]:-}"
  sup_internal_ip="${ips[1]:-}"

  docker exec -i "$cid" python3 - "$api_ip" "$sup_internal_ip" <<'PY'
import http.client, json, socket, sys

api_ip = sys.argv[1].strip() if len(sys.argv) > 1 else ""
sup_ip = sys.argv[2].strip() if len(sys.argv) > 2 else ""
fails = 0

def http_status(host, port, method, path, body=None):
    c = http.client.HTTPConnection(host, port, timeout=4)
    try:
        hdrs = {"Content-Type": "application/json"} if body is not None else {}
        c.request(method, path, body=body, headers=hdrs)
        r = c.getresponse()
        r.read(2048)
        return r.status
    finally:
        c.close()

try:
    st = http_status("vnm-native", 8080, "GET", "/internal/sessions")
    if st == 401:
        print("  PASS: supervisor /internal/sessions without token -> 401 from game container")
    else:
        print(f"  FAIL: supervisor /internal/sessions without token returned {st} (expected 401)"); fails += 1
except Exception as e:
    print(f"  INFO: supervisor unreachable on vnm-native:8080 ({type(e).__name__}) — no exposure")

try:
    st = http_status("vnm-native", 8080, "GET", "/")
    if st == 404:
        print("  PASS: standalone root UI returns 404 in integrated mode")
    else:
        print(f"  FAIL: supervisor / returned {st} (expected 404 in integrated mode)"); fails += 1
except Exception as e:
    print(f"  FAIL: could not probe supervisor /: {type(e).__name__}"); fails += 1

st = http_status("vnm-native", 8080, "POST", "/api/login", json.dumps({"token": "m4-probe"}))
if st in (401, 404):
    print(f"  PASS: standalone /api/login not usable in integrated mode (HTTP {st})")
else:
    print(f"  FAIL: /api/login returned {st}"); fails += 1

# DNS isolation on main compose network
for host in ("vnm-api", "vnm-builder"):
    try:
        socket.gethostbyname(host)
        print(f"  INFO: hostname {host} resolves from game container (check network membership above)")
    except socket.gaierror:
        print(f"  PASS: {host} hostname not resolvable from game network")

# Direct cross-subnet IP reachability (informational unless iptables rules applied)
for label, ip, port in (("vnm-api", api_ip, 3001), ("supervisor (vnm-network IP)", sup_ip, 8080)):
    if not ip:
        info_note = "not found (skipped IP probe)"
        print(f"  INFO: {label} container IP {info_note}")
        continue
    s = socket.socket()
    s.settimeout(3)
    try:
        s.connect((ip, port))
        print(f"  WARN: raw cross-subnet TCP connect from game container to {label} {ip}:{port} SUCCEEDED (apply optional DOCKER-USER/INPUT firewall rules in docs to block bridge-to-bridge IP traffic)")
    except Exception:
        print(f"  PASS: raw TCP connect from game container to {label} {ip}:{port} blocked")
    finally:
        s.close()

sys.exit(1 if fails else 0)
PY
  if [ $? -eq 0 ]; then passes=$((passes + 1)); else failures=$((failures + 1)); fi
done

echo ""
echo "Summary: $passes check group(s) passed, $failures failed."
exit $([ "$failures" -eq 0 ] && echo 0 || echo 1)
