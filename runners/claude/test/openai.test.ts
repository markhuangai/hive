import { buffer } from 'node:stream/consumers';
import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { assignment } from '../src/contract.ts';
import { nativeStream } from '../src/native-stream.ts';
import { send, ResponseCapture, ProviderFailure } from '../src/provider.ts';
import { estimate, priceSchema, pricingLookupEvidence } from '../src/pricing.ts';

const price = priceSchema.parse({
  source: 'manual',
  revision: 3,
  rates: {
    input: 2,
    output: 4,
    cacheRead: 0,
    cacheWrite: 3,
    reasoning: 8,
    tiers: [
      { size: 200_000, input: 3, output: 8 },
      { size: 300_000, input: 6, output: 15 },
    ],
  },
});

test('relay pricing diagnostics retain no unverified catalog labels on success or failure', () => {
  const labels = {
    operationId: randomUUID(),
    catalogProvider: 'private-fixture-provider-marker',
    catalogModel: 'private-fixture-model-marker',
  };
  const result = { providerStatus: 200, durationMs: 9 };
  const found = pricingLookupEvidence(labels, { ...result, outcome: 'found', rates: price.rates });
  const failed = pricingLookupEvidence(labels, {
    ...result,
    outcome: 'failed',
    reason: 'no-catalog-price',
  });
  for (const event of [found, failed]) {
    assert.equal(event.operationId, labels.operationId);
    assert.equal(event.adapter, 'openai');
    assert.equal(event.providerStatus, result.providerStatus);
    assert.equal(event.durationMs, result.durationMs);
    assert.equal(event.omittedModelCount, 1);
    assert.equal('catalogProvider' in event, false);
    assert.equal('catalogModel' in event, false);
    assert.equal(JSON.stringify(event).includes('private-fixture-'), false);
  }
  assert.deepEqual(found.outcome === 'found' && found.rates, price.rates);
  assert.equal(failed.outcome === 'failed' && failed.reason, 'no-catalog-price');
});

test('estimates charge reported subsets once, use inclusive context tiers and reject inconsistent counts', () => {
  const sample = (input: number) => ({
    prompt_tokens: input,
    completion_tokens: 10,
    total_tokens: input + 10,
    prompt_tokens_details: { cached_tokens: 5, cache_write_tokens: 2 },
    completion_tokens_details: { reasoning_tokens: 6 },
  });
  assert.equal(estimate(price, sample(10)).usage.costUsd, (6 + 6 + 16 + 48) / 1e6);
  assert.equal(estimate(price, sample(200_000)).usage.costUsd, (200_000 * 3 + 80) / 1e6);
  assert.equal(estimate(price, sample(300_000)).usage.costUsd, (300_000 * 6 + 150) / 1e6);
  for (const usage of [
    sample(5),
    { ...sample(10), total_tokens: 10 },
    { ...sample(12), completion_tokens: -1 },
    { ...sample(50), completion_tokens_details: { reasoning_tokens: 11 } },
    {},
    sample(Number.MAX_SAFE_INTEGER),
  ]) {
    assert.throws(() => estimate(price, usage), /invalid-usage/);
  }
  assert.throws(() => estimate(price, null), /missing-usage/);
});

test('estimates avoid overflow from finite per-million rates', () => {
  const high = priceSchema.parse({ ...price, rates: { input: 1e307, output: 0 } });
  assert.equal(estimate(high, { prompt_tokens: 100, completion_tokens: 0 }).usage.costUsd, 1e303);
  assert.throws(
    () => estimate(high, { prompt_tokens: 100_000_000, completion_tokens: 0 }),
    /invalid-usage/,
  );
});

async function endpoint(t: TestContext) {
  const directory = await mkdtempDisposable(join(tmpdir(), 'hive-openai-'));
  const { path } = directory;
  const key = randomUUID();
  await writeFile(join(path, 'expected-key'), key, { mode: 0o600 });
  const server = spawn(process.execPath, ['test/provider.ts', path], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  t.after(async () => {
    if (server.pid && server.exitCode === null && server.signalCode === null) {
      const exited = once(server, 'exit');
      server.kill();
      await exited;
    }
    await directory.remove();
  });
  const ready = await Promise.race([
    once(server.stdout, 'data', { signal: AbortSignal.timeout(10000) }),
    once(server, 'exit').then(() => {
      throw new Error('Controlled provider exited before startup');
    }),
  ]);
  const origin = String(ready[0]).trim();
  const ca = await readFile(join(path, 'ca.pem'), 'utf8');
  const trusted = getCACertificates('default');
  setDefaultCACertificates([...trusted, ca]);
  t.after(() => setDefaultCACertificates(trusted));
  return {
    key,
    origin,
    async script(steps: unknown[]) {
      await writeFile(join(path, 'script.json'), JSON.stringify(steps));
    },
    async calls() {
      return (await readFile(join(path, 'requests.jsonl'), 'utf8'))
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    },
  };
}

const job = assignment.parse({
  provider: 'openai',
  harness: 'codex',
  price,
  attemptId: randomUUID(),
  operationId: randomUUID(),
  installationId: randomUUID(),
  agentId: randomUUID(),
  ticketKey: 'NS-1',
  actionId: randomUUID(),
  actionKind: 'work',
  claimId: randomUUID(),
  model: 'exact-alias',
  effort: null,
  slot: 1,
  generation: 1,
  maxTurns: 3,
  seconds: 10,
  budget: 1,
  tools: ['ticket_read'],
  prompt: 'Read the ticket',
  token: randomUUID(),
  connectionId: randomUUID(),
  destinationRevision: 2,
  keyId: randomUUID(),
  keyVersion: 1,
});
test('Responses keeps the HTTPS prefix and records usage only after completion', async (t) => {
  const provider = await endpoint(t);
  const target = {
    baseUrl: provider.origin + '/prefix',
    ciphertext: randomUUID(),
    context: {
      vaultId: randomUUID(),
      companyId: randomUUID(),
      secretId: randomUUID(),
      privateOwner: null,
      version: 1,
      operationId: randomUUID(),
      recoveryKeyId: 'a'.repeat(64),
    },
  };
  const call = () =>
    send(
      target,
      provider.key,
      '/responses',
      AbortSignal.timeout(10000),
      Buffer.from(JSON.stringify({ model: job.model, input: [], stream: true })),
    );
  const recorded: number[] = [];
  const response = await call();
  await buffer(
    nativeStream(response, job, ({ usage }) => {
      assert.notEqual(usage.costUsd, null);
      if (usage.costUsd === null) throw new Error('Expected priced usage');
      recorded.push(usage.costUsd);
    }),
  );
  assert.deepEqual(recorded, [62 / 1e6]);
  const [request] = await provider.calls();
  assert.equal(request.path, '/prefix/responses');
  assert.equal(request.keyMatched, true);
  await provider.script([{ status: 307, location: provider.origin + '/other' }]);
  await assert.rejects(call(), /provider-redirect/);
  assert.equal((await provider.calls()).length, 2);
  await provider.script([{ page: { error: 'unexpected JSON ' + provider.key } }]);
  await assert.rejects(
    call(),
    (e) =>
      e instanceof ProviderFailure &&
      e.status === 200 &&
      e.diagnostic?.responseBody.includes('unexpected JSON [REDACTED]') === true,
  );
});

test('a complete key at the capture boundary is masked before a partial match', () => {
  const capture = new ResponseCapture();
  const key = 'x-synthetic-credential-x';
  const prefix = '.'.repeat(8192 - key.length);
  capture.push(Buffer.from(prefix + key + 'extra'));
  const fields = capture.fields(key);
  assert.ok(fields.truncated);
  assert.equal(fields.responseBody.slice(prefix.length), '[REDACTED]');
});

test('a late SSE failure retains the provider explanation and masks the key', async () => {
  const capture = new ResponseCapture();
  async function* interrupted() {
    yield Buffer.from('data: {"type":"response.created","text":"' + 'x'.repeat(9000) + '"}\n\n');
    yield Buffer.from(
      'data: {"type":"response.failed","error":{"message":"route denied fixture-secret"}}\n\n',
    );
  }
  await assert.rejects(
    buffer(nativeStream(interrupted(), job, () => assert.fail('unexpected receipt'), capture)),
    /provider-stream-error/,
  );
  const detail = capture.fields('fixture-secret');
  assert.equal(detail.truncated, false);
  assert.ok(detail.responseBody.includes('route denied [REDACTED]'));
});

test('interrupted Responses stream never records successful usage', async () => {
  const capture = new ResponseCapture();
  async function* incomplete() {
    yield Buffer.from('data: {"type":"response.created"}\n\npartial-cred');
  }
  await assert.rejects(
    buffer(nativeStream(incomplete(), job, () => assert.fail('unexpected receipt'), capture)),
    /missing-usage/,
  );
  assert.ok(capture.truncated);
  assert.ok(!capture.fields('partial-credential').responseBody.includes('partial-cred'));
});

test('terminal usage distinguishes absent from invalid counts', async () => {
  for (const [usage, reason] of [
    [null, /missing-usage/],
    [{ input_tokens: -1 }, /invalid-usage/],
  ] as const) {
    async function* stream() {
      yield Buffer.from(
        'data: ' + JSON.stringify({ type: 'response.completed', response: { usage } }) + '\n\n',
      );
    }
    await assert.rejects(
      buffer(nativeStream(stream(), job, () => assert.fail('unexpected receipt'))),
      reason,
    );
  }
});

test('CLI disconnect after confirmed usage keeps the next turn eligible', async () => {
  const { createServer } = await import('node:http');
  const { gateway } = await import('../src/gateway.ts');
  const { setTimeout: delay } = await import('node:timers/promises');
  await using dir = await mkdtempDisposable(join(tmpdir(), 'hive-receipt-'));
  const socket = join(dir.path, 'relay.sock');
  const relay = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(
      'data: ' +
        JSON.stringify({
          type: 'response.completed',
          response: {
            output: [{ type: 'function_call' }],
            usage: { input_tokens: 12, output_tokens: 3, total_tokens: 15 },
          },
        }) +
        '\n\n',
    );
    const timer = setInterval(() => res.write(': keepalive\n\n'), 10);
    res.on('close', () => clearInterval(timer));
  });
  relay.listen(socket);
  await once(relay, 'listening');
  const bridge = await gateway(socket, job, new AbortController().signal);
  try {
    const closed = once(relay, 'connection').then(([connection]) => once(connection, 'close'));
    const response = await fetch(bridge.url + '/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bridge.apiKey },
      body: JSON.stringify({ tools: [] }),
    });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    await reader.read();
    await reader.cancel();
    await Promise.race([closed, delay(1500)]);
    assert.equal(bridge.totals.inputTokens, 12);
    assert.equal(bridge.failure(), undefined);
  } finally {
    bridge.close();
    relay.closeAllConnections();
    relay.close();
  }
});

test('nullable delta preserves initial Anthropic usage and confirms a tool turn', async () => {
  async function* events() {
    for (const event of [
      {
        type: 'message_start',
        message: {
          usage: { input_tokens: 9, cache_read_input_tokens: 4, cache_creation_input_tokens: null },
        },
      },
      {
        type: 'message_delta',
        delta: { stop_reason: 'tool_use' },
        usage: { input_tokens: null, cache_read_input_tokens: null, output_tokens: 2 },
      },
      { type: 'message_stop' },
    ])
      yield Buffer.from('data: ' + JSON.stringify(event) + '\n\n');
  }
  const recorded: number[] = [];
  await buffer(
    nativeStream(events(), { ...job, harness: 'claude', provider: 'claude' }, ({ usage }, done) => {
      assert.equal(done, false);
      recorded.push(usage.inputTokens);
    }),
  );
  assert.deepEqual(recorded, [13]);
});

test('incomplete Responses still records billed usage once', async () => {
  async function* events() {
    yield Buffer.from(
      'data: ' +
        JSON.stringify({
          type: 'response.incomplete',
          response: {
            usage: {
              input_tokens: 8,
              output_tokens: 4,
              total_tokens: 12,
              input_tokens_details: { cached_tokens: null },
              output_tokens_details: { reasoning_tokens: null },
            },
          },
        }) +
        '\n\n',
    );
  }
  const recorded: number[] = [];
  await buffer(
    nativeStream(events(), job, ({ usage }, done) => {
      assert.equal(done, true);
      recorded.push(usage.outputTokens);
    }),
  );
  assert.deepEqual(recorded, [4]);
});

test('host relay accepts the next turn after a confirmed tool stream is closed', async (t) => {
  const { createServer } = await import('node:http');
  const { generateKeyPairSync } = await import('node:crypto');
  const { CompactEncrypt } = await import('jose');
  const { providerSession } = await import('../src/gateway.ts');
  const { loadVault } = await import('../src/vault.ts');
  const provider = await endpoint(t);
  await provider.script([{ tool: 'ticket_read', keepOpen: true }, {}]);
  await using dir = await mkdtempDisposable(join(tmpdir(), 'hive-host-turn-'));
  const file = join(dir.path, 'recovery');
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  await writeFile(file, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
  const vault = loadVault(file);
  const context = {
    vaultId: randomUUID(),
    companyId: randomUUID(),
    secretId: job.keyId,
    privateOwner: null,
    version: job.keyVersion,
    operationId: randomUUID(),
    recoveryKeyId: vault.keyId,
  };
  const ciphertext = await new CompactEncrypt(Buffer.from(provider.key))
    .setProtectedHeader({ alg: 'RSA-OAEP-256', enc: 'A256GCM', kid: vault.keyId, hive: context })
    .encrypt(publicKey);
  const socket = join(dir.path, 'host.sock');
  let receipts = 0;
  const host = createServer((req, res) => {
    req.resume();
    if (req.url === '/v1/authorize')
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ context, ciphertext, baseUrl: provider.origin }));
    else if (req.url === '/v1/usage') {
      receipts++;
      res.writeHead(204).end();
    } else res.writeHead(404).end();
  });
  host.listen(socket);
  await once(host, 'listening');
  const session = providerSession(socket, job, vault, AbortSignal.timeout(10000));
  const finished = Promise.withResolvers<void>();
  const relay = createServer(async (req, res) => {
    await session.serve(req, res);
    finished.resolve();
  });
  relay.listen(0, '127.0.0.1');
  await once(relay, 'listening');
  try {
    const addr = relay.address();
    assert.ok(addr && typeof addr !== 'string');
    const turn = () =>
      fetch('http://127.0.0.1:' + addr.port, {
        method: 'POST',
        body: JSON.stringify({
          model: job.model,
          stream: true,
          input: [],
          tools: [{ name: 'mcp__hive__ticket_read' }],
        }),
        signal: AbortSignal.timeout(5000),
      });
    const first = await turn();
    assert.equal(first.status, 200);
    const reader = first.body!.getReader();
    let stream = '';
    while (!stream.includes('response.completed')) {
      const chunk = await reader.read();
      assert.ok(!chunk.done);
      stream += Buffer.from(chunk.value).toString();
    }
    await reader.cancel();
    await finished.promise;
    const second = await turn();
    assert.equal(second.status, 200);
    await second.text();
    assert.equal(receipts, 2);
  } finally {
    for (const server of [relay, host]) {
      server.closeAllConnections();
      server.close();
    }
  }
});

test('a plain-text upstream rejection leaves a terminal relay reason', async () => {
  const { createServer } = await import('node:http');
  const { gateway } = await import('../src/gateway.ts');
  await using dir = await mkdtempDisposable(join(tmpdir(), 'hive-rejected-'));
  const socket = join(dir.path, 'relay.sock');
  const relay = createServer((req, res) => {
    req.resume();
    res.writeHead(413, { 'content-type': 'text/plain' }).end('Request too large');
  });
  relay.listen(socket);
  await once(relay, 'listening');
  const bridge = await gateway(socket, job, new AbortController().signal);
  try {
    const response = await fetch(bridge.url + '/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bridge.apiKey },
      body: JSON.stringify({ tools: [] }),
    });
    assert.equal(response.status, 413);
    assert.equal(bridge.failure(), 'relay-unavailable');
  } finally {
    bridge.close();
    relay.closeAllConnections();
    relay.close();
  }
});

test('direct native jobs use only the matching Hive endpoint and record unpriced usage', async (t) => {
  const { gateway } = await import('../src/gateway.ts');
  const { createServer } = await import('node:http');
  const directory = await mkdtempDisposable(join(tmpdir(), 'hive-direct-'));
  t.after(() => directory.remove());
  const path = join(directory.path, 'worker.sock');
  const paths: string[] = [];
  const socket = createServer(async (req, res) => {
    await buffer(req);
    paths.push(req.url ?? '');
    const usage = { input_tokens: 3, output_tokens: 4, total_tokens: 7 };
    const events =
      req.url === '/v1/messages'
        ? [
            { type: 'message_start', message: { usage } },
            { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage },
            { type: 'message_stop' },
          ]
        : [{ type: 'response.completed', response: { usage, output: [] } }];
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
  });
  socket.listen(path);
  await once(socket, 'listening');
  t.after(() => {
    socket.close();
    socket.closeAllConnections();
  });
  assert.throws(() => assignment.parse({ ...job, price: null, budget: null }));
  assert.equal(estimate(null, { prompt_tokens: 3, completion_tokens: 4 }).usage.costUsd, null);
  for (const harness of ['claude', 'codex']) {
    const codex = harness === 'codex';
    const direct = assignment.parse({
      ...job,
      harness,
      provider: codex ? 'openai' : 'claude',
      direct: true,
      price: null,
      budget: null,
    });
    const bridge = await gateway(path, direct, new AbortController().signal);
    try {
      const response = await fetch(bridge.url + (codex ? '/responses' : '/v1/messages'), {
        method: 'POST',
        headers: codex
          ? { authorization: 'Bearer ' + bridge.apiKey }
          : { 'x-api-key': bridge.apiKey },
        body: JSON.stringify({ model: job.model, tools: [], stream: true }),
      });
      assert.equal(response.status, 200);
      await response.text();
      assert.deepEqual(bridge.totals, { inputTokens: 3, outputTokens: 4, costUsd: null });
    } finally {
      bridge.close();
    }
  }
  assert.deepEqual(paths, ['/v1/messages', '/v1/responses']);
});
