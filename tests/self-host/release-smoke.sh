#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
if [[ $# == 0 ]]; then
  source=$(git rev-parse HEAD)
  dir=${HIVE_TEST_IMAGES:-"$PWD/server/target/oci-$source"}
  if [[ ! -d $dir ]]; then
    bash .github/scripts/images.sh "$dir" "$source"
  fi
else
  dir=${1:?tested OCI archives}
  source=${2:?expected source}
fi
tmp=$(mktemp -d)
export REGCTL_CONFIG=$tmp/regctl.json
registry=$(docker run -d --rm -p 127.0.0.1::5000 registry@sha256:478f5cb50b0be69cec368703677c25cfc92f69b47dc35ad0d79f797f461f00d2)
cleanup() {
  docker stop "$registry" >/dev/null
  if [[ -f $REGCTL_CONFIG ]]; then unlink "$REGCTL_CONFIG"; fi
  rmdir "$tmp"
}
trap cleanup EXIT
host=$(docker port "$registry" 5000/tcp)
[[ "$host" =~ ^127\.0\.0\.1:[0-9]+$ ]]
curl -fsS --retry 5 --retry-all-errors --retry-max-time 20 --max-time 3 "http://$host/v2/" >/dev/null
regctl registry set "$host" --tls disabled
node --input-type=module - "$host" "$dir" "$source" <<'JS'
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { digests, images, publishLatest } from './.github/scripts/registry.mjs';
import { promotion, candidate } from './.github/scripts/policy.mjs';
const [host,dir,source]=process.argv.slice(2);
const prefix=host+'/hive';
const record={tag:'v0.1.1-rc.10',source,images:digests(dir)};
const server=prefix+'-server:'+record.tag;
images(prefix,record,'preflight');
execFileSync('regctl',['image','import',server,dir+'/server.tar']);
assert.throws(()=>images(prefix,record,'verify'),/missing image/);
images(prefix,record,'import',dir);
images(prefix,record,'verify');
assert.throws(()=>images(prefix,{...record,images:{...record.images,codex:record.images.server}},'preflight'),/Conflicting/);
assert.throws(()=>images(prefix,{...record,images:{...record.images,codex:record.images.server}},'import',dir),/Conflicting/);
assert.throws(()=>images(prefix,{...record,source:'different'},'verify'),assert.AssertionError);
const latest=prefix+'-server:latest';
const claude=prefix+'-runner:latest-claude';
const head=ref=>execFileSync('regctl',['manifest','head',ref],{encoding:'utf8',stdio:'pipe'}).trim();
const absent=ref=>assert.throws(()=>head(ref),/manifest unknown|404/i);
assert.throws(()=>publishLatest(prefix,record,record.tag),assert.AssertionError);
absent(latest);
absent(claude);
const stable={...record,tag:promotion([record.tag],'0.1.1-rc.10','1.0.0')};
assert.equal(stable.tag,'v1.0.0');
assert.equal(candidate([record.tag,stable.tag],'0.1.0'),'v1.0.1-rc.0');
images(prefix,stable,'promote');
images(prefix,stable,'verify');
images(prefix,stable,'stable');
assert.throws(()=>publishLatest(prefix,stable,'v1.0.1'),/Stale/);
assert.throws(()=>publishLatest(prefix,{...stable,source:'wrong'},stable.tag),assert.AssertionError);
absent(latest);
absent(claude);
// Simulate interruption after publishing the first alias.
execFileSync('regctl',['image','import',latest,dir+'/server.tar']);
assert.equal(head(latest),record.images.server);
absent(claude);
publishLatest(prefix,stable,stable.tag);
publishLatest(prefix,stable,stable.tag);
assert.equal(head(latest),record.images.server);
assert.equal(head(claude),record.images.claude);
assert.equal(head(prefix+'-server:stable'),record.images.server);
assert.equal(head(prefix+'-runner:stable-claude'),record.images.claude);
assert.equal(head(prefix+'-runner:stable-codex'),record.images.codex);
absent(prefix+'-runner:latest');
absent(prefix+'-runner:latest-codex');
images(prefix,stable,'verify');
images(prefix,record,'verify');
JS
