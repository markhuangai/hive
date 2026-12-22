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
(unset HIVE_RUNNER_FILE; docker compose --env-file /dev/null -f compat/compose.yaml -f compat/compose.runner.yaml config --services | grep -qx relay)
check -f compat/compose.yaml -f compat/compose.runner.yaml
check -f compat/compose.remote.yaml
for mode in local remote; do
  files=(-f compat/compose.remote.yaml)
  if [[ $mode == local ]]; then files=(-f compat/compose.yaml -f compat/compose.runner.yaml); fi
  check "${files[@]}" -f compat/compose.claude.yaml
  docker compose --profile runner "${files[@]}" -f compat/compose.claude.yaml config --format json |
    jq -e '.services.runner | .build.target == "claude" and
      ([.volumes[] | select(.target == "/usr/local/bin/claude" and .read_only and .bind.create_host_path != true)] | length == 1)' >/dev/null
done
HIVE_RELEASE=fixture docker compose --env-file /dev/null -f compat/compose.local.yaml config --format json | jq -e '
  .services as $s | $s["hive-server"] as $h | $s["hive-runner"] as $w |
  ($s|keys)==["hive-runner","hive-server"] and
  ($h.ports|length)==1 and $h.ports[0].host_ip=="127.0.0.1" and $h.ports[0].published=="4183" and
  $h.ports[0].target==4183 and $h.read_only and $w.read_only and
  ($h.volumes|map(select(.type=="bind" and .bind.create_host_path!=true)|.target)|sort)==["/data","/etc/hive"] and
  ($w.volumes|map(.target)|sort)==["/run/workers","/usr/local/share/hive-cli"] and
  ($w.volumes|any(.target=="/run/workers" and .read_only)) and
  ($w.environment==null) and ($h.environment==null) and ($w.ports==null) and
  $w.command==["--claude-version","2.1.347"] and
  $w.depends_on["hive-server"].condition=="service_healthy"' >/dev/null

unset HIVE_RELEASE USER_UID USER_GID HIVE_CONFIG_DIR
check_sample() {
  docker compose --env-file /dev/null config --format json | jq -e --arg root "$PWD" '
  .services as $s | $s["hive-server"] as $h | $s["hive-runner"] as $w |
  ($s|keys)==["hive-runner","hive-server"] and
  $h.image=="ghcr.io/markhuangai/hive-server:latest" and
  $w.image=="ghcr.io/markhuangai/hive-runner:latest-claude" and
  $h.environment.USER_UID=="1000" and $h.environment.USER_GID=="1000" and
  $h.pull_policy=="always" and $w.pull_policy=="always" and
  $h.read_only and $w.read_only and $h.cap_drop==["ALL"] and $w.cap_drop==["ALL"] and
  ($h.cap_add|sort)==["CHOWN","SETGID","SETUID"] and
  $h.entrypoint==["hive","--portable-container"] and $w.command==["--portable-container"] and
  ($h.ports|length)==1 and $h.ports[0].host_ip=="127.0.0.1" and $h.ports[0].published=="4183" and
  $h.ports[0].target==4183 and $w.ports==null and
  $w.depends_on["hive-server"].condition=="service_healthy" and
  ([$h.volumes[], $w.volumes[]] | all(.type=="bind")) and
  ($h.volumes|map(.source)|sort)==[$root+"/data/company",$root+"/data/config",$root+"/data/workers"] and
  ($w.volumes|map(.source)|sort)==[$root+"/data/cli",$root+"/data/tools",$root+"/data/workers"] and
  ($w.volumes|any(.target=="/var/lib/hive-tools" and (.read_only|not))) and
  ($w.volumes|any(.target=="/run/workers" and .read_only))' >/dev/null
}
check_sample
copy=$(mktemp -d)
trap 'unlink "$copy/docker-compose.yml"; rmdir "$copy"' EXIT
cp docker-compose.yml "$copy/"
(cd "$copy" && check_sample)
USER_UID=1101 USER_GID=1102 HIVE_CONFIG_DIR="$copy/settings" docker compose --env-file /dev/null config --format json |
  jq -e --arg config "$copy/settings" '.services["hive-server"] |
    .environment.USER_UID=="1101" and .environment.USER_GID=="1102" and
    (.volumes|any(.target=="/etc/hive" and .source==$config and (.read_only|not)))' >/dev/null
DRILL_UID=1000 HIVE_SERVICE_GID=1000 DRILL_FIXTURE="$PWD" docker compose -p original --profile runner \
  -f compat/compose.yaml -f compat/compose.runner.yaml -f tests/self-host/controlled.yaml config --format json |
  jq -e --arg root "$PWD" '
    .name=="original" and .volumes.company.name=="original_company" and
    ([.services.hive,.services.relay,.services.runner]|all(.build.context==$root)) and
    (.services.provider.volumes|any(.source==($root+"/runners/claude/test/provider.ts")))' >/dev/null
