#!/usr/bin/env bash
# Check VM TCP listeners without exposing process arguments or credentials.
set -Eeuo pipefail

case "${1:-}" in
  before|ready) ;;
  *) printf 'Usage: %s before|ready\n' "$0" >&2; exit 2 ;;
esac

err="$(mktemp)"
trap 'rm -f -- "$err"' EXIT
# `ss` can exit 0 while writing nothing usable to stdout (for example when
# netlink is denied). An empty table would make the "before" gate vacuously
# pass, so any diagnostic output is treated as a failed inspection.
if ! listeners=$(ss -H -ltn 2>"$err") || [[ -s "$err" ]]; then
  cat -- "$err" >&2
  printf 'Unable to inspect TCP listeners.\n' >&2
  exit 1
fi

awk -v phase="$1" '
  $4 ~ /:8080$/ {
    if (phase == "before" || $4 != "127.0.0.1:8080") bad = 1
    wrapper = 1
  }
  $4 ~ /:8188$/ {
    if ($4 != "127.0.0.1:8188") bad = 1
    comfy = 1
  }
  END { exit (bad || (phase == "ready" && (!wrapper || !comfy))) }
' <<< "$listeners" || {
  printf 'Unexpected, missing or exposed listener on TCP 8080/8188 (%s).\n' "$1" >&2
  exit 1
}
