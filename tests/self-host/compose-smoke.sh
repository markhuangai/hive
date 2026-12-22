#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
skip_remote=false
skip_session=false
while [[ $# -gt 0 ]]; do
  case "$1" in
    --skip-remote) skip_remote=true ;;
    --skip-session) skip_session=true ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done
fixture=$(dirname "${HIVE_TEST_CLAUDE:?Set HIVE_TEST_CLAUDE to the signed installer output binary}")
for file in claude signer.asc manifest.json manifest.json.sig; do
  if [[ ! -r "$fixture/$file" ]]; then
    echo "Missing signed Claude fixture $file. Run scripts/install-claude.sh first." >&2
    exit 1
  fi
done
HIVE_PORT=4183 docker compose --env-file /dev/null -f compat/compose.yaml config --format json | python3 -c '
import json,sys
app=json.load(sys.stdin)
assert set(app["services"])=={"hive"}
hive=app["services"]["hive"]
assert len(hive["ports"])==1
port=hive["ports"][0]
assert port["host_ip"]=="127.0.0.1" and int(port["published"])==4183 and port["target"]==4183
assert not hive.get("secrets") and "healthcheck" in hive
'
if [[ -n ${HIVE_CANDIDATE_REVISION:-} ]]; then
  for harness in codex claude; do
    HIVE_TEST_CLAUDE=$(realpath --relative-to="$PWD" "$HIVE_TEST_CLAUDE") \
      node tests/self-host/drill.mjs --candidate "$HIVE_CANDIDATE_REVISION" "$harness"
  done
else
  HIVE_TEST_CLAUDE=$(realpath --relative-to="$PWD" "$HIVE_TEST_CLAUDE") node tests/self-host/drill.mjs
fi
if [[ $skip_remote == false ]]; then
  if [[ -n ${HIVE_CANDIDATE_REVISION:-} ]]; then
    HIVE_TEST_IMAGE_REVISION="$HIVE_CANDIDATE_REVISION" bash tests/self-host/remote-smoke.sh
  else
    bash tests/self-host/remote-smoke.sh
  fi
fi
bash tests/self-host/compose-roles.sh
if [[ $skip_session == false ]]; then
  bash tests/self-host/session-smoke.sh
fi
if [[ -n ${HIVE_CANDIDATE_REVISION:-} ]]; then
  node tests/self-host/local.mjs "$HIVE_CANDIDATE_REVISION"
else
  node tests/self-host/local.mjs
fi
