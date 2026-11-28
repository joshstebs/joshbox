#!/usr/bin/env bash
set -Eeuo pipefail
root="${JOSHBOX_ROOT:-$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)}"
exec bash "$root/scripts/connect-gpu.sh" vast "${JOSHBOX_MODELS:-wan22_5b}"
