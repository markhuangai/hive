import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { existsSync } from 'node:fs';
import { hostname } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { parse } from './src/http.ts';
import { readWeb, workspaceCapabilities } from './src/tools.ts';

const caps = await workspaceCapabilities();
assert.deepEqual(caps, { files: true, shell: true });
const id = randomUUID();
const other = randomUUID();
const policy = {
  files: 'read_write',
  shell: 'sandboxed',
  commands: [],
  web: 'public_web',
  hosts: [],
};
async function call(path, body, signal) {
  const response = await new Promise((resolve, reject) => {
    const req = request(
      { socketPath: process.env.HIVE_TOOL_SOCKET, path, method: 'POST', signal, agent: false },
      resolve,
    );
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
  assert.equal(response.statusCode, 200);
  const result = await parse(response);
  return { ...result, text: Buffer.from(result.data ?? '', 'base64').toString() };
}
const run = (task, overrides = {}, signal) =>
  call('/run', { id, policy, task, seconds: 30, ...overrides }, signal);
const command = (command, ...args) => ({ tool: 'shell_run', command, args });
const script = (source) => command('sh', '-c', source);
const file = { tool: 'file_read', path: 'proof' };
const literal = { policy: { ...policy, shell: 'allowlisted', commands: [['echo', 'safe']] } };
try {
  assert.equal((await run(command('echo', 'safe', ';', 'pwd'), literal)).text, 'safe ; pwd\n');
  assert.equal((await run(command('echo', 'unsafe'), literal)).reason, 'command-denied');
  assert.equal((await run(script('echo unsafe'), literal)).reason, 'command-denied');
  assert.equal((await run(command('pwd'))).text, '/work\n');
  assert.equal((await run(command('ls'))).text, '');
  assert.equal(
    (
      await run(
        script(
          'test ! -e /etc && test ! -e /proc && test ! -e /run && test ! -e /scratch && test -z "$HIVE_TOOL_SOCKET" && echo proof > proof && cat proof',
        ),
      )
    ).text,
    'proof\n',
  );
  assert.equal((await run(file)).text, 'proof\n');
  assert.equal((await run(file, { id: other })).reason, 'not-found');
  assert.equal(
    (await run(script('cat proof'), { policy: { ...policy, files: 'read_only' } })).text,
    'proof\n',
  );
  assert.equal(
    (await run(script('echo changed > proof'), { policy: { ...policy, files: 'read_only' } }))
      .reason,
    'command-failed',
  );
  assert.equal(
    (await run(script('cat proof'), { policy: { ...policy, files: 'off' } })).reason,
    'command-failed',
  );
  assert.equal(
    (await run(command('echo', 'ready'), { policy: { ...policy, files: 'off' } })).text,
    'ready\n',
  );
  assert.equal((await run(script('exit 7'))).exitStatus, 7);
  assert.equal((await run(script('while true; do echo 1234567890; done'))).reason, 'size-limit');
  assert.equal(
    (await run(script('(sleep 2; echo late > stale-timeout) & wait'), { seconds: 1 })).reason,
    'timeout',
  );
  assert.equal((await run(script('(sleep 1; echo late > stale-exit) & exit 0'))).reason, 'ok');
  const controller = new AbortController();
  const cancelled = run(
    script('(echo started > started; while [ ! -f release ]; do sleep 0.1; done; echo late > stale-cancel) & wait'),
    {},
    controller.signal,
  );
  const aborted = assert.rejects(cancelled, { name: 'AbortError' });
  const deadline = AbortSignal.timeout(5000);
  try {
    while (!existsSync('/run/hive-tools/started')) await delay(25, undefined, { signal: deadline });
    await delay(1250, undefined, { signal: deadline });
  } finally {
    controller.abort();
    await aborted;
  }
  const resumed = Date.now();
  assert.equal((await run(file)).text, 'proof\n');
  assert.ok(Date.now() - resumed < 4000);
  assert.equal((await run({ ...file, path: 'started' })).text, 'started\n');
  const release = await run({ tool: 'file_write', path: 'release', data: '', fresh: true });
  assert.equal(release.reason, 'ok');
  await delay(1100);
  for (const path of ['stale-timeout', 'stale-exit', 'stale-cancel'])
    assert.equal((await run({ ...file, path })).reason, 'not-found');
  const pressure = `for i in 1 2 3 4 5 6; do /bin/busybox awk 'BEGIN {x="abcdefgh"; for(i=0;i<7;i++)x=x x; for(i=0;i<24000;i++)a[i]=x i; system("sleep 2")}' & done; wait`;
  assert.equal((await run(script(pressure))).reason, 'oom');
  assert.equal((await run(command('echo', 'recovered'))).text, 'recovered\n');
  await call('/release', { id });
  assert.equal((await run(file)).reason, 'not-found');
  console.log(
    'Isolated shell, file permissions, resource limits, process cleanup and OOM recovery passed',
  );
} finally {
  for (const workspace of [id, other]) await call('/release', { id: workspace });
}

const received = [];
const site = createServer((req, res) => {
  received.push(req.url);
  assert.equal(req.headers.authorization, undefined);
  assert.equal(req.headers.cookie, undefined);
  const address = site.address();
  const location = {
    '/private': 'http://127.0.0.1:' + address.port + '/forbidden',
    '/hosts': 'http://localhost:' + address.port + '/forbidden',
    '/loop': '/loop',
    '/next': '/ok',
  }[req.url];
  if (location) return res.writeHead(302, { location, 'set-cookie': 'fixture=ignored' }).end();
  if (req.url === '/large') return res.end(Buffer.alloc(65537));
  res.end('public text');
});
try {
  site.listen(0, '0.0.0.0');
  await once(site, 'listening');
  const port = site.address().port;
  const base = 'http://' + hostname() + ':' + port;
  const only = { ...policy, web: 'allowlist', hosts: [hostname()] };
  const read = (path, grant = policy) => readWeb(base + path, grant, AbortSignal.timeout(5000));
  assert.equal((await read('/next', only)).data?.toString(), 'public text');
  assert.equal((await read('/private')).reason, 'redirect-denied');
  assert.equal((await read('/hosts', only)).reason, 'redirect-denied');
  assert.equal((await read('/loop')).reason, 'redirect-limit');
  assert.equal((await read('/large')).reason, 'size-limit');
  assert.equal(
    (
      await readWeb(
        'http://mixed.invalid:' + port + '/forbidden',
        policy,
        AbortSignal.timeout(5000),
      )
    ).reason,
    'non-public-address',
  );
  assert.deepEqual(received, [
    '/next',
    '/ok',
    '/private',
    '/hosts',
    '/loop',
    '/loop',
    '/loop',
    '/loop',
    '/large',
  ]);
  console.log('Filtered public reads, mixed DNS, redirects and size limits passed');
} finally {
  site.close();
}
