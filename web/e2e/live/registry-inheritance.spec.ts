import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { z } from 'zod';
import { fixtureMcpReply, fixtureMcpTimeout } from './mcp-response';
import { approveNative } from './providers';
import { startSearch } from './registry-server';
import { LiveService } from './service';
import { company } from './workflow';

const origin = new URL('https://127.0.0.1:9443');
const model = 'fixture';
const revision = 'web-test';

async function site(page: Page, request: APIRequestContext, directory: string) {
  const config = join(directory, 'config.yaml');
  const live = new LiveService(directory, config, origin.origin);
  const password = randomUUID();
  await writeFile(
    config,
    JSON.stringify({
      portal: { secret: password },
      providers: [
        {
          name: 'Unused',
          protocol: 'responses',
          base_url: origin.origin + '/unused',
          api_key: randomUUID(),
          allowed_models: [model],
        },
      ],
    }),
    { mode: 0o600 },
  );
  try {
    await live.start({ HIVE_BUILD_REVISION: revision });
    const c = await company(page, live, password);
    const get = async (path: string): Promise<unknown> =>
      (await page.request.get(live.url + '/api/' + path)).json();
    const registry = async () =>
      z
        .object({ revision: z.number(), connections: z.array(z.object({ id: z.uuid() })) })
        .parse(await get('registry'));
    const save = async (edit: Record<string, unknown>) =>
      c.post('registry', { ...edit, expectedRevision: (await registry()).revision });
    const name = 'Access fixture';
    const enrollment = z
      .object({ id: z.uuid(), token: z.string() })
      .parse(await c.post('runners', { action: 'enroll', name }));
    const worker = directWorker(request, live.url, name, enrollment.token);
    expect((await worker.poll()) === null).toBe(true);
    async function enable(agentId: string) {
      const catalog = z
        .object({ revision: z.number(), configured: z.array(z.object({ id: z.uuid() })) })
        .parse(await get('providers'));
      await c.post('providers', {
        kind: 'direct',
        agentId,
        connectionId: catalog.configured[0]?.id,
        model,
        enabled: true,
        maxTurns: 4,
        seconds: 60,
        expectedRevision: catalog.revision,
      });
      await approveNative(page, live, enrollment.id, agentId, 'codex');
    }
    return {
      c,
      get,
      registry,
      save,
      worker,
      enable,
      live,
      config,
      url: live.url,
      [Symbol.asyncDispose]: () => live.stop(),
    };
  } catch (error) {
    await live.stop();
    throw error;
  }
}

test('global enable waits for the next attempt, respects exclusions and keeps IDs private', async ({
  page,
  request,
}) => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'inheritance-'));
  await using search = await startSearch();
  await using fixture = await site(page, request, home.path);
  const { c, registry, save, worker, enable } = fixture;
  await c.post('tickets', { body: 'Check figures independently.' });
  await c.handoff('Rowan', 'Maya', 'NS-1');
  await save({
    action: 'connection',
    name: 'Search',
    url: search.url,
    credential: { kind: 'bearer', token: search.token },
  });
  const id = (await registry()).connections[0]?.id;
  for (const agentId of [c.ids.Rowan, c.ids.Maya]) {
    await save({
      action: 'profile',
      profile: {
        agentId,
        installers: [],
        setup: '',
        bindings: [],
        connections: [{ id, excluded: agentId === c.ids.Maya ? ['lookup'] : [] }],
      },
    });
  }
  const toggle = (enabled: boolean) =>
    save({ action: 'tool', id, tool: 'lookup', enabled, affected: enabled ? [c.ids.Rowan] : [] });
  await toggle(false);
  await enable(c.ids.Rowan);
  const running = await worker.launch(c.ids.Rowan);
  expect((await running.list()).map((t) => t.name)).toEqual(['publish']);
  await toggle(true);
  expect((await running.list()).map((t) => t.name)).toEqual(['publish']);
  await running.reply();
  await c.post('tickets/NS-2/messages', { body: 'Please check again.' });
  const next = await worker.launch(c.ids.Rowan);
  expect(next.attemptId).not.toBe(running.attemptId);
  const granted = await next.list();
  const lookup = z.string().parse(granted.find((t) => t.name === 'lookup')?.id);
  const publish = z.string().parse(granted.find((t) => t.name === 'publish')?.id);
  await enable(c.ids.Maya);
  const excluded = await worker.launch(c.ids.Maya);
  const tools = await excluded.list();
  expect(tools.map((t) => t.name)).toEqual(['publish']);
  expect(tools[0]?.id).not.toBe(publish);
  // Both IDs are still valid for Rowan. Even the tool shared by both agents
  // must reject a call using another attempt's ID.
  for (const toolId of [lookup, publish]) {
    expect(await excluded.call(toolId)).toMatchObject({ error: { message: 'tool-denied' } });
    expect(search.calls).toHaveLength(0);
  }
  expect(await next.call(lookup)).toMatchObject({
    result: {
      structuredContent: {
        status: 'confirmed',
        result: { structuredContent: { receipt: search.receipt, figure: 42 } },
      },
    },
  });
  expect(search.calls).toEqual([{ name: 'lookup', arguments: { query: 'quarterly figure' } }]);
});

test('a lost publish response permits verification with existing access and warns the next turn', async ({
  page,
  request,
}) => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'verify-'));
  await using search = await startSearch();
  search.scenario.losePublishResponse = true;
  await using fixture = await site(page, request, home.path);
  const { c, registry, save, worker, enable, get, live, config } = fixture;
  const agentId = c.ids.Rowan;
  await c.post('tickets', { body: 'Publish the story.' });
  await c.handoff('Rowan', 'Maya', 'NS-1');
  await save({
    action: 'connection',
    name: 'Search',
    url: search.url,
    credential: { kind: 'bearer', token: search.token },
  });
  const id = (await registry()).connections[0]?.id;
  await save({
    action: 'profile',
    profile: {
      agentId,
      installers: [],
      setup: '',
      bindings: [],
      connections: [{ id, excluded: [] }],
    },
  });
  await enable(agentId);
  const snapshot = join(home.path, 'snapshot');
  const store = ['--data-dir', live.directory, '--config', config];
  const backup = execFileSync(live.binary, ['backup', ...store, '--output', snapshot], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const { manifestSha256 } = z.object({ manifestSha256: z.string() }).parse(JSON.parse(backup));
  const first = await worker.launch(agentId);
  const tools = await first.list();
  const operation = randomUUID();
  const publish = z.string().parse(tools.find((t) => t.name === 'publish')?.id);
  const lookup = z.string().parse(tools.find((t) => t.name === 'lookup')?.id);
  const lost = await first.call(publish, operation);
  expect(lost).toMatchObject({ result: { structuredContent: { status: 'uncertain' } } });
  const replay = await first.call(publish, operation);
  expect(await first.call(lookup)).toMatchObject({
    result: {
      structuredContent: {
        status: 'confirmed',
        result: { structuredContent: { published: true } },
      },
    },
  });
  await first.reply();
  expect(await get('runtime')).toMatchObject({
    attempts: [
      {
        status: 'completed',
        canRetry: false,
        externalCalls: [{ operationId: operation, status: 'uncertain' }, { status: 'confirmed' }],
      },
    ],
  });
  expect(await worker.poll()).toBeNull();
  await c.post('tickets/NS-2/messages', { body: 'Please finish this.' });
  const second = await worker.launch(agentId);
  await second.escalate();
  const { clarifications } = z
    .object({ clarifications: z.tuple([z.object({ ownerThreadTicketKey: z.string() })]) })
    .parse(await get('tickets/NS-2'));
  await enable(c.ids.Maya);
  const unrelated = await worker.launch(c.ids.Maya);
  await c.post('tickets/' + clarifications[0].ownerThreadTicketKey + '/messages', {
    body: 'Use the verified result.',
  });
  const linked = await worker.launch(agentId);
  expect(search.calls.map((c) => c.name)).toEqual(['publish', 'lookup']);
  for (const receipt of [lost, replay]) {
    expect(receipt).toMatchObject({
      result: {
        structuredContent: {
          status: 'uncertain',
          guidance: expect.stringContaining('read-only'),
        },
      },
    });
  }
  expect(first.instructions).toContain('before pushing');
  expect(first.instructions).not.toContain('earlier external call');
  expect(second.instructions).toContain('earlier external call');
  expect(second.instructions).not.toContain(operation);
  expect(unrelated.instructions).not.toContain('earlier external call');
  expect(linked.instructions).toContain('linkedOwnerReply ticket_direction');
  expect(linked.instructions).toContain('earlier external call');
  expect(linked.instructions).toContain('before pushing');
  expect(linked.instructions).not.toContain(operation);
  await live.stop();
  const report = join(home.path, 'report.json');
  execFileSync(
    live.binary,
    [
      'source-report',
      ...store,
      '--input',
      snapshot,
      '--manifest-sha256',
      manifestSha256,
      '--output',
      report,
    ],
    { stdio: 'ignore' },
  );
  const history = await readFile(report, 'utf8');
  const { externalCalls } = z
    .object({ externalCalls: z.array(z.array(z.string())) })
    .parse(JSON.parse(history));
  expect(externalCalls).toContainEqual([operation, first.attemptId, id, 'uncertain']);
  expect(
    history.includes('quarterly figure') ||
      history.includes(search.receipt) ||
      history.includes(search.token),
  ).toBe(false);
});

for (const outcome of ['failed', 'interrupted']) {
  test(`${outcome} setup needs owner resolution before retry, a later CLI failure does not`, async ({
    page,
    request,
  }) => {
    await using home = await mkdtempDisposable(join(tmpdir(), 'retry-'));
    await using fixture = await site(page, request, home.path);
    const { c, save, worker, enable, get, url } = fixture;
    const agentId = c.ids.Rowan;
    const setup = (script: string) =>
      save({
        action: 'profile',
        profile: { agentId, installers: [], setup: script, bindings: [], connections: [] },
      });
    const latest = async () =>
      z
        .object({
          attempts: z.array(
            z.object({
              id: z.uuid(),
              status: z.string(),
              reason: z.string(),
              canRetry: z.boolean(),
            }),
          ),
        })
        .parse(await get('runtime')).attempts[0];

    const script = outcome === 'interrupted' ? 'sleep 300' : 'exit 42';
    await setup(script);
    await enable(agentId);
    const first = await worker.launch(agentId);
    if (outcome === 'interrupted') {
      await c.post('runtime', { action: 'cancel', attemptId: first.attemptId });
      expect(await latest()).toMatchObject({ status: 'cancelling' });
    }
    await first.fail(script, 'setup-failed');
    const retry = {
      action: 'retry',
      attemptId: first.attemptId,
      expectedGeneration: first.generation,
    };
    const operationId = randomUUID();
    const rejected = await page.request.post(url + '/api/runtime', {
      headers: { Origin: url, 'x-operation-id': operationId },
      data: { ...retry, operationId },
    });
    expect(rejected.status()).toBe(409);
    expect(await rejected.json()).toMatchObject({ code: 'invalid-transition' });
    expect(await latest()).toEqual({
      id: first.attemptId,
      status: 'uncertain',
      reason: 'setup-failed',
      canRetry: false,
    });

    await c.post('runtime', { ...retry, action: 'resolve', note: 'Checked the setup effects.' });
    expect(await latest()).toMatchObject({ status: 'resolved', canRetry: true });
    await setup('true');
    await c.post('runtime', retry);
    const second = await worker.launch(agentId);
    expect(second.claimId).toBe(first.claimId);
    expect(second.generation).toBe(first.generation + 1);
    await second.fail('true', 'cli-failed');
    expect(await latest()).toEqual({
      id: second.attemptId,
      status: 'failed',
      reason: 'cli-failed',
      canRetry: true,
    });
    await c.post('runtime', {
      action: 'retry',
      attemptId: second.attemptId,
      expectedGeneration: second.generation,
    });
    const third = await worker.launch(agentId);
    expect(third.claimId).toBe(first.claimId);
    expect(third.generation).toBe(second.generation + 1);
    await third.reply();
  });
}

// Drive Hive through the direct worker protocol. Two occupied slots let us try
// one agent's still-live tool ID from the other agent's authenticated session.
function directWorker(wire: APIRequestContext, url: string, name: string, token: string) {
  const instance = randomUUID();
  let epoch = 0;
  const active = new Set<string>();
  const job = z.object({
    agentId: z.string(),
    claimId: z.string(),
    attemptId: z.uuid(),
    generation: z.int().positive(),
    ticketKey: z.string(),
    prompt: z.string(),
    token: z.string(),
  });
  async function post(path: string, data: unknown, headers: Record<string, string> = {}) {
    const response = await wire.post(url + '/runner/' + path, {
      headers: {
        host: origin.host,
        origin: origin.origin,
        'x-hive-runner': token,
        'x-hive-instance': instance,
        'x-hive-epoch': String(epoch),
        ...headers,
      },
      data,
      timeout: fixtureMcpTimeout,
    });
    expect(response.ok(), path + ' status ' + String(response.status())).toBe(true);
    return response;
  }
  async function poll(reports: unknown[] = []) {
    const res = await post('v1/poll', {
      name,
      capacity: 2,
      occupied: active.size,
      quarantined: 0,
      active: [...active],
      reports,
      harness: 'codex',
      cliVersion: '0.177.4',
      protocolVersion: 2,
      buildRevision: revision,
    });
    const result = z
      .object({ epoch: z.int().positive(), job: job.nullable() })
      .parse(await res.json());
    epoch = result.epoch;
    return result.job;
  }
  async function launch(agent: string) {
    const task = job.parse(await poll());
    expect(task.agentId).toBe(agent);
    const { attemptId, generation, ticketKey } = task;
    active.add(attemptId);
    const headers: Record<string, string> = { authorization: 'Bearer ' + task.token };
    const admission = await post('v1/launch', { attemptId, instanceId: instance }, headers);
    const payload = z
      .object({ ok: z.literal(true), setup: z.string().optional() })
      .parse(await admission.json());
    async function prepare() {
      const response = await post('v1/prepare', {}, headers);
      expect(await response.json()).toEqual({ ok: true });
    }
    if (payload.setup) await prepare();
    headers.accept = 'application/json, text/event-stream';
    let id = 0;
    async function rpc(method: string, params: unknown) {
      const response = await post('mcp', { jsonrpc: '2.0', id: ++id, method, params }, headers);
      const session = response.headers()['mcp-session-id'];
      if (session) headers['mcp-session-id'] = session;
      return fixtureMcpReply(
        response.status(),
        response.headers()['content-type'],
        await response.body(),
        id,
      );
    }
    const init = await rpc('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'inheritance', version: '1' },
    });
    headers['mcp-protocol-version'] = z
      .object({ result: z.object({ protocolVersion: z.string() }) })
      .parse(init).result.protocolVersion;
    await post('mcp', { jsonrpc: '2.0', method: 'notifications/initialized' }, headers);
    const tool = (name: string, args: unknown) => rpc('tools/call', { name, arguments: args });
    async function finish(reason: string) {
      active.delete(attemptId);
      const pending = await poll([
        {
          attemptId,
          generation,
          events: [
            {
              sequence: 1,
              kind: reason === 'success' ? 'result' : 'failure',
              reason,
              sdkVersion: 'fixture',
            },
            { sequence: 2, kind: 'exit', reason: 'exited', sdkVersion: 'fixture' },
          ],
        },
      ]);
      expect(pending === null).toBe(true);
    }
    return {
      attemptId,
      generation,
      claimId: task.claimId,
      instructions: z.object({ instructions: z.string() }).parse(JSON.parse(task.prompt))
        .instructions,
      async fail(setup: string, reason: 'setup-failed' | 'cli-failed') {
        expect(payload.setup).toBe(setup);
        // Only a worker that finished setup requests a second check before CLI launch.
        if (reason === 'cli-failed') await prepare();
        await finish(reason);
      },
      async list() {
        const response = await tool('search_tools', {});
        return z
          .object({
            result: z.object({
              structuredContent: z.object({
                tools: z.array(z.object({ name: z.string(), id: z.string() })),
              }),
            }),
          })
          .parse(response).result.structuredContent.tools;
      },
      call: (toolId: string, operationId = randomUUID()) =>
        tool('call_tool', {
          operationId,
          toolId,
          arguments: { query: 'quarterly figure' },
        }),
      async escalate() {
        expect(
          await tool('ticket_clarify', {
            ticketKey,
            operationId: randomUUID(),
            expectedAttemptId: task.claimId,
            routeKind: 'escalation',
            blocking: true,
            question: 'Which version should we use?',
          }),
        ).toMatchObject({
          result: { structuredContent: { attemptFinished: true } },
        });
        await finish('success');
      },
      async reply() {
        expect(
          await tool('ticket_message_append', {
            ticketKey,
            operationId: randomUUID(),
            body: 'Checked.',
          }),
        ).toMatchObject({
          result: { structuredContent: { attemptFinished: true } },
        });
        await finish('success');
      },
    };
  }
  return { poll, launch };
}
