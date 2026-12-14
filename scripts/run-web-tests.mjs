import { spawn, execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { capturedLogs, monitorProcess, stopProcesses, waitForService } from '../web/e2e/live/process.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const directory = await mkdtemp(join(tmpdir(), 'hive-web-integration-'));
const binary = join(root, 'server/target/release/hive');
const needsRunner = process.argv.includes('integration') || process.argv.includes('--coverage');
const runner = needsRunner ? await (await import('../web/e2e/live/runner.ts')).startRunner() : null;
const collector = spawn('python3', [join(root, 'scripts/collect-logs.py'), join(directory, 'logs')], { stdio: ['pipe', 'ignore', 'inherit'] });
const collectorProcess = monitorProcess(collector, 'Diagnostic collector');
const service = spawn(binary, ['serve', '--data-dir', directory, '--listen', '127.0.0.1:0'], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, ...runner?.environment, HIVE_LOG: 'info' } });
const serviceProcess = monitorProcess(service, 'Hive service');
try {
  if (!service.stderr || !collector.stdin) throw new Error('Missing diagnostic pipes');
  const ready = waitForService(serviceProcess, collectorProcess);
  service.stderr.pipe(collector.stdin);
  const url = await ready;
  const code = execFileSync(binary, ['enroll-code', '--data-dir', directory], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  if (runner) await runner.script([{ text: 'Metadata' }, { stall: true }]);
  const child = spawn(process.execPath, [join(root, 'web/node_modules/vitest/vitest.mjs'), 'run', ...process.argv.slice(2)], {
    cwd: join(root, 'web'), stdio: 'inherit', env: { ...process.env, HIVE_TEST_API: url, HIVE_TEST_CODE: code, HIVE_TEST_PROVIDER: runner?.url },
  });
  process.exitCode = await new Promise((accept, reject) => { child.once('error', reject); child.once('exit', (code) => accept(code ?? 1)); });
} catch (error) {
  process.exitCode = 1;
  console.error('Integration setup failed:', error.message);
} finally {
  const stopped = await stopProcesses(serviceProcess, collectorProcess);
  for (const result of stopped) {
    if (result.status === 'rejected') {
      console.error('Integration subprocess shutdown failed:', result.reason.message);
      process.exitCode = 1;
    }
  }
  if (runner) {
    try {
      await runner.close();
    } catch (error) {
      console.error('Runner shutdown failed:', error.message);
      process.exitCode = 1;
    }
  }
  if (process.exitCode) {
    const destination = join(root, 'web/test-results/integration-service', basename(directory));
    try {
      const files = await capturedLogs(join(directory, 'logs'),join(root,'scripts/collect-logs.py'));
      await mkdir(destination, { recursive: true });
      for (const file of files) {
        await copyFile(join(directory, 'logs', file), join(destination, file));
      }
    } catch (error) {
      console.error('Integration artifact retention failed:', error.message);
    }
  }
  console.log(`Integration artifacts ${directory}`);
}
