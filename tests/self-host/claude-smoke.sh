#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
: "${HIVE_TRUSTED_SHA:?supply the explicitly authorized candidate SHA}"
: "${HIVE_CLAUDE_KEY_FILE:?supply an operator-owned key file outside the project}"
: "${HIVE_MODEL:?supply the approved Claude model}"
: "${HIVE_SECONDS:?supply the approved wall-clock limit}"
: "${HIVE_BUDGET_USD:?supply the approved SDK estimate limit}"
: "${HIVE_CLAUDE_BINARY:?supply a verified Claude binary}"
: "${HIVE_CLAUDE_SHA256:?supply its verified digest}"
test "${HIVE_MAX_TURNS:?approve one turn only}" = 1
test "$HIVE_TRUSTED_SHA" = "$(git --no-optional-locks rev-parse HEAD)"
test -z "$(git --no-optional-locks status --porcelain)"
export HIVE_PROVIDER_RETRIES=0
node tests/self-host/drill.mjs --trusted "$HIVE_TRUSTED_SHA"
