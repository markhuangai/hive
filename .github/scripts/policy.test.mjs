import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempDisposableSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as policy from './policy.mjs';
import { candidate, promotion, changed } from './policy.mjs';

test('manual promotion selects the stable tag and advances the next automatic candidate', () => {
  const tags = ['v0.1.0', 'v0.1.1-rc.9', 'v0.1.1-rc.10'];
  for (const source of ['0.1.1-rc.10', 'v0.1.1-rc.10']) {
    for (const target of ['1.0.0', 'v1.0.0']) {
      const stable = promotion(tags, source, target);
      assert.equal(stable, 'v1.0.0');
      const next = candidate([...tags, stable], '0.1.0');
      assert.equal(next, 'v1.0.1-rc.0');
      assert.equal(candidate([...tags, stable, next], '0.1.0'), 'v1.0.1-rc.1');
      assert.equal(candidate([...tags, stable], '1.1.0'), 'v1.1.0-rc.0');
    }
  }
  for (const target of [
    undefined,
    null,
    '',
    '0.1.0',
    '0.0.9',
    'v0.1.1-rc.11',
    '1.0.0+build',
    '1.0',
    '1.00.0',
    'vv1.0.0',
    '1.0.0\n',
    '1.0.0/other',
    '9007199254740992.0.0',
  ]) {
    assert.throws(() => promotion(tags, 'v0.1.1-rc.10', target));
  }
  for (const source of [undefined, 'v0.1.1', '0.1.1-rc.9', '0.1.1-rc.010', 'vv0.1.1-rc.10']) {
    assert.throws(() => promotion(tags, source, '1.0.0'));
  }
  assert.throws(() => promotion([...tags, 'v1.0.0'], '0.1.1-rc.10', '1.0.0'));
  assert.throws(() => promotion([...tags, tags[2]], '0.1.1-rc.10', '1.0.0'), /Ambiguous/);
  assert.throws(() => promotion(['v2.0.0-rc.0'], '2.0.0-rc.0', '1.0.0'));
});

test('stable promotion cannot skip a major even when the latest candidate is in the next major', () => {
  const tags = ['v0.1.0', 'v0.1.1-rc.10'];
  assert.throws(() => promotion(tags, '0.1.1-rc.10', '3.0.0'), /major.*v0\.1\.0/);
  const next = [...tags, 'v1.0.0-rc.0'];
  assert.throws(() => promotion(next, 'v1.0.0-rc.0', 'v2.0.0'), /major.*v0\.1\.0/);
  assert.equal(promotion(next, '1.0.0-rc.0', '1.0.0'), 'v1.0.0');
});

test('automatic candidates use the highest stable major for both overrides and RC increments', () => {
  const tags = ['v9.9.0', 'v11.0.0-rc.0', 'v10.0.0'];
  assert.equal(candidate(tags, '10.0.0'), 'v11.0.0-rc.1');
  assert.equal(candidate(tags, '11.1.0'), 'v11.1.0-rc.0');
  assert.throws(() => candidate(tags, '12.0.0'), /major.*v10\.0\.0/);
  assert.throws(() => candidate([...tags, 'v12.0.0-rc.0'], '10.0.0'), /major.*v10\.0\.0/);
  assert.equal(candidate([...tags, 'v11.0.0'], '12.0.0'), 'v12.0.0-rc.0');
});

test('allocate numeric candidates and only promote a complete, advancing pair', () => {
  const tags = ['v0.1.0-rc.10', 'v0.1.0-rc.9'];
  assert.equal(candidate([], '0.1.0'), 'v0.1.0-rc.0');
  assert.equal(candidate(tags, '0.1.0'), 'v0.1.0-rc.11');
  assert.equal(candidate([...tags, 'v0.1.0'], '0.1.0'), 'v0.1.1-rc.0');
  assert.equal(candidate(tags, '1.0.0'), 'v1.0.0-rc.0');
  assert.throws(() => candidate(['v0.1.0-beta'], '0.1.0'));
  assert.throws(() => promotion(tags, tags[1], '0.1.0'));
  assert.equal(promotion(tags, tags[0], '0.1.0'), 'v0.1.0');
  assert.throws(() => promotion([...tags, 'v0.1.0'], tags[0], '0.1.0'));
});

test('retain unshipped product changes across skipped heads', () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'hive-history-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir.path, encoding: 'utf8' }).trim();
  git('init', '--quiet', '-b', 'main');
  const headers = execFileSync('git', ['cat-file', 'commit', 'HEAD'], { encoding: 'utf8' })
    .split('\n\n')[0]
    .split('\n')
    .filter((line) => /^(author|committer) /.test(line));
  let parent;
  const commit = (file) => {
    writeFileSync(join(dir.path, file), file);
    git('add', file);
    const input = [
      'tree ' + git('write-tree'),
      ...(parent ? ['parent ' + parent] : []),
      ...headers,
      '',
      file,
      '',
    ].join('\n');
    parent = execFileSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], {
      cwd: dir.path,
      encoding: 'utf8',
      input,
    }).trim();
    return parent;
  };
  const first = commit('Dockerfile');
  const docs = commit('README.md');
  assert.equal(changed(dir.path, first, docs), false);
  mkdirSync(join(dir.path, 'server', 'src'), { recursive: true });
  const product = commit('server/src/main.rs');
  const head = commit('AGENTS.md');
  assert.equal(changed(dir.path, first, head), true);
  assert.equal(changed(dir.path, product, head), false);
  assert.throws(() => changed(dir.path, head, product));
  const sample = commit('docker-compose.yml');
  assert.equal(changed(dir.path, head, sample), true);
  mkdirSync(join(dir.path, 'compat'));
  const legacy = commit('compat/compose.remote.yaml');
  assert.equal(changed(dir.path, sample, legacy), true);
  mkdirSync(join(dir.path, 'installers'));
  const installer = commit('installers/catalog.json');
  assert.equal(changed(dir.path, legacy, installer), true);
  const script = commit('installers/debian.sh');
  assert.equal(changed(dir.path, installer, script), true);
  const guide = commit('installers/README.md');
  assert.equal(changed(dir.path, script, guide), false);
  const tag = 'v0.1.0-rc.0';
  const record = { tag, source: product, runId: '7', runs: { ci: [3, 1], codeql: [4, 1] } };
  git('update-ref', 'refs/heads/main', product);
  const main = () => git('rev-parse', 'main');
  assert.equal(policy.currentCandidate(main(), product), true);
  git('update-ref', 'refs/heads/main', head, product);
  assert.equal(policy.currentCandidate(main(), product), false);
  git('update-ref', 'refs/tags/' + tag, product);
  const target = () => git('rev-parse', tag + '^{commit}');
  assert.equal(policy.currentCandidate(main(), product, record), true);
  assert.doesNotThrow(() => policy.verifyReservation(record, target(), record.runs, record));
  assert.throws(
    () => policy.verifyReservation(record, target(), { ...record.runs, ci: [3, 2] }, record),
    /stale/i,
  );
  assert.throws(
    () => policy.verifyReservation(record, target(), record.runs, { ...record, runId: '8' }),
    /conflict/i,
  );
  const newer = { ...record.runs, ci: [record.runs.ci[0], record.runs.ci[1] + 1] };
  assert.doesNotThrow(() => policy.verifyPromotionRuns(record.runs, newer));
  assert.throws(() => policy.verifyPromotionRuns(record.runs, { ...newer, ci: [99, 1] }));
  assert.throws(() => policy.verifyPromotionRuns(newer, record.runs));
  git('update-ref', 'refs/tags/' + tag, head, product);
  assert.throws(() => policy.verifyReservation(record, target(), record.runs, record), /moved/i);
  git('update-ref', 'refs/tags/v0.1.0', product);
  git('update-ref', 'refs/tags/v0.1.1-rc.0', head);
  const history = git('tag', '--list').split('\n');
  assert.throws(() => promotion(history, tag, '0.1.1'));
  assert.equal(promotion(history, 'v0.1.1-rc.0', '0.1.1'), 'v0.1.1');
  assert.equal(git('rev-parse', 'v0.1.0^{commit}'), product);
});

test('require a successful push and matching analyses for the exact source', async () => {
  const { verified } = await import('./policy.mjs');
  const repo = 'markhuangai/hive';
  const sha = 'a'.repeat(40);
  const run = {
    path: '.github/workflows/ci.yml',
    event: 'push',
    head_branch: 'main',
    head_sha: sha,
    conclusion: 'success',
    head_repository: { full_name: repo },
    repository: { full_name: repo },
  };
  const jobs = policy.ciJobs.map((name) => ({
    name,
    conclusion: 'success',
    head_sha: sha,
  }));
  assert.equal(verified(run, jobs.slice(0, 1), repo, sha, 'ci'), false);
  for (let i = 0; i < jobs.length; i++) {
    const missing = jobs.filter((_, index) => index !== i);
    assert.equal(verified(run, missing, repo, sha, 'ci'), false);
    for (const conclusion of ['failure', 'skipped', 'cancelled']) {
      const mutated = jobs.map((job, index) => (index === i ? { ...job, conclusion } : job));
      assert.equal(verified(run, mutated, repo, sha, 'ci'), false);
    }
  }
  assert.equal(verified(run, jobs, repo, sha, 'ci'), true);
  // Pre-cutover two-job CI runs are allowed only when explicitly opted in (stable promotion).
  const legacy = policy.legacyCiJobs.map((name) => ({
    name,
    conclusion: 'success',
    head_sha: sha,
  }));
  assert.equal(verified(run, legacy, repo, sha, 'ci'), false);
  assert.equal(verified(run, legacy, repo, sha, 'ci', { allowLegacyCi: true }), true);
  assert.equal(
    verified(run, [...legacy, { name: 'Web and E2E', conclusion: 'failure', head_sha: sha }], repo, sha, 'ci', {
      allowLegacyCi: true,
    }),
    false,
  );
  assert.equal(
    verified(run, [legacy[0], { ...legacy[1], conclusion: 'skipped' }], repo, sha, 'ci', {
      allowLegacyCi: true,
    }),
    false,
  );
  const retry = { ...run, run_attempt: 2 };
  const execution = (job, attempt) => ({
    ...job,
    run_id: 10,
    run_attempt: attempt,
    runner_id: 100 + attempt,
    created_at: `2026-12-23T0${attempt}:00:00Z`,
    started_at: `2026-12-23T0${attempt}:00:01Z`,
    completed_at: `2026-12-23T0${attempt}:01:00Z`,
  });
  const first = jobs.map((job) => execution(job, 1));
  const second = execution(jobs[1], 2);
  const afterRebuild = jobs
    .filter((job) => job.name !== 'Web and E2E')
    .map((job) => execution(job, 2));
  const failedProducer = first.map((job) =>
    job.name === 'Matched images' ? { ...job, conclusion: 'failure' } : job,
  );
  assert.equal(verified(retry, [...failedProducer, ...afterRebuild], repo, sha, 'ci'), true);
  for (const name of ['Rust tests', 'Coverage', 'Infrastructure tests', 'Hive CI']) {
    const stale = [...first, ...afterRebuild.filter((job) => job.name !== name)];
    assert.equal(verified(retry, stale, repo, sha, 'ci'), false, name + ' predates the images');
    const copied = {
      ...first.find((job) => job.name === name),
      run_attempt: 2,
      created_at: second.created_at,
    };
    assert.equal(verified(retry, [...stale, copied], repo, sha, 'ci'), false, name + ' was reused');
  }
  // A consumer can be retried against an earlier successful producer.
  const partial = afterRebuild.filter((job) => ['Hive CI', 'Coverage'].includes(job.name));
  assert.equal(verified(retry, [...first, ...partial], repo, sha, 'ci'), true);
  const carried = first
    .filter((job) => !partial.some((rerun) => rerun.name === job.name))
    .map((job) => ({ ...job, run_attempt: 2, created_at: second.created_at }));
  assert.equal(verified(retry, [...first, ...partial, ...carried], repo, sha, 'ci'), true);
  assert.equal(
    verified(retry, [...first, { ...second, conclusion: 'failure' }], repo, sha, 'ci'),
    false,
  );
  for (const patch of [
    { event: 'pull_request' },
    { head_branch: 'other' },
    { head_sha: 'b'.repeat(40) },
    { path: 'other' },
    { conclusion: 'skipped' },
    { head_repository: { full_name: 'fork' } },
  ])
    assert.equal(verified({ ...run, ...patch }, jobs, repo, sha, 'ci'), false);
  assert.equal(verified(run, [], repo, sha, 'ci'), false);
  assert.equal(
    verified({ ...run, path: '.github/workflows/codeql.yml' }, jobs, repo, sha, 'codeql'),
    false,
  );
  const artifact = {
    id: 42,
    name: 'tested-images-2',
    expired: false,
    workflow_run: {
      id: 10,
      head_sha: sha,
      head_branch: 'main',
      head_repository_id: 1,
      repository_id: 1,
    },
  };
  assert.equal(policy.selectImageArtifact([artifact], 10, 2, repo, sha), artifact);
  assert.throws(() => policy.selectImageArtifact([{ ...artifact, expired: true }], 10, 2, repo, sha));
  assert.throws(() => policy.selectImageArtifact([{ ...artifact, name: 'tested-images-1' }], 10, 2, repo, sha));
  assert.throws(() => policy.selectImageArtifact([{ ...artifact, workflow_run: { ...artifact.workflow_run, id: 99 } }], 10, 2, repo, sha));
  assert.throws(() => policy.selectImageArtifact([{ ...artifact, workflow_run: { ...artifact.workflow_run, head_sha: 'b'.repeat(40) } }], 10, 2, repo, sha));
  assert.throws(() => policy.selectImageArtifact([{ ...artifact, workflow_run: { ...artifact.workflow_run, head_branch: 'pr' } }], 10, 2, repo, sha));
  assert.throws(() => policy.selectImageArtifact([{ ...artifact, workflow_run: { ...artifact.workflow_run, head_repository_id: 2 } }], 10, 2, repo, sha));
  assert.throws(() => policy.selectImageArtifact([{ ...artifact, workflow_run: { ...artifact.workflow_run, head_repository_id: undefined, repository_id: undefined } }], 10, 2, repo, sha));
  assert.throws(() => policy.selectImageArtifact([artifact, { ...artifact, id: 43 }], 10, 2, repo, sha));
  assert.equal(policy.latestJobAttempt([first[0], first[1], second], 'Matched images'), 2);
  assert.equal(policy.latestJobAttempt([first[0], first[1]], 'Matched images'), 1);
  assert.throws(() => policy.latestJobAttempt([], 'Matched images'));
});

test('a partial retry keeps the original image archive and the new CI receipt', () => {
  // Run 51233795440: GitHub created a new job row after the original build finished.
  const repo = 'markhuangai/hive';
  const source = 'a'.repeat(40);
  const build = {
    name: 'Matched images',
    id: 158253318127,
    run_id: 51233795440,
    run_attempt: 1,
    head_sha: source,
    runner_id: 1000075072,
    conclusion: 'success',
    created_at: '2026-12-23T03:02:34Z',
    started_at: '2026-12-23T03:02:36Z',
    completed_at: '2026-12-23T03:10:08Z',
  };
  const copy = {
    ...build,
    id: 158574584301,
    run_attempt: 2,
    created_at: '2026-12-23T12:16:46Z',
  };
  const archive = {
    id: 17621488956,
    name: 'tested-images-1',
    expired: false,
    workflow_run: {
      id: build.run_id,
      head_sha: source,
      head_branch: 'main',
      head_repository_id: 1,
      repository_id: 1,
    },
  };
  function select(jobs, attempt, artifacts = [archive]) {
    const record = { source, runs: { ci: [build.run_id, attempt] } };
    const producer = policy.latestJobAttempt(jobs, build.name);
    return policy.candidatePlan(record, null, artifacts, producer, repo);
  }
  const plan = select([copy, build], 2);
  assert.equal(plan.ciArtifactId, archive.id);
  assert.equal(plan.imagesAttempt, 1);
  assert.deepEqual(plan.record.runs.ci, [build.run_id, 2]);
  const third = { ...copy, id: copy.id + 1, run_attempt: 3, created_at: '2026-12-23T15:00:00Z' };
  assert.equal(select([copy, third, build], 3).imagesAttempt, 1);

  const rebuilt = {
    ...copy,
    started_at: '2026-12-23T12:16:48Z',
    completed_at: '2026-12-23T12:24:00Z',
  };
  const replacement = { ...archive, id: archive.id + 1, name: 'tested-images-2' };
  assert.throws(() => select([build, rebuilt], 2), /tested-images-2/);
  assert.equal(select([build, rebuilt], 2, [archive, replacement]).ciArtifactId, replacement.id);
  const reusedBuild = { ...rebuilt, id: third.id, run_attempt: 3, created_at: third.created_at };
  assert.equal(select([build, rebuilt, reusedBuild], 3, [archive, replacement]).imagesAttempt, 2);

  for (const history of [
    [copy],
    [build, { ...build, id: 42 }, copy],
    [build, copy, copy],
    [build, rebuilt, third],
    [build, { ...copy, runner_id: 99 }],
    [build, { ...copy, run_id: 11 }],
    [build, { ...copy, head_sha: 'b'.repeat(40) }],
    [build, { ...copy, completed_at: null }],
    [build, { ...copy, created_at: null }],
    [build, { ...copy, created_at: build.started_at }],
    [build, { ...copy, conclusion: 'failure' }, third],
    [{ ...build, conclusion: 'failure' }, copy],
  ]) {
    assert.throws(
      () => select(history, history.at(-1).run_attempt, [archive, replacement]),
      /Matched images/,
    );
  }
});

test('only the original candidate can resume from its reservation after archive expiry', () => {
  const repo = 'markhuangai/hive';
  const record = {
    tag: 'v0.1.0-rc.0',
    source: 'a'.repeat(40),
    previous: null,
    baseline: null,
    runId: '7',
    runs: { ci: [10, 2], codeql: [11, 1] },
  };
  const reserved = {
    ...record,
    images: {
      server: 'sha256:' + '1'.repeat(64),
      codex: 'sha256:' + '2'.repeat(64),
      claude: 'sha256:' + '3'.repeat(64),
    },
  };
  const artifact = {
    id: 42,
    name: 'tested-images-1',
    expired: false,
    workflow_run: {
      id: 10,
      head_sha: record.source,
      head_branch: 'main',
      head_repository_id: 1,
      repository_id: 1,
    },
  };
  const plan = (reservation, artifacts) =>
    policy.candidatePlan(record, reservation, artifacts, 1, repo);
  assert.equal(plan(null, [artifact]).ciArtifactId, 42);
  assert.equal(plan(reserved, [artifact]).ciArtifactId, 42);
  for (const unavailable of [[], [{ ...artifact, expired: true }]]) {
    assert.throws(() => plan(null, unavailable), /Missing or ambiguous/);
    assert.deepEqual(plan(reserved, unavailable), { record: reserved });
    for (const patch of [
      { runId: '8' },
      { source: 'b'.repeat(40) },
      { tag: 'v0.1.0-rc.1' },
      { runs: { ...record.runs, ci: [10, 3] } },
      { previous: 'v0.0.9' },
      { images: undefined },
    ])
      assert.throws(() => plan({ ...reserved, ...patch }, unavailable));
  }
  assert.throws(() => plan(reserved, [artifact, artifact]), /ambiguous/);
  assert.throws(() => plan(reserved, [{ ...artifact, workflow_run: {} }]), /Missing or ambiguous/);
});
