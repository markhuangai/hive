#!/usr/bin/env bash
# Runs as the supervisor with catalog constants only. Package maintainer scripts
# never run. Validate the entire installed tree, including modes and link targets.
set -euo pipefail
export LC_ALL=C
umask 022
id=$1 version=$2 source=$3 checksum=$4 installed=$5 check=$6
cache=/var/lib/hive-tools
[[ $id == git || $id == gh ]]
[[ $version =~ ^[0-9][0-9a-z.+-]+$ ]]
[[ -d $cache && ! -L $cache && $(stat -c '%u' "$cache") == 0 ]]
[[ -z $(find "$cache" -maxdepth 0 -perm /022 -print) ]]
dest=$cache/$id-$version

verify() (
  [[ -d $1 && ! -L $1 ]]
  cd "$1"
  [[ -z $(find . ! -uid 0 -print -quit) ]]
  actual=$({
    find . -printf '%y %m %p %l\0' | sort -z
    find . -type f -print0 | sort -z | xargs -0 -r sha256sum --zero
  } | sha256sum)
  [[ ${actual%% *} == "$installed" ]]
  output=$("bin/$id" --version)
  [[ $output == "$check"* ]]
)

# Concurrent slots, including a newly started worker, wait without blocking polls.
exec 9<"$cache"
flock -x 9
if [[ -e $dest || -L $dest ]]; then
  verify "$dest"
  echo reused
  exit 0
fi
stage=$(mktemp -d "$cache/.stage-XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
curl -q --proto '=https' --fail --silent --connect-timeout 10 --max-time 120 \
  --max-filesize 33554432 -o "$stage/archive.deb" "$source" || exit 69
printf '%s  %s\n' "$checksum" "$stage/archive.deb" | sha256sum --check --status -
dpkg-deb --extract "$stage/archive.deb" "$stage/pkg"
mkdir -p "$stage/artifact/bin"
if [[ $id == git ]]; then
  cp -a "$stage/pkg/usr/bin"/git* "$stage/artifact/bin/"
  cp -a "$stage/pkg/usr/lib/git-core" "$stage/artifact/libexec"
  cp -a "$stage/pkg/usr/share/git-core/templates" "$stage/artifact/templates"
else
  cp -a "$stage/pkg/usr/bin/gh" "$stage/artifact/bin/"
fi
chmod -R a-w "$stage/artifact"
verify "$stage/artifact"
sync -f "$stage/artifact"
mv -T "$stage/artifact" "$dest"
sync -f "$cache"
echo installed
