#!/usr/bin/env bash
# Read-only boot and connection diagnostics for the existing JoshBox GCP VM.
# Does not provision, start/stop, delete, authenticate to Google, or display secrets.
set -Eeuo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")"/.. && pwd)"
failures=0
warnings=0
note() { printf '%s\n' "$*"; }
ok() { note "PASS  $*"; }
bad() { note "FAIL  $*"; failures=$((failures + 1)); }
warn() { note "WARN  $*"; warnings=$((warnings + 1)); }

note "JoshBox GCP readiness diagnostics (read-only)"
note "Expected: GCP tunnel origin 127.0.0.1:8080; ComfyUI 127.0.0.1:8188"

if command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi -L >/dev/null 2>&1; then
  ok "NVIDIA GPU responds"
else
  bad "NVIDIA GPU not ready"
fi

if command -v systemctl >/dev/null 2>&1; then
  for svc in joshbox-gcp-wrapper joshbox-gcp-tunnel; do
    if systemctl is-enabled --quiet "$svc"; then
      ok "$svc enabled at boot"
    else
      bad "$svc is not enabled at boot"
    fi
    if systemctl is-active --quiet "$svc"; then
      ok "$svc active"
    else
      bad "$svc inactive or missing"
    fi
  done
else
  bad "systemd unavailable"
fi

# Competing connectors are reported, never disabled: deciding that a unit belongs
# to JoshBox GCP needs a human. Connector registration stays a separate check.
audit_status=0
bash "$ROOT/scripts/gcp_tunnel_audit.sh" || audit_status=$?
if (( audit_status == 1 )); then
  warn "Competing Cloudflare tunnel unit or process found (see audit above)"
elif (( audit_status != 0 )); then
  bad "Tunnel audit could not inspect systemd services"
fi

if ! command -v curl >/dev/null 2>&1; then
  bad "curl unavailable"
else
  local_options=(--noproxy '*')
  while IFS='|' read -r label url; do
    options=()
    if [[ "$url" == http://127.0.0.1:* ]]; then options=("${local_options[@]}"); fi
    code=$(curl "${options[@]}" --silent --show-error --output /dev/null --write-out '%{http_code}' --max-time 12 "$url" 2>/dev/null || true)
    if [[ "$code" == "200" ]]; then
      ok "$label HTTP 200"
    else
      bad "$label HTTP $code"
    fi
  done <<'END_URLS'
ComfyUI|http://127.0.0.1:8188/system_stats
Local wrapper|http://127.0.0.1:8080/healthz
Public route|https://gcp-gpu.syllabiq.ca/healthz
END_URLS
fi

if bash "$ROOT/scripts/gcp_listener_check.sh" ready; then
  ok "ComfyUI and wrapper listeners are loopback-only"
else
  bad "Private listener checks failed"
fi
if command -v curl >/dev/null; then
  for url in http://127.0.0.1:8080/api/capabilities https://gcp-gpu.syllabiq.ca/api/capabilities; do
    code=$(curl --noproxy '*' -sS -o /dev/null -w '%{http_code}' --max-time 12 "$url" 2>/dev/null || true)
    if [[ "$code" == 401 ]]; then
      ok "Anonymous capabilities call rejected ($url)"
    else
      bad "Expected anonymous HTTP 401, got $code ($url)"
    fi
  done
fi

# Public-route identity: the local and public /healthz must name THIS deployment,
# which is how a route that accidentally points at the Vast wrapper is caught.
# Cloudflare connector registration remains a separate check.
expected_id="${JOSHBOX_DEPLOYMENT_ID:-}"
if [[ -z "$expected_id" ]]; then
  identity_env="$(printenv GPU_ENV_FILE 2>/dev/null || true)"
  if [[ -z "$identity_env" ]]; then identity_env="$HOME/.config/joshbox/gpu.env"; fi
  if [[ -r "$identity_env" ]]; then
    expected_id="$(sed -nE 's/^[[:space:]]*(export[[:space:]]+)?JOSHBOX_DEPLOYMENT_ID=//p' "$identity_env" | head -n 1 | tr -d "\"'" | tr -d '[:space:]')"
  fi
fi
expected_id="${expected_id:-joshbox-gcp}"
if ! command -v python3 >/dev/null 2>&1; then
  bad "Python3 unavailable; tunnel identity not checked"
elif ! command -v curl >/dev/null 2>&1; then
  bad "curl unavailable; tunnel identity not checked"
else
  local_body="$(curl --noproxy '*' -fsS --max-time 12 http://127.0.0.1:8080/healthz 2>/dev/null || true)"
  public_body="$(curl --noproxy '*' -fsS --max-time 12 https://gcp-gpu.syllabiq.ca/healthz 2>/dev/null || true)"
  if python3 - "$expected_id" "$local_body" "$public_body" <<'PY'
import json
import sys

expected, local_raw, public_raw = sys.argv[1], sys.argv[2], sys.argv[3]
hint = ' Run scripts/gcp_vm_prepare.sh so the wrapper loads JOSHBOX_DEPLOYMENT_ID.'


def identity(raw):
    try:
        value = json.loads(raw).get('deployment')
    except (ValueError, AttributeError):
        return None
    return value if isinstance(value, str) else None


local_id, public_id = identity(local_raw), identity(public_raw)
if local_id != expected:
    print('FAIL  Local /healthz deployment identity is ' + repr(local_id) + ', expected ' + repr(expected) + '.' + hint)
    sys.exit(1)
if public_id != expected:
    print('FAIL  Public /healthz deployment identity is ' + repr(public_id) + ', expected ' + repr(expected)
          + '; the public route may point at another backend.' + hint)
    sys.exit(1)
print('PASS  Local and public /healthz both report deployment ' + expected)
PY
  then
    :
  else
    failures=$((failures + 1))
  fi
fi

if command -v python3 >/dev/null 2>&1; then
  env_path="$(printenv GPU_ENV_FILE 2>/dev/null || true)"
  if [[ -z "$env_path" ]]; then env_path="$HOME/.config/joshbox/gpu.env"; fi
  if [[ -f "$env_path" && ! -L "$env_path" && -O "$env_path" && -r "$env_path" ]]; then
    if python3 - "$env_path" <<'PY'
import json
import pathlib
import sys
import urllib.request

path = pathlib.Path(sys.argv[1])
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

token = ""
try:
    for line in path.read_text().splitlines():
        if line.startswith("VIDEO_PROXY_TOKEN="):
            token = line.split("=", 1)[1].strip().strip("'\"")
            break
    if len(token) < 32:
        raise ValueError("missing or short wrapper token")
    request = urllib.request.Request(
        "http://127.0.0.1:8080/api/capabilities",
        headers={"Authorization": "Bearer " + token},
    )
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    with opener.open(request, timeout=12) as response:
        payload = json.load(response)
    if not isinstance(payload, dict) or payload.get("connected") is not True:
        raise ValueError("capabilities did not confirm connection")
    profiles = payload.get("profiles", {})
    h3 = profiles.get("minimax_h3", {})
    modes = {key for key in ("fast", "quality") if h3.get(key, {}).get("ready") is True}
    modes.update(
        entry["mode"] for entry in payload.get("workflows", [])
        if isinstance(entry, dict) and entry.get("model") == "minimax_h3"
        and entry.get("mode") in ("fast", "quality") and entry.get("ready") is True
    )
    if not modes:
        print("FAIL  Authenticated capabilities succeeded, but no MiniMax H3 workflow is ready")
        sys.exit(1)
    print("PASS  Authenticated capabilities; ready MiniMax H3 modes: " + ", ".join(sorted(modes)))
except (OSError, ValueError, TypeError, AttributeError) as error:
    print("FAIL  Authenticated capabilities / MiniMax H3 readiness: " + type(error).__name__)
    sys.exit(1)
PY
    then
      :
    else
      failures=$((failures + 1))
    fi
  else
    bad "GPU_ENV_FILE is not a readable owner file; authenticated capabilities not checked"
  fi
else
  bad "Python3 unavailable; authenticated capabilities not checked"
fi

note "Note: this proves deployment identity, not Cloudflare connector registration or Vercel's VIDEO_PROXY_GCP_TOKEN."
note "Verify connector registration in Cloudflare and the Vercel token separately before declaring the mobile app ready."
if (( failures > 0 )); then
  note "RESULT: NOT READY ($failures failed check(s), $warnings warning(s))"
  exit 1
fi
note "RESULT: LOCAL CHECKS PASSED ($warnings warning(s); mobile render still requires end-to-end testing)"
