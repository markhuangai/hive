import { attempts } from '../src/attempts.ts';
import { execute } from '../src/sdk.ts';
import { claudeChunks, gateway } from '../src/gateway.ts';
import { loadVault } from '../src/vault.ts';
import type { Start } from '../src/contract.ts';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { buffer } from 'node:stream/consumers';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { createServer, request } from 'node:http';
import { read } from '../src/http.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CompactEncrypt, importSPKI } from 'jose';

async function setup(t: TestContext, withProvider = false, noRetries = false) {
  const dir = mkdtempSync(join(tmpdir(), 'hive-runner-'));
  const service = randomBytes(32).toString('base64url');
  const key = randomBytes(32).toString('base64url');
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const recovery = join(dir, 'recovery.pem');
  const secret = join(dir, 'service');
  writeFileSync(recovery, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
  writeFileSync(secret, service + '\n', { mode: 0o600 });
  const provider = withProvider
    ? spawn(process.execPath, ['test/provider.ts', dir], { stdio: ['ignore', 'pipe', 'ignore'] })
    : null;
  const baseUrl = provider ? String((await once(provider.stdout, 'data'))[0]).trim() : '';
  writeFileSync(join(dir, 'expected-key'), key, { mode: 0o600 });
  let log = '';
  function boot() {
    const child = spawn(process.execPath, ['src/main.ts'], {
      env: {
        PATH: process.env.PATH,
        ...(noRetries ? { HIVE_PROVIDER_RETRIES: '0' } : {}),
        ...(provider ? { NODE_EXTRA_CA_CERTS: join(dir, 'ca.pem') } : {}),
        HIVE_SOCKET_DIR: dir,
        HIVE_RECOVERY_KEY_FILE: recovery,
        HIVE_SERVICE_KEY_FILE: secret,
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    child.stderr.on('data', (data) => {
      log += data;
    });
    return child;
  }
  let child = boot();
  const extra: ChildProcess[] = [];
  t.after(async () => {
    for (const process of extra) {
      if (process.exitCode === null && !process.signalCode) {
        const stopped = once(process, 'exit');
        process.kill();
        await stopped;
      }
    }
    if (child.exitCode === null && !child.signalCode) {
      const stopped = once(child, 'exit');
      child.kill();
      const timer = setTimeout(() => child.kill('SIGKILL'), 4000);
      await stopped;
      clearTimeout(timer);
    }
    if (provider && provider.exitCode === null) {
      const stopped = once(provider, 'exit');
      provider.kill();
      await stopped;
    }
    rmSync(dir, { recursive: true });
    assert.equal(child.exitCode, 0);
    assert.ok(!log.includes(key) && !log.includes(service) && !log.includes('PRIVATE KEY'));
  });
  function call(path: string, body?: unknown, bearer = service) {
    return new Promise<{ status: number; data: Record<string, unknown> }>((resolve, reject) => {
      const req = request(
        {
          socketPath: join(dir, 'runner.sock'),
          path,
          method: body ? 'POST' : 'GET',
          headers: { authorization: 'Bearer ' + bearer, 'content-type': 'application/json' },
        },
        (res) => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', (part) => {
            text += part;
          });
          res.on('end', () => resolve({ status: res.statusCode!, data: JSON.parse(text) }));
        },
      );
      req.on('error', reject);
      req.end(body ? JSON.stringify(body) : undefined);
    });
  }
  async function ready() {
    let status;
    for (let i = 0; i < 200; i++) {
      if (child.exitCode !== null) assert.fail('Runner failed to start');
      try {
        status = await call('/v1/status');
        break;
      } catch (error) {
        if (!['ENOENT', 'ECONNREFUSED'].includes((error as NodeJS.ErrnoException).code ?? ''))
          throw error;
      }
      await delay(20);
    }
    assert.equal(status?.status, 200);
    return status;
  }
  const status = await ready();
  async function replace(crash = false) {
    const stopped = once(child, 'exit');
    child.kill(crash ? 'SIGKILL' : 'SIGTERM');
    await stopped;
    if (!crash) assert.equal(child.exitCode, 0);
    child = boot();
    assert.notEqual((await ready()).data.instanceId, status.data.instanceId);
  }
  function workers() {
    const data = readFileSync(
      '/proc/' + child.pid + '/task/' + child.pid + '/children',
      'utf8',
    ).trim();
    return data ? data.split(/\s+/) : [];
  }
  const publicKey = await importSPKI(String(status.data.publicKey), 'RSA-OAEP-256');
  const context = {
    vaultId: randomUUID(),
    companyId: randomUUID(),
    secretId: randomUUID(),
    privateOwner: null,
    version: 1,
    operationId: randomUUID(),
    recoveryKeyId: String(status.data.keyId),
  };
  async function seal(value: string, overrides: object = {}) {
    return new CompactEncrypt(new TextEncoder().encode(value))
      .setProtectedHeader({
        alg: 'RSA-OAEP-256',
        enc: 'A256GCM',
        kid: context.recoveryKeyId,
        hive: { ...context, ...overrides },
      })
      .encrypt(publicKey);
  }
  return { call, context, seal, key, dir, baseUrl, extra, replace, workers, logs: () => log, boot };
}

test('private runner authenticates and binds proof to the installation, operation and encrypted candidate', async (t) => {
  const { call, context, seal, key } = await setup(t);
  assert.equal((await call('/v1/status', undefined, 'invalid')).status, 401);
  const ciphertext = await seal(key);
  const installationId = randomUUID();
  const candidate = { context, ciphertext, installationId };
  const response = await call('/v1/validate', candidate);
  assert.equal(response.status, 200);
  assert.deepEqual(response.data, {
    digest: createHash('sha256').update(ciphertext).digest('hex'),
    operationId: context.operationId,
    installationId,
  });
  for (const changes of [
    { version: 2 },
    { privateOwner: randomUUID() },
    { operationId: randomUUID() },
    { secretId: randomUUID() },
    { vaultId: randomUUID() },
    { companyId: randomUUID() },
    { recoveryKeyId: '0'.repeat(64) },
  ]) {
    assert.equal(
      (await call('/v1/validate', { ...candidate, context: { ...context, ...changes } })).status,
      422,
    );
  }
  for (const invalid of [ciphertext.slice(0, -3), await seal(''), await seal(key + '\n')]) {
    assert.equal((await call('/v1/validate', { ...candidate, ciphertext: invalid })).status, 422);
  }
});

test('a model lookup sends one HTTPS request with the approved prefix, rejects redirects and never follows them', async (t) => {
  const { call, context, key, seal, baseUrl, dir } = await setup(t, true);
  const script = join(dir, 'script.json');
  writeFileSync(
    script,
    JSON.stringify([{}, { status: 307, location: baseUrl + '/other' }, { status: 503 }]),
  );
  const input = {
    baseUrl: baseUrl + '/prefix/',
    model: 'model-a',
    context,
    ciphertext: await seal(key),
    operationId: randomUUID(),
    agentId: randomUUID(),
    connectionId: randomUUID(),
    destinationRevision: 1,
  };
  const lookup = (overrides: object = {}) => call('/v1/model', { ...input, ...overrides });
  const res = await lookup();
  assert.equal(res.status, 200);
  assert.deepEqual(res.data, { levels: ['low', 'medium', 'high', 'xhigh', 'max'] });
  assert.equal((await lookup()).status, 502);
  assert.equal((await lookup()).status, 502);
  for (const url of [
    baseUrl + '?',
    baseUrl + '#fragment',
    baseUrl.replace('https:', 'http:'),
    baseUrl.replace('://', '://user@'),
  ]) {
    assert.equal((await lookup({ baseUrl: url })).status, 422);
  }
  assert.equal((await lookup({ context: { ...context, version: 2 } })).status, 422);
  assert.equal((await lookup({ model: '..' })).status, 422);
  const sends = readFileSync(join(dir, 'requests.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    sends,
    Array(3).fill({
      path: '/prefix/v1/models/model-a',
      model: 'model-a',
      effort: null,
      tools: [],
      keyMatched: true,
    }),
  );
});

function assignment(): Start {
  return {
    provider: 'claude',
    price: null,
    toolPolicy: { files: 'off', web: 'off', hosts: [], shell: 'off', commands: [] },
    attemptId: randomUUID(),
    operationId: randomUUID(),
    installationId: randomUUID(),
    agentId: 'agent-' + randomUUID(),
    ticketKey: 'NS-1',
    actionId: randomUUID(),
    actionKind: 'assignment',
    claimId: randomUUID(),
    slot: 1,
    generation: 1,
    model: 'claude-sonnet-4-6',
    effort: 'high',
    maxTurns: 2,
    seconds: 20,
    budget: 1,
    tools: ['ticket_read'],
    prompt: randomUUID(),
    token: randomBytes(32).toString('base64url'),
    connectionId: randomUUID(),
    destinationRevision: 1,
    keyId: randomUUID(),
    keyVersion: 1,
  };
}

for (const endpoint of ['/v1/start', '/v1/reserve']) {
  test(endpoint + ' accepts a ticket prompt larger than one MiB', async (t) => {
    const { call } = await setup(t);
    const job = {
      ...assignment(),
      prompt: 'x'.repeat(1024 * 1024),
      ...(endpoint === '/v1/reserve' ? { instance: randomUUID(), runnerId: randomUUID() } : {}),
    };
    assert.equal((await call(endpoint, job)).status, 200);
  });
}

test('the host reserves remote inference once and refuses a changed assignment', async (t) => {
  const { call } = await setup(t);
  const job = { ...assignment(), instance: randomUUID(), runnerId: randomUUID() };
  assert.equal((await call('/v1/reserve', job)).status, 200);
  assert.equal((await call('/v1/reserve', job)).status, 200);
  assert.equal((await call('/v1/reserve', { ...job, model: 'other' })).status, 409);
  assert.equal((await call('/v1/status')).data.workspace, false);
});

test('runner health probe requires a live socket and matching service credential', async (t) => {
  const { dir } = await setup(t);
  const probe = (socket: string, file: string) =>
    spawnSync(process.execPath, ['src/health.ts'], {
      env: { HIVE_SOCKET_DIR: socket, HIVE_SERVICE_KEY_FILE: join(dir, file) },
      timeout: 5000,
      stdio: 'ignore',
    }).status;
  assert.equal(probe(dir, 'service'), 0);
  assert.equal(probe(dir, 'expected-key'), 1);
  assert.equal(probe(join(dir, 'offline'), 'service'), 1);
});

test('runner evicts the oldest exit even when the oldest launch finishes last', async (t) => {
  const { dir } = await setup(t);
  const socket = join(dir, 'hive.sock');
  const listener = createServer();
  listener.listen(socket);
  await once(listener, 'listening');
  const jobs = attempts(socket, loadVault(join(dir, 'recovery.pem')), 2);
  t.after(() => {
    jobs.close();
    listener.close();
    listener.closeAllConnections();
  });
  const first = assignment();
  const second = assignment();
  const third = assignment();
  for (const job of [first, second]) {
    const received = once(listener, 'request');
    assert.equal(jobs.begin(job), 'running');
    await received;
  }
  assert.equal(jobs.begin(third), 'full');
  for (const job of [second, first]) {
    jobs.stop(job.attemptId);
    for (let i = 0; i < 100 && jobs.status(job.attemptId).status !== 'exited'; i++) await delay(10);
    assert.equal(jobs.status(job.attemptId).status, 'exited');
  }
  assert.equal(jobs.begin(third), 'running');
  assert.equal(jobs.status(first.attemptId).status, 'exited');
  assert.equal(jobs.status(second.attemptId).status, 'unknown');
});

test('a missing launch decision never starts the SDK or creates a second execution', async (t) => {
  const { call, dir } = await setup(t, true);
  const start = assignment();
  const status = '/v1/status/' + start.attemptId;
  assert.deepEqual((await call(status)).data, { status: 'unknown', events: [] });
  for (const invalid of [
    { tools: ['Bash'] },
    { maxTurns: 0 },
    { budget: -1 },
    { effort: 'none' },
    { seconds: 0 },
  ]) {
    assert.equal((await call('/v1/start', { ...start, ...invalid })).status, 422);
  }
  const accepted = await Promise.all([call('/v1/start', start), call('/v1/start', start)]);
  assert.deepEqual(
    accepted.map((x) => x.status),
    [200, 200],
  );
  assert.equal((await call('/v1/start', { ...start, model: 'another-model' })).status, 409);
  let final;
  for (let i = 0; i < 100; i++) {
    final = await call(status);
    if (final.data.status === 'exited') break;
    await delay(25);
  }
  assert.equal(final?.data.status, 'exited');
  const events = final.data.events as { sequence: number; kind: string; reason: string }[];
  assert.deepEqual(
    events.map((e) => [e.sequence, e.kind]),
    [
      [1, 'failure'],
      [2, 'exit'],
    ],
  );
  assert.equal(events[0]?.reason, 'launch-unconfirmed');
  assert.deepEqual((await call('/v1/start', start)).data, { status: 'exited' });
  assert.deepEqual((await call('/v1/cancel', { attemptId: start.attemptId })).data, {
    status: 'exited',
  });
  assert.deepEqual((await call(status)).data, final.data);
  assert.equal(readFileSync(join(dir, 'requests.jsonl'), 'utf8'), '');
});

test('gateway rejects a changed model, missing effort, a default override, extra tools and arbitrary endpoints before authorization', async (t) => {
  const { dir } = await setup(t);
  const vault = loadVault(join(dir, 'recovery.pem'));
  const start = assignment();
  for (const [effort, body] of [
    ['high', { model: 'changed', output_config: { effort: 'high' } }],
    ['high', {}],
    [null, { output_config: { effort: 'low' } }],
    [null, { tools: [{ name: 'Bash' }] }],
    [null, { tools: [{ name: 'mcp__hive__ticket_read', type: 'web_search_20250305' }] }],
    [null, { mcp_servers: [{ url: 'https://example.org/' }] }],
  ] as const) {
    const controller = new AbortController();
    const bridge = await gateway(
      join(dir, 'hive.sock'),
      { ...start, effort },
      vault,
      controller.signal,
    );
    try {
      const headers = { 'x-api-key': bridge.apiKey, 'content-type': 'application/json' };
      const send = (path: string, auth = headers) =>
        fetch(bridge.url + path, {
          method: 'POST',
          headers: auth,
          body: JSON.stringify({
            model: start.model,
            tools: [{ name: 'mcp__hive__ticket_read' }],
            ...body,
          }),
        });
      assert.equal(
        (await send('/v1/messages', { 'x-api-key': 'invalid', 'content-type': 'application/json' }))
          .status,
        401,
      );
      assert.equal((await send('/v1/other')).status, 404);
      assert.equal((await send('/v1/messages')).status, 400);
      assert.match(
        bridge.failure() ?? '',
        /^(unexpected-model|unexpected-effort|unexpected-tools)$/,
      );
    } finally {
      bridge.close();
    }
  }
});

test(
  'the native SDK stops before inference when Hive MCP cannot provide the assigned tools',
  { timeout: 15000 },
  async (t) => {
    const { dir } = await setup(t, true);
    const vault = loadVault(join(dir, 'recovery.pem'));
    const controller = new AbortController();
    await assert.rejects(
      execute(join(dir, 'hive.sock'), assignment(), vault, controller),
      (error) => error instanceof Error && error.message === 'mcp-unavailable',
    );
    assert.equal(readFileSync(join(dir, 'requests.jsonl'), 'utf8'), '');
  },
);

type Pause = 'before delivery' | 'after commit' | 'lost receipt';

async function pauseTool(t: TestContext, dir: string, when: Pause) {
  const core = mkdtempSync(join(dir, 'core-'));
  symlinkSync(join(dir, 'runner.sock'), join(core, 'runner.sock'));
  const paused = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const received = Promise.withResolvers<number>();
  const relay = createServer(async (req, res) => {
    const body = await read(req);
    if (
      when === 'lost receipt' &&
      req.url === '/v1/tool' &&
      JSON.parse(body.toString()).stage === 'result'
    ) {
      res.writeHead(503).end();
      return;
    }
    const call =
      req.url === '/mcp' &&
      req.method === 'POST' &&
      JSON.parse(body.toString()).method === 'tools/call';
    if (call && when === 'before delivery') {
      paused.resolve();
      await resume.promise;
    }
    const upstream = request(
      {
        socketPath: join(core, 'hive.sock'),
        path: req.url,
        method: req.method,
        headers: req.headers,
        agent: false,
      },
      async (response) => {
        if (call) {
          const reply = await read(response);
          received.resolve(response.statusCode!);
          if (when === 'after commit') {
            paused.resolve();
            await resume.promise;
          }
          if (!res.destroyed) res.writeHead(response.statusCode!, response.headers).end(reply);
          return;
        }
        if (res.destroyed) {
          response.resume();
          return;
        }
        res.writeHead(response.statusCode!, response.headers);
        response.pipe(res);
      },
    );
    // A delayed tool write must reach Hive even if cancellation has closed the SDK connection.
    if (!call) res.on('close', () => upstream.destroy());
    upstream.on('error', () => {
      if (call) received.resolve(0);
      res.destroy();
    });
    upstream.end(body);
  });
  relay.listen(join(dir, 'hive.sock'));
  await once(relay, 'listening');
  t.after(() => {
    resume.resolve();
    relay.close();
    relay.closeAllConnections();
  });
  return { core, paused: paused.promise, resume: resume.resolve, received: received.promise };
}

async function company(t: TestContext, noRetries = false, pause?: Pause) {
  const { call, dir, key, baseUrl, seal, context, extra, replace, workers, logs } = await setup(
    t,
    true,
    noRetries,
  );
  const relay = pause ? await pauseTool(t, dir, pause) : undefined;
  const binary = process.env.HIVE_TEST_BINARY ?? '../../server/target/release/hive';
  const data = join(dir, 'data');
  const hive = spawn(binary, ['serve', '--data-dir', data, '--listen', '127.0.0.1:0'], {
    env: {
      PATH: process.env.PATH,
      LLVM_PROFILE_FILE: process.env.LLVM_PROFILE_FILE,
      HIVE_LOG: 'info',
      HIVE_SOCKET_DIR: relay?.core ?? dir,
      HIVE_SERVICE_KEY_FILE: join(dir, 'service'),
      HIVE_RECOVERY_KEY_ID: context.recoveryKeyId,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  extra.push(hive);
  const lines = createInterface({ input: hive.stderr });
  const diagnostic: string[] = [];
  let hiveLog = '';
  const address = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Hive not ready')), 10000);
    hive.on('error', reject);
    lines.on('line', (line) => {
      hiveLog += line + '\n';
      const event = JSON.parse(line);
      if (event.event === 'listening') {
        clearTimeout(timer);
        resolve('http://' + event.address);
      }
      if (event.reason) diagnostic.push(event.event + ' ' + event.reason);
    });
  });
  const password = randomUUID();
  const code = execFileSync(binary, ['enroll-code', '--data-dir', data, '--valid-seconds', '120'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  let cookie = '';
  async function api(path: string, input?: object, token?: string, expectedStatus = 200) {
    const response = await fetch(address + '/api/' + path, {
      method: input ? 'POST' : 'GET',
      headers: {
        'content-type': 'application/json',
        origin: address,
        ...(token ? { authorization: 'Bearer ' + token } : { cookie }),
        ...(input && 'operationId' in input ? { 'x-operation-id': String(input.operationId) } : {}),
      },
      ...(input ? { body: JSON.stringify(input) } : {}),
    });
    const session = response.headers.get('set-cookie');
    if (session) cookie = session.split(';')[0]!;
    assert.equal(response.status, expectedStatus, path + ' ' + response.status);
    return response.json();
  }
  await api('enroll', { code, password });
  await api('sign-in', { password });
  const company = await api('company', {
    companyName: 'Northstar Studio',
    rootManagerName: 'Rowan',
    operationId: randomUUID(),
  });
  const agentId = company.organization.rootAgentId;
  const providers = await api('providers');
  assert.equal(providers.runnerAvailable, true);
  Object.assign(context, { companyId: providers.companyId, vaultId: providers.vaultId });
  let revision = providers.revision;
  const connectionId = randomUUID();
  const keyId = context.secretId;
  async function save(fields: object) {
    const saved = await api('providers', {
      operationId: randomUUID(),
      expectedRevision: revision,
      ...fields,
    });
    revision = saved.revision;
    return revision;
  }
  const ciphertext = await seal(key);
  async function replaceKey(id: string, privateOwner: string | null, version: number) {
    const operationId = randomUUID();
    const next = randomBytes(32).toString('base64url');
    const sealed = await seal(next, { privateOwner, version, operationId, secretId: id });
    await save({
      kind: 'key',
      operationId,
      id,
      privateOwner,
      version,
      name: 'Current',
      ciphertext: sealed,
    });
    writeFileSync(join(dir, 'expected-key'), next, { mode: 0o600 });
  }
  await save({
    kind: 'connection',
    operationId: context.operationId,
    id: connectionId,
    name: 'Controlled provider',
    provider: 'claude',
    enabled: true,
    baseUrl: baseUrl + '/prefix',
    key: { id: keyId, name: 'Team', version: 1, privateOwner: null, ciphertext },
  });
  await save({ kind: 'grant', id: keyId, agentId, grant: true });
  await save({ kind: 'approve', id: keyId, connectionId, destinationRevision: 1 });
  for (const model of ['claude-sonnet-4-6', 'model-a', 'model-b'])
    await save({ kind: 'support', connectionId, model, levels: ['high'] });
  const binding = {
    kind: 'binding',
    agentId,
    keyId,
    connectionId,
    model: 'claude-sonnet-4-6',
    maxTurns: 3,
    seconds: 20,
    budget: 1,
    levels: ['high'],
    enabled: true,
  };
  async function retry(attemptId: string) {
    revision = (await api('runtime', { action: 'retry', operationId: randomUUID(), attemptId }))
      .revision;
  }
  const modelKeys: Record<string, string> = {};
  async function destination(
    agentId: string,
    model: string,
    provider: 'claude' | 'openai',
    prefix: string,
    shared = false,
  ) {
    const keyId = shared ? binding.keyId : randomUUID();
    const connectionId = randomUUID();
    if (!shared) {
      const operationId = randomUUID();
      const value = randomBytes(32).toString('base64url');
      const encrypted = await seal(value, { privateOwner: agentId, operationId, secretId: keyId });
      await save({
        kind: 'key',
        id: keyId,
        operationId,
        privateOwner: agentId,
        version: 1,
        name: model,
        ciphertext: encrypted,
      });
      modelKeys[model] = value;
    }
    const staging = join(dir, randomUUID());
    writeFileSync(staging, JSON.stringify(modelKeys), { mode: 0o600, flag: 'wx' });
    renameSync(staging, join(dir, 'expected-by-model.json'));
    const destinationRevision = await save({
      kind: 'connection',
      id: connectionId,
      name: model,
      provider,
      enabled: true,
      baseUrl: baseUrl + prefix,
    });
    await save({ kind: 'approve', id: keyId, connectionId, destinationRevision });
    await save({ kind: 'support', connectionId, model, levels: ['high'] });
    if (provider === 'openai')
      await save({ kind: 'price', connectionId, model, rates: { input: 1, output: 2 } });
    return { ...binding, keyId, agentId, connectionId, model };
  }
  async function waitForAttempt(index = 0) {
    let last;
    for (let i = 0; i < 250; i++) {
      const attempts = (await api('runtime')).attempts;
      last = attempts.length > index ? attempts[0] : null;
      if (last && !['starting', 'running', 'cancelling'].includes(last.status)) return last;
      await delay(100);
    }
    const reasons = diagnostic.filter((event) => event.includes('runtime.')).slice(-3);
    assert.fail('Unsettled attempt ' + last?.status + ' ' + reasons.join(', '));
  }
  function script(steps: unknown[]) {
    writeFileSync(join(dir, 'script.json'), JSON.stringify(steps));
  }
  function sends() {
    return readFileSync(join(dir, 'requests.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  }
  function reports() {
    return logs()
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .map((entry) => entry.event + ' ' + (entry.reason ?? entry.outcome));
  }
  async function waitForSend() {
    for (let i = 0; i < 400 && sends().length === 0; i++) await delay(25);
    assert.equal(sends().length, 1, reports().join(', '));
    const current = (await api('runtime')).attempts[0];
    assert.ok(current);
    return current.id;
  }
  function collect(hidden: string[]) {
    const script = '../../scripts/collect-logs.py';
    const excluded = [
      key,
      code,
      password,
      cookie,
      baseUrl,
      ciphertext,
      readFileSync(join(dir, 'service'), 'utf8').trim(),
      ...hidden,
    ];
    function capture(service: string, input: string) {
      const path = join(dir, service + '-capture');
      const written = spawnSync('python3', [script, path], { input, encoding: 'utf8' });
      assert.equal(written.status, 0, 'Collector rejected ' + service);
      const read = spawnSync('python3', [script, '--read', path], { encoding: 'utf8' });
      assert.equal(read.status, 0, 'Collector could not read ' + service);
      assert.ok(
        !excluded.some((value) => value && read.stdout.includes(value)),
        'Sensitive value in ' + service + ' capture',
      );
      const summary = JSON.parse(read.stderr);
      const processes = Object.values(summary.instances) as {
        gaps: unknown[];
        truncated: boolean;
      }[];
      assert.equal(processes.length, 1);
      assert.equal(processes[0]!.truncated, false);
      assert.deepEqual(processes[0]!.gaps, []);
      return read.stdout
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    }
    return { runner: capture('runner', logs()), service: capture('service', hiveLog) };
  }
  return {
    relay,
    releaseProvider: () => writeFileSync(join(dir, 'release'), ''),
    destination,
    retry,
    api,
    call,
    binding,
    save,
    waitForAttempt,
    waitForSend,
    script,
    sends,
    reports,
    replace,
    workers,
    collect,
    replaceKey,
    baseUrl,
  };
}

test(
  'a native SDK assignment commits through scoped Hive MCP once with its exact model, effort and tool list',
  { timeout: 35000 },
  async (t) => {
    const { api, call, binding, save, waitForAttempt, script, sends, reports, collect } =
      await company(t);
    const answer = randomUUID();
    script([
      {
        tool: 'ticket_message_append',
        input: { operationId: '$operationId', ticketKey: '$ticketKey', body: answer },
      },
    ]);
    await save({ ...binding, effort: 'high' });
    await api('tickets', { body: randomUUID(), operationId: randomUUID() });
    const attempt = await waitForAttempt();
    assert.equal(attempt.status, 'completed', reports().join(', ') + ' ' + attempt.reason);
    assert.equal(attempt.tool, 'ticket_message_append');
    const detail = await api('tickets/NS-1');
    assert.equal(detail.messages.filter((m: { body: string }) => m.body === answer).length, 1);
    const permissions = collect([answer]).runner.filter((e) => e.event === 'runner.permission');
    assert.equal(permissions.length, 1);
    assert.equal(permissions[0]?.tool, 'ticket_message_append');
    const requests = sends();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].model, binding.model);
    assert.equal(requests[0].effort, 'high');
    assert.equal(requests[0].path, '/prefix/v1/messages');
    assert.equal(requests[0].keyMatched, true);
    assert.deepEqual(requests[0].tools.sort(), [
      'mcp__hive__attachment_list',
      'mcp__hive__attachment_read',
      ...['child', 'clarify', 'delegate', 'message_append', 'question', 'read', 'submit'].map(
        (t) => 'mcp__hive__ticket_' + t,
      ),
    ]);
    const resume = await call('/v1/status/' + attempt.id + '?after=1');
    assert.equal((resume.data.events as { kind: string }[])[0]?.kind, 'exit');
  },
);

for (const { model, effort } of [
  { model: 'model-a', effort: null },
  { model: 'model-b', effort: 'high' },
]) {
  test(
    'native SDK assignment keeps the named model and ' +
      (effort ?? 'default') +
      ' effort on a compatible gateway',
    { timeout: 35000 },
    async (t) => {
      const { api, save, binding, waitForAttempt, sends, reports } = await company(t);
      await save({ ...binding, model, effort });
      await api('tickets', { operationId: randomUUID(), body: randomUUID() });
      const attempt = await waitForAttempt();
      assert.equal(attempt.reason, 'no-submission', reports().join(', '));
      assert.equal(attempt.status, 'failed');
      assert.deepEqual(
        sends().map((r) => [r.model, r.effort, r.keyMatched]),
        [[model, effort, true]],
      );
    },
  );
}

test(
  'native SDK assignment retries once after a transient error, using current authority on each send',
  { timeout: 35000 },
  async (t) => {
    const { api, save, binding, script, waitForAttempt, sends, reports } = await company(t);
    script([{ status: 429 }, { text: 'Done' }]);
    await save({ ...binding, effort: 'high' });
    await api('tickets', { operationId: randomUUID(), body: randomUUID() });
    const attempt = await waitForAttempt();
    assert.equal(attempt.reason, 'no-submission', reports().join(', '));
    assert.equal(sends().length, 2);
  },
);

test(
  'native SDK assignment stops before retry after its grant is removed',
  { timeout: 35000 },
  async (t) => {
    const { api, save, binding, script, waitForSend, waitForAttempt, sends, reports } =
      await company(t);
    script([{ status: 429, delayMs: 300 }]);
    await save({ ...binding, effort: 'high' });
    await api('tickets', { operationId: randomUUID(), body: randomUUID() });
    await waitForSend();
    await save({ kind: 'grant', id: binding.keyId, agentId: binding.agentId, grant: false });
    const attempt = await waitForAttempt();
    assert.equal(attempt.reason, 'authorize-denied', reports().join(', '));
    assert.equal(sends().length, 1);
  },
);

test(
  'native SDK assignment cancellation fences and reaps a stalled child',
  { timeout: 35000 },
  async (t) => {
    const { api, save, binding, script, waitForSend, waitForAttempt, sends, workers } =
      await company(t);
    script([{ stall: true }]);
    await save({ ...binding, effort: null });
    await api('tickets', { operationId: randomUUID(), body: randomUUID() });
    const attemptId = await waitForSend();
    const children = workers();
    assert.equal(children.length, 1);
    const childEnv = readFileSync('/proc/' + children[0] + '/environ', 'utf8').split('\0');
    assert.ok(
      childEnv.every(
        (name) => !name.startsWith('HIVE_') && !name.startsWith('NODE_EXTRA_CA_CERTS='),
      ),
    );
    assert.ok(childEnv.includes('CLAUDE_CODE_EFFORT_LEVEL=auto'));
    await api('runtime', { operationId: randomUUID(), action: 'cancel', attemptId });
    const attempt = await waitForAttempt();
    assert.equal(attempt.status, 'cancelled');
    assert.equal(attempt.tool, null);
    assert.equal(sends().length, 1);
    assert.deepEqual(workers(), []);
  },
);

test(
  'native SDK assignment bounds cancellation when the worker is suspended',
  { timeout: 35000 },
  async (t) => {
    const { api, save, binding, script, waitForSend, waitForAttempt, workers } = await company(t);
    script([{ stall: true }]);
    await save({ ...binding, effort: null });
    await api('tickets', { operationId: randomUUID(), body: randomUUID() });
    const attemptId = await waitForSend();
    const pid = workers()[0];
    assert.ok(pid);
    process.kill(Number(pid), 'SIGSTOP');
    try {
      await api('runtime', { operationId: randomUUID(), action: 'cancel', attemptId });
      for (let i = 0; i < 80 && workers().includes(pid); i++) await delay(50);
      assert.deepEqual(workers(), []);
      assert.equal((await waitForAttempt()).status, 'cancelled');
    } finally {
      if (workers().includes(pid)) process.kill(Number(pid), 'SIGKILL');
    }
  },
);

for (const adapter of ['native SDK', 'OpenAI'])
  for (const when of ['before delivery', 'after commit'] as const) {
    test(
      adapter + ' assignment fences a ticket write when cancelled ' + when,
      { timeout: 35000 },
      async (t) => {
        const { api, binding, save, script, relay, waitForAttempt, sends, destination } =
          await company(t, false, when);
        assert.ok(relay);
        const operationId = randomUUID();
        script([
          {
            tool: 'ticket_message_append',
            input: { operationId, ticketKey: '$ticketKey', body: randomUUID() },
          },
        ]);
        const choice =
          adapter === 'OpenAI'
            ? await destination(binding.agentId, 'chat', 'openai', '/chat/v1')
            : binding;
        await save({ ...choice, effort: 'high' });
        await api('tickets', { body: randomUUID(), operationId: randomUUID() });
        await relay.paused;
        const committed = when === 'after commit';
        const active = (await api('runtime')).attempts[0];
        assert.equal(active.status, 'running');
        assert.equal(active.tool, committed ? 'ticket_message_append' : null);
        const initial = await api('tickets/NS-1');
        assert.equal(initial.messages.length, committed ? 2 : 1);
        await api('runtime', { action: 'cancel', operationId: randomUUID(), attemptId: active.id });
        relay.resume();
        assert.equal(await relay.received, committed ? 200 : 401);
        const final = await waitForAttempt();
        assert.equal(final.id, active.id);
        assert.equal(final.status, committed ? 'completed' : 'cancelled');
        assert.equal(final.tool, active.tool);
        if (committed) {
          assert.equal(final.reason, 'tool-committed');
          const denied = await api(
            'runtime',
            { action: 'retry', operationId: randomUUID(), attemptId: active.id },
            undefined,
            409,
          );
          assert.equal(denied.code, 'stale-attempt');
        }
        const ticket = await api('tickets/NS-1');
        assert.equal(ticket.ticket.activityCount, initial.ticket.activityCount);
        assert.equal(ticket.messages.length, initial.messages.length);
        assert.equal(
          ticket.messages.filter((m: { operationId: string }) => m.operationId === operationId)
            .length,
          committed ? 1 : 0,
        );
        assert.equal((await api('runtime')).attempts.length, 1);
        assert.equal(sends().length, 1);
      },
    );
  }

test(
  'native SDK assignment replacement requires owner reconciliation before a fresh attempt and one effect',
  { timeout: 40000 },
  async (t) => {
    const { api, save, binding, script, waitForSend, waitForAttempt, sends, replace, reports } =
      await company(t);
    const answer = randomUUID();
    script([
      { stall: true },
      {
        tool: 'ticket_message_append',
        input: { ticketKey: '$ticketKey', operationId: '$operationId', body: answer },
      },
    ]);
    await save({ ...binding, effort: 'high' });
    await api('tickets', { operationId: randomUUID(), body: randomUUID() });
    const attemptId = await waitForSend();
    await replace();
    const lost = await waitForAttempt();
    assert.equal(lost.status, 'uncertain', reports().join(', '));
    assert.equal(lost.reason, 'runner-lost');
    assert.equal(sends().length, 1);
    await api('runtime', {
      operationId: randomUUID(),
      action: 'resolve',
      attemptId,
      note: 'Independent ticket read confirmed no effect.',
    });
    assert.equal((await api('tickets/NS-1')).messages.length, 1);
    await api('runtime', { operationId: randomUUID(), action: 'retry', attemptId });
    const fresh = await waitForAttempt(1);
    assert.notEqual(fresh.id, attemptId);
    assert.equal(fresh.status, 'completed', reports().join(', '));
    assert.equal(sends().length, 2);
    assert.equal(
      (await api('tickets/NS-1')).messages.filter((m: { body: string }) => m.body === answer)
        .length,
      1,
    );
  },
);

for (const [reason, step] of [
  ['provider-authentication', { status: 401 }],
  ['provider-redirect', { status: 307, location: 'https://127.0.0.1:1/unapproved' }],
  ['provider-rejected', { status: 400 }],
  ['provider-rate-limit', { status: 429 }],
  ['provider-response-too-large', { oversizedStream: true }],
  ['refusal', { stopReason: 'refusal', text: 'I cannot continue.' }],
] as const) {
  test('remote Claude gateway reports ' + reason, async (t) => {
    const { call, dir, key, context, seal, baseUrl } = await setup(t, true, true);
    const job = {
      ...assignment(),
      instance: randomUUID(),
      runnerId: randomUUID(),
      keyId: context.secretId,
    };
    assert.equal((await call('/v1/reserve', job)).status, 200);
    const ciphertext = await seal(key);
    const socket = join(dir, 'hive.sock');
    const service = readFileSync(join(dir, 'service'), 'utf8').trim();
    const relay = createServer((req, res) => {
      if (req.url === '/v1/authorize') {
        res.end(JSON.stringify({ context, ciphertext, baseUrl }));
        return;
      }
      const upstream = request(
        {
          socketPath: join(dir, 'runner.sock'),
          path: '/v1/relay',
          method: 'POST',
          headers: {
            authorization: 'Bearer ' + service,
            'x-hive-attempt': job.attemptId,
            'content-type': 'application/json',
          },
        },
        (response) => {
          res.writeHead(response.statusCode!, response.headers);
          response.on('error', () => res.destroy()).pipe(res);
        },
      );
      upstream.on('error', () => res.destroy());
      req.pipe(upstream);
    });
    relay.listen(socket);
    await once(relay, 'listening');
    t.after(() => {
      relay.close();
    });
    writeFileSync(join(dir, 'script.json'), JSON.stringify([step]));
    const bridge = await gateway(socket, job, undefined, new AbortController().signal);
    t.after(bridge.close);
    const response = await fetch(bridge.url + '/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': bridge.apiKey, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: job.model,
        output_config: { effort: job.effort },
        tools: [{ name: 'mcp__hive__ticket_read' }],
        stream: true,
      }),
    });
    if (reason === 'provider-response-too-large')
      await response.arrayBuffer().catch((error) => assert.match(error.message, /terminated/));
    else await response.arrayBuffer();
    assert.equal(bridge.failure(), reason);
  });
  test(
    'native SDK assignment reports ' + reason + ' without a retry, fallback or committed action',
    { timeout: 35000 },
    async (t) => {
      const { api, save, binding, script, waitForAttempt, sends, reports, collect } = await company(t, true);
      script([step]);
      await save({ ...binding, effort: 'high', maxTurns: 1 });
      await api('tickets', { operationId: randomUUID(), body: randomUUID() });
      const attempt = await waitForAttempt();
      assert.equal(attempt.status, 'failed');
      assert.equal(attempt.reason, reason, reports().join(', '));
      assert.equal(attempt.tool, null);
      if (reason === 'provider-response-too-large') {
        const { runner, service } = collect([]);
        for (const event of [...runner, ...service]) {
          assert.ok(['INFO', 'WARN', 'ERROR'].includes(String(event.level)));
        }
        const events = runner.filter((e) => e.executionAttemptId === attempt.id);
        const limit = events.find((e) => e.event === 'provider.stream');
        assert.equal(limit?.level, 'WARN');
        assert.equal(limit?.stage, 'local');
        assert.equal(limit?.limitBytes, 16 * 1024 * 1024);
        assert.ok(Number(limit?.byteCount) > Number(limit?.limitBytes));
        assert.ok(events.some((e) => e.event === 'provider.use' && e.level === 'INFO' && e.providerStatus === 200));
        assert.ok(events.some((e) => e.event === 'runner.failure' && e.level === 'ERROR' && e.reason === reason));
        assert.ok(service.some((e) => e.event === 'runtime.exit' && e.level === 'INFO' && e.executionAttemptId === attempt.id &&
          e.operationId === limit?.operationId && e.reason === reason && e.outcome === 'failed'));
      }
      assert.deepEqual(
        sends().map((r) => r.effort),
        ['high'],
      );
    },
  );
}

async function assignments({ api, binding }: Awaited<ReturnType<typeof company>>, names: string[]) {
  const { token } = await api('agent-credential', {
    agentId: binding.agentId,
    operationId: randomUUID(),
  });
  const agents: string[] = [];
  for (const [index, name] of names.entries()) {
    const agentId = 'agent-' + randomUUID();
    await api('organization', {
      expectedRevision: index,
      change: {
        kind: 'sme',
        name,
        agentId,
        managerId: binding.agentId,
        role: '',
        responsibilities: 'Forecast',
        scale: 1,
      },
    });
    agents.push(agentId);
    const ticketKey = 'NS-' + (index + 1);
    await api('tickets', { operationId: randomUUID(), body: randomUUID() });
    const { ticket } = await api('tickets/claim', { operationId: randomUUID(), ticketKey }, token);
    await api(
      'tickets/' + ticketKey + '/delegate',
      {
        operationId: randomUUID(),
        recipientId: agentId,
        expectedRevision: index + 1,
        expectedActivityCount: ticket.activityCount,
        expectedMessageCount: ticket.messageCount,
        expectedAttemptId: ticket.state.executionAttemptId,
        title: 'Quote',
        outcome: 'Calculate costs',
        context: 'Forecast',
      },
      token,
    );
  }
  await api('tickets', { operationId: randomUUID(), body: randomUUID() });
  return [...agents, binding.agentId];
}

async function concurrentAgents(t: TestContext, steps: unknown[]) {
  const scenario = await company(t);
  const { save, binding, script, sends, workers, reports } = scenario;
  const agentId = (await assignments(scenario, ['Ben']))[0]!;
  script(steps);
  await save({ kind: 'grant', id: binding.keyId, agentId, grant: true });
  await save({ ...binding, model: 'model-a', effort: 'high' });
  await save({ ...binding, agentId, model: 'model-b', effort: null, maxTurns: 2 });
  for (let i = 0; i < 100 && sends().length < 2; i++) await delay(100);
  assert.equal(sends().length, 2, reports().join(', '));
  assert.equal(workers().length, 2);
  const requests = sends().sort((a, b) => a.model.localeCompare(b.model));
  assert.deepEqual(
    requests.map((r) => [
      r.model,
      r.effort,
      r.keyMatched,
      r.tools.includes('mcp__hive__ticket_message_append'),
    ]),
    [
      ['model-a', 'high', true, true],
      ['model-b', null, true, false],
    ],
  );
  return { ...scenario, ben: agentId };
}

test(
  'native SDK assignment uses separate model, effort and tools on concurrent agents sharing an approved key',
  { timeout: 35000 },
  async (t) => {
    const { api, workers } = await concurrentAgents(t, [{ stall: true }, { stall: true }]);
    const attempts = (await api('runtime')).attempts;
    for (const attempt of attempts)
      await api('runtime', { operationId: randomUUID(), action: 'cancel', attemptId: attempt.id });
    for (let i = 0; i < 100 && workers().length; i++) await delay(50);
    assert.deepEqual(workers(), []);
  },
);

test(
  'native SDK assignment revokes only Ben before retry while Rowan completes with the shared key',
  { timeout: 35000 },
  async (t) => {
    const temporary = { status: 429, hold: true };
    const operationId = randomUUID();
    const { api, save, binding, ben, releaseProvider, sends, reports } = await concurrentAgents(t, [
      temporary,
      temporary,
      {
        tool: 'ticket_message_append',
        input: { operationId, ticketKey: '$ticketKey', body: randomUUID() },
      },
    ]);
    await save({ kind: 'grant', id: binding.keyId, agentId: ben, grant: false });
    releaseProvider();
    for (let i = 0; i < 200; i++) {
      const { attempts } = await api('runtime');
      if (attempts.every((a: { status: string }) => ['failed', 'completed'].includes(a.status)))
        break;
      await delay(100);
    }
    const { attempts } = await api('runtime');
    assert.equal(attempts.length, 2);
    const denied = attempts.find((a: { agentId: string }) => a.agentId === ben);
    const completed = attempts.find((a: { agentId: string }) => a.agentId === binding.agentId);
    assert.equal(denied.status, 'failed', reports().join(', '));
    assert.equal(denied.reason, 'authorize-denied');
    assert.equal(denied.tool, null);
    assert.equal(completed.status, 'completed');
    assert.equal(completed.tool, 'ticket_message_append');
    assert.deepEqual(
      sends()
        .map((r) => [r.model, r.keyMatched])
        .sort(),
      [
        ['model-a', true],
        ['model-a', true],
        ['model-b', true],
      ],
    );
    const ticket = await api('tickets/NS-2');
    assert.equal(
      ticket.messages.filter((m: { operationId: string }) => m.operationId === operationId).length,
      1,
    );
  },
);

for (const [reason, limits] of [
  ['error_max_turns', { maxTurns: 1 }],
  ['error_max_budget_usd', { budget: 0.000001 }],
] as const) {
  test(
    'native SDK assignment respects ' + reason + ' after an authorized read',
    { timeout: 35000 },
    async (t) => {
      const { api, save, binding, script, waitForAttempt, sends, reports } = await company(t);
      script([{ tool: 'ticket_read', input: { ticketKey: '$ticketKey' } }]);
      await save({ ...binding, effort: 'high', ...limits });
      await api('tickets', { operationId: randomUUID(), body: randomUUID() });
      const attempt = await waitForAttempt();
      assert.equal(attempt.reason, reason, reports().join(', '));
      assert.equal(attempt.status, 'failed');
      assert.equal(attempt.tool, null);
      assert.equal(sends().length, 1);
    },
  );
}

test(
  'native SDK assignment records an interrupted child and never sends a replacement automatically',
  { timeout: 35000 },
  async (t) => {
    const { api, save, binding, script, waitForSend, waitForAttempt, sends, workers, reports } =
      await company(t);
    script([{ stall: true }]);
    await save({ ...binding, effort: null });
    await api('tickets', { operationId: randomUUID(), body: randomUUID() });
    await waitForSend();
    const children = workers();
    assert.equal(children.length, 1);
    process.kill(Number(children[0]), 'SIGKILL');
    const attempt = await waitForAttempt();
    assert.equal(attempt.status, 'failed', reports().join(', '));
    assert.equal(attempt.reason, 'sdk-process-failed');
    assert.equal(attempt.tool, null);
    assert.equal(sends().length, 1);
    assert.deepEqual(workers(), []);
  },
);

test(
  'native SDK assignment refuses an unavailable tool and out-of-scope ticket mutation',
  { timeout: 35000 },
  async (t) => {
    const { api, save, binding, script, waitForAttempt, sends, reports } = await company(t);
    script([
      { tool: 'ticket_create', input: { body: 'Denied', operationId: '$operationId' } },
      {
        tool: 'ticket_message_append',
        input: { ticketKey: 'NS-2', operationId: '$operationId', body: 'Denied' },
      },
    ]);
    await api('tickets', { operationId: randomUUID(), body: randomUUID() });
    await api('tickets', { operationId: randomUUID(), body: randomUUID() });
    await save({ ...binding, effort: 'high' });
    const attempt = await waitForAttempt();
    assert.equal(attempt.status, 'failed', reports().join(', '));
    assert.equal(attempt.tool, null);
    assert.equal((await api('tickets/NS-2')).messages.length, 1);
    assert.equal(sends().length, 3, reports().join(', '));
  },
);

test('a runner restart replaces a dead socket while leaving a live instance untouched', async (t) => {
  const { boot, replace, call } = await setup(t);
  const status = await call('/v1/status');
  const duplicate = boot();
  assert.equal((await once(duplicate, 'exit'))[0], 1);
  assert.equal((await call('/v1/status')).data.instanceId, status.data.instanceId);
  await replace(true);
});

test(
  'native SDK assignment follows owner direction, delegation, a routed blocking question, delivery and direct-manager reviews',
  { timeout: 90000 },
  async (t) => {
    const { api, save, binding, script, sends, reports } = await company(t);
    let orgRevision = 0;
    async function colleague(name: string, managerId: string, prefix?: string) {
      const agentId = 'agent-' + randomUUID();
      await api('organization', {
        expectedRevision: orgRevision++,
        change: {
          name,
          agentId,
          managerId,
          role: '',
          responsibilities: 'Forecast',
          ...(prefix
            ? { kind: 'team', teamName: name + ' team', prefix }
            : { kind: 'sme', scale: 1 }),
        },
      });
      await save({ kind: 'grant', id: binding.keyId, agentId, grant: true });
      await save({ ...binding, agentId, effort: null });
      return agentId;
    }
    const sales = await colleague('Avery', binding.agentId, 'SAL');
    const finance = await colleague('Maya', binding.agentId, 'FIN');
    const requester = await colleague('Ada', sales);
    const expert = await colleague('Ben', finance);
    await save({ ...binding, effort: 'high' });
    const write = (tool: string, input: object) => ({
      tool: 'ticket_' + tool,
      input: {
        ticketKey: '$ticketKey',
        operationId: '$operationId',
        ...input,
      },
    });
    const claim = { expectedAttemptId: '$claimId' };
    const delegate = (recipientId: string) =>
      write('delegate', {
        ...claim,
        recipientId,
        expectedRevision: '$orgRevision',
        expectedActivityCount: '$activityCount',
        expectedMessageCount: '$messageCount',
        title: 'Quote',
        outcome: 'Calculate costs',
        context: 'Forecast',
      });
    const submit = (result: string) =>
      write('submit', {
        ...claim,
        result,
        evidence: [{ kind: 'note', body: 'Checked the quote.' }],
      });
    const approve = write('review_decide', {
      decision: 'approve',
      expectedReviewAttemptId: '$claimId',
      expectedRevisionId: '$revisionId',
      expectedRevisionNumber: '$revisionNumber',
    });
    const answer = randomUUID();
    const workflow = [
      write('clarify', {
        ...claim,
        question: 'Which policy?',
        routeKind: 'escalation',
        blocking: true,
      }),
      write('direction', { ...claim, action: 'resolve', clarificationId: '$actionId' }),
      delegate(sales),
      delegate(requester),
      write('clarify', { ...claim, question: 'Annual?', routeKind: 'brief', blocking: true }),
      write('direction', {
        ...claim,
        action: 'resolve',
        clarificationId: '$actionId',
        decision: 'Annual',
      }),
      write('question', {
        ...claim,
        targetAgentId: expert,
        blocking: true,
        questionPrompt: 'Total?',
      }),
      write('dispatch', { assistanceRequestId: '$actionId' }),
      delegate(expert),
      submit(answer),
      approve,
      submit('Quote delivered'),
      approve,
    ];
    script(workflow);
    await api('tickets', { operationId: randomUUID(), body: randomUUID() });
    const first = await waitForCompletion(1);
    assert.equal(first[0]?.tool, 'ticket_clarify');
    const waiting = await api('tickets/NS-1');
    assert.equal(waiting.ticket.state.status, 'waiting');
    const ownerKey = waiting.clarifications[0].ownerThreadTicketKey;
    await api('tickets/' + ownerKey + '/messages', {
      body: 'Use the annual rate.',
      operationId: randomUUID(),
    });
    async function waitForCompletion(count: number) {
      for (let i = 0; i < 600; i++) {
        const attempts = (await api('runtime')).attempts.reverse() as {
          status: string;
          tool: string;
          agentId: string;
          reason: string;
        }[];
        const failed = attempts.find((a) =>
          ['failed', 'cancelled', 'uncertain'].includes(a.status),
        );
        if (failed)
          assert.fail(
            'Attempt ' +
              (attempts.indexOf(failed) + 1) +
              ' ' +
              failed.reason +
              ' ' +
              reports().slice(-6).join(', '),
          );
        if (attempts.filter((a) => a.status === 'completed').length >= count) return attempts;
        await delay(100);
      }
      assert.fail('Stopped after ' + sends().length + ' requests');
    }
    const attempts = await waitForCompletion(workflow.length);
    assert.deepEqual(
      attempts.map((a) => a.tool),
      workflow.map((step) => step.tool),
    );
    assert.deepEqual(
      attempts.filter((a) => a.tool === 'ticket_review_decide').map((a) => a.agentId),
      [finance, sales],
    );
    assert.equal(sends().length, workflow.length);
    const detail = await api('tickets/NS-1');
    assert.equal(detail.ticket.state.status, 'done');
    assert.equal(detail.clarifications[0].resolution.decision, 'Use the annual rate.');
    assert.equal(detail.deliveries.length, 1);
    assert.equal(detail.deliveries[0].answer, answer);
    assert.deepEqual(
      detail.blockers.map((b: { status: string }) => b.status),
      ['resolved', 'resolved', 'resolved'],
    );
  },
);

test('model discovery intersects Claude effort capabilities and returns no levels for unknown or unsupported metadata', async (t) => {
  const { call, context, key, seal, baseUrl, dir } = await setup(t, true);
  const flags = {
    supported: true,
    low: { supported: true },
    medium: { supported: false },
    high: { supported: true },
    max: { supported: false },
    xhigh: null,
  };
  writeFileSync(
    join(dir, 'script.json'),
    JSON.stringify([
      { capabilities: { effort: flags } },
      { capabilities: { effort: { ...flags, supported: false } } },
      { capabilities: null },
    ]),
  );
  const input = {
    baseUrl,
    model: 'model-a',
    context,
    ciphertext: await seal(key),
    operationId: randomUUID(),
    agentId: randomUUID(),
    connectionId: randomUUID(),
    destinationRevision: 1,
  };
  for (const levels of [['low', 'high'], [], []]) {
    const response = await call('/v1/model', input);
    assert.equal(response.status, 200);
    assert.deepEqual(response.data, { levels });
  }
});

test(
  'native SDK assignment diagnostics correlate admission, send, committed tool and outcome across bounded captures',
  { timeout: 35000 },
  async (t) => {
    const { api, binding, save, waitForAttempt, script, collect } = await company(t);
    const content = randomUUID(),
      reply = randomUUID(),
      toolOperation = randomUUID();
    script([
      {
        tool: 'ticket_message_append',
        input: { operationId: toolOperation, ticketKey: '$ticketKey', body: reply },
      },
    ]);
    await save({ ...binding, effort: 'high' });
    await api('tickets', { body: content, operationId: randomUUID() });
    const attempt = await waitForAttempt();
    assert.equal(attempt.status, 'completed');
    const { runner, service } = collect([content, reply]);
    const claim = service.find(
      (e) => e.event === 'runtime.claim' && e.executionAttemptId === attempt.id,
    );
    assert.ok(claim?.operationId);
    const connected = (entry: Record<string, unknown>) =>
      entry.executionAttemptId === attempt.id && entry.operationId === claim.operationId;
    assert.equal(
      service.filter((e) => connected(e) && e.event === 'provider.use' && e.admitted === true)
        .length,
      1,
    );
    const sent = runner.filter(
      (e) => connected(e) && e.event === 'provider.use' && e.providerStatus === 200,
    );
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.effectiveEffort, 'high');
    assert.equal(sent[0]?.generation, claim.generation);
    assert.equal(sent[0]?.slot, claim.slot);
    assert.ok(sent[0]?.requestId);
    assert.ok(runner.some((e) => connected(e) && e.event === 'runner.exit'));
    assert.ok(
      runner.some(
        (e) =>
          e.event === 'runner.tool' &&
          e.tool === 'ticket_message_append' &&
          e.parentOperationId === claim.operationId &&
          e.operationId === toolOperation &&
          e.executionAttemptId === attempt.id,
      ),
    );
    assert.ok(
      service.some(
        (e) =>
          e.event === 'runtime.tool' &&
          e.tool === 'ticket_message_append' &&
          e.committed === true &&
          e.operationId === toolOperation &&
          e.parentOperationId === claim.operationId &&
          e.executionAttemptId === attempt.id,
      ),
    );
    assert.ok(
      service.some((e) => connected(e) && e.event === 'runtime.exit' && e.outcome === 'completed'),
    );
  },
);

test(
  'native SDK assignment retains pinned settings through a retry and picks up a new private binding on the next owner reply',
  { timeout: 35000 },
  async (t) => {
    const {
      api,
      binding,
      save,
      waitForSend,
      waitForAttempt,
      script,
      sends,
      reports,
      replaceKey,
      baseUrl,
    } = await company(t);
    const reply = () => ({
      tool: 'ticket_message_append',
      input: { ticketKey: '$ticketKey', operationId: '$operationId', body: randomUUID() },
    });
    script([{ status: 429, delayMs: 400 }, reply(), reply()]);
    await save({ ...binding, model: 'model-a', effort: 'high' });
    await api('tickets', { operationId: randomUUID(), body: randomUUID() });
    await waitForSend();
    await save({ ...binding, model: 'model-b', effort: null });
    assert.equal((await waitForAttempt()).status, 'completed', reports().join(', '));
    const privateId = randomUUID();
    const connectionId = randomUUID();
    await replaceKey(privateId, binding.agentId, 1);
    await save({
      kind: 'connection',
      id: connectionId,
      name: 'Secondary',
      provider: 'claude',
      enabled: true,
      baseUrl: baseUrl + '/agent',
    });
    const settings = await api('providers');
    const second = settings.connections.find((c: { id: string }) => c.id === connectionId);
    await save({
      kind: 'approve',
      id: privateId,
      connectionId,
      destinationRevision: second.destinationRevision,
    });
    await save({
      ...binding,
      model: 'model-b',
      effort: null,
      levels: [],
      keyId: privateId,
      connectionId,
    });
    await api('tickets/NS-1/messages', { operationId: randomUUID(), body: randomUUID() });
    assert.equal((await waitForAttempt(1)).status, 'completed', reports().join(', '));
    assert.deepEqual(
      sends().map((r) => [r.path, r.model, r.effort, r.keyMatched]),
      [
        ['/prefix/v1/messages', 'model-a', 'high', true],
        ['/prefix/v1/messages', 'model-a', 'high', true],
        ['/agent/v1/messages', 'model-b', null, true],
      ],
    );
  },
);

test(
  'native SDK assignment cannot use a replacement key until a new attempt starts',
  { timeout: 35000 },
  async (t) => {
    const { api, binding, save, waitForSend, waitForAttempt, script, sends, reports, replaceKey } =
      await company(t);
    script([
      { status: 429, delayMs: 400 },
      {
        tool: 'ticket_message_append',
        input: {
          ticketKey: '$ticketKey',
          operationId: '$operationId',
          body: randomUUID(),
        },
      },
    ]);
    await save({ ...binding, effort: 'high' });
    await api('tickets', { operationId: randomUUID(), body: randomUUID() });
    const attemptId = await waitForSend();
    await replaceKey(binding.keyId, null, 2);
    assert.equal((await waitForAttempt()).reason, 'authorize-denied', reports().join(', '));
    assert.equal(sends().length, 1);
    await api('runtime', { operationId: randomUUID(), action: 'retry', attemptId });
    assert.equal((await waitForAttempt(1)).status, 'completed', reports().join(', '));
    assert.deepEqual(
      sends().map((r) => r.keyMatched),
      [true, true],
    );
  },
);

test(
  'native SDK assignment keeps a committed reply when the runner disconnects before exit',
  { timeout: 35000 },
  async (t) => {
    const { api, binding, save, script, relay, waitForAttempt, replace, sends } = await company(
      t,
      false,
      'after commit',
    );
    assert.ok(relay);
    const operationId = randomUUID();
    script([
      {
        tool: 'ticket_message_append',
        input: { operationId, ticketKey: '$ticketKey', body: randomUUID() },
      },
    ]);
    await save({ ...binding, seconds: 8 });
    await api('tickets', { body: randomUUID(), operationId: randomUUID() });
    await relay.paused;
    assert.equal(await relay.received, 200);
    rmSync(join(relay.core, 'runner.sock'));
    await replace(true);
    relay.resume();
    const result = await waitForAttempt();
    assert.equal(result.status, 'completed');
    assert.equal(result.reason, 'tool-committed');
    assert.equal(sends().length, 1);
    const { messages } = await api('tickets/NS-1');
    assert.equal(
      messages.filter((m: { operationId: string }) => m.operationId === operationId).length,
      1,
    );
  },
);

for (const provider of ['claude', 'openai']) {
  test(
    provider + ' stops after an unconfirmed local tool receipt',
    { timeout: 35000 },
    async (t) => {
      const { api, binding, save, destination, script, waitForAttempt, sends, reports } =
        await company(t, false, 'lost receipt');
      const chosen =
        provider === 'claude'
          ? binding
          : await destination(binding.agentId, 'wire', 'openai', '/v1');
      await api('tool-policy', {
        operationId: randomUUID(),
        expectedRevision: (await api('tool-policy')).revision,
        agentId: binding.agentId,
        files: 'off',
        web: 'allowlist',
        hosts: ['localhost'],
        shell: 'off',
        commands: [],
      });
      script([
        { tool: 'web_read', input: { url: 'https://localhost/' } },
        {
          tool: 'ticket_message_append',
          input: { operationId: randomUUID(), ticketKey: '$ticketKey', body: randomUUID() },
        },
      ]);
      await save(chosen);
      await api('tickets', { body: randomUUID(), operationId: randomUUID() });
      const result = await waitForAttempt();
      assert.equal(result.reason, 'tool-unconfirmed', reports().join(', '));
      assert.equal(sends().length, 1);
      assert.equal(result.tool, null);
      assert.equal((await api('runtime')).toolCalls[0].outcome, 'uncertain');
    },
  );
}

test(
  'OpenAI assignment returns only confirmed invalid input with the original tool call ID',
  { timeout: 35000 },
  async (t) => {
    const { api, binding, save, destination, script, waitForAttempt, sends, reports } =
      await company(t);
    const chosen = await destination(binding.agentId, 'wire', 'openai', '/v1');
    await api('tool-policy', {
      operationId: randomUUID(),
      expectedRevision: (await api('tool-policy')).revision,
      agentId: binding.agentId,
      files: 'off',
      web: 'allowlist',
      hosts: ['example.org'],
      shell: 'off',
      commands: [],
    });
    const id = randomUUID();
    script([
      {
        tool: 'web_read',
        calls: [{ id, type: 'function', function: { name: 'web_read', arguments: '{}' } }],
      },
      { tool: 'web_read', input: { url: 'https://denied.invalid/' } },
    ]);
    await save(chosen);
    await api('tickets', { body: randomUUID(), operationId: randomUUID() });
    const result = await waitForAttempt();
    assert.equal(sends().length, 2, reports().join(', '));
    assert.equal(sends()[1].rejectedCall, id);
    assert.equal(result.reason, 'tool-rejected');
    assert.equal(result.costUsd, 62 / 1e6);
  },
);

test(
  'OpenAI assignment retains prior spend when the next send is denied',
  { timeout: 35000 },
  async (t) => {
    const {
      api,
      binding,
      save,
      destination,
      script,
      waitForAttempt,
      sends,
      reports,
      releaseProvider,
    } = await company(t);
    const chosen = await destination(binding.agentId, 'wire', 'openai', '/v1', true);
    script([
      { tool: 'ticket_read', input: { ticketKey: '$ticketKey' } },
      { status: 503, hold: true },
    ]);
    await save(chosen);
    await api('tickets', { body: randomUUID(), operationId: randomUUID() });
    for (let i = 0; i < 400 && sends().length < 2; i++) await delay(25);
    assert.equal(sends().length, 2, reports().join(', '));
    await save({ kind: 'grant', id: binding.keyId, agentId: binding.agentId, grant: false });
    releaseProvider();
    const result = await waitForAttempt();
    assert.equal(result.reason, 'authorize-denied', reports().join(', '));
    assert.equal(sends().length, 2);
    assert.equal(result.costUsd, 31 / 1e6);
  },
);

test(
  'OpenAI assignment pins a price through a retry and stops at a terminal tool before another tool or send',
  { timeout: 35000 },
  async (t) => {
    const {
      api,
      binding,
      save,
      destination,
      script,
      waitForSend,
      waitForAttempt,
      releaseProvider,
      reports,
      sends,
      collect,
    } = await company(t);
    const chosen = await destination(binding.agentId, 'wire/alias', 'openai', '/gateway/v1');
    const firstOperation = randomUUID();
    script([
      { status: 429, hold: true },
      { tool: 'ticket_read', input: { ticketKey: '$ticketKey' } },
      {
        tool: 'ticket_message_append',
        calls: ['Answer', 'Must not execute'].map((body) => ({
          id: randomUUID(),
          type: 'function',
          function: {
            name: 'ticket_message_append',
            arguments: JSON.stringify({
              operationId: body === 'Answer' ? firstOperation : randomUUID(),
              ticketKey: 'NS-1',
              body,
            }),
          },
        })),
      },
    ]);
    await save({ ...chosen, effort: 'high' });
    await api('tickets', { body: randomUUID(), operationId: randomUUID() });
    await waitForSend();
    const updated = await save({
      kind: 'price',
      connectionId: chosen.connectionId,
      model: chosen.model,
      rates: { input: 0, output: 0 },
    });
    releaseProvider();
    const first = await waitForAttempt();
    assert.equal(first.status, 'completed', reports().join(', '));
    assert.equal(first.costUsd, 62 / 1e6);
    const { messages } = await api('tickets/NS-1');
    assert.equal(messages.length, 2);
    assert.equal(
      messages.find((message: { operationId: string }) => message.operationId === firstOperation)
        ?.body,
      'Answer',
    );
    const tools = collect(['Answer', 'Must not execute']).runner.filter(
      (entry) => entry.event === 'runner.tool' && entry.executionAttemptId === first.id,
    );
    assert.deepEqual(
      tools.map((entry) => entry.tool),
      ['ticket_read', 'ticket_message_append'],
    );
    assert.equal(tools[1]?.operationId, firstOperation);
    assert.equal(first.price.rates.output, 2);
    assert.equal(sends().length, 3);
    assert.ok(
      sends().every(
        (r) =>
          r.keyMatched &&
          r.effort === 'high' &&
          r.model === chosen.model &&
          r.path === '/gateway/v1/chat/completions',
      ),
    );
    await api('tickets/NS-1/messages', { body: randomUUID(), operationId: randomUUID() });
    const second = await waitForAttempt(1);
    assert.equal(second.reason, 'no-submission');
    assert.equal(second.price.revision, updated);
    assert.equal(second.costUsd, 0);
    assert.equal(sends().length, 4);
  },
);

for (const action of ['remove grant', 'disable automation'])
  test(
    'OpenAI assignment rechecks access after a transient failure without fallback · ' + action,
    { timeout: 35000 },
    async (t) => {
      const {
        api,
        binding,
        save,
        destination,
        script,
        waitForSend,
        waitForAttempt,
        releaseProvider,
        reports,
        sends,
        collect,
      } = await company(t);
      const chosen = await destination(binding.agentId, 'wire', 'openai', '/v1', true);
      script([{ status: 503, hold: true }]);
      await save(chosen);
      const marker = randomUUID();
      await api('tickets', { body: marker, operationId: randomUUID() });
      await waitForSend();
      await save(
        action === 'disable automation'
          ? { kind: 'off', agentId: binding.agentId }
          : { kind: 'grant', id: binding.keyId, agentId: binding.agentId, grant: false },
      );
      releaseProvider();
      const result = await waitForAttempt();
      assert.equal(result.reason, 'authorize-denied', reports().join(', '));
      assert.equal(sends().length, 1);
      assert.equal(sends()[0].path, '/v1/chat/completions');
      assert.equal(sends()[0].keyMatched, true);
      const { service, runner } = collect([marker]);
      const outbound = runner.find((e) => e.event === 'provider.use' && e.providerStatus === 503);
      assert.ok(outbound?.requestId && outbound.adapter === 'openai');
      const events = service.filter((e) => e.executionAttemptId === outbound.executionAttemptId);
      assert.equal(events.filter((e) => e.event === 'provider.use' && e.admitted).length, 1);
      const denied = events.find((e) => e.event === 'provider.use' && e.outcome === 'denied');
      assert.equal(denied?.level, 'WARN');
      assert.equal(denied?.operationId, outbound.operationId);
      assert.equal(
        denied?.reason,
        action === 'disable automation' ? 'automation-off' : 'key-access-denied',
      );
      assert.ok(events.some((e) => e.event === 'runtime.exit' && e.reason === 'authorize-denied'));
    },
  );

test(
  'OpenAI assignment stops on invalid tool calls, missing usage, budget, turns and timeout with no effect',
  { timeout: 45000 },
  async (t) => {
    const { api, binding, save, destination, script, waitForAttempt, reports, sends, retry } =
      await company(t);
    const chosen = await destination(binding.agentId, 'wire', 'openai', '/v1');
    const read = { tool: 'ticket_read', input: { ticketKey: '$ticketKey' } };
    const duplicate = {
      id: 'duplicate',
      type: 'function',
      function: { name: 'ticket_read', arguments: '{}' },
    };
    const cases = [
      [{ tool: 'outside_scope' }, 'unexpected-tools', {}],
      [{ ...read, arguments: '{bad' }, 'invalid-tool-arguments', {}],
      [{ ...read, calls: [duplicate, duplicate] }, 'duplicate-tool-call', {}],
      [{ ...read, usage: null }, 'missing-usage', {}],
      [
        { ...read, usage: { prompt_tokens: 1, completion_tokens: 10, total_tokens: 4 } },
        'invalid-usage',
        {},
      ],
      [read, 'budget-limit', { budget: 0.00001 }],
      [read, 'turn-limit', { maxTurns: 1 }],
      [{ stall: true }, 'timeout', { seconds: 2 }],
    ] as const;
    script(cases.map(([step]) => step));
    let previous: string | undefined;
    let count = 0;
    for (const [, reason, limits] of cases) {
      await save({ ...chosen, ...limits });
      if (previous) await retry(previous);
      else await api('tickets', { body: randomUUID(), operationId: randomUUID() });
      const result = await waitForAttempt(count++);
      assert.equal(result.reason, reason, reports().slice(-7).join(', '));
      assert.equal(result.tool, null);
      if (reason === 'missing-usage' || reason === 'invalid-usage')
        assert.equal(result.costUsd, null);
      assert.equal(sends().length, count);
      previous = result.id;
    }
    assert.equal((await api('tickets/NS-1')).messages.length, 1);
  },
);

test(
  'OpenAI assignments isolate mixed simultaneous Claude and compatible gateways including a shared endpoint',
  { timeout: 40000 },
  async (t) => {
    const scenario = await company(t);
    const { api, save, destination, script, reports, sends, releaseProvider } = scenario;
    const agents = await assignments(scenario, ['Ben', 'Ada', 'Casey', 'Alex']);
    const profiles = [
      ['claude', 'model-east', '/east', 'high'],
      ['claude', 'model-west', '/west', null],
      ['openai', 'model-chat', '/chat/v1', 'high'],
      ['openai', 'shared-left', '/shared/v1', 'high'],
      ['openai', 'shared-right', '/shared/v1', null],
    ] as const;
    script(profiles.map(() => ({ hold: true })));
    for (const [i, [provider, model, prefix, effort]] of profiles.entries()) {
      const choice = await destination(agents[i]!, model, provider, prefix);
      await save({ ...choice, effort });
    }
    for (let n = 0; n < 200 && sends().length < profiles.length; n++) await delay(100);
    const requests = sends();
    assert.equal(requests.length, profiles.length, reports().join(', '));
    assert.ok(
      (await api('runtime')).attempts.every((a: { status: string }) => a.status === 'running'),
    );
    for (const [provider, model, prefix, effort] of profiles) {
      const sent = requests.find((r) => r.model === model);
      assert.ok(sent?.keyMatched);
      assert.equal(
        sent.path,
        prefix + (provider === 'claude' ? '/v1/messages' : '/chat/completions'),
      );
      assert.equal(sent.effort, effort);
      assert.equal(
        sent.tools.some((n: string) => n.endsWith('ticket_message_append')),
        model === 'shared-right',
      );
    }
    releaseProvider();
    for (let n = 0; n < 100; n++) {
      const { attempts } = await api('runtime');
      if (attempts.every((a: { status: string }) => a.status === 'failed')) break;
      await delay(100);
    }
    const { attempts } = await api('runtime');
    assert.equal(attempts.length, profiles.length);
    assert.ok(
      attempts.every((a: { reason: string }) => a.reason === 'no-submission'),
      reports().join(', '),
    );
    assert.equal(sends().length, profiles.length);
  },
);

async function* paddedStream(tail: string) {
  const comment = Buffer.from(':' + 'x'.repeat(65534) + '\n');
  for (let i = 0; i < 255; i++) yield comment;
  if (tail) yield Buffer.from(tail);
  yield comment;
}

for (const tail of ['data: {\n', 'data: {\r\n', 'data: {"ty', 'da', 'data: {"type":"ping"}\n\n']) {
  test('Claude stream reports provider-response-too-large after ' + JSON.stringify(tail), async () => {
    const failures: string[] = [];
    const host = claudeChunks(paddedStream(tail), 'host', (reason) => failures.push(reason));
    const worker = claudeChunks(host, 'worker', (reason) => failures.push(reason));
    await assert.rejects(buffer(worker), { message: 'provider-response-too-large' });
    assert.deepEqual(failures, ['provider-response-too-large', 'provider-response-too-large']);
  });
}

test('Claude stream preserves multiline data, incomplete EOF and both size limits', async () => {
  const source = async function* () {
    yield Buffer.from('data: {\r');
    yield Buffer.from('\ndata: "type":"ping"}\r\n\r\n: tail');
  };
  const output = await buffer(claudeChunks(source(), 'host', assert.fail));
  assert.deepEqual(output, await buffer(source()));
  const exact = await buffer(claudeChunks(paddedStream(''), 'host', assert.fail));
  assert.equal(exact.length, 16 * 1024 * 1024);
  const tooLong = async function* () {
    yield Buffer.alloc(1024 * 1024 + 1, 'x');
  };
  await assert.rejects(buffer(claudeChunks(tooLong(), 'host', assert.fail)), {
    message: 'invalid-event-stream',
  });
});

for (const coalesced of ['', '\n', '\r', '\r\n']) {
  test(`Claude stream recognizes a split marker at the parser limit (coalesced: ${JSON.stringify(coalesced)})`, async () => {
    const data = 'data: {' + ' '.repeat(1024 * 1024 - 1) + (coalesced || '\n');
    const source = async function* () {
      if (!coalesced) yield Buffer.from(data);
      yield Buffer.from((coalesced ? data : '') + ': hive:prov');
      yield Buffer.from('ider-response-too-');
      yield Buffer.from('large\n');
    };
    const failures: string[] = [];
    const worker = claudeChunks(source(), 'worker', (reason) => failures.push(reason));
    await assert.rejects(buffer(worker), { message: 'provider-response-too-large' });
    assert.deepEqual(failures, ['provider-response-too-large']);
  });
}

test('Claude stream preserves ordinary split comments and enforces the limit on mismatches', async () => {
  const source = async function* (padding: number) {
    yield Buffer.from('data: {' + ' '.repeat(padding) + '\n: hive:prov');
    yield Buffer.from('ider-other');
    yield Buffer.from('\ndata: "type":"ping"}\n\n');
  };
  assert.deepEqual(await buffer(claudeChunks(source(0), 'worker', assert.fail)), await buffer(source(0)));
  await assert.rejects(buffer(claudeChunks(source(1024 * 1024 - 1), 'worker', assert.fail)), {
    message: 'invalid-event-stream',
  });
});

async function* streamChunks(...chunks: Buffer[]) {
  yield* chunks;
}

for (const [event, reason] of [
  [{ type: 'error' }, 'provider-stream-error'],
  [{ type: 'message_delta', delta: { stop_reason: 'refusal' } }, 'refusal'],
] as const) {
  test(`Claude stream dispatches ${reason} before a partial comment after a bare CR`, async () => {
    const input = Buffer.from('data: ' + JSON.stringify(event) + '\n\r:');
    const hostFailures: string[] = [];
    const workerFailures: string[] = [];
    const host = claudeChunks(streamChunks(input), 'host', (value) => hostFailures.push(value));
    const worker = claudeChunks(host, 'worker', (value) => workerFailures.push(value));
    assert.deepEqual(await buffer(worker), input);
    assert.deepEqual(hostFailures, [reason]);
    assert.deepEqual(workerFailures, [reason]);
  });
}

test('Claude stream keeps a split CRLF inside a multiline event', async () => {
  const chunks = [
    Buffer.from('data: {\r'),
    Buffer.from('\n: hive:prov'),
    Buffer.from('ider-other\ndata: "type":"ping"}\n\n'),
  ];
  const worker = claudeChunks(streamChunks(...chunks), 'worker', assert.fail);
  assert.deepEqual(await buffer(worker), Buffer.concat(chunks));
});
