#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
project="hive-tools-$(node -p 'crypto.randomUUID()')"
stack=(docker compose --env-file /dev/null -p "$project" -f compose.tools.yaml -f tests/self-host/tool-check.yaml --profile runner)
cleanup() {
  "${stack[@]}" down --volumes --rmi local
}
trap cleanup EXIT
"${stack[@]}" build runner tools
"${stack[@]}" up --wait --wait-timeout 45 tools
"${stack[@]}" exec -T -d tools sh -c '
  for i in $(seq 1 1200); do
    if grep -qx started /scratch/*/work/started 2>/dev/null; then
      touch /run/hive-tools/started
      exit 0
    fi
    sleep 0.05
  done
  exit 1
'
"${stack[@]}" run -T --rm --no-deps runner node --input-type=module - < tests/self-host/tool-smoke.mjs
