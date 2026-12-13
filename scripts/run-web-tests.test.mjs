import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { basename, dirname, resolve } from 'node:path';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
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
