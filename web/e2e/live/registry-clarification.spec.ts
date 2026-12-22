import { randomUUID } from 'node:crypto';
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { get as httpsGet } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { z } from 'zod';
import { approveNative } from './providers';
import { startSearch } from './registry-server';
import { startRunner } from './runner';
import { LiveService } from './service';
import { company } from './workflow';

for (const mode of ['read-only', 'setup', 'external call'] as const) {
  test('automatic clarification reminder with ' + mode, async ({ page }) => {
    test.setTimeout(75_000);
    await using home = await mkdtempDisposable(join(tmpdir(), 'clarify-'));
    await using search = await startSearch();
    const runner = await startRunner({ startRelay: false });
    const config = join(home.path, 'config.yaml');
    const live = new LiveService(home.path, config, 'https://127.0.0.1:9443');
    const password = randomUUID();
    const model = 'newsroom-model';
    const control = mode === 'read-only';
    const external = mode === 'external call';
    try {
      await writeFile(
        config,
        JSON.stringify({
          portal: { secret: password },
          providers: [
            {
              name: 'Newsroom',
              protocol: 'responses',
              base_url: runner.url + '/v1',
              api_key: runner.key,
              allowed_models: [model],
            },
          ],
        }),
        { mode: 0o600 },
      );
      await live.start({ HIVE_BUILD_REVISION: 'web-test', SSL_CERT_FILE: runner.ca });
      const c = await company(page, live, password);
      await c.handoff('Rowan', 'Maya');
      await c.handoff('Maya', 'Ben');
      const claim = await c.act('Ben', 'claim', 'NS-1');
      await c.act('Ben', 'clarify', 'NS-1', {
        expectedAttemptId: claim.executionAttemptId,
        routeKind: 'escalation',
        blocking: true,
        question: 'Approve the quarterly figure?',
      });
      const get = async (path: string): Promise<unknown> =>
        (await page.request.get(live.url + '/api/' + path)).json();
      const registry = async () =>
        z
          .object({
            revision: z.number(),
            connections: z.array(z.object({ id: z.uuid() })),
          })
          .parse(await get('registry'));
      await c.post('registry', {
        action: 'connection',
        expectedRevision: (await registry()).revision,
        name: 'Search',
        url: search.url,
        credential: { kind: 'bearer', token: search.token },
      });
      const state = await registry();
      await c.post('registry', {
        action: 'profile',
        expectedRevision: state.revision,
        profile: {
          agentId: c.ids.Maya,
          connections: [{ id: state.connections[0]?.id, excluded: [] }],
          bindings: [],
          installers: [],
          setup: mode === 'setup' ? 'touch prepared' : '',
        },
      });
      const { id, token } = z
        .object({ id: z.uuid(), token: z.string() })
        .parse(await c.post('runners', { action: 'enroll', name: 'Clarifications' }));
      const socketPath = await runner.launchDirect(
        token,
        live.url,
        'Clarifications',
        'codex',
        control ? undefined : external ? 3 : 2,
      );
      if (control) {
        // The isolated worker can only reach the direct worker routes.
        const ca = await readFile(runner.ca);
        const status = await new Promise<number | undefined>((resolve, reject) => {
          httpsGet({ socketPath, ca, path: '/api/session' }, (response) => {
            response.resume();
            resolve(response.statusCode);
          }).on('error', reject);
        });
        expect(status).toBe(404);
      }
      await approveNative(page, live, id, c.ids.Maya, 'codex');
      const catalog = z
        .object({ revision: z.number(), configured: z.array(z.object({ id: z.uuid() })) })
        .parse(await get('providers'));
      await runner.script([
        ...(external
          ? [
              { tool: 'search_tools', input: { query: 'lookup' } },
              { lookup: search.receipt },
              { lookup: search.receipt },
            ]
          : [
              { tool: 'ticket_read', input: { ticketKey: '$ticketKey' } },
              { text: 'Reviewed the ticket.' },
            ]),
        {
          tool: 'ticket_direction',
          input: {
            ticketKey: '$ticketKey',
            clarificationId: '$actionId',
            expectedAttemptId: '$claimId',
            operationId: '$operationId',
            action: 'resolve',
            decision: 'Approved.',
          },
        },
      ]);
      await c.post('providers', {
        kind: 'direct',
        agentId: c.ids.Maya,
        connectionId: catalog.configured[0]?.id,
        model,
        enabled: true,
        maxTurns: 6,
        seconds: 60,
        expectedRevision: catalog.revision,
      });
      const attempts = async () =>
        z
          .object({
            attempts: z.array(
              z.object({
                actionKind: z.string(),
                generation: z.number(),
                status: z.string(),
                reason: z.string(),
                tool: z.string().nullable(),
              }),
            ),
          })
          .parse(await get('runtime')).attempts;
      await expect
        .poll(async () => (await attempts())[0]?.status, { timeout: 35000 })
        .toMatch(/^(completed|failed|cancelled|uncertain)$/);
      expect(await attempts()).toEqual([
        {
          actionKind: 'clarification',
          generation: 1,
          status: control ? 'completed' : 'failed',
          reason: control ? 'tool-committed' : 'no-submission',
          tool: control ? 'ticket_direction' : null,
        },
      ]);
      expect(search.calls).toHaveLength(external ? 1 : 0);
      expect(await runner.calls()).toHaveLength(mode === 'setup' ? 2 : 3);
      expect(runner.reminders).toEqual({
        requested: control ? 1 : 0,
        prepared: mode === 'setup',
        probes: control ? [] : [false],
      });
    } finally {
      try {
        await runner.close();
      } finally {
        await live.stop();
      }
    }
  });
}
