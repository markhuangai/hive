#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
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
HIVE_TEST_CLAUDE=$(realpath --relative-to="$PWD" "$HIVE_TEST_CLAUDE") node tests/self-host/drill.mjs
bash tests/self-host/remote-smoke.sh
bash tests/self-host/compose-roles.sh
bash tests/self-host/session-smoke.sh
node tests/self-host/local.mjs
