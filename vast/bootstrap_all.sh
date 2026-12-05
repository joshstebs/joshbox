#!/usr/bin/env bash
# Idempotent Vast bootstrap for an existing ComfyUI installation.
set -Eeuo pipefail
umask 077

ROOT="${JOSHBOX_ROOT:-/workspace/joshbox}"
if [[ -z "${COMFY_DIR:-}" ]]; then
  for dir in /opt/workspace-internal/ComfyUI /workspace/ComfyUI /opt/ComfyUI; do
    if [[ -f "$dir/main.py" ]]; then COMFY_DIR="$dir"; break; fi
  done
fi
COMFY_DIR="${COMFY_DIR:-/opt/ComfyUI}"
APP_DIR="${APP_DIR:-$ROOT/vast}"
requested_models="${JOSHBOX_MODELS:-}"
ENV_FILE="${JOSHBOX_ENV_FILE:-/workspace/joshbox.env}"
APP_PYTHON="${APP_PYTHON:-$ROOT/.venv/bin/python}"
COMFY_PYTHON="${COMFY_PYTHON:-}"
JOSHBOX_MODELS="${JOSHBOX_MODELS:-}"
PUBLIC_URL="${VIDEO_PROXY_URL:-${PUBLIC_URL:-}}"
VIDEO_PROXY_TOKEN="${VIDEO_PROXY_TOKEN-}"
LOG_DIR="${LOG_DIR:-/workspace/logs}"
CLOUDFLARED_BIN="${CLOUDFLARED_BIN:-$(command -v cloudflared || echo /opt/instance-tools/bin/cloudflared)}"
CLOUDFLARED_TUNNEL_TOKEN="${CLOUDFLARED_TUNNEL_TOKEN:-${TUNNEL_TOKEN:-}}"

note(){ printf '[joshbox-bootstrap] %s\n' "$*"; }
die(){ note "ERROR: $*"; exit 1; }
[[ -f "$ROOT/vast/start_vast.sh" ]] || die "JoshBox checkout not found at $ROOT."
command -v curl >/dev/null || die 'curl is required for local and tunnel health checks.'
command -v flock >/dev/null || die 'flock is required to prevent overlapping bootstrap runs.'
mkdir -p "$(dirname "$ENV_FILE")"
exec 9>"${ENV_FILE}.bootstrap.lock"
flock -n 9 || die 'Another JoshBox bootstrap is already running.'

if [[ -f "$ENV_FILE" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  set +a
else
  command -v openssl >/dev/null || die 'openssl is required to create the private runtime file.'
  mkdir -p "$(dirname "$ENV_FILE")"
  token="$(openssl rand -hex 32)"
  cat > "$ENV_FILE" <<EOF
VIDEO_PROXY_TOKEN=$(printf %q "${VIDEO_PROXY_TOKEN:-$token}")
VIDEO_PROXY_URL=${VIDEO_PROXY_URL:-}
COMFY_DIR=$COMFY_DIR
JOSHBOX_BIND_HOST=127.0.0.1
APP_DIR=$APP_DIR
COMFY_PYTHON=
APP_PYTHON=$APP_PYTHON
JOSHBOX_DATA_DIR=/workspace/joshbox-data
JOSHBOX_MODELS=
WORKFLOW_WAN5_QUALITY_PATH=
WORKFLOW_WAN5_FAST_PATH=
EOF
  chmod 600 "$ENV_FILE"
  note 'Created the private runtime file with a new local proxy token.'
  set -a
  source "$ENV_FILE"
  set +a
fi
ENV_COMFY_DIR="${COMFY_DIR:-}"
ENV_APP_DIR="${APP_DIR:-}"
ENV_APP_PYTHON="${APP_PYTHON:-}"
ENV_COMFY_PYTHON="${COMFY_PYTHON:-}"
JOSHBOX_MODELS="${requested_models:-${JOSHBOX_MODELS:-}}"
ENV_JOSHBOX_MODELS="$JOSHBOX_MODELS"
COMFY_DIR="${COMFY_DIR:-/opt/ComfyUI}"
APP_DIR="${APP_DIR:-$ROOT/vast}"
APP_PYTHON="${APP_PYTHON:-$ROOT/.venv/bin/python}"
COMFY_PYTHON="${COMFY_PYTHON:-}"
JOSHBOX_MODELS="${JOSHBOX_MODELS:-}"
PUBLIC_URL="${VIDEO_PROXY_URL:-${PUBLIC_URL:-}}"
CLOUDFLARED_TUNNEL_TOKEN="${CLOUDFLARED_TUNNEL_TOKEN:-${TUNNEL_TOKEN:-}}"
[[ "${HEALTH_TIMEOUT:-180}" =~ ^[1-9][0-9]*$ ]] || die 'HEALTH_TIMEOUT must be a positive integer.'
[[ -d "$COMFY_DIR" ]] || die "ComfyUI not found at $COMFY_DIR."
[[ -f "$COMFY_DIR/main.py" ]] || die "ComfyUI main.py not found in $COMFY_DIR. Set COMFY_DIR to the existing ComfyUI directory."
if [[ -z "$COMFY_PYTHON" ]]; then
  for candidate in "$COMFY_DIR/.venv/bin/python" "$COMFY_DIR/venv/bin/python" /venv/main/bin/python; do
    if [[ -x "$candidate" ]]; then COMFY_PYTHON="$candidate"; break; fi
  done
  COMFY_PYTHON="${COMFY_PYTHON:-python3}"
fi
if [[ -z "$ENV_COMFY_DIR" ]]; then
  sed -i "s|^COMFY_DIR=.*|COMFY_DIR=$COMFY_DIR|" "$ENV_FILE"
fi
if [[ -z "$ENV_APP_DIR" ]]; then
  sed -i "s|^APP_DIR=.*|APP_DIR=$APP_DIR|" "$ENV_FILE"
fi
if [[ -z "$ENV_APP_PYTHON" ]]; then
  sed -i "s|^APP_PYTHON=.*|APP_PYTHON=$APP_PYTHON|" "$ENV_FILE"
fi
if [[ -z "$ENV_JOSHBOX_MODELS" ]]; then
  JOSHBOX_MODELS="$(python3 - "$COMFY_DIR" "$ROOT/vast/model_catalog.json" <<'PY'
import json,sys
from pathlib import Path
root=Path(sys.argv[1])/'models'
catalog=json.loads(Path(sys.argv[2]).read_text())['models']
found=[]
for name,model in catalog.items():
    if all((root/a['path']).is_file() and (root/a['path']).stat().st_size==a['size'] for a in model['assets']): found.append(name)
print(','.join(found))
PY
)"
fi
if [[ -n "$JOSHBOX_MODELS" ]]; then
  [[ "$JOSHBOX_MODELS" =~ ^(wan22_5b|wan22_14b|minimax_h3|ltx13b|hunyuan15)(,(wan22_5b|wan22_14b|minimax_h3|ltx13b|hunyuan15))*$ ]] || die "Invalid model selection."
  if grep -q '^JOSHBOX_MODELS=' "$ENV_FILE"; then
    sed -i "s|^JOSHBOX_MODELS=.*|JOSHBOX_MODELS=$JOSHBOX_MODELS|" "$ENV_FILE"
  else
    printf 'JOSHBOX_MODELS=%s\n' "$JOSHBOX_MODELS" >> "$ENV_FILE"
  fi
fi
if [[ -z "$JOSHBOX_MODELS" ]]; then
  die 'No complete bundled model packs detected. Existing GGUF-only installs require a compatible API workflow; refusing model downloads.'
fi
note "Using selected local model packs: $JOSHBOX_MODELS"
if grep -q '^COMFY_PYTHON=' "$ENV_FILE"; then
  sed -i "s|^COMFY_PYTHON=.*|COMFY_PYTHON=$COMFY_PYTHON|" "$ENV_FILE"
else
  printf 'COMFY_PYTHON=%s\n' "$COMFY_PYTHON" >> "$ENV_FILE"
fi
export COMFY_DIR COMFY_PYTHON JOSHBOX_MODELS

mkdir -p "$LOG_DIR"
chmod 700 "$LOG_DIR"

validate_configured_workflows() {
  local key value
  while IFS= read -r key; do
    value="${!key:-}"
    [[ -z "$value" || -f "$value" ]] || die "$key points to a missing workflow: $value"
  done < <(compgen -A variable | awk '/^WORKFLOW_.*_PATH$/')
}

start_tunnel() {
  pgrep -f '[c]loudflared.*tunnel' >/dev/null 2>&1 && { note 'Reusing an existing Cloudflare tunnel process.'; return; }
  [[ -n "$CLOUDFLARED_TUNNEL_TOKEN" ]] || { note 'No tunnel token supplied; assuming the existing protected tunnel is managed externally.'; return; }
  command -v "$CLOUDFLARED_BIN" >/dev/null || die "cloudflared was not found; install it or set CLOUDFLARED_BIN."
  touch "$LOG_DIR/cloudflared.log"
  chmod 600 "$LOG_DIR/cloudflared.log"
  TUNNEL_TOKEN="$CLOUDFLARED_TUNNEL_TOKEN" nohup "$CLOUDFLARED_BIN" tunnel --no-autoupdate run >>"$LOG_DIR/cloudflared.log" 2>&1 < /dev/null 9>&- &
  printf '%s\n' "$!" > "$LOG_DIR/cloudflared.pid"
  chmod 600 "$LOG_DIR/cloudflared.pid"
  note 'Started the Cloudflare tunnel using the existing protected token.'
}

if [[ ! -x "$APP_PYTHON" ]]; then
  note 'Creating the wrapper virtual environment.'
  python3 -m venv "$ROOT/.venv"
fi
"$APP_PYTHON" -m pip install --disable-pip-version-check -q -r "$ROOT/vast/requirements.lock"

note 'Installing selected video models, node dependencies, and workflows.'
"$APP_PYTHON" "$ROOT/vast/model_setup.py" --env-file "$ENV_FILE" --sync
set -a
source "$ENV_FILE"
set +a
PUBLIC_URL="${VIDEO_PROXY_URL:-${PUBLIC_URL:-}}"
validate_configured_workflows

note 'Starting or reusing ComfyUI and the authenticated JoshBox wrapper.'
if ! curl --fail --silent --max-time 2 http://127.0.0.1:8080/healthz >/dev/null 2>&1; then
  touch "$LOG_DIR/start_vast.log"
  chmod 600 "$LOG_DIR/start_vast.log"
  nohup bash "$ROOT/vast/start_vast.sh" >>"$LOG_DIR/start_vast.log" 2>&1 < /dev/null 9>&- &
  printf '%s\n' "$!" > "$LOG_DIR/start_vast.pid"
  chmod 600 "$LOG_DIR/start_vast.pid"
fi
deadline=$((SECONDS + ${HEALTH_TIMEOUT:-180}))
until curl --fail --silent --max-time 3 http://127.0.0.1:8080/healthz >/dev/null; do
  (( SECONDS < deadline )) || die 'JoshBox wrapper health check timed out. See /workspace/logs/start_vast.log.'
  sleep 2
done

start_tunnel

export VIDEO_PROXY_TOKEN
"$APP_PYTHON" "$ROOT/vast/verify_capabilities.py" http://127.0.0.1:8080 "$JOSHBOX_MODELS" || die "Selected workflows are unavailable. Inspect Studio model requirements and reload the wrapper between jobs after changing workflows."
note "Local capability check passed. Select Vast.ai in Studio to verify the protected connection."
