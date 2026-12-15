#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
HIVE_PORT=4183 docker compose --env-file /dev/null -f compose.yaml config --format json | python3 -c '
import json,sys
app=json.load(sys.stdin)
assert set(app["services"])=={"hive"}
hive=app["services"]["hive"]
assert len(hive["ports"])==1
port=hive["ports"][0]
assert port["host_ip"]=="127.0.0.1" and int(port["published"])==4183 and port["target"]==4183
assert not hive.get("secrets") and "healthcheck" in hive
'
node tests/self-host/drill.mjs
bash tests/self-host/remote-smoke.sh
bash tests/self-host/compose-roles.sh
bash tests/self-host/session-smoke.sh
node tests/self-host/local.mjs
