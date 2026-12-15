#!/usr/bin/env bash
set -euo pipefail
umask 077
version=${1:?pass a version or latest}
target=${2:?pass a new output directory}
base=https://downloads.claude.ai/claude-code-releases
fetch() {
  curl --proto '=https' --proto-redir '=https' -fsSL --max-time 300 "$@" || exit 69
}
if [[ ${3:-} == --cache ]]; then
  [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && $(uname -m) == x86_64 ]]
  [[ -d $target && ! -L $target && $(stat -c %u "$target") == 0 ]]
  chmod 0755 "$target"
  cached="$target/$version"
  if [[ ! -e $cached && ! -L $cached ]]; then
    stage=$(mktemp -d "$target/.install.XXXXXXXX")
    trap 'find "$stage" -depth -delete' EXIT
    bash "$0" "$version" "$stage/release"
    chmod 0711 "$stage/release"
    sync -f "$stage/release"
    mv -T "$stage/release" "$cached"
    rmdir "$stage"
    trap - EXIT
    sync -f "$target"
  fi
  [[ ! -L $cached && $(stat -c '%u:%a' "$cached") == 0:711 ]]
  cd "$cached"
  for file in signer.asc manifest.json manifest.json.sig claude; do
    [[ -f $file && ! -L $file && $(stat -c %u "$file") == 0 ]]
  done
  [[ $(stat -c '%a' claude) == 555 ]]
  export GNUPGHOME
  GNUPGHOME=$(mktemp -d)
  trap 'gpgconf --kill all; find "$GNUPGHOME" -depth -delete' EXIT
  fingerprint=$(gpg --batch --with-colons --show-keys signer.asc | awk -F: '$1=="fpr"{print $10}')
  [[ $fingerprint == 31DDDE24DDFAB679F42D7BD2BAA929FF1A7ECACE ]]
  gpg --batch --dearmor -o "$GNUPGHOME/signer.gpg" signer.asc
  gpgv --keyring "$GNUPGHOME/signer.gpg" manifest.json.sig manifest.json
  digest=$(jq -er --arg v "$version" 'select(.version==$v) | .platforms["linux-x64"].checksum | select(test("^[0-9a-f]{64}$"))' manifest.json)
  printf '%s  claude\n' "$digest" | sha256sum --check -
  exit 0
fi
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
