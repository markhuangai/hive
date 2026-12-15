#!/usr/bin/env bash
set -euo pipefail
umask 077
version=${1:?pass a version or latest}
target=${2:?pass a new output directory}
base=https://downloads.claude.ai/claude-code-releases
fetch() {
  curl --proto '=https' --proto-redir '=https' -fsSL --max-time 300 "$@"
}
if [[ "$version" == latest ]]; then
  version=$(fetch "$base/latest")
fi
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo 'Invalid Claude Code version' >&2; exit 1; }
mkdir -m 700 -- "$target"
cd -- "$target"
export GNUPGHOME="$PWD/gnupg"
mkdir -m 700 "$GNUPGHOME"
fetch https://downloads.claude.ai/keys/claude-code.asc -o signer.asc
fingerprint=$(gpg --batch --with-colons --show-keys signer.asc | awk -F: '$1=="fpr"{print $10}')
[[ "$fingerprint" == 31DDDE24DDFAB679F42D7BD2BAA929FF1A7ECACE ]] || { echo 'Unexpected signing key' >&2; exit 1; }
gpg --batch --dearmor -o signer.gpg signer.asc
fetch "$base/$version/manifest.json" -o manifest.json
fetch "$base/$version/manifest.json.sig" -o manifest.json.sig
gpgv --keyring "$PWD/signer.gpg" manifest.json.sig manifest.json
digest=$(jq -er --arg v "$version" 'select(.version==$v) | .platforms["linux-x64"].checksum | select(test("^[0-9a-f]{64}$"))' manifest.json)
fetch "$base/$version/linux-x64/claude" -o claude.download
printf '%s  claude.download\n' "$digest" | sha256sum --check -
printf '%s\n' "$version" > version
printf '%s  claude\n' "$digest" > sha256
chmod 0555 claude.download
mv claude.download claude
printf 'Verified Claude Code %s (linux-x64) %s\n' "$version" "$digest"
