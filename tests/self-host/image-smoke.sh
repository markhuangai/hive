#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
variant=${1:?server, codex or claude}
image=${2:?local image reference}
revision=${3:?expected build revision}
metadata=$(docker image inspect --format '{{.Os}}/{{.Architecture}} {{index .Config.Labels "ai.hive.variant"}} {{index .Config.Labels "org.opencontainers.image.revision"}}' "$image")
test "$metadata" = "linux/amd64 $variant $revision"
flags=(--rm --network none --init --read-only --security-opt=no-new-privileges --cap-drop ALL)
docker run "${flags[@]}" --entrypoint bash "$image" -euc '
  test ! -e /usr/local/bin/claude
  test ! -d node_modules/@anthropic-ai/claude-agent-sdk
  if [[ $1 == server ]]; then
    test -x /usr/local/bin/hive
    test ! -e /bin/hive-session
    test ! -e src/remote.ts
    node --input-type=module -e "await import(\"./src/gateway.ts\")"
  else
    test ! -e src/main.ts
    test -r installers/catalog.json && test -r installers/debian.sh
    test -d /var/lib/hive-tools
    ! command -v git
    ! command -v gh
    test ! -e /usr/local/bin/hive
    test "$(cat revision)" = "$2"
    node --input-type=module -e "await import(\"./src/attempts.ts\")"
  fi' bash "$variant" "$revision"
case "$variant" in
  server) exit 0 ;;
  codex) ;;
  claude) flags+=(--mount "type=bind,src=${HIVE_TEST_CLAUDE:?verified Claude executable},dst=/usr/local/bin/claude,readonly") ;;
  *) exit 2 ;;
esac
docker run "${flags[@]}" --ipc=none --pids-limit 2048 --tmpfs /scratch:rw,exec,nodev,nosuid,mode=0711 --tmpfs /tmp:mode=0700   --cap-add SETUID --cap-add SETGID --cap-add CHOWN --cap-add DAC_OVERRIDE --cap-add KILL   --mount "type=bind,src=$PWD/runners/claude/test/native-turn.mjs,dst=/opt/hive/test/native-turn.mjs,readonly" \
  --mount "type=bind,src=$PWD/runners/claude/test/native.mjs,dst=/opt/hive/test/native.mjs,readonly"   --entrypoint node "$image" test/native.mjs
