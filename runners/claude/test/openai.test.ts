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
import { send } from '../src/provider.ts';
import { estimate, priceSchema } from '../src/pricing.ts';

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
});

test('interrupted Responses stream never records successful usage', async () => {
  async function* incomplete() {
    yield Buffer.from('data: {"type":"response.created"}\n\n');
  }
  await assert.rejects(
    buffer(nativeStream(incomplete(), job, () => assert.fail('unexpected receipt'))),
    /missing-usage/,
  );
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
