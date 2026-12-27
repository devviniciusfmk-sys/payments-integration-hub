#!/usr/bin/env bash
set -euo pipefail
umask 077

repo="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo"

if ! command -v node >/dev/null ||
   [[ "$(node -p 'process.versions.node.split(".")[0]')" != 24 || ! -d node_modules ]]; then
  echo 'Use Node.js 24 and run npm ci before starting the demo.' >&2
  exit 1
fi

if [[ -n "${DOCKER_HOST:-}" && -z "${DOCKER_CONTEXT:-}" ]]; then
  docker_host="$DOCKER_HOST"
else
  docker_context="$(docker context show)"
  docker_host="$(docker context inspect --format '{{.Endpoints.docker.Host}}' "$docker_context")"
fi
if [[ "$docker_host" != unix:///* ]]; then
  echo 'Use a local Docker Unix socket for this demo.' >&2
  exit 1
fi
sha="$(git rev-parse --verify HEAD)"
run_id="$(node -p 'require("node:crypto").randomBytes(6).toString("hex")')"
project="hubchaos-$run_id"
compose=(
  env -u DOCKER_CONTEXT "CHAOS_SHA=$sha" docker --host "$docker_host" compose
  --env-file "$repo/.env.example" --project-name "$project"
  -f "$repo/docker-compose.chaos.yml" -f "$repo/docker-compose.local.yml" --profile chaos
)
run_dir="$(mktemp -d "${TMPDIR:-/tmp}/payments-hub.XXXXXXXX")"
run_dir="$(cd -- "$run_dir" && pwd)"
(
  cd "$run_dir"
  env -i PATH="$PATH" node "$repo/scripts/fixtures.ts" >/dev/null
)

run_app() {
  exec env -i PATH="$PATH" bash -c '
    set -e
    set -a
    source .env.example
    source "$1/.env.test.local"
    set +a
    export AUTH_TOKENS_FILE="$1/fixtures/auth.local.json"
    export MONGODB_URI="mongodb://127.0.0.1:27017/?replicaSet=rs0&directConnection=true"
    export GRAPHQL_INTROSPECTION=true
    exec node "$2"
  ' bash "$run_dir" "$1"
}

printf 'MongoDB Compose project: %s\n' "$project"
printf 'Stop this MongoDB and keep its data:\n'
printf '%q ' "${compose[@]}"
printf 'stop mongo\n'
printf 'Local credentials directory: %s\n' "$run_dir"

"${compose[@]}" up -d --wait mongo
(run_app src/db/migrate.ts)

api_pid=''
worker_pid=''
stop_apps() {
  local pid
  for pid in "$api_pid" "$worker_pid"; do
    if [[ -n "$pid" ]]; then
      kill -TERM "$pid" 2>/dev/null || true
    fi
  done
  wait || true
}
trap stop_apps EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

printf 'GraphiQL Bearer token file: %s\n' "$run_dir/fixtures/secrets/local-token"

(run_app src/main.ts) &
api_pid=$!
(run_app src/worker/main.ts) &
worker_pid=$!
wait -n "$api_pid" "$worker_pid"
