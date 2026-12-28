#!/bin/bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if getent hosts rs0 >/dev/null 2>&1; then
  cd "$ROOT"
  exec "$@"
fi
exec unshare --user --map-root-user --mount "$ROOT/scripts/with-rs0-inner.sh" "$ROOT" "$@"
