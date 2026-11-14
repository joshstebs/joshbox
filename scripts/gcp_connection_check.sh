#!/usr/bin/env bash
# Read-only boot and connection diagnostics for the existing JoshBox GCP VM.
# Does not provision, start/stop, delete, authenticate to Google, or display secrets.
set -Eeuo pipefail

failures=0
note() { printf '%s\n' "$*"; }
ok() { note "PASS  $*"; }
warn() { note "WARN  $*"; }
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
  while IFS='|' read -r label url; do
    code=$(curl --silent --show-error --output /dev/null --write-out '%{http_code}' --max-time 12 "$url" 2>/dev/null || true)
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

if command -v ss >/dev/null 2>&1; then
  if ss -H -ltn | awk '$4=="0.0.0.0:8080" || $4=="*:8080" || $4=="[::]:8080" { bad=1 } END { exit !bad }'; then
    bad "Wrapper listens on public/wildcard :8080 (expected localhost only)"
  elif ss -H -ltn | awk '$4=="127.0.0.1:8080" { found=1 } END { exit !found }'; then
    ok "Wrapper is bound to localhost :8080"
  else
    bad "No private wrapper listener on 127.0.0.1:8080"
  fi
else
  warn "ss unavailable; cannot verify binding"
fi

if command -v python3 >/dev/null 2>&1; then
  env_path="$(printenv GPU_ENV_FILE 2>/dev/null || true)"
  if [[ -z "$env_path" ]]; then env_path="$HOME/.config/joshbox/gpu.env"; fi
  if [[ -r "$env_path" ]]; then
    if python3 - "$env_path" <<'PY'
import json
import pathlib
import sys
import urllib.error
import urllib.request

path = pathlib.Path(sys.argv[1])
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
    with urllib.request.urlopen(request, timeout=12) as response:
        payload = json.load(response)
    profiles = payload.get("profiles", {})
    h3 = profiles.get("minimax_h3", {})
    modes = [key for key, value in h3.items()
             if isinstance(value, dict) and value.get("ready") is True]
    if not modes:
        raise ValueError("MiniMax H3 is not ready in any mode")
    print("PASS  Authenticated capabilities; ready MiniMax H3 modes: " + ", ".join(modes))
except (OSError, ValueError, KeyError, TypeError, urllib.error.URLError, json.JSONDecodeError) as error:
    # Never include the value of the token or its enclosing environment file.
    print("FAIL  Authenticated capabilities / MiniMax H3 readiness: " + type(error).__name__)
    sys.exit(1)
PY
    then
      :
    else
      failures=$((failures + 1))
    fi
  else
    warn "GPU_ENV_FILE not readable; authenticated capabilities not checked"
  fi
else
  warn "Python3 unavailable; authenticated capabilities not checked"
fi

note "Note: HTTP 200 does not validate Cloudflare tunnel identity or Vercel's VIDEO_PROXY_GCP_TOKEN."
note "Verify those independently before declaring the mobile app ready."
if (( failures > 0 )); then
  note "RESULT: NOT READY ($failures failed checks)"
  exit 1
fi
note "RESULT: LOCAL CHECKS PASSED (mobile render still requires end-to-end testing)"
