import { attempts } from '../src/attempts.ts';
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
        HIVE_LOG: 'debug',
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
  const { call, context, key, seal, baseUrl, dir, logs } = await setup(t, true);
  const script = join(dir, 'script.json');
  writeFileSync(
    script,
    JSON.stringify([
      {},
      { status: 307, location: baseUrl + '/other' },
      { status: 503, text: 'upstream detail ' + key },
    ]),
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
  assert.ok(logs().includes('upstream detail [REDACTED]'));
  const exchanges = logs()
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .filter((e) => e.responseBody);
  assert.deepEqual(
    exchanges.map((e) => e.level),
    ['DEBUG', 'ERROR', 'ERROR'],
  );
  assert.ok(exchanges[0].responseBody.includes('capabilities'));
  assert.deepEqual(
    exchanges.map((e) => e.providerStatus),
    [200, 307, 503],
  );
  assert.ok(exchanges.every((e) => Number.isInteger(e.durationMs) && e.durationMs >= 0));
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
      sessionVerified: false,
      freshVerified: false,
    }),
  );
});

function assignment(): Start {
  return {
    provider: 'claude',
    harness: 'claude',
    price: { source: 'manual', revision: 1, rates: { input: 1, output: 1, tiers: [] } },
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

test('the host reserves a native ticket prompt larger than one MiB', async (t) => {
  const { call } = await setup(t);
  const job = {
    ...assignment(),
    harness: 'claude',
    prompt: 'x'.repeat(1024 * 1024),
    instance: randomUUID(),
    runnerId: randomUUID(),
  };
  assert.equal(
    (await call('/v1/reserve', { ...job, direct: true, price: null, budget: null })).status,
    422,
  );
  assert.equal((await call('/v1/reserve', { ...job, price: null })).status, 422);
  assert.equal((await call('/v1/reserve', { ...job, model: '-bad' })).status, 422);
  assert.equal((await call('/v1/reserve', job)).status, 200);
});

test('the host reserves remote inference once and refuses a changed assignment', async (t) => {
  const { call } = await setup(t);
  const job = {
    ...assignment(),
    harness: 'claude',
    instance: randomUUID(),
    runnerId: randomUUID(),
  };
  assert.equal((await call('/v1/reserve', job)).status, 200);
  assert.equal((await call('/v1/reserve', job)).status, 200);
  assert.equal((await call('/v1/reserve', { ...job, model: 'other' })).status, 409);
  assert.equal((await call('/v1/status')).data.relaySessions, 1);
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

test('runner retains an exit until its report is acknowledged', async (t) => {
  if (process.env.HIVE_SLOT_TEST !== 'container') {
    const ran = spawnSync(
      'docker',
      [
        'run',
        '--rm',
        '--network',
        'none',
        '--read-only',
        '--cap-drop=ALL',
        '--cap-add=CHOWN',
        '--cap-add=DAC_OVERRIDE',
        '--tmpfs',
        '/scratch:mode=0711',
        '--tmpfs',
        '/tmp',
        '--mount',
        'type=bind,src=' + process.cwd() + ',dst=/app,readonly',
        '-w',
        '/app',
        '-e',
        'HIVE_SLOT_TEST=container',
        // Reuse the session smoke image so a tag refresh cannot consume the slot timeout.
        'node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530',
        'node',
        '--test',
        '--test-name-pattern',
        'runner retains an exit',
        'test/runner.test.ts',
      ],
      { timeout: 20000 },
    );
    const reason = (ran.error as NodeJS.ErrnoException | undefined)?.code ?? ran.signal ?? ran.status;
    assert.equal(ran.status, 0, 'isolated slot receipt test failed (' + String(reason) + ')');
    return;
  }
  const socket = join(tmpdir(), 'hive.sock');
  const listener = createServer();
  listener.listen(socket);
  await once(listener, 'listening');
  const jobs = attempts(socket, 2);
  t.after(async () => {
    await jobs.close();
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
  assert.equal(jobs.begin(first), 'running');
  assert.equal(jobs.begin({ ...first, slot: 2 }), null);
  assert.equal(jobs.begin(third), 'full');
  for (const job of [second, first]) {
    jobs.stop(job.attemptId);
    for (let i = 0; i < 100 && jobs.status(job.attemptId).status !== 'exited'; i++) await delay(10);
    assert.equal(jobs.status(job.attemptId).status, 'exited');
  }
  assert.equal(jobs.begin(third), 'full');
  assert.equal(jobs.begin(second), 'exited');
  jobs.acknowledge(second.attemptId);
  assert.equal(jobs.begin(third), 'running');
  assert.equal(jobs.status(first.attemptId).status, 'exited');
  assert.equal(jobs.status(second.attemptId).status, 'unknown');
});

test('a runner restart replaces a dead socket while leaving a live instance untouched', async (t) => {
  const { boot, replace, call } = await setup(t);
  const status = await call('/v1/status');
  const duplicate = boot();
  assert.equal((await once(duplicate, 'exit'))[0], 1);
  assert.equal((await call('/v1/status')).data.instanceId, status.data.instanceId);
  await replace(true);
});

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

test('provider tests correlate masked diagnostics and return only a result code', async (t) => {
  const { call, context, key, seal, baseUrl, dir, logs } = await setup(t, true);
  writeFileSync(
    join(dir, 'script.json'),
    JSON.stringify([
      { text: 'Greeting ' + key },
      { status: 422, param: 'output_config.effort', text: 'Unsupported ' + key },
    ]),
  );
  const input = {
    context,
    ciphertext: await seal(key),
    baseUrl,
    agentId: randomUUID(),
    connectionId: randomUUID(),
    operationId: randomUUID(),
    protocol: 'messages',
    model: 'opc',
    effort: 'max',
  };
  for (const result of ['replied', 'invalid-thinking']) {
    input.operationId = randomUUID();
    assert.deepEqual(await call('/v1/test', input), { status: 200, data: result });
    const entries = logs()
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .filter((e) => e.event === 'provider.test' && e.operationId === input.operationId);
    assert.equal(entries[0]?.outcome, 'dispatched');
    const capture = entries.find((e) => e.responseBody);
    const success = result === 'replied';
    assert.equal(capture.level, success ? 'DEBUG' : 'ERROR');
    assert.equal(capture.providerStatus, success ? 200 : 422);
    assert.ok(capture.durationMs >= 0 && capture.responseBody.includes('[REDACTED]'));
    assert.equal(capture.requestId, entries[0].requestId);
    assert.equal(entries.at(-1).outcome, success ? 'replied' : 'failed');
  }
});

test('private relay exposes no local execution controls', async (t) => {
  const { call, workers } = await setup(t);
  const id = randomUUID();
  assert.equal((await call('/v1/start', { attemptId: id })).status, 404);
  assert.equal((await call('/v1/cancel', { attemptId: id })).status, 404);
  assert.equal((await call('/v1/status/' + id)).status, 404);
  assert.deepEqual(workers(), []);
});
