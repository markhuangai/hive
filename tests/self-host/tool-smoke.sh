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
"${stack[@]}" run -T --rm --no-deps runner node --input-type=module - < tests/self-host/tool-smoke.mjs
