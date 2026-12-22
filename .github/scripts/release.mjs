import { execFileSync } from 'node:child_process';
import { readFileSync, appendFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import {
  currentCandidate,
  verifyReservation,
  verifyPromotionRuns,
  selectImageArtifact,
  latestJobAttempt,
  history,
  candidate,
  promotion,
  changed,
  verified,
} from './policy.mjs';
import { images, digests, publishLatest } from './registry.mjs';

const {
  GITHUB_REPOSITORY: repo,
  GITHUB_RUN_ID: runId,
  GITHUB_OUTPUT: output,
  GITHUB_EVENT_PATH: eventPath,
} = process.env;
const [mode, dir] = process.argv.slice(2);
const event = JSON.parse(readFileSync(eventPath));
const prefix = 'ghcr.io/' + repo.toLowerCase();
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
function api(path, body) {
  const args = ['api', 'repos/' + repo + '/' + path];
  if (body) args.push('--input', '-');
  return JSON.parse(
    execFileSync('gh', args, {
      encoding: 'utf8',
      input: JSON.stringify(body),
      maxBuffer: 16777216,
    }),
  );
}
function list(path, key) {
  const items = [];
  for (let page = 1; ; page++) {
    const response = api(path + (path.includes('?') ? '&' : '?') + 'per_page=100&page=' + page);
    const batch = key ? response[key] : response;
    items.push(...batch);
    if (batch.length < 100) return items;
  }
}
const main = () => api('branches/main').commit.sha;
const tags = () =>
  history(
    list('tags')
      .map((t) => t.name)
      .filter((t) => /^v\d/.test(t)),
  );
const receipt = (tag) => {
  const ref = api('git/ref/tags/' + tag).object;
  assert.equal(ref.type, 'tag');
  const annotated = api('git/tags/' + ref.sha);
  const record = JSON.parse(annotated.message);
  assert.equal(record.tag, tag);
  assert.equal(annotated.object.type, 'commit');
  verifyReservation(record, annotated.object.sha, record.runs);
  return record;
};
function complete(tag) {
  const record = receipt(tag);
  const release = api('releases/tags/' + tag);
  assert.equal(release.tag_name, tag);
  assert.equal(release.draft, false);
  assert.equal(release.prerelease, tag.includes('-rc.'));
  assert.equal(release.target_commitish, record.source);
  assert.deepEqual(JSON.parse(release.body.split('~~~json\n').at(-1).split('\n~~~')[0]), record);
  return record;
}
function checks(source, trigger, { allowLegacyCi = false } = {}) {
  const runs = {};
  for (const workflow of ['ci', 'codeql']) {
    const path =
      'actions/workflows/' + workflow + '.yml/runs?event=push&branch=main&head_sha=' + source;
    const run = api(path).workflow_runs[0];
    if (trigger && run?.status !== 'completed') return null;
    assert.equal(run?.status, 'completed', 'Missing completed ' + workflow);
    if (
      trigger?.path === run.path &&
      (trigger.id !== run.id || trigger.run_attempt !== run.run_attempt)
    )
      return null;
    const jobs = list('actions/runs/' + run.id + '/jobs?filter=all', 'jobs');
    assert.ok(
      verified(run, jobs, repo, source, workflow, { allowLegacyCi }),
      'Incomplete or failed ' + workflow,
    );
    runs[workflow] = [run.id, run.run_attempt];
  }
  return runs;
}

async function select() {
  const source = event.workflow_run.head_sha;
  assert.equal(git('rev-parse', 'HEAD'), source);
  if (!currentCandidate(main(), source)) return console.log('Skipped superseded main', source);
  const versions = tags();
  if (versions.length) complete(versions[0]);
  const last = versions.find((t) => t.includes('-rc.'));
  const baseline = last ? complete(last).source : null;
  if (!changed('.', baseline, source)) return console.log('No unshipped product changes', source);
  const base = JSON.parse(readFileSync('runners/claude/package.json')).version;
  assert.equal(/^version = "([^"]+)"/m.exec(readFileSync('server/Cargo.toml', 'utf8'))[1], base);
  const tag = candidate(versions, base);
  const runs = checks(source, event.workflow_run);
  if (!runs) return console.log('Waiting for current main validation', source);
  const [ciRunId] = runs.ci;
  const ciJobs = list('actions/runs/' + ciRunId + '/jobs?filter=all', 'jobs');
  const imagesAttempt = latestJobAttempt(ciJobs, 'Matched images');
  const artifact = selectImageArtifact(
    list('actions/runs/' + ciRunId + '/artifacts', 'artifacts'),
    ciRunId,
    imagesAttempt,
    repo,
    source,
  );
  const record = {
    source,
    tag,
    baseline,
    runs,
    runId,
    previous: versions[0] ?? null,
  };
  writeFileSync(dir, JSON.stringify({ record, ciArtifactId: artifact.id, imagesAttempt }));
  appendFileSync(output, 'tag=' + tag + '\n');
  appendFileSync(output, 'ci-artifact-id=' + artifact.id + '\n');
}

async function publish() {
  const stable = mode === 'stable';
  const all = tags();
  const previous = all.length && receipt(all[0]).runId === runId ? all.slice(1) : all;
  if (stable) {
    assert.match(event.inputs.source_rc, /^v\d+\.\d+\.\d+-rc\.\d+$/);
    assert.equal(previous[0], event.inputs.source_rc);
  }
  const rc = stable ? complete(event.inputs.source_rc) : null;
  let record;
  if (stable) {
    const tag = promotion(previous, rc.tag);
    const producer = api('actions/runs/' + rc.runId);
    assert.equal(producer.path, '.github/workflows/release-rc.yml');
    assert.equal(producer.conclusion, 'success');
    assert.equal(producer.event, 'workflow_run');
    assert.equal(producer.repository.full_name, repo);
    git('merge-base', '--is-ancestor', rc.source, 'HEAD');
    images(prefix, rc, 'verify');
    const priorStable = previous.find((version) => !version.includes('-rc.'));
    const baseline = priorStable ? complete(priorStable).source : null;
    record = { ...rc, tag, baseline, from: rc.tag, runId, previous: previous[0] };
  } else {
    assert.equal(mode, 'publish');
    const plan = JSON.parse(readFileSync(join(dir, 'plan.json')));
    assert.ok(plan.record, 'Missing release plan record');
    record = plan.record;
    assert.equal(record.runId, runId);
    assert.equal(record.source, event.workflow_run.head_sha);
    const hasArchive = existsSync(join(dir, 'checksums'));
    const existingReservation = all.includes(record.tag) ? receipt(record.tag) : undefined;
    if (hasArchive) {
      const [ciRunId] = record.runs.ci;
      const ciJobs = list('actions/runs/' + ciRunId + '/jobs?filter=all', 'jobs');
      const imagesAttempt = latestJobAttempt(ciJobs, 'Matched images');
      assert.equal(imagesAttempt, plan.imagesAttempt, 'Images job attempt changed');
      const artifact = selectImageArtifact(
        list('actions/runs/' + ciRunId + '/artifacts', 'artifacts'),
        ciRunId,
        imagesAttempt,
        repo,
        record.source,
      );
      assert.equal(artifact.id, plan.ciArtifactId, 'Image artifact mismatch');
      record.images = digests(dir);
      assert.equal(
        readFileSync(join(dir, 'revision'), 'utf8').trim(),
        record.source,
        'Image artifact revision mismatch',
      );
    } else if (existingReservation?.images && existingReservation.runId === record.runId) {
      // Recovery path: if publication was interrupted after tag reservation and the CI
      // archive later expired, verify the reserved digests already live in GHCR.
      images(prefix, existingReservation, 'verify');
      record.images = existingReservation.images;
    } else {
      throw Error('Missing verified CI image archive and no complete reserved GHCR image set');
    }
  }
  const { source, tag, baseline, runs } = record;
  if (previous.length) complete(previous[0]);
  if (!stable) {
    assert.equal(
      tag,
      candidate(previous, JSON.parse(git('show', source + ':runners/claude/package.json')).version),
    );
  }
  assert.equal(record.previous, previous[0] ?? null);
  const reserved = all.includes(tag) ? receipt(tag) : undefined;
  const validated = checks(source, undefined, { allowLegacyCi: stable });
  if (stable) verifyPromotionRuns(runs, validated);
  verifyReservation(record, reserved?.source ?? source, stable ? runs : validated, reserved);
  images(prefix, record, 'preflight');
  if (stable) assert.equal(main(), git('rev-parse', 'HEAD'));
  else if (!currentCandidate(main(), source, reserved))
    return console.log('Skipped superseded main', source);
  assert.deepEqual(tags(), all);
  if (!all.includes(tag)) {
    const annotated = api('git/tags', {
      tag,
      message: JSON.stringify(record),
      object: source,
      type: 'commit',
    });
    api('git/refs', { ref: 'refs/tags/' + tag, sha: annotated.sha });
  }
  assert.deepEqual(receipt(tag), record);
  const references = images(prefix, record, stable ? 'promote' : 'import', dir);
  images(prefix, record, 'verify');
  assert.deepEqual(receipt(tag), record);
  if (stable) images(prefix, record, 'stable');
  const range = baseline ? baseline + '..' + source : source;
  const notes = git('log', '--first-parent', '--format=- %h %s', range).slice(0, 50000);
  const body = [
    notes,
    '~~~text\n' + references + '\n~~~',
    '~~~json\n' + JSON.stringify(record) + '\n~~~',
  ].join('\n\n');
  if (!list('releases').some((r) => r.tag_name === tag && !r.draft))
    api('releases', {
      tag_name: tag,
      target_commitish: source,
      name: tag,
      body,
      prerelease: !stable,
      make_latest: stable ? 'true' : 'false',
    });
  assert.deepEqual(complete(tag), record);
  if (stable) publishLatest(prefix, record, tags()[0]);
}
if (mode === 'select') await select();
else await publish();
