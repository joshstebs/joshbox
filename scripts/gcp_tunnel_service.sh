#!/usr/bin/env bash
# Install the dedicated JoshBox GCP Cloudflare Tunnel as a supervised systemd service.
# No public ComfyUI ports, firewall changes, or secrets printed.
# Disable shell tracing before reading connector credentials.
set +x
set -Eeuo pipefail
umask 077
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")"/.. && pwd)"
BIN="$(command -v cloudflared || true)"
[[ -n "$BIN" && -x "$BIN" ]] || {
  echo "Install cloudflared using the official Cloudflare Linux package, then rerun." >&2
  exit 2
}
[[ -x "$(command -v sudo)" ]] || { echo "sudo is required" >&2; exit 2; }
command -v python3 >/dev/null || { echo "Python 3 is required" >&2; exit 2; }
command -v curl >/dev/null || { echo "curl is required" >&2; exit 2; }
# Avoid a pipeline here: with `pipefail`, a SIGPIPE from an early-exiting grep
# would make a capable cloudflared look unsupported.
help_text="$("$BIN" tunnel run --help 2>&1 || true)"
case "$help_text" in
  *--token-file*) ;;
  *)
    echo "cloudflared must support --token-file (2025.4.0 or newer)." >&2
    exit 2
    ;;
esac
# Confirm the supervised wrapper and ComfyUI use only loopback.
if ! systemctl is-active --quiet joshbox-gcp-wrapper.service ||
   ! bash "$ROOT/scripts/gcp_listener_check.sh" ready ||
   ! curl -fsS --noproxy '*' --max-time 5 http://127.0.0.1:8080/healthz >/dev/null; then
  echo "GCP wrapper is not ready on localhost:8080. No tunnel changes made." >&2
  exit 2
fi

if [[ -n "${CF_TUNNEL_TOKEN:-}" ]]; then
  echo "Supply the token through a private file or the hidden prompt." >&2
  exit 2
fi
token=""
# A root/owner-only file is safer than pasting a credential into a shell
# command or an agent chat. The file is operator-provided, not committed.
if [[ -z "$token" && -n "${CF_TUNNEL_TOKEN_FILE:-}" ]]; then
  token_file="$CF_TUNNEL_TOKEN_FILE"
  if [[ ! -f "$token_file" || -L "$token_file" || ! -r "$token_file" ]]; then
    echo "Tunnel token file is missing, unreadable, or a symlink. No changes made." >&2
    exit 2
  fi
  if [[ "$(stat -c %u "$token_file")" != "$(id -u)" ]]; then
    echo "Tunnel token file must be owned by the current user. No changes made." >&2
    exit 2
  fi
  mode="$(stat -c %a "$token_file")"
  if [[ ! "$mode" =~ ^[0-7]{3,4}$ ]] || (( (8#$mode & 077) != 0 )); then
    echo "Tunnel token file must not be accessible by group or others. No changes made." >&2
    exit 2
  fi
  IFS= read -r token < "$token_file" || [[ -n "$token" ]]
fi
if [[ -z "$token" ]]; then
  [[ -t 0 ]] || { echo "Run interactively or set CF_TUNNEL_TOKEN_FILE to a private file." >&2; exit 2; }
  read -rs -p "Paste the JoshBox GCP Tunnel token from Cloudflare Zero Trust (hidden): " token
  printf '\n'
fi
# Validate the token's embedded tunnel identity. An old token (for example
# joshbox-vast) can start cloudflared successfully but will NEVER activate
# joshbox-gcp-l4. Never print the token or its secret.
if ! printf '%s' "$token" | python3 -c '
import sys, json, base64
raw=sys.stdin.read()
try:
    if len(raw)<40 or any(ch.isspace() for ch in raw): raise ValueError()
    data=base64.b64decode(raw.replace("-","+").replace("_","/")+"="*((-len(raw))%4),validate=True)
    payload=json.loads(data.decode("utf-8"))
    if not isinstance(payload, dict): raise ValueError()
    if payload.get("t")!="4b46e9d9-a082-4058-b24b-e9d675f3f64a": raise ValueError()
    if payload.get("a")!="7087c901b1eeefdfc2373ac81d135f87": raise ValueError()
    if not isinstance(payload.get("s"),str) or not payload["s"]: raise ValueError()
except (ValueError,UnicodeError,TypeError,KeyError):
    print("Wrong/malformed token: expected joshbox-gcp-l4. No changes made.",file=sys.stderr)
    sys.exit(2)
'; then
  unset token
  exit 2
fi

# Pass the token on stdin and atomically replace the root-only token file.
printf '%s' "$token" | sudo /usr/bin/bash -c '
  set -eu
  umask 077
  tmp=$(mktemp /etc/.joshbox-gcp-tunnel.XXXXXX)
  cleanup() { rm -f -- "$tmp"; }
  trap cleanup EXIT
  cat > "$tmp"
  mv -fT -- "$tmp" /etc/joshbox-gcp-tunnel.token
'
unset token
sudo tee /etc/systemd/system/joshbox-gcp-tunnel.service >/dev/null <<EOF
[Unit]
Description=Cloudflare Tunnel for JoshBox Google Cloud GPU wrapper
After=network-online.target joshbox-gcp-wrapper.service
Wants=network-online.target joshbox-gcp-wrapper.service
[Service]
Type=simple
ExecStart=$BIN tunnel --no-autoupdate run --token-file /etc/joshbox-gcp-tunnel.token
Restart=always
RestartSec=5
[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload
sudo systemctl enable joshbox-gcp-tunnel.service >/dev/null
# Re-apply the token to an already-running service. enable --now alone
# does not restart a service and can leave the previous token active.
sudo systemctl restart joshbox-gcp-tunnel.service || {
  echo "Dedicated tunnel did not restart. Inspect: sudo journalctl -u joshbox-gcp-tunnel -n 30" >&2
  exit 1
}
# Restart=always means a crash-looping connector reports "activating
# (auto-restart)", so a fixed sleep is a coin flip. Poll instead.
for _ in {1..15}; do
  if sudo systemctl is-active --quiet joshbox-gcp-tunnel.service; then
    break
  fi
  sleep 2
done
if ! sudo systemctl is-active --quiet joshbox-gcp-tunnel.service; then
  echo "Dedicated tunnel did not stay active. Inspect: sudo journalctl -u joshbox-gcp-tunnel -n 30" >&2
  exit 1
fi
printf 'Local tunnel service is active. Verify connector registration in Cloudflare before declaring the route ready.\n'
printf 'GCP ComfyUI stays local. Verify tunnel with: curl -fsS https://gcp-gpu.syllabiq.ca/healthz\n'
printf 'If unhealthy, inspect tunnel logs locally and redact them before sharing.\n'
