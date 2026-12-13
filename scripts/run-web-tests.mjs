import { spawn, execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readdir } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const directory = await mkdtemp(join(tmpdir(), 'hive-web-integration-'));
const binary = join(root, 'server/target/release/hive');
const collector = spawn('python3', [join(root, 'scripts/collect-logs.py'), join(directory, 'logs')], { stdio: ['pipe', 'ignore', 'inherit'] });
const service = spawn(binary, ['serve', '--data-dir', directory, '--listen', '127.0.0.1:0'], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, HIVE_LOG: 'info' } });
service.stderr.pipe(collector.stdin);
async function finish(child, signal) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit', { signal: AbortSignal.timeout(10_000) });
  if (signal) child.kill(signal);
  try { await exited; }
  catch (error) {
    child.kill('SIGKILL');
    throw error;
  }
}
try {
  const url = await new Promise((accept, reject) => {
    const timer = setTimeout(() => reject(new Error('Integration service readiness timed out')), 10_000);
    service.once('error', reject);
    service.once('exit', () => reject(new Error('Integration service exited before readiness')));
    let buffer = '';
    service.stderr.on('data', (chunk) => {
      buffer += chunk.toString();
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        const event = JSON.parse(line);
        if (event.event === 'listening') { clearTimeout(timer); accept(`http://${event.address}`); }
      }
    });
  });
  const code = execFileSync(binary, ['enroll-code', '--data-dir', directory], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const child = spawn(process.execPath, [join(root, 'web/node_modules/vitest/vitest.mjs'), 'run', ...process.argv.slice(2)], {
    cwd: join(root, 'web'), stdio: 'inherit', env: { ...process.env, HIVE_TEST_API: url, HIVE_TEST_CODE: code },
  });
  process.exitCode = await new Promise((accept, reject) => { child.once('error', reject); child.once('exit', (code) => accept(code ?? 1)); });
} finally {
  const stopped = await Promise.allSettled([finish(service, 'SIGTERM'), finish(collector)]);
  for (const result of stopped) {
    if (result.status === 'rejected') {
      console.error('Integration subprocess shutdown failed:', result.reason.message);
      process.exitCode = 1;
    }
  }
  if (service.exitCode !== 0 || collector.exitCode !== 0) process.exitCode = 1;
  if (process.exitCode) {
    const destination = join(root, 'web/test-results/integration-service', basename(directory));
    await mkdir(destination, { recursive: true });
    for (const file of await readdir(join(directory, 'logs'))) {
      if (/^service\.jsonl(?:\.[1-3])?$/.test(file))
        await copyFile(join(directory, 'logs', file), join(destination, file));
    }
  }
  console.log(`Integration artifacts ${directory}`);
}
