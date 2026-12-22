#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
helper=${HIVE_SESSION_BINARY:-"$PWD/server/target/debug/hive-session"}
flags=(--rm --init --network none --read-only --security-opt=no-new-privileges
  --cap-drop ALL --cap-add SETUID --cap-add SETGID --cap-add CHOWN --cap-add DAC_OVERRIDE --cap-add KILL
  --tmpfs /scratch:rw,exec,nodev,nosuid,mode=0711 --ipc=none --pids-limit 2048
  --mount "type=bind,src=$helper,dst=/bin/hive-session,readonly")
docker run -i "${flags[@]}" --mount "type=bind,src=$PWD/README.md,dst=/etc/hive-test-private,readonly" debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0 bash -eu <<'DRILL'
for uid in 20000 20001; do
  mkdir -m 700 "/scratch/$uid"
  chown "0:$uid" "/scratch/$uid"
  chmod 710 "/scratch/$uid"
  mkdir -m 700 "/scratch/$uid"/{work,home,config,cache,tmp}
  chown "$uid:$uid" "/scratch/$uid"/*
done
# Stop the supervisor until Bash has exited. Even if the cancellation
# arrives before the next status check, a successful script stays successful.
wait_for_process_state() {
  local pid=$1 expected=$2 state attempt
  for attempt in {1..200}; do
    read -r _ _ state _ < "/proc/$pid/stat" || return 1
    if [[ $state == "$expected" ]]; then return 0; fi
    sleep 0.005
  done
  return 1
}
hive-session 20000 bash -c 'echo $$ > setup.pid; until [[ -e finish ]]; do sleep 0.005; done; exit 0' &
supervisor=$!
for attempt in {1..200}; do
  if [[ -s /scratch/20000/work/setup.pid ]]; then break; fi
  sleep 0.005
done
read -r script < /scratch/20000/work/setup.pid
kill -STOP "$supervisor"
wait_for_process_state "$supervisor" T
: > /scratch/20000/work/finish
wait_for_process_state "$script" Z
kill -TERM "$supervisor"
kill -CONT "$supervisor"
wait "$supervisor"
echo "Late cancellation preserved the successful setup exit status"
for uid in 20000 20001; do
  other=$((40001-uid))
  hive-session "$other" bash -c 'echo $$ > "/scratch/$1/work/live"; exec -a public-marker sleep 30' bash "$other" &
  sibling=$!
  for i in {1..100}; do
    if [[ -s /scratch/$other/work/live ]]; then
      pid=$(cat "/scratch/$other/work/live")
      if grep -aq public-marker "/proc/$pid/cmdline"; then break; fi
    fi
    sleep 0.03
  done
  grep -aq public-marker "/proc/$pid/cmdline"
  hive-session "$uid" bash -euc '
    test "$(id -u)" = "$1"
    test "$(id -G)" = "$1"
    test ! -r "/scratch/$2"
    if cat "/proc/$3/cmdline" >/dev/null 2>&1; then
      echo "sibling command line readable" >&2
      exit 1
    fi
    if cat /etc/hive-test-private >/dev/null 2>&1; then
      echo "unrelated configuration readable" >&2
      exit 1
    fi
    setsid sleep 45 </dev/null >/dev/null 2>&1 &
    echo $! > "/scratch/$1/work/pid"
    sleep 0.1' bash "$uid" "$other" "$pid"
  detached=$(cat "/scratch/$uid/work/pid")
  if kill -0 "$detached" 2>/dev/null; then echo "detached child survived CLI exit" >&2; exit 1; fi
  kill -0 "$pid"
  kill -TERM "$sibling"
  result=0
  wait "$sibling" || result=$?
  test "$result" = 2
  if kill -0 "$pid" 2>/dev/null; then echo "cancelled child survived" >&2; exit 1; fi
done
rc=0
hive-session 20000 bash -c 'exit 78' || rc=$?
test "$rc" = 2
hive-session 20000 bash -c '! chmod 0755 /scratch/20000'
echo "Both sessions isolated, detached and cancelled children reaped"
hive-session 20000 bash -euc '
  printf selected > valid
  ln -s valid alias
  mkfifo pipe
  printf linked > original
  ln original hard
'
test "$(hive-session 20000 --read valid)" = selected
printf copied | hive-session 20000 --write received
test "$(hive-session 20000 --read received)" = copied
for path in alias pipe hard . /etc/passwd ../live; do
  rc=0
  timeout 3 hive-session 20000 --read "$path" >/dev/null 2>&1 || rc=$?
  test "$rc" = 2
done
if printf overwritten | hive-session 20000 --write received; then exit 1; fi
test "$(hive-session 20000 --read received)" = copied
printf 'test\nfile\n' | hive-session 20000 --bind '~/.ssh/test-key'
hive-session 20000 bash -euc '
  test "$(stat -c %a /scratch/20000/home/.ssh)" = 700
  test "$(stat -c %a /scratch/20000/home/.ssh/test-key)" = 600
  test "$(wc -l </scratch/20000/home/.ssh/test-key)" = 2
  ln -s /scratch/20000/home link'
for path in '~/.bash_profile' '~/.bash_login' '~/.ssh/test-key' link/alias ../home/secret /tmp/secret .git/config '' 'a//b' 'name~' "$(printf 'a/%.0s' {1..512})b"; do
  rc=0
  printf duplicate | hive-session 20000 --bind "$path" || rc=$?
  test "$rc" = 2
done
printf selected | hive-session 20000 --bind nested/readme
test "$(hive-session 20000 --read nested/readme)" = selected
echo "Session transfers accept only private regular files and fresh destinations"
DRILL
profile=$(mktemp)
trap 'unlink "$profile"' EXIT
printf '%s\n' '{"defaultAction":"SCMP_ACT_ALLOW","syscalls":[{"names":["landlock_restrict_self"],"action":"SCMP_ACT_ERRNO"}]}' > "$profile"
for capacity in 1 0; do
result=0
output=$(docker run "${flags[@]}" --security-opt "seccomp=$profile" \
  --mount "type=bind,src=$PWD/runners/claude,dst=/app,readonly" \
  -w /app -e HIVE_HARNESS=codex -e HIVE_BUILD_REVISION=fixture -e HIVE_RUNNER_CAPACITY="$capacity" \
  -e HIVE_WORKER_SOCKET=/run/worker.sock -e HIVE_RUNNER_FILE=/run/identity \
  node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 node src/remote.ts 2>&1) || result=$?
if [[ $result != 1 || $output != *'"event":"runner.slot"'* || $output != *'"reason":"isolation-unavailable"'* ||
      $output != *'"level":"ERROR"'* || $output != *'"runnerCapacity":0'* ]]; then
  echo "Missing zero-capacity refusal when Landlock is blocked (exit $result)" >&2
  exit 1
fi
echo "Unavailable Landlock stopped admission at capacity $capacity"
done
  codex="$PWD/runners/claude/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex"
  docker run "${flags[@]}" \
    --mount "type=bind,src=$PWD/runners/claude,dst=/app,readonly" \
    --mount "type=bind,src=$codex,dst=/usr/local/bin/codex,readonly" \
    -w /app -e HIVE_HARNESS=codex -e HIVE_BUILD_REVISION=fixture \
    -e HIVE_RUNNER_CAPACITY=2 -e HIVE_WORKER_SOCKET=/run/worker.sock -e HIVE_RUNNER_FILE=/run/identity \
    node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 bash -euc '
      mkdir /scratch/20001
      touch /scratch/20001/retain
      ln -s /scratch/20001 /scratch/unowned
      result=0
      output=$(node src/remote.ts 2>&1) || result=$?
      test "$result" = 1
      test -f /scratch/20001/retain
      test -L /scratch/unowned
      if [[ $output != *"scratch-unverified"* || $output != *\"runnerCapacity\":0* ]]; then
        echo "Worker did not refuse stale second slot before enrollment" >&2
        exit 1
      fi'
  echo "Unverified scratch stopped admission without modifying existing entries"
if [[ -n ${HIVE_TEST_CLAUDE:-} ]]; then
  docker run "${flags[@]}" \
    --mount "type=bind,src=$PWD/runners/claude,dst=/app,readonly" \
    --mount "type=bind,src=$codex,dst=/usr/local/bin/codex,readonly" \
    --mount "type=bind,src=$HIVE_TEST_CLAUDE,dst=/usr/local/bin/claude,readonly" \
    node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 node /app/test/native.mjs
fi
if [[ -n ${HIVE_TEST_CLAUDE:-} ]]; then
  result=0
  output=$(docker run "${flags[@]}" \
    --mount "type=bind,src=$PWD/runners/claude,dst=/app,readonly" \
    --mount "type=bind,src=$codex,dst=/usr/local/bin/claude,readonly" \
    -w /app -e HIVE_HARNESS=claude -e HIVE_BUILD_REVISION=fixture \
    -e HIVE_CLAUDE_SHA256="$(sha256sum "$codex" | cut -d' ' -f1)" \
    -e HIVE_WORKER_SOCKET=/run/worker.sock -e HIVE_RUNNER_FILE=/run/identity \
    node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 node src/remote.ts 2>&1) || result=$?
  if [[ $result != 1 || $output != *'"reason":"incompatible-cli"'* || $output != *'"runnerCapacity":0'* ]]; then
    echo 'Worker accepted an incompatible CLI version or flag set' >&2
    exit 1
  fi
  for check in missing drift; do
    mount=()
    if [[ $check == drift ]]; then
      mount=(--mount "type=bind,src=$HIVE_TEST_CLAUDE,dst=/usr/local/bin/claude,readonly")
    fi
    result=0
    output=$(docker run "${flags[@]}" "${mount[@]}" \
      --mount "type=bind,src=$PWD/runners/claude,dst=/app,readonly" \
      -w /app -e HIVE_HARNESS=claude -e HIVE_BUILD_REVISION=fixture \
      -e HIVE_CLAUDE_SHA256="$(printf %064d 0)" \
      -e HIVE_WORKER_SOCKET=/run/worker.sock -e HIVE_RUNNER_FILE=/run/identity \
      node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 node src/remote.ts 2>&1) || result=$?
    if [[ $result != 1 || $output != *'"reason":"claude-integrity-failed"'* || $output != *'"runnerCapacity":0'* ]]; then
      echo "Missing refusal for Claude binary $check" >&2
      exit 1
    fi
  done
  echo 'Missing and changed Claude binaries stopped before admission'
fi
