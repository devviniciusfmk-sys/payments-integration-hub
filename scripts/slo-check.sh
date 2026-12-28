#!/bin/bash
set -euo pipefail
if [[ -n "${MONGODB_URI:-}" && "$MONGODB_URI" != *'://rs0:'* ]]; then
  exec node scripts/slo-check.ts
fi
exec bash scripts/with-rs0.sh node --env-file-if-exists=.env scripts/slo-check.ts
