#!/usr/bin/env bash
set -euo pipefail
dest=${1:?new artifact directory}
revision=${2:?source revision}
BUILDX_BUILDER=$(docker context show)
export BUILDX_BUILDER
mkdir "$dest"
for variant in server codex claude; do
  image="hive-check-$revision:$variant"
  archive="$dest/$variant.tar"
  docker buildx build --platform linux/amd64 --provenance=false \
    --target "$variant" --build-arg "HIVE_BUILD_REVISION=$revision" \
    --output "type=oci,dest=$archive" -t "$image" .
  docker load -i "$archive"
  bash tests/self-host/image-smoke.sh "$variant" "$image" "$revision"
  tar -xOf "$archive" index.json | jq -er '
    select(.manifests|length == 1) | .manifests[0].digest |
    select(test("^sha256:[a-f0-9]{64}$"))' > "$dest/$variant.digest"
done
for harness in codex claude; do
  node tests/self-host/drill.mjs --candidate "$revision" "$harness"
done
(cd "$dest" && sha256sum *.tar *.digest > checksums)
