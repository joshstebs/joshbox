#!/usr/bin/env bash
# Prepare the existing GPU-side JoshBox FastAPI wrapper on an authenticated Ubuntu VM.
# Does not download/change any video models or workflows. Does not start a new cloud VM.
set -Eeuo pipefail
umask 077

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
APP_DIR="$ROOT/vast"
APP_PYTHON="$ROOT/.venv/bin/python"
ENV_FILE="${GPU_ENV_FILE:-$HOME/.config/joshbox/gpu.env}"
ENV_DIR="$(dirname -- "$ENV_FILE")"
DATA_DIR="$HOME/joshbox-data"
COMFY_DIR="${COMFY_DIR:-}"
COMFY_PYTHON="${COMFY_PYTHON:-}"
log(){ printf '[joshbox-gcp] %s\n' "$*" >&2; }
die(){ log "ERROR: $*"; exit 1; }

[[ "$(uname -s)" == "Linux" ]] || die "Run on the Ubuntu GCP VM, not in Windows PowerShell."
[[ -f "$APP_DIR/app.py" ]] || die "Checkout is missing JoshBox/vast/app.py."
command -v nvidia-smi >/dev/null 2>&1 || die "NVIDIA GPU driver is not installed. See Google Cloud's Install GPU drivers guide."
nvidia-smi >/dev/null 2>&1 || die "GPU driver cannot communicate with the NVIDIA L4."
command -v python3 >/dev/null 2>&1 || die "Python 3 is required."
command -v curl >/dev/null 2>&1 || die "curl is required."
command -v sudo >/dev/null 2>&1 || die "sudo is required to install the systemd service."
command -v ss >/dev/null 2>&1 || die "ss is required to verify private listeners."
[[ "$EUID" != 0 ]] || die "Run as the existing nonroot service owner."
[[ "$ENV_FILE" = /* && "$ENV_FILE" != *[[:space:]%]* ]] || die "GPU_ENV_FILE must be an absolute path without whitespace or percent signs."
if [[ -e "$ENV_FILE" || -L "$ENV_FILE" ]]; then
  [[ -f "$ENV_FILE" && ! -L "$ENV_FILE" && -O "$ENV_FILE" && -r "$ENV_FILE" ]] ||
    die "GPU_ENV_FILE must be a readable regular file owned by the service user."
elif [[ "${JOSHBOX_CREATE_GPU_ENV:-}" != 1 ]]; then
  die "Existing GPU environment not found. Set GPU_ENV_FILE to the existing service's environment file. Set JOSHBOX_CREATE_GPU_ENV=1 only for an intentional first install."
fi

if [[ -z "$COMFY_DIR" ]]; then
  for dir in "/opt/joshbox/ComfyUI" "/workspace/ComfyUI" "/opt/ComfyUI" "$HOME/ComfyUI"; do
    [[ -f "$dir/main.py" ]] && { COMFY_DIR="$dir"; break; }
  done
fi
[[ -n "$COMFY_DIR" && -f "$COMFY_DIR/main.py" ]] || die "Existing ComfyUI was not found. Install it, then set COMFY_DIR to its path."
if [[ -z "$COMFY_PYTHON" ]]; then
  for py in "$COMFY_DIR/.venv/bin/python" "$COMFY_DIR/venv/bin/python" "/venv/main/bin/python"; do
    [[ -x "$py" ]] && { COMFY_PYTHON="$py"; break; }
  done
fi
COMFY_PYTHON="${COMFY_PYTHON:-python3}"
"$COMFY_PYTHON" -c 'import torch; assert torch.cuda.is_available(), "PyTorch CUDA not ready"' ||
  die "The existing ComfyUI Python environment cannot access the GPU. Install compatible NVIDIA/PyTorch before running."
[[ "$ROOT$HOME$COMFY_DIR$COMFY_PYTHON" != *[[:space:]%]* ]] ||
  die "Please use standard paths without spaces for the systemd runtime configuration."

if [[ ! -f "$ENV_FILE" ]]; then
  mkdir -p -- "$ENV_DIR" "$DATA_DIR"
  chmod 700 -- "$DATA_DIR"
  token="$(python3 -c 'import secrets;print(secrets.token_hex(32))')"
  cat > "$ENV_FILE" <<EOF
# Owner-only runtime secrets; never commit or print this file.
VIDEO_PROXY_TOKEN=$token
COMFY_DIR=$COMFY_DIR
COMFY_PYTHON=$COMFY_PYTHON
APP_DIR=$APP_DIR
APP_PYTHON=$APP_PYTHON
JOSHBOX_DATA_DIR=$DATA_DIR
JOSHBOX_BIND_HOST=127.0.0.1
# Non-secret identity so /healthz proves the public route reaches this wrapper.
JOSHBOX_DEPLOYMENT_ID=joshbox-gcp
COMFY_PORT=8188
EOF
  chmod 600 "$ENV_FILE"
  unset token
  log "Created an owner-only wrapper token; it was not displayed."
else
  chmod 600 "$ENV_FILE"
  # The unit's ExecStart override is the belt; this is the braces. Anything that
  # starts the wrapper outside systemd (start_vast.sh by hand) would otherwise
  # bind 0.0.0.0 from a stale environment file.
  if grep -qE '^[[:space:]]*(export[[:space:]]+)?JOSHBOX_BIND_HOST=' "$ENV_FILE"; then
    if ! grep -qxE '[[:space:]]*(export[[:space:]]+)?JOSHBOX_BIND_HOST=127\.0\.0\.1[[:space:]]*' "$ENV_FILE"; then
      sed -i -E 's|^[[:space:]]*(export[[:space:]]+)?JOSHBOX_BIND_HOST=.*|JOSHBOX_BIND_HOST=127.0.0.1|' "$ENV_FILE"
      log "Forced JOSHBOX_BIND_HOST=127.0.0.1 in the existing environment file."
    fi
  else
    printf 'JOSHBOX_BIND_HOST=127.0.0.1\n' >> "$ENV_FILE"
    log "Added JOSHBOX_BIND_HOST=127.0.0.1 to the existing environment file."
  fi
  # Keep an operator's own identity; only supply the default when it is absent.
  if ! grep -qE '^[[:space:]]*(export[[:space:]]+)?JOSHBOX_DEPLOYMENT_ID=' "$ENV_FILE"; then
    printf 'JOSHBOX_DEPLOYMENT_ID=joshbox-gcp\n' >> "$ENV_FILE"
    log "Added JOSHBOX_DEPLOYMENT_ID=joshbox-gcp to the existing environment file."
  fi
  log "Preserving existing wrapper token and workflow environment."
fi

if [[ ! -x "$APP_PYTHON" ]]; then
  python3 -m venv "$ROOT/.venv" ||
    die "python3-venv is missing. Install it with sudo apt-get install python3-venv."
fi
if ! "$APP_PYTHON" -c 'import fastapi, uvicorn, httpx, websockets, multipart'; then
  "$APP_PYTHON" -m pip install --disable-pip-version-check -r "$APP_DIR/requirements.lock"
fi
sudo tee /etc/systemd/system/joshbox-gcp-wrapper.service >/dev/null <<EOF
[Unit]
Description=JoshBox GCP ComfyUI + authenticated GPU wrapper
Wants=network-online.target
After=network-online.target
# A failing ExecStartPre would otherwise loop every RestartSec forever.
StartLimitIntervalSec=300
StartLimitBurst=5
[Service]
Type=simple
User=$(id -un)
WorkingDirectory=$APP_DIR
Environment=LOG_DIR=$DATA_DIR/logs
EnvironmentFile=$ENV_FILE
# Refuse to reuse an old or unmanaged wrapper. Invoke the shared launcher with
# explicit GCP-only overrides, which take precedence over EnvironmentFile.
ExecStartPre=/usr/bin/bash $ROOT/scripts/gcp_listener_check.sh before
ExecStart=/usr/bin/env JOSHBOX_BIND_HOST=127.0.0.1 COMFY_PORT=8188 /usr/bin/bash $ROOT/vast/start_vast.sh
Restart=on-failure
RestartSec=10
[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload
# enable --now alone does not restart an existing active service after
# updating its EnvironmentFile or unit. Always apply the private bind setting.
sudo systemctl enable joshbox-gcp-wrapper.service >/dev/null
if ! sudo systemctl restart joshbox-gcp-wrapper.service; then
  log "The unit did not start. Its ExecStartPre gate refuses a busy :8080 or a ComfyUI bound to a non-loopback address."
  bash "$ROOT/scripts/gcp_listener_check.sh" before || true
  systemctl --no-pager --full status joshbox-gcp-wrapper.service 2>/dev/null | head -15 >&2 || true
  die "Fix the listener reported above, then rerun this script. A ComfyUI started with 0.0.0.0 must be stopped so start_vast.sh can rebind it to 127.0.0.1."
fi
# The service may start ComfyUI first. Require a healthy local wrapper, not
# merely a successful systemd start or a port listener.
# start_vast.sh allows HEALTH_TIMEOUT for ComfyUI and again for the wrapper
# (180 s each by default); a shorter budget here would kill a healthy cold boot.
deadline=$((SECONDS + 420))
while (( SECONDS < deadline )); do
  if systemctl is-active --quiet joshbox-gcp-wrapper.service &&
     bash "$ROOT/scripts/gcp_listener_check.sh" ready &&
     curl -fsS --noproxy '*' --max-time 3 http://127.0.0.1:8188/system_stats >/dev/null &&
     curl -fsS --noproxy '*' --max-time 3 http://127.0.0.1:8080/healthz >/dev/null; then
    log "Verified supervised wrapper and ComfyUI on private listeners. Next, install and verify the dedicated GCP tunnel."
    exit 0
  fi
  sleep 2
done
die "Private services did not become healthy. Inspect the JoshBox unit state and sanitized service logs."
