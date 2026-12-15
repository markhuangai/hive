#!/usr/bin/env bash
set -euo pipefail
bin="${RUNNER_TEMP:?}/hive-bin"
mkdir -p "$bin"
tmp=$(mktemp "$bin/regctl.XXXXXXXX")
trap 'rm -f -- "$tmp"' EXIT
curl --max-time 120 --proto '=https' --proto-redir '=https' -fsSL https://github.com/regclient/regclient/releases/download/v0.11.5/regctl-linux-amd64 -o "$tmp"
echo "c93aa7638749f5aaac1a8e01787321889c78f0101809bb2880343478d0ba0467  $tmp" | sha256sum -c -
chmod 0555 "$tmp"
mv "$tmp" "$bin/regctl"
echo "$bin" >> "$GITHUB_PATH"
