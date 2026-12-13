import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const directory = await mkdtemp(join(tmpdir(), 'hive-web-integration-'));
const binary = join(root, 'server/target/release/hive');
const collector = spawn('python3', [join(root, 'scripts/collect-logs.py'), join(directory, 'logs')], { stdio: ['pipe', 'ignore', 'inherit'] });
const service = spawn(binary, ['serve', '--data-dir', directory, '--listen', '127.0.0.1:0'], { stdio: ['ignore', 'ignore', 'pipe'] });
service.stderr.pipe(collector.stdin);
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
  if (service.exitCode === null) {
    const exited = new Promise((accept) => service.once('exit', accept));
    service.kill('SIGTERM'); await exited;
  }
  if (collector.exitCode === null) await new Promise((accept) => collector.once('exit', accept));
  if (collector.exitCode !== 0) process.exitCode = 1;
  console.log(`Integration artifacts ${directory}`);
}
