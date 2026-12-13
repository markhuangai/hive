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

function ratio(name, lines) {
  if (!Number.isSafeInteger(lines?.count) || !Number.isSafeInteger(lines?.covered) ||
      lines.count <= 0 || lines.covered < 0 || lines.covered > lines.count) {
    throw new Error(`${name} has invalid or empty executable-line counts`);
  }
  if (lines.covered * 10 < lines.count * 9) throw new Error(`${name} below 90% (${lines.covered}/${lines.count})`);
  return `${name} ${(lines.covered / lines.count * 100).toFixed(2)}% (${lines.covered}/${lines.count} lines)`;
}

async function check() {
  const frontend = JSON.parse(await readFile(values.frontend, 'utf8'));
  const backend = JSON.parse(await readFile(values.backend, 'utf8'));
  const production = [
    ...await files(join(root, 'web/src'), (p) => /\.(ts|tsx)$/.test(p) && !/\.(test|d)\.(ts|tsx)$/.test(p)),
    ...await files(join(root, 'server/src'), (p) => p.endsWith('.rs') && !p.endsWith('_tests.rs')),
    join(root, 'server/build.rs'),
  ];
  const frontendFiles = new Set(Object.keys(frontend).filter((k) => k !== 'total').map((p) => resolve(p)));
  const data = backend.data;
  if (!Array.isArray(data) || data.length !== 1 || !Array.isArray(data[0]?.files)) throw new Error('Invalid Rust coverage report');
  const backendFiles = new Set(data[0].files.map((f) => resolve(f.filename)));
  if ([...backendFiles].some((p) => /(?:^|[/\\])tests(?:[/\\])|(?:^|[_-])tests\.rs$/.test(p))) {
    throw new Error('Rust coverage includes test-only source');
  }
  const frontTime = (await stat(values.frontend)).mtimeMs;
  const backTime = (await stat(values.backend)).mtimeMs;
  for (const path of production) {
    const frontendSource = path.startsWith(join(root, 'web/'));
    if (!(frontendSource ? frontendFiles : backendFiles).has(path)) throw new Error(`Unmeasured production file ${relative(root, path)}`);
    if ((await stat(path)).mtimeMs > (frontendSource ? frontTime : backTime)) throw new Error(`Stale report for ${relative(root, path)}`);
  }
  const summary = [ratio('Frontend', { count: frontend.total?.lines?.total, covered: frontend.total?.lines?.covered }), ratio('Backend', data[0].totals?.lines)];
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
    for (const scenario of ['missing-report', 'missing-file', 'empty', 'frontend-low', 'backend-low', 'test-included']) {
      const f = structuredClone(reports.frontend);
      const b = structuredClone(reports.backend);
      if (scenario === 'missing-file') delete f[Object.keys(f).find((key) => key !== 'total')];
      if (scenario === 'empty') f.total.lines = { total: 0, covered: 0 };
      if (scenario === 'frontend-low') f.total.lines = { total: 1000, covered: 899 };
      if (scenario === 'test-included') b.data[0].files.push({ filename: join(root, 'server/src/identity_tests.rs') });
      if (scenario === 'backend-low') b.data[0].totals.lines = { count: 1000, covered: 899 };
      await writeFile(frontendPath, JSON.stringify(f));
      await writeFile(backendPath, JSON.stringify(b));
      const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--frontend', scenario === 'missing-report' ? join(directory, 'absent.json') : frontendPath, '--backend', backendPath], { encoding: 'utf8' });
      if (result.status !== 1) throw new Error(`Coverage gate failed to reject ${scenario}`);
      console.log(`Rejected ${scenario}`);
    }
    console.log(`Gate artifacts ${directory}`);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
