#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
provider="${1:-}"
if [[ -n "${2:-}" ]]; then export JOSHBOX_MODELS="$2"; fi
case "$provider" in
  vast)
    export JOSHBOX_ROOT="$root"
    exec bash "$root/vast/bootstrap_all.sh"
    ;;
  gcp)
    export GPU_ENV_FILE="${GPU_ENV_FILE:-$HOME/.config/joshbox/gpu.env}"
    [[ -e "$GPU_ENV_FILE" ]] || export JOSHBOX_CREATE_GPU_ENV=1
    bash "$root/scripts/gcp_vm_prepare.sh"
    models="${JOSHBOX_MODELS:-}"
    set -a
    source "$GPU_ENV_FILE"
    set +a
    "$root/.venv/bin/python" "$root/vast/model_setup.py" --models "${models:-${JOSHBOX_MODELS:-}}" --env-file "$GPU_ENV_FILE" --sync
    sudo systemctl restart joshbox-gcp-wrapper.service
    for ((i=0; i<120; i++)); do
      if "$root/.venv/bin/python" "$root/vast/verify_capabilities.py" http://127.0.0.1:8080; then break; fi
      sleep 2
    done
    "$root/.venv/bin/python" "$root/vast/verify_capabilities.py" http://127.0.0.1:8080 "${models:-${JOSHBOX_MODELS:-}}" || { echo "Selected GCP workflows are unavailable. Inspect Studio model requirements." >&2; exit 1; }
    if ! systemctl is-active --quiet joshbox-gcp-tunnel.service; then
      bash "$root/scripts/gcp_tunnel_service.sh"
    fi
    echo 'Select Google Cloud in Studio and check the protected connection.'
    ;;
  *) echo 'Usage: bash scripts/connect-gpu.sh vast|gcp [comma-separated model IDs]' >&2; exit 2 ;;
esac
