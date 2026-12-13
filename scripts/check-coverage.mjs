import { readFile, readdir, stat, mkdtemp, writeFile } from 'node:fs/promises';
import { resolve, relative, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { values } = parseArgs({ options: {
  frontend: { type: 'string', default: join(root, 'web/coverage/coverage-summary.json') },
  backend: { type: 'string', default: join(root, 'server/target/coverage.json') },
  'self-test': { type: 'boolean', default: false },
} });

async function files(directory, matches) {
  const entries = await readdir(directory, { withFileTypes: true });
  const groups = await Promise.all(entries.map(async (entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? files(path, matches) : matches(path) ? [path] : [];
  }));
  return groups.flat();
}

function counts(name, lines) {
  if (!Number.isSafeInteger(lines?.count) || !Number.isSafeInteger(lines?.covered) ||
      lines.count < 0 || lines.covered < 0 || lines.covered > lines.count) {
    throw new Error(`${name} has invalid executable-line counts`);
  }
  return lines;
}

function ratio(name, lines) {
  counts(name, lines);
  if (lines.count === 0) throw new Error(`${name} has empty executable-line counts`);
  if (BigInt(lines.covered) * 10n < BigInt(lines.count) * 9n) throw new Error(`${name} below 90% (${lines.covered}/${lines.count})`);
  return `${name} ${(lines.covered / lines.count * 100).toFixed(2)}% (${lines.covered}/${lines.count} lines)`;
}

function inventory(name, sources, entries, total) {
  const expected = new Set(sources);
  const measured = new Set();
  const sum = { count: 0, covered: 0 };
  for (const [filename, lines] of entries) {
    if (typeof filename !== 'string') throw new Error(`${name} has an invalid filename`);
    const path = resolve(filename);
    if (!expected.has(path)) throw new Error(`${name} includes non-production source ${relative(root, path)}`);
    if (measured.has(path)) throw new Error(`${name} duplicates source ${relative(root, path)}`);
    measured.add(path);
    counts(`${name} ${relative(root, path)}`, lines);
    sum.count += lines.count;
    sum.covered += lines.covered;
  }
  for (const path of expected) {
    if (!measured.has(path)) throw new Error(`Unmeasured production file ${relative(root, path)}`);
  }
  counts(name, sum);
  counts(name, total);
  if (total.count !== sum.count || total.covered !== sum.covered) throw new Error(`${name} totals disagree with production files`);
  return sum;
}

async function check() {
  const frontend = JSON.parse(await readFile(values.frontend, 'utf8'));
  const backend = JSON.parse(await readFile(values.backend, 'utf8'));
  const frontendSources = await files(join(root, 'web/src'), (p) => /\.(ts|tsx)$/.test(p) && !/\.(test|d)\.(ts|tsx)$/.test(p));
  const backendSources = [
    ...await files(join(root, 'server/src'), (p) => p.endsWith('.rs') && !p.endsWith('_tests.rs')),
    join(root, 'server/build.rs'),
  ];
  if (!frontend || typeof frontend !== 'object' || Array.isArray(frontend)) throw new Error('Invalid frontend coverage report');
  const data = backend?.data;
  if (!Array.isArray(data) || data.length !== 1 || !Array.isArray(data[0]?.files)) throw new Error('Invalid Rust coverage report');
  const frontLines = (lines) => ({ count: lines?.total, covered: lines?.covered });
  const frontendCounts = inventory('Frontend', frontendSources,
    Object.entries(frontend).filter(([p]) => p !== 'total').map(([p, summary]) => [p, frontLines(summary?.lines)]),
    frontLines(frontend.total?.lines));
  const backendCounts = inventory('Backend', backendSources,
    data[0].files.map((file) => [file?.filename, file?.summary?.lines]), data[0].totals?.lines);
  const frontTime = (await stat(values.frontend)).mtimeMs;
  const backTime = (await stat(values.backend)).mtimeMs;
  for (const path of [...frontendSources, ...backendSources]) {
    const frontendSource = path.startsWith(join(root, 'web/'));
    if ((await stat(path)).mtimeMs > (frontendSource ? frontTime : backTime)) throw new Error(`Stale report for ${relative(root, path)}`);
  }
  const summary = [ratio('Frontend', frontendCounts), ratio('Backend', backendCounts)];
  console.log(summary.join('\n'));
  if (process.env.GITHUB_STEP_SUMMARY) {
    const { appendFile } = await import('node:fs/promises');
    await appendFile(process.env.GITHUB_STEP_SUMMARY, `${summary.map((s) => `- ${s}`).join('\n')}\n`);
  }
  return { frontend, backend };
}

try {
  const reports = await check();
  if (values['self-test']) {
    const directory = await mkdtemp(join(tmpdir(), 'hive-coverage-gate-'));
    const frontendPath = join(directory, 'frontend.json');
    const backendPath = join(directory, 'backend.json');
    const childEnv = { ...process.env };
    delete childEnv.GITHUB_STEP_SUMMARY;
    for (const scenario of ['missing-report', 'missing-file', 'empty', 'frontend-low', 'backend-low', 'test-included', 'frontend-malformed', 'backend-malformed', 'frontend-inconsistent', 'backend-inconsistent', 'frontend-test-included', 'backend-duplicate', 'backend-missing-file']) {
      const f = structuredClone(reports.frontend);
      const b = structuredClone(reports.backend);
      const source = Object.keys(f).find((key) => key.endsWith('/live/api.ts'));
      const rustSource = b.data[0].files.find((file) => file.filename.endsWith('/api.rs'));
      if (scenario === 'frontend-malformed') f[source] = {};
      if (scenario === 'backend-malformed') delete rustSource.summary;
      if (scenario === 'frontend-inconsistent') f[source].lines.covered = 0;
      if (scenario === 'backend-inconsistent') rustSource.summary.lines.covered = 0;
      if (scenario === 'frontend-test-included') f[join(root, 'web/src/workspace/store.test.ts')] = structuredClone(f[source]);
      if (scenario === 'backend-duplicate') b.data[0].files.push(structuredClone(rustSource));
      if (scenario === 'backend-missing-file') b.data[0].files = b.data[0].files.filter((file) => file !== rustSource);
      if (scenario === 'missing-file') delete f[Object.keys(f).find((key) => key !== 'total')];
      if (scenario === 'empty') {
        for (const summary of Object.values(f)) summary.lines = { total: 0, covered: 0 };
      }
      if (scenario === 'frontend-low') {
        let remaining = Math.ceil(f.total.lines.total * 0.9) - 1;
        f.total.lines.covered = remaining;
        for (const [path, summary] of Object.entries(f)) {
          if (path === 'total') continue;
          summary.lines.covered = Math.min(summary.lines.total, remaining);
          remaining -= summary.lines.covered;
        }
      }
      if (scenario === 'test-included') b.data[0].files.push({ filename: join(root, 'server/src/identity_tests.rs') });
      if (scenario === 'backend-low') {
        let remaining = Math.ceil(b.data[0].totals.lines.count * 0.9) - 1;
        b.data[0].totals.lines.covered = remaining;
        for (const file of b.data[0].files) {
          file.summary.lines.covered = Math.min(file.summary.lines.count, remaining);
          remaining -= file.summary.lines.covered;
        }
      }
      await writeFile(frontendPath, JSON.stringify(f));
      await writeFile(backendPath, JSON.stringify(b));
      const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--frontend', scenario === 'missing-report' ? join(directory, 'absent.json') : frontendPath, '--backend', backendPath], { encoding: 'utf8', env: childEnv });
      if (result.status !== 1) throw new Error(`Coverage gate failed to reject ${scenario}`);
      if (scenario.endsWith('-low') && !result.stderr.includes('below 90%')) throw new Error(`Coverage threshold not exercised for ${scenario}`);
      if (scenario === 'empty' && !result.stderr.includes('empty executable-line counts')) throw new Error('Empty denominator check not exercised');
      console.log(`Rejected ${scenario}`);
    }
    const f = structuredClone(reports.frontend);
    const b = structuredClone(reports.backend);
    const front = Object.keys(f).find((key) => key.endsWith('/live/api.ts'));
    const rust = b.data[0].files.find((file) => file.filename.endsWith('/api.rs'));
    f.total.lines.covered = Math.max(Math.ceil(f.total.lines.total * 0.9), f[front].lines.total);
    f[front].lines.covered = f[front].lines.total;
    let frontRemaining = f.total.lines.covered - f[front].lines.covered;
    for (const [path, summary] of Object.entries(f)) {
      if (path === 'total' || path === front) continue;
      summary.lines.covered = Math.min(summary.lines.total, frontRemaining);
      frontRemaining -= summary.lines.covered;
    }
    b.data[0].totals.lines.covered = Math.max(Math.ceil(b.data[0].totals.lines.count * 0.9), rust.summary.lines.count);
    rust.summary.lines.covered = rust.summary.lines.count;
    let backRemaining = b.data[0].totals.lines.covered - rust.summary.lines.covered;
    for (const file of b.data[0].files) {
      if (file === rust) continue;
      file.summary.lines.covered = Math.min(file.summary.lines.count, backRemaining);
      backRemaining -= file.summary.lines.covered;
    }
    await writeFile(frontendPath, JSON.stringify(f));
    await writeFile(backendPath, JSON.stringify(b));
    const nearFloor = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--frontend', frontendPath, '--backend', backendPath], { encoding: 'utf8', env: childEnv });
    if (nearFloor.status !== 0) throw new Error('Coverage gate rejected consistent reports at the coverage floor');
    console.log('Accepted near-floor reports with fully covered API files');
    f.total.lines.total -= f[front].lines.total;
    f[front].lines = { total: 0, covered: 0 };
    for (const [path, summary] of Object.entries(f)) {
      if (path !== 'total') summary.lines.covered = summary.lines.total;
    }
    f.total.lines.covered = f.total.lines.total;
    b.data[0].totals.lines.count -= rust.summary.lines.count;
    rust.summary.lines = { count: 0, covered: 0 };
    for (const file of b.data[0].files) file.summary.lines.covered = file.summary.lines.count;
    b.data[0].totals.lines.covered = b.data[0].totals.lines.count;
    await writeFile(frontendPath, JSON.stringify(f));
    await writeFile(backendPath, JSON.stringify(b));
    const zeroLines = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--frontend', frontendPath, '--backend', backendPath], { encoding: 'utf8', env: childEnv });
    if (zeroLines.status !== 0) throw new Error('Coverage gate rejected valid zero-line production files');
    console.log('Accepted valid zero-line production files');
    console.log(`Gate artifacts ${directory}`);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
