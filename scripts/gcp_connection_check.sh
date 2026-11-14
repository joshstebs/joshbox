#!/usr/bin/env bash
# Read-only boot and connection diagnostics for the existing JoshBox GCP VM.
# Does not provision, start/stop, delete, authenticate to Google, or display secrets.
set -Eeuo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")"/.. && pwd)"
failures=0
note() { printf '%s\n' "$*"; }
ok() { note "PASS  $*"; }
bad() { note "FAIL  $*"; failures=$((failures + 1)); }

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

note "Note: HTTP 200 does not validate Cloudflare tunnel identity or Vercel's VIDEO_PROXY_GCP_TOKEN."
note "Verify those independently before declaring the mobile app ready."
if (( failures > 0 )); then
  note "RESULT: NOT READY ($failures failed checks)"
  exit 1
fi
note "RESULT: LOCAL CHECKS PASSED (mobile render still requires end-to-end testing)"
