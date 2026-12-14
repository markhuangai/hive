import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  link,
  mkdir,
  mkdtempDisposable,
  readdir,
  rename,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer, request, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { gateway } from '../src/gateway.ts';
import { start } from '../src/contract.ts';
import { localTool } from '../src/local-tool.ts';
import { parse } from '../src/http.ts';
import { off, permitted, workspaceResult, type Task, type ToolPolicy } from '../src/tool-policy.ts';
import { workspaceCapabilities, readWeb } from '../src/tools.ts';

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

test('effective command policies accept intersections across six bounded grants', () => {
  for (const count of [62, 192, 193]) {
    const commands = Array.from({ length: count }, (_, i) => ['echo', String(i)]);
    const policy = { ...off, shell: 'allowlisted', commands };
    assert.equal(start.shape.toolPolicy.safeParse(policy).success, count <= 192);
  }
});

async function fileService(t: TestContext, option?: 'short-write' | 'short-root-space') {
  const limited = option === 'short-write';
  const dir = await mkdtempDisposable(join(tmpdir(), 'hive-files-'));
  let root = join(dir.path, 'scratch');
  if (option === 'short-root-space') {
    // Leave room for the attempt UUID but not its work subdirectory on Linux.
    while (Buffer.byteLength(root) < 4055)
      root = join(root, 'd'.repeat(Math.min(200, 4057 - Buffer.byteLength(root))));
  }
  const socketPath = join(dir.path, 'tools.sock');
  await mkdir(root, { mode: 0o700, recursive: true });
  const child = spawn(
    limited ? '/bin/bash' : process.execPath,
    limited
      ? ['-c', 'trap "" XFSZ; ulimit -f 1; exec "$1" src/workspace.ts', 'fixture', process.execPath]
      : ['src/workspace.ts'],
    {
      env: { HIVE_TOOL_MODE: 'files', HIVE_WORKSPACE_ROOT: root, HIVE_TOOL_SOCKET: socketPath },
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  );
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
    return workspaceResult.parse(await parse(response, 12 * 1024 * 1024));
  }
  const run = (task: Task, policy = write, attempt = id) =>
    call('/run', { id: attempt, task, policy, seconds: 20 });
  return { root, socketPath, id, other, write, read, run, call };
}

function useSocket(t: TestContext, path: string) {
  const previous = process.env.HIVE_TOOL_SOCKET;
  t.after(() => {
    if (previous === undefined) delete process.env.HIVE_TOOL_SOCKET;
    else process.env.HIVE_TOOL_SOCKET = previous;
  });
  process.env.HIVE_TOOL_SOCKET = path;
}

test('local tools report transfer failures and uncertain write receipts separately from denials', async (t) => {
  const { socketPath, id, run, write } = await fileService(t);
  useSocket(t, socketPath);
  const socket = socketPath + '-host';
  const job = start.parse({
    attemptId: id,
    operationId: randomUUID(),
    installationId: randomUUID(),
    agentId: randomUUID(),
    ticketKey: 'NS-1',
    actionId: randomUUID(),
    actionKind: 'work',
    claimId: randomUUID(),
    model: 'test',
    effort: null,
    slot: 1,
    generation: 1,
    maxTurns: 1,
    seconds: 10,
    budget: 1,
    tools: ['attachment_copy', 'file_write'],
    toolPolicy: write,
    prompt: 'Write',
    token: randomUUID(),
    connectionId: randomUUID(),
    destinationRevision: 1,
    keyId: randomUUID(),
    keyVersion: 1,
  });
  // Each of six intersecting policies permits echo and adds 31 distinct narrow prefixes.
  const policy = {
    ...write,
    shell: 'allowlisted',
    commands: [
      ['echo'],
      ...Array.from({ length: 6 * 31 }, (_, i) => [
        'echo',
        String(i),
        ...Array(14).fill('"'.repeat(256)),
      ]),
    ],
  };
  assert.ok(JSON.stringify(policy).length > 1024 * 1024);
  let status = 403;
  const host = createServer(async (req, res) => {
    const body = await parse(req);
    if (
      req.url === '/v1/tool' &&
      body &&
      typeof body === 'object' &&
      'stage' in body &&
      body.stage === 'start' &&
      status === 503
    )
      return res.end(JSON.stringify({ decision: 'allow', reason: 'authorized', policy }));
    res.writeHead(status).end();
  });
  host.listen(socket);
  await once(host, 'listening');
  t.after(() => {
    host.close();
  });
  const call = async (name: string, input: object) =>
    (await localTool(socket, job, AbortSignal.timeout(3000), name, input)).content[0]?.text;
  const input = { path: 'report', content: 'saved' };
  assert.equal(await call('file_write', input), 'tool-denied');
  status = 503;
  const reason = await call('file_write', input);
  assert.equal(
    (await run({ tool: 'file_read', path: input.path })).data,
    Buffer.from(input.content).toString('base64'),
  );
  const bridge = await gateway(socket, job, undefined, AbortSignal.timeout(10000));
  t.after(() => bridge.close());
  const large = { path: 'large', content: 'a'.repeat(1024 * 1024) };
  assert.ok(bridge.authorize('file_write', large));
  const response = await fetch(bridge.url + '/mcp', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + bridge.mcpToken },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'file_write', arguments: large },
    }),
  });
  assert.equal(response.status, 200);
  await response.text();
  const saved = await run({ tool: 'file_read', path: large.path });
  assert.ok(saved.data === Buffer.from(large.content).toString('base64'));
  const statuses = [401, 403, 404, 409, 413, 422, 500];
  const reasons = [];
  for (status of statuses)
    reasons.push(await call('attachment_copy', { attachmentId: randomUUID(), path: 'copy' }));
  assert.deepEqual(
    [reason, ...reasons],
    [
      'tool-unconfirmed',
      'attachment-denied',
      'attachment-denied',
      'not-found',
      'operation-id-conflict',
      'attachment-limit',
      'invalid-input',
      'tool-unconfirmed',
    ],
  );
});

test('discovery withdraws capabilities while the workspace is unavailable and recovers', async (t) => {
  const { socketPath } = await fileService(t);
  useSocket(t, socketPath + '-missing');
  assert.deepEqual(await workspaceCapabilities(), { files: false, shell: false });
  process.env.HIVE_TOOL_SOCKET = socketPath;
  assert.deepEqual(await workspaceCapabilities(), { files: true, shell: false });
});

test('failed writes preserve the old file and leave no partial copies', async (t) => {
  const { root, id, run } = await fileService(t, 'short-write');
  const save = {
    tool: 'file_write',
    path: 'report',
    data: Buffer.from('original').toString('base64'),
    fresh: false,
  } as const;
  assert.equal((await run(save)).reason, 'ok');
  const data = Buffer.alloc(4096).toString('base64');
  assert.notEqual((await run({ ...save, data })).reason, 'ok');
  assert.notEqual((await run({ ...save, path: 'copy', data, fresh: true })).reason, 'ok');
  assert.equal((await run({ tool: 'file_read', path: save.path })).data, save.data);
  assert.deepEqual(await readdir(join(root, id, 'work')), ['report']);
});

test('an incomplete workspace setup leaves no attempt directory', async (t) => {
  const { root, run } = await fileService(t, 'short-root-space');
  assert.equal((await run({ tool: 'file_read', path: 'missing' })).reason, 'workspace-unavailable');
  assert.deepEqual(await readdir(root), []);
});

test('releasing a long directory tree preserves other active workspaces', async (t) => {
  const { root, id, other, write, run, call } = await fileService(t);
  const data = Buffer.from('other').toString('base64');
  assert.equal(
    (await run({ tool: 'file_write', path: 'keep', data, fresh: true }, write, other)).reason,
    'ok',
  );
  assert.equal((await run({ tool: 'file_read', path: 'missing' })).reason, 'not-found');
  const work = join(root, id, 'work');
  const parent = join(work, ...Array(12).fill('a'.repeat(200)));
  const branch = join(parent, 'branch');
  const source = join(work, 'source');
  await mkdir(parent, { recursive: true });
  await mkdir(join(source, ...Array(9).fill('b'.repeat(200))), { recursive: true });
  await rename(source, branch);
  try {
    assert.equal((await call('/release', { id })).reason, 'ok');
  } finally {
    if ((await readdir(root)).includes(id)) await rename(branch, source);
  }
  assert.deepEqual(await readdir(root), [other]);
  assert.equal((await run({ tool: 'file_read', path: 'keep' }, write, other)).data, data);
});

test('a disconnected caller still releases its workspace after queued work', async (t) => {
  const { run, id, socketPath, root } = await fileService(t);
  await run({ tool: 'file_read', path: 'missing' });
  const post = (path: string) => request({ socketPath, path, method: 'POST', agent: false });
  const barrier = async () => {
    const status = request({ socketPath, path: '/status', agent: false });
    const response = once(status, 'response');
    status.end();
    const [res] = await response;
    res.resume();
  };
  const pending = post('/run');
  pending.write(' ');
  await barrier();
  const release = post('/release');
  release.on('error', (error: NodeJS.ErrnoException) => assert.equal(error.code, 'ECONNRESET'));
  release.end(JSON.stringify({ id }));
  await barrier();
  release.destroy();
  await once(release, 'close').catch((error: NodeJS.ErrnoException) =>
    assert.equal(error.code, 'ECONNRESET'),
  );
  await barrier();
  const finished = once(pending, 'response');
  pending.end('{}');
  (await finished)[0].resume();
  await run({ tool: 'file_read', path: 'missing' }, off, randomUUID());
  assert.ok(!(await readdir(root)).includes(id));
});

test('quota rejects new writes without clearing earlier copies and permits replacements', async (t) => {
  const { run } = await fileService(t);
  const save = {
    tool: 'file_write',
    path: '0',
    data: Buffer.alloc(8 * 1024 * 1024).toString('base64'),
    fresh: true,
  } as const;
  for (let i = 0; i < 4; i++) assert.equal((await run({ ...save, path: String(i) })).reason, 'ok');
  const data = Buffer.from('x').toString('base64');
  for (const fresh of [true, false]) {
    assert.equal((await run({ ...save, path: 'nested/over', data, fresh })).reason, 'size-limit');
    assert.equal((await run({ ...save, data })).reason, 'file-exists');
  }
  assert.equal((await run({ ...save, data, fresh: false })).reason, 'ok');
  assert.equal((await run({ tool: 'file_read', path: '0' })).data, data);
});

test('file service confines each attempt, rejects links and releases all scratch', async (t) => {
  const { root, id, other, read, run, call } = await fileService(t);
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
  const outside = join(root, '..', 'outside');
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
