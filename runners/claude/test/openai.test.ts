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
import { createServer } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { read, json } from '../src/http.ts';
import { runOpenAI, chatCompletion } from '../src/openai.ts';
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
const request = {
  model: job.model,
  messages: [{ role: 'user', content: job.prompt }],
  tools: [{ type: 'function', function: { name: 'ticket_read', parameters: { type: 'object' } } }],
};

test('empty relay denial preserves previous OpenAI usage', async (t) => {
  const provider = await endpoint(t);
  await provider.script([{ tool: 'ticket_read' }]);
  const mcp = new McpServer({ name: 'tickets', version: '1' });
  mcp.registerTool('ticket_read', {}, async () => ({
    content: [{ type: 'text', text: 'ticket' }],
  }));
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: randomUUID,
    enableJsonResponse: true,
  });
  await mcp.connect(transport);
  let turns = 0;
  const signal = AbortSignal.timeout(10000);
  const server = createServer(async (req, res) => {
    if (req.url === '/mcp') return transport.handleRequest(req, res);
    const body = JSON.parse((await read(req)).toString());
    if (++turns === 2) {
      res.writeHead(403).end();
      return;
    }
    json(res, 200, await chatCompletion(job, provider.origin, provider.key, body, signal));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await mcp.close();
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const result = await runOpenAI(
    job,
    { url: 'http://127.0.0.1:' + address.port, apiKey: randomUUID(), mcpToken: randomUUID() },
    signal,
  );
  assert.equal(result.reason, 'authorize-denied');
  assert.equal(turns, 2);
  assert.deepEqual(result.usage, { inputTokens: 15, outputTokens: 8, costUsd: 62 / 1e6 });
});

test('a normalized HTTPS destination retains its routing prefix', async (t) => {
  const provider = await endpoint(t);
  const base = provider.origin.replace('127.0.0.1', 'LOCALHOST') + '/gateway';
  await chatCompletion(job, base, provider.key, request, AbortSignal.timeout(10000));
  assert.equal((await provider.calls())[0].path, '/gateway/chat/completions');
});

test('provider fixture rejects a bare key as Chat Completions authentication', async (t) => {
  const provider = await endpoint(t);
  const response = await fetch(provider.origin + '/chat/completions', {
    method: 'POST',
    headers: { authorization: provider.key },
    body: JSON.stringify(request),
  });
  await response.text();
  assert.equal((await provider.calls())[0].keyMatched, false);
});

test('simultaneous Chat Completions requests isolate HTTPS prefixes, keys, aliases and provider default effort', async (t) => {
  const a = await endpoint(t);
  const b = await endpoint(t);
  const signal = AbortSignal.timeout(10000);
  const second = { ...job, model: 'wire/model', effort: 'high' as const };
  const [first, other] = await Promise.all([
    chatCompletion(job, a.origin + '/prefix/v1/', a.key, request, signal),
    chatCompletion(
      second,
      b.origin + '/gateway',
      b.key,
      { ...request, model: second.model, reasoning_effort: second.effort },
      signal,
    ),
  ]);
  assert.deepEqual(first.usage, { inputTokens: 15, outputTokens: 8, costUsd: 62 / 1e6 });
  assert.deepEqual(other.usage, first.usage);
  assert.deepEqual(await a.calls(), [
    {
      path: '/prefix/v1/chat/completions',
      model: 'exact-alias',
      effort: null,
      tools: job.tools,
      keyMatched: true,
    },
  ]);
  assert.deepEqual(await b.calls(), [
    {
      path: '/gateway/chat/completions',
      model: second.model,
      effort: 'high',
      tools: job.tools,
      keyMatched: true,
    },
  ]);
  const send = (overrides: object) =>
    chatCompletion(job, a.origin, a.key, { ...request, ...overrides }, signal);
  await assert.rejects(send({ model: 'wrong' }), /unexpected-model/);
  await assert.rejects(send({ reasoning_effort: 'high' }), /unexpected-effort/);
  await assert.rejects(send({ tools: [] }), /unexpected-tools/);
  await assert.rejects(send({ stream: true }), /invalid-request/);
  assert.equal((await a.calls()).length, 1);
});

test('one send rejects redirects, unsupported requests and missing usage without provider details or SDK retries', async (t) => {
  const provider = await endpoint(t);
  const steps = [
    [{ status: 307, location: provider.origin + '/leak' }, 'provider-redirect'],
    [{ status: 401, text: randomUUID() }, 'provider-authentication'],
    [{ status: 400, param: 'reasoning_effort' }, 'unsupported-effort'],
    [{ status: 400, param: 'tools' }, 'missing-tool-support'],
    [{ status: 404, param: 'model' }, 'unsupported-model'],
    [{ status: 422, param: 'other' }, 'unsupported-parameter'],
    [{ status: 429 }, 'provider-rate-limit'],
    [{ status: 503 }, 'provider-unavailable'],
    [{ usage: null }, 'missing-usage'],
    [{ usage: { prompt_tokens: 2 } }, 'invalid-usage'],
  ] as const;
  await provider.script(steps.map(([step]) => step));
  for (const [, reason] of steps) {
    await assert.rejects(
      chatCompletion(job, provider.origin, provider.key, request, AbortSignal.timeout(10000)),
      { message: reason },
    );
  }
  assert.equal((await provider.calls()).length, steps.length);
});
