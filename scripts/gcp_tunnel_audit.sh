#!/usr/bin/env bash
# Read-only audit for competing Cloudflare tunnel units or processes on the GCP VM.
#
# Never prints token material: inline token arguments are redacted before display.
# Nothing is disabled here. Disabling a competing unit requires a human to confirm
# it belongs to JoshBox GCP; the command is printed, not run.
#
# Exit: 0 = no competition, 1 = competing unit/process found, 2 = cannot inspect.
set -Eeuo pipefail

OWN_UNIT=joshbox-gcp-tunnel.service

command -v systemctl >/dev/null 2>&1 || {
  printf 'systemctl is unavailable; cannot audit tunnel services.\n' >&2
  exit 2
}

# `--token VALUE`, `--token=VALUE`, `-t VALUE` and `TUNNEL_TOKEN=VALUE` all carry
# a credential. `--token-file PATH` does not: the path is what identifies the role.
redact() {
  sed -E \
    -e 's/(--token[=[:space:]]+)[^[:space:]]+/\1<redacted>/g' \
    -e 's/(TUNNEL_TOKEN=)[^[:space:]]+/\1<redacted>/g'
}

role_for_unit() {
  local unit="$1" exec
  exec="$(systemctl show -p ExecStart --value "$unit" 2>/dev/null || true)"
  case "$exec" in
    *joshbox-gcp-tunnel.token*) printf 'JoshBox GCP deployment (same token file as %s)' "$OWN_UNIT" ;;
    *'/etc/cloudflared/'*) printf 'legacy cloudflared token file under /etc/cloudflared' ;;
    *--token-file*) printf 'cloudflared with a separate token file' ;;
    *--token*) printf 'cloudflared with an inline token' ;;
    *) printf 'cloudflared, no token argument visible' ;;
  esac
}

found=0

# Units by name first, then any unit whose ExecStart invokes cloudflared under a
# name this script would never guess (for example joshbox-tunnel.service).
units="$(systemctl list-units --type=service --all --no-legend --no-pager 2>/dev/null \
  | awk '{print $1}' | grep -E '\.service$' || true)"
if [[ -z "$units" ]]; then
  printf 'Unable to list systemd services; cannot audit tunnel units.\n' >&2
  exit 2
fi
for unit in $units; do
  [[ "$unit" == "$OWN_UNIT" ]] && continue
  exec="$(systemctl show -p ExecStart --value "$unit" 2>/dev/null || true)"
  if [[ "$unit" != *cloudflare* && "$exec" != *cloudflared* ]]; then
    continue
  fi
  found=1
  printf 'COMPETING UNIT %s (%s, %s)\n' "$unit" \
    "$(systemctl is-enabled "$unit" 2>/dev/null || printf 'unknown')" \
    "$(systemctl is-active "$unit" 2>/dev/null || printf 'unknown')"
  printf '  role: %s\n' "$(role_for_unit "$unit")"
  printf '  exec: %s\n' "$(printf '%s' "$exec" | redact | tr '\n' ' ')"
done

# Processes not owned by the supervised unit. MainPID is the cloudflared we expect.
own_pid="$(systemctl show -p MainPID --value "$OWN_UNIT" 2>/dev/null || printf '0')"
[[ "$own_pid" =~ ^[0-9]+$ ]] || own_pid=0
if command -v pgrep >/dev/null 2>&1; then
  pids="$(pgrep -x cloudflared 2>/dev/null || true)"
else
  pids="$(ps -eo pid=,comm= 2>/dev/null | awk '$2 == "cloudflared" {print $1}')"
fi
for pid in $pids; do
  [[ "$pid" == "$own_pid" ]] && continue
  found=1
  printf 'COMPETING PROCESS pid %s\n' "$pid"
  printf '  cmd: %s\n' "$(ps -o args= -p "$pid" 2>/dev/null | redact | tr '\n' ' ')"
done

if (( found == 0 )); then
  printf 'PASS  no competing cloudflared unit or process\n'
  exit 0
fi
printf 'Note: nothing was disabled. Confirm a unit above belongs to JoshBox GCP, then:\n'
printf '      sudo systemctl disable --now <unit>\n'
printf '      A unit that serves a different tunnel (for example Vast) must be decided by its owner.\n'
exit 1
