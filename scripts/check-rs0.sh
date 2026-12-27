#!/bin/bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
project="${COMPOSE_PROJECT_NAME:-}"
if [[ ! "$project" =~ ^hubchaos-[a-z0-9]{6,32}$ ]]; then
  echo "invalid chaos project name" >&2
  exit 1
fi
network="${project}_chaosnet"
if ! docker network inspect "$network" --format '{{.Name}}' >/dev/null 2>&1; then
  echo "project network is missing" >&2
  exit 1
fi
owner="$(docker network inspect "$network" --format '{{index .Labels "com.docker.compose.project"}}')"
if [ "$owner" != "$project" ]; then
  echo "project network is missing" >&2
  exit 1
fi
bash "$ROOT/scripts/with-rs0.sh" node --experimental-strip-types "$ROOT/scripts/check-rs0-host.ts"
IMAGE="docker.io/library/mongo:8.2@sha256:e0ce8c35124d4a9f9785532d1f268f39e9728ffa1cb38f46fa482436424c4bd3"
docker run --rm --network "$network" "$IMAGE" \
  mongosh --quiet --host rs0 --eval 'const h=db.hello(); if (h.setName!=="rs0" || h.isWritablePrimary!==true) { quit(1); } print(h.setName+" "+h.isWritablePrimary);'
