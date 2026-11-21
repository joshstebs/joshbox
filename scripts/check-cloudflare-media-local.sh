#!/usr/bin/env bash
set -euo pipefail

config=tests/fixtures/cloudflare-media/wrangler.jsonc
base=http://127.0.0.1:8788
state="$(mktemp -d)"
log="$state/worker.log"
body="$state/body"
server=""
cleanup() {
  if [[ -n "$server" ]]; then
    kill "$server" 2>/dev/null || true
    wait "$server" 2>/dev/null || true
  fi
  rm -rf -- "$state"
}
trap cleanup EXIT

pnpm exec wrangler d1 execute MEDIA_BUDGET --config "$config" --local \
  --persist-to "$state/data" --file storage/media-budget.sql
pnpm exec wrangler d1 execute MEDIA_BUDGET --config "$config" --local \
  --persist-to "$state/data" --command \
  'UPDATE joshbox_media_budget SET enabled=1, max_bytes=15, max_puts=4, max_reads=2, max_daily_ops=9'

pnpm exec wrangler dev --config "$config" --local --persist-to "$state/data" \
  --ip 127.0.0.1 --port 8788 >"$log" 2>&1 &
server=$!
for _ in {1..30}; do
  if grep -q 'Ready on' "$log"; then break; fi
  if ! kill -0 "$server" 2>/dev/null; then break; fi
  sleep 1
done
if ! grep -q 'Ready on' "$log"; then cat "$log" >&2; exit 1; fi

check() {
  local expected="$1" status
  shift
  status="$(curl --max-time 10 --silent --show-error --output "$body" \
    --write-out '%{http_code}' "$@" "$base")"
  if [[ "$status" != "$expected" ]]; then
    printf 'Expected local media status %s, received %s\n' "$expected" "$status" >&2
    cat "$log" >&2
    return 1
  fi
}

for _ in {1..3}; do check 204 --request PUT --data-binary 'abcde'; done
check 503 --request PUT --data-binary 'abcde'
check 206 --header 'Range: bytes=1-2'
[[ "$(cat "$body")" == bc ]]
check 503
printf 'Local R2 and D1 enforced the write budget and returned the exact requested range.\n'
