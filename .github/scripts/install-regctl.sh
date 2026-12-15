#!/usr/bin/env bash
set -euo pipefail
bin="${RUNNER_TEMP:?}/hive-bin"
mkdir -p "$bin"
curl --proto '=https' --proto-redir '=https' -fsSL https://github.com/regclient/regclient/releases/download/v0.11.5/regctl-linux-amd64 -o "$bin/regctl"
echo "c93aa7638749f5aaac1a8e01787321889c78f0101809bb2880343478d0ba0467  $bin/regctl" | sha256sum -c -
chmod 0555 "$bin/regctl"
echo "$bin" >> "$GITHUB_PATH"
