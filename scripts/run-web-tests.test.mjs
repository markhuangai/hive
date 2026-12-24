import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { basename, dirname, join, resolve } from 'node:path';
import { readFile, readdir, mkdtemp, writeFile, glob, mkdir, symlink, copyFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { monitorProcess, stopProcesses } from '../web/e2e/live/process.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('service shutdown and collector drain each receive their own deadline', { timeout: 25_000 }, async () => {
  const service = spawn(process.execPath, ['-e', `
    process.on('SIGTERM', () => setTimeout(() => process.exit(0), 7000));
    process.stdout.write('ready\\n');
    setInterval(() => {}, 1000);
  `], { stdio: ['ignore', 'pipe', 'ignore'] });
  const collector = spawn(process.execPath, ['-e', `
    process.stdin.resume();
    process.stdin.on('end', () => setTimeout(() => process.exit(0), 4000));
  `], { stdio: ['pipe', 'ignore', 'ignore'] });
  const watchedService = monitorProcess(service, 'service');
  const watchedCollector = monitorProcess(collector, 'collector');
  const ready = new Promise((resolve, reject) => {
    service.stdout.once('data', resolve);
    service.once('error', reject);
  });
  service.stdout.pipe(collector.stdin);
  try {
    await ready;
    const results = await stopProcesses(watchedService, watchedCollector);
    assert.deepEqual(results.map((result) => result.status), ['fulfilled', 'fulfilled']);
  } finally {
    for (const child of [service, collector]) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    await Promise.all([watchedService.closed, watchedCollector.closed]);
  }
});

test('a missing collector reports its setup error and leaves no service child', { timeout: 20_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'hive-missing-collector-'));
  const result = spawnSync(process.execPath, [resolve(root, 'scripts/run-web-tests.mjs'), '--project', 'unit'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 15_000,
    env: { ...process.env, PATH: directory, TMPDIR: directory },
  });
  const survivors = [];
  for (const entry of await readdir('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const command = (await readFile(`/proc/${entry}/cmdline`, 'utf8')).split('\0');
      if (command[0] === resolve(root, 'server/target/release/hive') && command.some((arg) => arg.startsWith(directory))) {
        survivors.push(Number(entry));
      }
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error;
    }
  }
  for (const pid of survivors) {
    try { process.kill(pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /collector.*(?:ENOENT|not found)/i);
  assert.doesNotMatch(result.stderr, /Unhandled 'error' event/);
  assert.match(result.stdout, /Integration artifacts /);
  assert.deepEqual(survivors, []);
});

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
          'routing.test.ts',
          '-t',
          'parses board and ticket routes for the owner',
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

test('only a missing capture directory is optional and invalid artifacts cannot be retained', async () => {
  const { capturedLogs: readLogs } = await import('../web/e2e/live/process.ts');
  const capturedLogs = directory => readLogs(directory,join(root,'scripts/collect-logs.py'));
  const directory = await mkdtemp(join(tmpdir(), 'hive-capture-'));
  assert.deepEqual(await capturedLogs(join(directory, 'missing')), []);
  if (process.getuid?.() !== 0) {
    await chmod(directory,0);
    try { await assert.rejects(capturedLogs(directory), {code:'EACCES'}); }
    finally { await chmod(directory,0o700); }
  }
  const file = join(directory,'service.jsonl');
  await writeFile(file,'{}\n');
  await assert.rejects(capturedLogs(file), {code:'ENOTDIR'});
  await assert.rejects(capturedLogs(directory), /Invalid diagnostic/);
  await writeFile(file, '{"timestamp":"2026-01-01","event":"test","unexpected":"unsafe"}\n');
  await assert.rejects(capturedLogs(directory), /Invalid diagnostic/);
});

for (const helper of ['runner', 'fixture']) {
  for (const failure of ['missing', 'pipe', 'setup']) {
    test(`${helper} preserves ${failure} failure and completes teardown`, {timeout: 25000}, async () => {
      const home = await mkdtemp(join(tmpdir(),'hive-process-case-'));
      const web = join(home,'web');
      const binary = join(home,'server/target/release/hive');
      for (const dir of ['scripts','web/e2e/live','server/target/release','bin']) {
        await mkdir(join(home,dir),{recursive:true});
      }
      for (const file of ['web/package.json','scripts/run-web-tests.mjs','scripts/collect-logs.py','web/e2e/live/process.ts','web/e2e/live/service.ts']) {
        await copyFile(join(root,file),join(home,file));
      }
      await symlink(join(root,'web/node_modules'),join(web,'node_modules'));
      const hive=join(root,'server/target/release/hive');
      if (failure === 'setup') {
        // The wrapper itself is a regular file, so Hive cannot use it as a data directory.
        await writeFile(binary, `#!/bin/sh\nexec "${hive}" serve --data-dir "$0" --listen 127.0.0.1:0\n`, {mode:0o700});
      } else {
        await symlink(hive,binary);
      }
      if (failure === 'pipe') {
        await writeFile(join(home,'bin/python3'), '#!/bin/sh\nexec 0<&-\n/bin/sleep 0.2\nexit 23\n', {mode:0o700});
      }
      await writeFile(join(web,'setup.spec.ts'), `
        import {test} from './e2e/live/service';
        test('setup', async ({live})=>{ if (!live.url) throw new Error('no service'); });
      `);
      const args=helper==='runner' ? [join(home,'scripts/run-web-tests.mjs'),'--project','unit'] :
        [join(web,'node_modules/playwright/cli.js'),'test','setup.spec.ts','--reporter=list','--workers=1'];
      const result=spawnSync(process.execPath,args,{
        cwd:web,encoding:'utf8',timeout:20000,
        env:{...process.env, TMPDIR:home, PATH:failure==='setup'?process.env.PATH:join(home,'bin'), PLAYWRIGHT_NO_COPY_PROMPT:'1'},
      });
      assert.equal(result.error,undefined);
      assert.equal(result.status,1);
      const output=result.stdout+result.stderr;
      assert.doesNotMatch(output,/Unhandled 'error' event|shutdown timed out/);
      if (failure==='missing') assert.match(output,/collector.*ENOENT/i);
      if (failure==='pipe') assert.match(output,/EPIPE|collector exited|ECONNRESET/i);
      if (failure==='setup') {
        assert.match(output,/Hive exited before readiness/);
        const pattern=helper==='runner'?'integration-service/**/service.jsonl':'**/attachments/service-log-*';
        const captures=[];
        for await(const file of glob(pattern,{cwd:join(web,'test-results')})) captures.push(file);
        assert.equal(captures.length,1);
        const lines=(await readFile(join(web,'test-results',captures[0]),'utf8')).trim().split('\n');
        assert.ok(lines.some(line=>JSON.parse(line).level==='ERROR'));
      }
    });
  }
}
