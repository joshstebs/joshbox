#!/usr/bin/env bash
# Prepare the existing GPU-side JoshBox FastAPI wrapper on an authenticated Ubuntu VM.
# Does not download/change any video models or workflows. Does not start a new cloud VM.
set -Eeuo pipefail
umask 077

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
APP_DIR="$ROOT/vast"
APP_PYTHON="$ROOT/.venv/bin/python"
ENV_DIR="$HOME/.config/joshbox"
ENV_FILE="$ENV_DIR/gpu.env"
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
[[ "$ROOT" != *' '* && "$HOME" != *' '* && "$COMFY_DIR" != *' '* && "$COMFY_PYTHON" != *' '* ]] ||
  die "Please use standard paths without spaces for the systemd runtime configuration."

mkdir -p "$ENV_DIR" "$DATA_DIR"
chmod 700 "$ENV_DIR" "$DATA_DIR"
if [[ ! -f "$ENV_FILE" ]]; then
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
COMFY_PORT=8188
EOF
  chmod 600 "$ENV_FILE"
  unset token
  log "Created an owner-only wrapper token; it was not displayed."
else
  chmod 600 "$ENV_FILE"
  # Cloudflare Tunnel connects over loopback; never expose the authenticated wrapper on a public VM interface.
  if grep -q '^JOSHBOX_BIND_HOST=' "$ENV_FILE"; then
    sed -i 's/^JOSHBOX_BIND_HOST=.*/JOSHBOX_BIND_HOST=127.0.0.1/' "$ENV_FILE"
  else
    printf 'JOSHBOX_BIND_HOST=127.0.0.1\n' >> "$ENV_FILE"
  fi
  log "Preserving existing wrapper token and workflow environment (loopback binding enforced)."
fi

if [[ ! -x "$APP_PYTHON" ]]; then
  python3 -m venv "$ROOT/.venv" ||
    die "python3-venv is missing. Install it with sudo apt-get install python3-venv."
fi
"$APP_PYTHON" -m pip install --disable-pip-version-check -r "$APP_DIR/requirements.lock"
sudo tee /etc/systemd/system/joshbox-gcp-wrapper.service >/dev/null <<EOF
[Unit]
Description=JoshBox GCP ComfyUI + authenticated GPU wrapper
Wants=network-online.target
After=network-online.target
[Service]
Type=simple
User=$(id -un)
WorkingDirectory=$APP_DIR
EnvironmentFile=$ENV_FILE
ExecStart=/usr/bin/bash $ROOT/vast/start_vast.sh
Restart=on-failure
RestartSec=10
[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload
# enable --now alone does not restart an existing active service after
# updating its EnvironmentFile or unit. Always apply the private bind setting.
sudo systemctl enable joshbox-gcp-wrapper.service >/dev/null
sudo systemctl restart joshbox-gcp-wrapper.service
# The service may start ComfyUI first. Require a healthy local wrapper, not
# merely a successful systemd start or a port listener.
healthy=0
for attempt in $(seq 1 90); do
  if curl --fail --silent --max-time 3 http://127.0.0.1:8080/healthz >/dev/null; then
    healthy=1
    break
  fi
  sleep 2
done
[[ "$healthy" == "1" ]] || die "Wrapper failed local :8080 health check. Inspect: sudo journalctl -u joshbox-gcp-wrapper -n 50"
# Refuse to claim readiness when an older unit still exposes the wrapper on
# every interface. The Cloudflare tunnel connects through 127.0.0.1.
if command -v ss >/dev/null 2>&1; then
  if ss -H -ltn | awk '$4 ~ /(^|:|\\])8080$/ && ($4 ~ /^0\\.0\\.0\\.0:/ || $4 ~ /^\\*:/ || $4 ~ /^\\[::\\]:/) { found=1 } END { exit !found }'; then
    die "Wrapper is bound to a wildcard/public interface on port 8080. Stop the stale wrapper, then re-run; expected 127.0.0.1:8080."
  fi
fi
log "Verified supervised wrapper healthy on localhost:8080 with private binding."
log "Next: connect the dedicated Cloudflare tunnel to 127.0.0.1:8080 and securely copy VIDEO_PROXY_TOKEN to Vercel as VIDEO_PROXY_GCP_TOKEN."
log "Existing ComfyUI model files/workflows (including any laptop-only M3_V1 changes) were NOT installed or altered."
