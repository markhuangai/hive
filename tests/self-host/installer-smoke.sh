#!/usr/bin/env bash
# Stage the two pinned public packages before creating the isolated worker.
# The worker's package, git and API traffic is confined to its own loopback.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
codex=${1:?matched Codex image}
claude=${2:?matched Claude image}
binary=$(realpath "${HIVE_TEST_CLAUDE:?verified Claude executable}")
fixture=$(mktemp -d)
capture=$(mktemp -d)
trap 'rm -rf -- "$fixture" "$capture"' EXIT
while read -r id source digest; do
  curl -q --fail --silent --show-error --proto '=https' --max-time 120 --max-filesize 33554432 \
    -o "$fixture/$id.deb" "$source"
  printf '%s  %s\n' "$digest" "$fixture/$id.deb" | sha256sum --check --status -
done < <(jq -r '.[] | [.id,.source,.sha256] | @tsv' installers/catalog.json)
hosts=(deb.debian.org cli.github.com github.com api.github.com other.example)
args=()
names=()
for host in "${hosts[@]}"; do
  args+=(--add-host "$host:127.0.0.1")
  names+=("DNS:$host")
done
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -keyout "$fixture/key" -out "$fixture/cert" \
  -subj /CN=github.com -addext "subjectAltName=$(IFS=,; echo "${names[*]}")" 2>/dev/null
# The unprivileged Git and gh clients must be able to read the public trust anchor.
chmod 0644 "$fixture/cert"
verify() {
  docker run --rm --init --network none --ipc none --pids-limit 2048 --read-only \
  --security-opt no-new-privileges --cap-drop ALL --cap-add CHOWN --cap-add DAC_OVERRIDE \
  --cap-add KILL --cap-add SETUID --cap-add SETGID \
  --tmpfs /scratch:rw,exec,nodev,nosuid,mode=0711 --tmpfs /tmp:mode=0700 \
  --tmpfs /var/lib/hive-tools:rw,exec,nodev,nosuid,mode=0755 \
  --mount "type=bind,src=$fixture,dst=/fixture,readonly" \
  --mount "type=bind,src=$fixture/cert,dst=/etc/ssl/certs/ca-certificates.crt,readonly" \
  --mount "type=bind,src=$PWD/runners/claude/test/native-turn.mjs,dst=/opt/hive/test/native-turn.mjs,readonly" \
  --mount "type=bind,src=$PWD/runners/claude/test/installer.mjs,dst=/opt/hive/test/installer.mjs,readonly" \
  "${args[@]}" --entrypoint node "$@" test/installer.mjs >"$capture/raw"
  python3 scripts/collect-logs.py "$capture/worker" <"$capture/raw"
  # The worker already checked each raw record for secrets and private payloads.
  # Require the same records to survive the CI collector unchanged.
  python3 - "$capture" <<'PYTHON'
import json, sys
from pathlib import Path
root = Path(sys.argv[1])
raw = list(map(json.loads, (root / "raw").read_text().splitlines()))
retained = root / "worker/service.jsonl"
assert raw and raw == list(map(json.loads, retained.read_text().splitlines()))
retained.unlink()
PYTHON
}
verify "$codex"
verify --mount "type=bind,src=$binary,dst=/usr/local/bin/claude,readonly" \
  -e HIVE_CLAUDE_SHA256="$(sha256sum "$binary" | cut -d' ' -f1)" "$claude"
