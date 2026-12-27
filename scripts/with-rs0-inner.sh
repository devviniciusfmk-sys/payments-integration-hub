#!/bin/bash
set -euo pipefail
ROOT="$1"
shift
HOSTS="$(mktemp)"
if [ -r /etc/hosts ]; then
  grep -v -E '[[:space:]]rs0$' /etc/hosts >"$HOSTS" || true
fi
printf '127.0.0.1 rs0\n' >>"$HOSTS"
mount --bind "$HOSTS" /etc/hosts
cd "$ROOT"
exec "$@"
