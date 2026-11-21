#!/usr/bin/env bash
# Vast.ai JoshBox: start/check the existing Cloudflare tunnel only.
# No model install, ComfyUI launch, image/video generation, or GPU rental action.
set -euo pipefail
umask 077

PUBLIC_URL="${JOSHBOX_GPU_PUBLIC_URL:-https://gpu.syllabiq.ca}"
TOKEN_FILE="${JOSHBOX_VAST_TUNNEL_TOKEN_FILE:-/workspace/joshbox-data/.joshbox-vast-tunnel-token}"
LOG_FILE="${JOSHBOX_VAST_TUNNEL_LOG:-/workspace/logs/joshbox-vast-tunnel.log}"
CLOUDFLARED="${CLOUDFLARED_BIN:-cloudflared}"

log() { printf '[joshbox-tunnel] %s\n' "$*"; }
die() { log "ERROR: $*"; exit 1; }
status() { curl --silent --output /dev/null --write-out '%{http_code}' --max-time 8 "$1" || true; }

command -v curl >/dev/null || die 'curl is required.'
command -v "$CLOUDFLARED" >/dev/null || die 'cloudflared is not installed.'
[[ "$PUBLIC_URL" == 'https://gpu.syllabiq.ca' ]] || die 'Unexpected public hostname; refusing to connect elsewhere.'

local_health="$(status 'http://127.0.0.1:8080/healthz')"
[[ "$local_health" == '200' ]] || die "JoshBox FastAPI wrapper is not healthy on localhost:8080 (HTTP $local_health). This script will not start models or services."
local_auth="$(status 'http://127.0.0.1:8080/api/capabilities')"
[[ "$local_auth" == '401' ]] || die "Unauthenticated proxy capabilities returned HTTP $local_auth, expected 401. Refusing to expose the service."

if ! pgrep -f '[c]loudflared.*tunnel' >/dev/null 2>&1; then
  if [[ ! -s "$TOKEN_FILE" ]]; then
    [[ -t 0 ]] || die "No private tunnel token file at $TOKEN_FILE. Run interactively to enter the existing joshbox-vast token securely."
    mkdir -p "$(dirname "$TOKEN_FILE")"
    IFS= read -r -s -p 'Paste the existing joshbox-vast Cloudflare tunnel token (hidden): ' token
    printf '\n'
    [[ ${#token} -gt 40 ]] || die 'Tunnel token missing or too short.'
    printf '%s' "$token" > "$TOKEN_FILE"
    unset token
    chmod 600 "$TOKEN_FILE"
  fi
  [[ -r "$TOKEN_FILE" ]] || die 'Token file is not readable by the current user.'
  mkdir -p "$(dirname "$LOG_FILE")"
  touch "$LOG_FILE"
  chmod 600 "$LOG_FILE"
  nohup "$CLOUDFLARED" tunnel --no-autoupdate run --token-file "$TOKEN_FILE" >> "$LOG_FILE" 2>&1 < /dev/null &
  log 'Started existing tunnel connector using a private token file (token not logged).'
else
  log 'Existing cloudflared tunnel process detected; not starting a duplicate.'
fi

for attempt in {1..20}; do
  public_health="$(status "$PUBLIC_URL/healthz")"
  if [[ "$public_health" == '200' ]]; then
    public_auth="$(status "$PUBLIC_URL/api/capabilities")"
    [[ "$public_auth" == '401' ]] || die "Public capabilities returned HTTP $public_auth, expected 401."
    log 'PASS: Cloudflare tunnel reached JoshBox wrapper; unauthenticated capabilities denied (401).'
    log 'No image or video generation was performed.'
    exit 0
  fi
  sleep 2
done

die "Tunnel did not become healthy (public HTTP ${public_health:-unavailable}). Check $LOG_FILE. No image or video generation was performed."
