import { randomUUID } from 'node:crypto';
import { mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { z } from 'zod';
import { fixtureMcpReply, fixtureMcpTimeout } from './mcp-response';
import { approveNative } from './providers';
import { startSearch } from './registry-server';
import { LiveService } from './service';
import { company } from './workflow';

const origin = new URL('https://127.0.0.1:9443');
const model = 'fixture';
const revision = 'web-test';

test('global enable waits for the next attempt, respects exclusions and keeps IDs private', async ({
  page,
  request,
}) => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'inheritance-'));
  await using search = await startSearch();
  const config = join(home.path, 'config.yaml');
  const live = new LiveService(home.path, config, origin.origin);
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
    await c.post('tickets', { body: 'Check figures independently.' });
    await c.handoff('Rowan', 'Maya', 'NS-1');
    const get = async (path: string): Promise<unknown> =>
      (await page.request.get(live.url + '/api/' + path)).json();
    const registry = async () =>
      z
        .object({ revision: z.number(), connections: z.array(z.object({ id: z.uuid() })) })
        .parse(await get('registry'));
    const save = async (edit: Record<string, unknown>) =>
      c.post('registry', { ...edit, expectedRevision: (await registry()).revision });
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
  } finally {
    await live.stop();
  }
});

// Drive Hive through the direct worker protocol. Two occupied slots let us try
// one agent's still-live tool ID from the other agent's authenticated session.
function directWorker(wire: APIRequestContext, url: string, name: string, token: string) {
  const instance = randomUUID();
  let epoch = 0;
  const active = new Set<string>();
  const job = z.object({
    agentId: z.string(),
    attemptId: z.uuid(),
    generation: z.int().positive(),
    ticketKey: z.string(),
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
    expect(await admission.json()).toMatchObject({ ok: true });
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
    return {
      attemptId,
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
      call: (toolId: string) =>
        tool('call_tool', {
          operationId: randomUUID(),
          toolId,
          arguments: { query: 'quarterly figure' },
        }),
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
        active.delete(attemptId);
        const pending = await poll([
          {
            attemptId,
            generation,
            events: [
              { sequence: 1, kind: 'result', reason: 'success', sdkVersion: 'fixture' },
              { sequence: 2, kind: 'exit', reason: 'exited', sdkVersion: 'fixture' },
            ],
          },
        ]);
        expect(pending === null).toBe(true);
      },
    };
  }
  return { poll, launch };
}
