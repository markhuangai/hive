import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';

export const variants = ['server', 'codex', 'claude'];
export function digests(dir) {
  execFileSync('sha256sum', ['--check', 'checksums'], { cwd: dir });
  return Object.fromEntries(
    variants.map((v) => {
      const archive = join(dir, v + '.tar');
      const index = JSON.parse(execFileSync('tar', ['-xOf', archive, 'index.json']));
      assert.equal(index.manifests.length, 1);
      const digest = readFileSync(join(dir, v + '.digest'), 'utf8').trim();
      assert.match(digest, /^sha256:[a-f0-9]{64}$/);
      assert.equal(index.manifests[0].digest, digest);
      return [v, digest];
    }),
  );
}

function reg(...args) {
  return execFileSync('regctl', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function existing(ref) {
  try {
    return reg('manifest', 'head', ref);
  } catch (error) {
    if (
      /manifest unknown|HTTP 404|not found: manifest|not found \[http 404\]/i.test(
        String(error.stderr),
      )
    )
      return null;
    throw error;
  }
}

export function publishLatest(prefix, record, currentTag) {
  const started = Date.now();
  const { source, tag } = record;
  const run = process.env.GITHUB_RUN_ID ?? 'local';
  const attempt = process.env.GITHUB_RUN_ATTEMPT ?? '1';
  let stage = 'eligibility';
  let outcome = 'failed';
  try {
    assert.match(tag, /^v\d+\.\d+\.\d+$/);
    assert.equal(tag, currentTag, 'Stale promotion');
    stage = 'verify';
    images(prefix, record, 'verify');
    stage = 'publish';
    applyImages(prefix, record, 'latest');
    outcome = 'verified';
  } finally {
    console.log(
      JSON.stringify({
        run,
        attempt,
        source,
        tag,
        stage,
        outcome,
        durationMs: Date.now() - started,
      }),
    );
  }
}

export function images(prefix, record, action, dir) {
  assert.ok(['preflight', 'import', 'verify', 'promote', 'stable'].includes(action));
  return applyImages(prefix, record, action, dir);
}

function applyImages(prefix, record, action, dir) {
  const { tag, source, images } = record;
  const alias = action === 'stable' || action === 'latest';
  const selected = action === 'latest' ? ['server', 'claude'] : variants;
  const refs = selected.map((variant) => {
    const server = variant === 'server';
    const repository = prefix + (server ? '-server' : '-runner');
    const target = repository + ':' + (alias ? action : tag) + (server ? '' : '-' + variant);
    const digest = images[variant];
    assert.match(digest, /^sha256:[a-f0-9]{64}$/);
    const pinned = repository + '@' + digest;
    const observed = existing(target);
    console.log(
      JSON.stringify({
        source,
        tag,
        variant,
        target,
        digest,
        observed,
        action,
      }),
    );
    if (action === 'verify' || (observed && !alias))
      assert.equal(
        observed,
        digest,
        'Conflicting or missing image. Withhold release and reconcile the reservation.',
      );
    return { variant, target, digest, pinned, observed };
  });
  if (action === 'preflight') return;
  for (const { variant, target, digest, pinned, observed } of refs) {
    if (observed !== digest) {
      if (action === 'import') reg('image', 'import', target, join(dir, variant + '.tar'));
      else
        execFileSync(
          'docker',
          [
            'buildx',
            '--builder',
            execFileSync('docker', ['context', 'show'], { encoding: 'utf8' }).trim(),
            'imagetools',
            'create',
            '--prefer-index=false',
            '-t',
            target,
            pinned,
          ],
          { stdio: 'inherit' },
        );
    }
    const actual = existing(target);
    if (action === 'latest')
      console.log(
        JSON.stringify({
          source,
          tag,
          variant,
          target,
          digest,
          observed: actual,
          stage: 'readback',
        }),
      );
    assert.equal(actual, digest, 'Digest readback failed. Resume only from the original artifact.');
    const config = JSON.parse(reg('image', 'inspect', pinned, '--format', '{{json .}}'));
    assert.equal(config.os, 'linux');
    assert.equal(config.architecture, 'amd64');
    assert.equal(config.config.Labels['org.opencontainers.image.revision'], source);
    assert.equal(config.config.Labels['ai.hive.variant'], variant);
  }
  return refs.map(({ target, pinned }) => target + ' → ' + pinned).join('\n');
}
