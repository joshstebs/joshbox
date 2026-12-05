#!/usr/bin/env bash
set -euo pipefail

base=http://127.0.0.1:8787
log="$(mktemp)"
body="$(mktemp)"
pnpm exec wrangler dev --config dist/server/wrangler.json --local --ip 127.0.0.1 --port 8787 >"$log" 2>&1 &
server=$!
cleanup() {
  kill "$server" 2>/dev/null || true
  wait "$server" 2>/dev/null || true
  rm -f "$body" "$log"
}
trap cleanup EXIT

ready=0
for _ in {1..30}; do
  if curl --max-time 2 --fail --silent --location --max-redirs 3 "$base/studio.html" >"$body"; then
    ready=1
    break
  fi
  if ! kill -0 "$server" 2>/dev/null; then break; fi
  sleep 1
done
if [[ "$ready" != 1 ]] || ! grep -q 'JoshBox' "$body"; then
  cat "$log" >&2
  exit 1
fi

check_unsigned() {
  local method="$1" path="$2" status
  shift 2
  status="$(curl --max-time 5 --silent --show-error --output "$body" \
    --write-out '%{http_code}' --request "$method" "$@" "$base$path")"
  if [[ "$status" != 401 ]] || ! grep -q 'Sign in to your private studio' "$body"; then
    printf '%s %s returned %s; expected private Studio denial\n' "$method" "$path" "$status" >&2
    return 1
  fi
}

for path in /api/studio /api/connection /api/gpu-quotes /api/instances /api/video/jobs/test /api/media/test/0; do
  check_unsigned GET "$path"
done
check_unsigned POST /api/generate
check_unsigned GET /api/studio \
  --header 'CF-Access-Authenticated-User-Email: forged@example.com' \
  --header 'CF-Access-Jwt-Assertion: invalid' \
  --header 'x-vercel-oidc-token: invalid'
printf 'Local Worker served Studio assets and rejected unsigned and forged API requests.\n'
