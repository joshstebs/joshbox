#!/usr/bin/env bash
# Install the dedicated JoshBox GCP Cloudflare Tunnel as a supervised systemd service.
# No public ComfyUI ports, firewall changes, or secrets printed.
set -Eeuo pipefail
umask 077
BIN="$(command -v cloudflared || true)"
[[ -n "$BIN" && -x "$BIN" ]] || {
  echo "Install cloudflared using the official Cloudflare Linux package, then rerun." >&2
  exit 2
}
[[ -x "$(command -v sudo)" ]] || { echo "sudo is required" >&2; exit 2; }

token="${CF_TUNNEL_TOKEN:-}"
if [[ -z "$token" ]]; then
  [[ -t 0 ]] || { echo "Run interactively or supply CF_TUNNEL_TOKEN privately." >&2; exit 2; }
  read -rs -p "Paste the JoshBox GCP Tunnel token from Cloudflare Zero Trust (hidden): " token
  printf '\n'
fi
if [[ ${#token} -lt 40 || ! "$token" =~ ^[A-Za-z0-9_=.-]+$ ]]; then
  echo "The tunnel token is missing or malformed; no service was changed." >&2
  exit 2
fi

# Write token via stdin, never as a command argument, in a world-unreadable file.
printf 'TUNNEL_TOKEN=%s\n' "$token" | sudo install -m 600 /dev/stdin /etc/joshbox-gcp-tunnel.env
unset token
sudo tee /etc/systemd/system/joshbox-gcp-tunnel.service >/dev/null <<EOF
[Unit]
Description=Cloudflare Tunnel for JoshBox Google Cloud GPU wrapper
After=network-online.target joshbox-gcp-wrapper.service
Wants=network-online.target
[Service]
Type=simple
EnvironmentFile=/etc/joshbox-gcp-tunnel.env
ExecStart=$BIN tunnel --no-autoupdate run
Restart=always
RestartSec=5
[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload
sudo systemctl enable --now joshbox-gcp-tunnel.service
printf 'Cloudflare Tunnel service installed. Endpoint: https://gcp-gpu.syllabiq.ca\n'
printf 'GCP ComfyUI stays local. Verify tunnel with: curl -fsS https://gcp-gpu.syllabiq.ca/healthz\n'
printf 'If unhealthy: sudo journalctl -u joshbox-gcp-tunnel -n 30\n'
