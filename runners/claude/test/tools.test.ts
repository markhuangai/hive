import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { link, mkdir, mkdtempDisposable, readdir, symlink, writeFile } from 'node:fs/promises';
import { createServer, request, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { start } from '../src/contract.ts';
import { parse } from '../src/http.ts';
import { off, permitted, workspaceResult, type Task, type ToolPolicy } from '../src/tool-policy.ts';
import { readWeb } from '../src/tools.ts';

test('a bounded workspace grant travels with the assigned Hive tool inventory', () => {
  const inventory = start.pick({ tools: true, toolPolicy: true });
  const tools = ['ticket_read', 'file_read', 'file_write'];
  const toolPolicy = { ...off, files: 'read_write' };
  assert.deepEqual(inventory.parse({ tools, toolPolicy }), { tools, toolPolicy });
  assert.deepEqual(inventory.parse({ tools: ['ticket_read'] }).toolPolicy, off);
  for (const invalid of [
    { ...off, root: '/' },
    { ...off, shell: 'allowlisted' },
    { ...off, web: 'allowlist' },
  ])
    assert.equal(inventory.safeParse({ tools, toolPolicy: invalid }).success, false);
  assert.equal(inventory.safeParse({ tools: ['Bash'] }).success, false);
});

test('only configured literal shell prefixes and fixed executable names are accepted', () => {
  const policy: ToolPolicy = { ...off, shell: 'allowlisted', commands: [['echo', 'safe']] };
  assert.ok(permitted(policy, { command: 'echo', args: ['safe', ';', 'cat'] }));
  for (const [command, ...args] of [
    ['echo'],
    ['echo', 'safely'],
    ['echo', 'safe', '\0'],
    ['sh', '-c', 'echo'],
    ['/bin/echo', 'safe'],
  ])
    assert.equal(permitted(policy, { command: command!, args }), false);
  assert.equal(
    permitted({ ...off, shell: 'sandboxed' }, { command: 'sh', args: ['-c', 'echo'] }),
    true,
  );
  assert.equal(permitted({ ...off, shell: 'sandboxed' }, { command: 'sh', args: ['-i'] }), false);
});

test('the diagnostic collector reads every workspace startup record across restarts', async (t) => {
  const dir = await mkdtempDisposable(join(tmpdir(), 'hive-tool-log-'));
  t.after(() => dir.remove());
  const root = join(dir.path, 'scratch');
  await mkdir(root, { mode: 0o700 });
  let input = '';
  for (let run = 0; run < 2; run++) {
    const child = spawn(process.execPath, ['src/workspace.ts'], {
      env: {
        HIVE_TOOL_MODE: 'files',
        HIVE_WORKSPACE_ROOT: root,
        HIVE_TOOL_SOCKET: join(dir.path, 'tools.sock'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const closed = once(child, 'close');
    for (const stream of [child.stdout, child.stderr])
      stream.on('data', (chunk) => {
        input += chunk;
      });
    await Promise.race([
      once(child.stdout, 'data'),
      closed.then(() => assert.fail('Workspace exited early')),
    ]);
    child.kill('SIGTERM');
    await closed;
    assert.equal(child.exitCode, 0);
  }
  const failed = spawnSync(process.execPath, ['src/workspace.ts'], {
    env: { HIVE_TOOL_MODE: 'files', HIVE_WORKSPACE_ROOT: dir.path },
    encoding: 'utf8',
  });
  assert.equal(failed.status, 1);
  input += failed.stdout + failed.stderr;
  const collector = '../../scripts/collect-logs.py';
  const capture = join(dir.path, 'capture');
  const write = spawnSync('python3', [collector, capture], { input, encoding: 'utf8' });
  assert.equal(write.status, 0, write.stderr);
  const read = spawnSync('python3', [collector, '--read', capture], { encoding: 'utf8' });
  assert.equal(read.status, 0, read.stderr);
  const events = read.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(events.length, 3);
  assert.equal(new Set(events.map((event) => event.instanceId)).size, 3);
  assert.deepEqual(
    events.map(({ event, level }) => [event, level]),
    [
      ['workspace.ready', 'INFO'],
      ['workspace.ready', 'INFO'],
      ['workspace.start', 'ERROR'],
    ],
  );
  assert.equal(events[2].reason, 'workspace-occupied');
  assert.ok(!input.includes(dir.path));
  const { instances } = JSON.parse(read.stderr);
  for (const event of events) {
    assert.equal(event.shell, false);
    assert.equal(event.sequence, 1);
    assert.equal(new Date(event.timestamp).toISOString(), event.timestamp);
    assert.deepEqual(instances[event.instanceId], { firstSequence: 1, gaps: [], truncated: false });
  }
});

test('file service confines each attempt, rejects links and releases all scratch', async (t) => {
  const dir = await mkdtempDisposable(join(tmpdir(), 'hive-files-'));
  const root = join(dir.path, 'scratch');
  const socketPath = join(dir.path, 'tools.sock');
  await mkdir(root, { mode: 0o700 });
  const child = spawn(process.execPath, ['src/workspace.ts'], {
    env: { HIVE_TOOL_MODE: 'files', HIVE_WORKSPACE_ROOT: root, HIVE_TOOL_SOCKET: socketPath },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) {
      const closed = once(child, 'close');
      child.kill('SIGTERM');
      await closed;
    }
    await dir.remove();
    assert.equal(child.exitCode, 0);
  });
  await Promise.race([
    once(child.stdout, 'data'),
    once(child, 'exit').then(() => assert.fail('Workspace exited early')),
  ]);
  const id = randomUUID(),
    other = randomUUID();
  const write: ToolPolicy = { ...off, files: 'read_write' };
  const read: ToolPolicy = { ...off, files: 'read_only' };
  async function call(path: string, body: object) {
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = request({ method: 'POST', socketPath, path, agent: false }, resolve);
      req.on('error', reject);
      req.end(JSON.stringify(body));
    });
    assert.equal(response.statusCode, 200);
    return workspaceResult.parse(await parse(response));
  }
  const run = (task: Task, policy = write, attempt = id) =>
    call('/run', { id: attempt, task, policy, seconds: 20 });
  const path = 'dir/report.txt';
  const data = Buffer.from([0, 1, 255]).toString('base64');
  const save: Task = { tool: 'file_write', path, data, fresh: true };
  const load: Task = { tool: 'file_read', path };
  assert.equal((await run(save, read)).reason, 'files-denied');
  assert.equal((await run(load, off)).reason, 'files-denied');
  assert.equal((await run(save)).reason, 'ok');
  assert.equal((await run(save)).reason, 'file-exists');
  assert.equal((await run(load, read)).data, data);
  assert.equal((await run(load, read, other)).reason, 'not-found');
  for (const bad of [
    '',
    '/report',
    '../report',
    'dir/../report',
    './report',
    'dir//report',
    'dir\\report',
    'a\0b',
    'a/'.repeat(33) + 'b',
  ]) {
    assert.equal((await run({ ...save, path: bad })).reason, 'path-escape');
  }
  assert.equal(
    (await run({ tool: 'shell_run', command: 'echo', args: [] }, { ...off, shell: 'sandboxed' }))
      .reason,
    'command-denied',
  );
  const outside = join(dir.path, 'outside');
  await writeFile(outside, 'outside');
  await symlink(outside, join(root, id, 'work', 'symbolic'));
  assert.equal((await run({ ...load, path: 'symbolic' })).reason, 'unsafe-file');
  await link(outside, join(root, other, 'work', 'hard'));
  assert.equal((await run({ ...load, path: 'hard' }, read, other)).reason, 'unsafe-file');
  for (const attempt of [id, other])
    assert.equal((await call('/release', { id: attempt })).reason, 'ok');
  assert.deepEqual(await readdir(root), []);
});

test('web reads block disallowed hosts, local DNS and nonpublic literals before sending any traffic', async (t) => {
  let connections = 0;
  const server = createServer((_, res) => res.end('unexpected'));
  server.on('connection', () => {
    connections++;
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
  });
  const bind = server.address();
  assert.ok(bind && typeof bind === 'object');
  const policy: ToolPolicy = { ...off, web: 'public_web' };
  const check = (url: string, p = policy) => readWeb(url, p, AbortSignal.timeout(2000));
  for (const host of [
    '127.0.0.1',
    '2130706433',
    'localhost',
    '[::1]',
    '[::ffff:127.0.0.1]',
    '0.0.0.0',
    '169.254.169.254',
    '192.168.0.1',
    '10.0.0.1',
    '172.16.0.1',
    '[fc00::1]',
    '[fe80::10]',
    '192.0.2.1',
    '198.18.0.1',
  ]) {
    const result = await check('http://' + host + ':' + bind.port);
    assert.equal(result.reason, 'non-public-address', host);
    assert.equal(result.addressClass, 'non-public');
  }
  for (const url of ['http://user@localhost', 'file:///etc', 'ftp://localhost', 'invalid'])
    assert.equal((await check(url)).reason, 'invalid-url');
  assert.equal((await check('https://localhost', off)).reason, 'web-denied');
  assert.equal(
    (
      await check('https://sub.example.com', {
        ...policy,
        web: 'allowlist',
        hosts: ['example.com'],
      })
    ).reason,
    'host-not-allowed',
  );
  assert.equal(connections, 0);
});
