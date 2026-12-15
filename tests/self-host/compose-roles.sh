#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
export HIVE_RECOVERY_KEY_ID=fixture HIVE_SERVICE_FILE=/dev/null HIVE_RECOVERY_FILE=/dev/null
export HIVE_RUNNER_FILE=/dev/null HIVE_RUNNER_URL=https://hive.example HIVE_CLAUDE_BINARY=/dev/null HIVE_CLAUDE_SHA256=fixture
check() {
  docker compose --profile runner "$@" config --format json | jq -e '
    .services as $s |
    ($s.runner.secrets | map(.source) == ["identity"]) and
    ($s.runner.pids_limit == 2048) and $s.runner.read_only and
    ($s.runner.ipc == "none") and
    (if $s.hive then
      $s.hive.image == $s.relay.image and
      ($s.relay.secrets | map(.source) | sort == ["recovery","service"]) and
      ($s.hive.secrets | map(.source) == ["service"]) and
      ($s.runner.environment.HIVE_WORKER_SOCKET == $s.hive.environment.HIVE_WORKER_SOCKET) and
      ($s.runner.volumes | map(.target) - ["/usr/local/bin/claude"] == ["/run/workers"]) and
      ($s.runner.environment.HIVE_RUNNER_URL == null)
    else
      ($s.runner.environment.HIVE_RUNNER_URL == "https://hive.example") and
      ($s.runner.environment.HIVE_WORKER_SOCKET == null)
    end)' >/dev/null
}
(unset HIVE_RUNNER_FILE; docker compose --env-file /dev/null -f compose.yaml -f compose.runner.yaml config --services | grep -qx relay)
check -f compose.yaml -f compose.runner.yaml
check -f compose.remote.yaml
for mode in local remote; do
  files=(-f compose.remote.yaml)
  if [[ $mode == local ]]; then files=(-f compose.yaml -f compose.runner.yaml); fi
  check "${files[@]}" -f compose.claude.yaml
  docker compose --profile runner "${files[@]}" -f compose.claude.yaml config --format json |
    jq -e '.services.runner | .build.target == "claude" and
      ([.volumes[] | select(.target == "/usr/local/bin/claude" and .read_only and .bind.create_host_path != true)] | length == 1)' >/dev/null
done
