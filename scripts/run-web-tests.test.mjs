import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { basename, dirname, resolve } from 'node:path';
import { readFile, readdir, mkdtemp, writeFile, glob } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('a real browser failure writes sanitized service logs matching the CI artifact pattern', { timeout: 30_000 }, async () => {
  const directory = await mkdtemp(resolve(tmpdir(), 'hive-browser-artifacts-'));
  const output = resolve(directory, 'test-results');
  await writeFile(resolve(directory, 'playwright.config.cjs'), `module.exports=${JSON.stringify({
    testDir: '.', testMatch: 'artifact.spec.ts', outputDir: output, workers: 1, retries: 0,
    reporter: 'list', timeout: 10_000, use: { trace: 'off', screenshot: 'off', video: 'off' },
  })};`);
  await writeFile(resolve(directory, 'artifact.spec.ts'), `
    import { test, expect } from ${JSON.stringify(resolve(root, 'web/e2e/live/service.ts'))};
    test('intentional artifact regression failure', async ({page, live}) => {
      await page.goto(live.url);
      await expect(page.getByLabel('Enrollment code')).toBeVisible();
      throw new Error('Intentional artifact regression failure');
    });
  `);
  const result = spawnSync(process.execPath, [resolve(root, 'web/node_modules/playwright/cli.js'), 'test', '--config', resolve(directory, 'playwright.config.cjs')], {
    cwd: resolve(root, 'web'), encoding: 'utf8', timeout: 20_000,
    env: { ...process.env, PLAYWRIGHT_NO_COPY_PROMPT: '1' },
  });
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /Error: Intentional artifact regression failure/);
  const workflow = await readFile(resolve(root, '.github/workflows/ci.yml'), 'utf8');
  const pattern = '**/attachments/service-log-*';
  assert.ok(workflow.includes(`web/test-results/${pattern}`));
  const paths = [];
  for await (const path of glob(pattern, { cwd: output })) paths.push(resolve(output, path));
  assert.ok(paths.length > 0, 'the actual failure must leave a file that CI can upload');
  for (const path of paths) {
    const events = (await readFile(path, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    assert.ok(events.length > 0 && events.every((event) => typeof event.event === 'string'));
    assert.ok(events.every((event) => !('password' in event) && !('token' in event) && !('cookie' in event)));
  }
});
for (const terminated of [false, true]) {
  test(
    `real integration runner ${terminated ? 'rejects a signal-terminated service' : 'shuts down normally'}`,
    { timeout: 30_000 },
    async () => {
      const runner = spawn(
        process.execPath,
        [
          resolve(root, 'scripts/run-web-tests.mjs'),
          '--project',
          'unit',
          'store.test.ts',
          '-t',
          'cannot append messages',
        ],
        { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], signal: AbortSignal.timeout(20_000) },
      );
      let output = '';
      let servicePid;
      const completed = new Promise((accept) => {
        runner.once('close', (code, signal) => accept({ code, signal }));
      });
      const ready = new Promise((accept, reject) => {
        runner.once('error', reject);
        runner.stdout.on('data', (chunk) => {
          output += chunk.toString();
          if (/\bRUN\b/.test(output)) accept();
        });
        runner.once('exit', () => reject(new Error('Runner exited before Vitest readiness')));
      });
      runner.stderr.resume();
      try {
        await ready;
        if (terminated) {
          const children = execFileSync('ps', ['-o', 'pid=,args=', '--ppid', String(runner.pid)], {
            encoding: 'utf8',
          });
          const child = children
            .split('\n')
            .find((line) => line.includes('/server/target/release/hive serve'));
          assert.ok(child, 'the real service child must exist before termination');
          servicePid = Number(child.trim().split(/\s+/, 1)[0]);
          process.kill(servicePid, 'SIGKILL');
        }
        const result = await completed;
        assert.equal(result.signal, null, 'the runner must finish without exhausting its deadline');
        assert.equal(result.code, terminated ? 1 : 0);
        if (terminated) {
          const directory = /Integration artifacts ([^\n]+)/.exec(output)?.[1];
          assert.ok(directory, 'failed integration run reports its artifact directory');
          const artifacts = resolve(
            root,
            'web/test-results/integration-service',
            basename(directory),
          );
          const files = await readdir(artifacts);
          assert.ok(files.includes('service.jsonl'), 'validated failure logs are retained for CI');
          const events = (await readFile(resolve(artifacts, 'service.jsonl'), 'utf8'))
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line));
          assert.ok(events.length > 0 && events.every((event) => typeof event.event === 'string'));
        }
      } finally {
        if (runner.exitCode === null && runner.signalCode === null) runner.kill('SIGKILL');
        if (servicePid) {
          try {
            process.kill(servicePid, 0);
            process.kill(servicePid, 'SIGKILL');
          } catch (error) {
            if (error.code !== 'ESRCH') throw error;
          }
        }
        await completed;
      }
    },
  );
}
