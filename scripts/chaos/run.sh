#!/usr/bin/env bash
set -euo pipefail

if ! command -v node >/dev/null || [[ "$(node -p 'process.versions.node.split(".")[0]')" != 24 ]]; then
  echo 'Use Node.js 24 to start the exercise.' >&2
  exit 1
fi

exec node "$(dirname -- "${BASH_SOURCE[0]}")/../docker-run.mjs" chaos "$@"
