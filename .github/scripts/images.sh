#!/usr/bin/env bash
set -euo pipefail
export_only=false
if [[ ${1:-} == --export-only ]]; then
  export_only=true
  shift
fi
dest=${1:?new artifact directory}
revision=${2:?source revision}
BUILDX_BUILDER=$(docker context show)
export BUILDX_BUILDER
mkdir "$dest"
printf '%s\n' "$revision" > "$dest/revision"
for variant in server codex claude; do
  image="hive-check-$revision:$variant"
  archive="$dest/$variant.tar"
  docker buildx build --platform linux/amd64 --provenance=false \
    --target "$variant" --build-arg "HIVE_BUILD_REVISION=$revision" \
    --output "type=oci,dest=$archive" -t "$image" .
  tar -xOf "$archive" index.json | jq -er '
    select(.manifests|length == 1) | .manifests[0].digest |
    select(test("^sha256:[a-f0-9]{64}$"))' > "$dest/$variant.digest"
done
(cd "$dest" && sha256sum *.tar *.digest revision > checksums)
for variant in server codex claude; do
  docker load -i "$dest/$variant.tar"
  bash tests/self-host/image-smoke.sh "$variant" "hive-check-$revision:$variant" "$revision"
done
if [[ $export_only == false ]]; then
  for harness in codex claude; do
    node tests/self-host/drill.mjs --candidate "$revision" "$harness"
  done
  node tests/self-host/local.mjs "$revision"
fi
(cd "$dest" && sha256sum --check checksums)
