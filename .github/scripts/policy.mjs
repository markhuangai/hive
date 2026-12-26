import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import semver from 'semver';

export function history(tags) {
  if (
    tags.some((tag) => !/^v\d+\.\d+\.\d+(-rc\.\d+)?$/.test(tag) || !semver.valid(tag)) ||
    new Set(tags).size !== tags.length
  )
    throw Error('Ambiguous release history');
  return [...tags].sort(semver.rcompare);
}

function releaseTag(versions, version) {
  const stable = versions.find((tag) => !semver.prerelease(tag));
  if (stable) {
    const nextMajor = semver.major(stable) + 1;
    if (semver.major(version) > nextMajor)
      throw Error(`v${version} skips a major release after ${stable}. Publish a stable v${nextMajor} release first.`);
  }
  return 'v' + version;
}

export function candidate(tags, base) {
  if (!semver.valid(base) || semver.prerelease(base) || semver.valid(base) !== base)
    throw Error('Invalid release base');
  const versions = history(tags);
  const latest = versions[0];
  if (!latest || (semver.gt(base, latest) && !latest.startsWith('v' + base + '-rc.')))
    return releaseTag(versions, base + '-rc.0');
  const next = semver.inc(latest, semver.prerelease(latest) ? 'prerelease' : 'prepatch', 'rc');
  if (!next || !semver.gt(next, latest)) throw Error('Release version exhausted');
  return releaseTag(versions, next);
}

export function promotion(tags, source, target) {
  const versions = history(tags);
  const latest = versions[0];
  if (!latest || !semver.prerelease(latest) || (source !== latest && source !== latest.slice(1)))
    throw Error('Only the latest advancing candidate can be promoted');
  const version = typeof target === 'string' && target.replace(/^v/, '');
  if (!version || semver.valid(version) !== version || semver.prerelease(version))
    throw Error('Enter a stable version such as 1.0.0 or v1.0.0');
  if (!semver.gt(version, latest))
    throw Error('Stable version must be higher than the latest release candidate');
  return releaseTag(versions, version);
}

export function changed(cwd, baseline, source) {
  const git = (...args) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 16777216 });
  if (baseline) git('merge-base', '--is-ancestor', baseline, source);
  const files = baseline
    ? git('diff', '--no-renames', '--name-only', '-z', baseline, source)
    : git('ls-tree', '-r', '--name-only', '-z', source);
  return files
    .split('\0')
    .some((name) =>
      /^(installers\/(catalog\.json|[^/]*\.sh)$|Dockerfile$|\.dockerignore$|docker-compose\.yml$|compat\/compose[^/]*\.yaml$|server\/(src\/|migrations\/|build\.rs$|Cargo\.(toml|lock)$)|web\/(src\/|e2e\/|[^/]+\.config\.ts$|tsconfig.*\.json$|index\.html$|package(-lock)?\.json$)|runners\/claude\/(src\/|CODEX-(LICENSE|NOTICE)$|package(-lock)?\.json$)|scripts\/install-claude\.sh$)/.test(
        name,
      ),
    );
}

export const ciJobs = [
  'Hive CI',
  'Matched images',
  'Web and E2E',
  'Rust tests',
  'Coverage',
  'Infrastructure tests',
];
export const legacyCiJobs = ['Hive CI', 'Matched images'];

export function verified(run, jobs, repo, sha, workflow, { allowLegacyCi = false } = {}) {
  const codeqlJobs = [
    'CodeQL analysis',
    'Analyze (actions)',
    'Analyze (javascript-typescript)',
    'Analyze (rust)',
  ];
  const baseValid =
    run.event === 'push' &&
    run.head_branch === 'main' &&
    run.head_sha === sha &&
    run.path === '.github/workflows/' + workflow + '.yml' &&
    run.conclusion === 'success' &&
    run.head_repository?.full_name === repo &&
    run.repository?.full_name === repo;
  if (!baseValid) return false;
  const checkNames = (names) =>
    names.every((name) => {
      const named = jobs.filter((job) => job.name === name);
      if (named.length === 0) return false;
      const latest = Math.max(...named.map((job) => job.run_attempt ?? 1));
      const matches = named.filter((job) => (job.run_attempt ?? 1) === latest);
      return (
        matches.length === 1 && matches[0].head_sha === sha && matches[0].conclusion === 'success'
      );
    });
  if (workflow !== 'ci') return checkNames(codeqlJobs);
  if (checkNames(ciJobs)) {
    // Partial retries may reuse a producer, but a rebuild invalidates its earlier consumers.
    const attempts = new Map(ciJobs.map((name) => [name, executionAttempt(jobs, name)]));
    if ([...attempts.values()].includes(null)) return false;
    const producer = attempts.get('Matched images');
    const gate = attempts.get('Hive CI');
    return ciJobs.every((name) => {
      const attempt = attempts.get(name);
      return attempt <= gate && (name === 'Web and E2E' || attempt >= producer);
    });
  }
  if (!allowLegacyCi) return false;
  const seenNames = new Set(jobs.map((job) => job.name));
  return (
    seenNames.size === legacyCiJobs.length &&
    legacyCiJobs.every((name) => seenNames.has(name)) &&
    checkNames(legacyCiJobs)
  );
}

export function selectImageArtifact(artifacts, ciRunId, expectedAttempt, repo, sha) {
  const expectedName = 'tested-images-' + expectedAttempt;
  const matches = artifacts.filter(
    (item) =>
      item.name === expectedName &&
      item.expired === false &&
      item.workflow_run?.id === ciRunId &&
      item.workflow_run?.head_sha === sha &&
      item.workflow_run?.head_branch === 'main' &&
      Number.isInteger(item.workflow_run?.head_repository_id) &&
      item.workflow_run.head_repository_id === item.workflow_run?.repository_id &&
      (!item.workflow_run?.head_repository_full_name ||
        item.workflow_run.head_repository_full_name === repo),
  );
  if (matches.length !== 1)
    throw Error(
      'Missing or ambiguous verified CI image artifact ' + expectedName + ' for ' + sha,
    );
  return matches[0];
}

export function candidatePlan(record, reserved, artifacts, imagesAttempt, repo) {
  if (reserved) {
    assert.ok(reserved.images, 'Missing reserved image digests');
    assert.deepEqual(reserved, { ...record, images: reserved.images }, 'Conflicting reservation');
    const expected = 'tested-images-' + imagesAttempt;
    if (!artifacts.some((item) => item.name === expected && item.expired !== true)) {
      return { record: reserved };
    }
  }
  const artifact = selectImageArtifact(
    artifacts,
    record.runs.ci[0],
    imagesAttempt,
    repo,
    record.source,
  );
  return { record, ciArtifactId: artifact.id, imagesAttempt };
}

function executionAttempt(jobs, name) {
  const named = jobs.filter((job) => job.name === name);
  const latest = Math.max(...named.map((job) => job.run_attempt ?? 1));
  const matches = named.filter((job) => (job.run_attempt ?? 1) === latest);
  if (matches.length !== 1 || !Number.isSafeInteger(latest) || latest < 1) return null;
  const [job] = matches;
  if (job.conclusion !== 'success') return null;
  if (latest === 1) return latest;

  // A partial rerun can copy a completed job into a new row with a new ID.
  // Only the original row existed when this execution started.
  const start = Date.parse(job.started_at);
  const end = Date.parse(job.completed_at);
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start > end ||
    !Number.isSafeInteger(job.run_id) ||
    !Number.isSafeInteger(job.runner_id) ||
    !job.head_sha
  )
    return null;
  const sameExecution = (row) =>
    row.run_id === job.run_id &&
    row.head_sha === job.head_sha &&
    row.runner_id === job.runner_id &&
    row.started_at === job.started_at &&
    row.completed_at === job.completed_at &&
    row.conclusion === job.conclusion;
  const originals = named.filter((row) => sameExecution(row) && Date.parse(row.created_at) <= start);
  if (originals.length !== 1) return null;
  const [original] = originals;
  const attempt = original.run_attempt;
  if (!Number.isSafeInteger(attempt) || attempt < 1) return null;

  // Never reach past another build or a failed retry to reuse an older success.
  const subsequent = named.filter((row) => row.run_attempt >= attempt);
  if (new Set(subsequent.map((row) => row.run_attempt)).size !== subsequent.length) return null;
  for (const row of subsequent) {
    if (row === original) continue;
    if (!sameExecution(row) || !(Date.parse(row.created_at) > end)) return null;
  }
  return attempt;
}

export function latestJobAttempt(jobs, name) {
  const attempt = executionAttempt(jobs, name);
  if (attempt === null) throw Error('Missing or ambiguous execution of ' + name);
  return attempt;
}

export function currentCandidate(main, source, reserved) {
  return main === source || reserved?.source === source;
}

export function verifyReservation(record, target, runs, reserved) {
  assert.equal(target, record.source, 'Release tag moved');
  assert.deepEqual(runs, record.runs, 'Stale validation receipts');
  if (reserved) assert.deepEqual(reserved, record, 'Conflicting reservation');
}

export function verifyPromotionRuns(recorded, validated) {
  for (const workflow of ['ci', 'codeql']) {
    const [id, attempt] = recorded[workflow];
    const [current, latest] = validated[workflow];
    assert.equal(current, id, 'Validation run changed');
    assert.ok(latest >= attempt, 'Validation attempt regressed');
  }
}
