import { createHash, randomUUID } from 'node:crypto';
import { mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import { z } from 'zod';
import { LiveService } from './service';
import { company, ticketResult } from './workflow';
import { startSearch } from './registry-server';
import { startRunner } from './runner';
import { approveNative } from './providers';

const setup = 'test ! -e previous && touch previous && sha256sum "$HOME/edition" > marker';
const runtime = z.object({
  attempts: z
    .array(
      z.object({
        id: z.uuid(),
        connectionId: z.string(),
        runnerId: z.uuid(),
        ticketKey: z.literal('FIN-1'),
        agentId: z.string(),
        status: z.string(),
        reason: z.string(),
        externalCalls: z
          .array(
            z.object({
              operationId: z.uuid(),
              connectionId: z.uuid(),
              durationMs: z.int().nonnegative(),
              status: z.literal('confirmed'),
            }),
          )
          .length(1),
      }),
    )
    .length(2),
});

async function checkStorage(page: Page, sensitive: string[]) {
  const leaked = await page.evaluate((markers) => {
    const stored = JSON.stringify([localStorage, sessionStorage]);
    return markers.some((value) => stored.includes(value));
  }, sensitive);
  expect(leaked, 'Browser storage contains sensitive data').toBe(false);
}

function diagnostics(log: string) {
  return log
    .trim()
    .split('\n')
    .map((line) => z.record(z.string(), z.unknown()).parse(JSON.parse(line) as unknown));
}

test.use({ hasTouch: true });
for (const harness of ['codex', 'claude'] as const) {
  test(
    harness +
      ' newsroom verifies a restricted source in two clean managed attempts before delivery',
    async ({ page }) => {
      test.setTimeout(120_000);
      await using home = await mkdtempDisposable(join(tmpdir(), 'newsroom-'));
      await using search = await startSearch(64);
      search.scenario.added = true;
      const runner = await startRunner({ startRelay: false, debug: true });
      const config = join(home.path, 'config.yaml');
      const live = new LiveService(home.path, config, 'https://127.0.0.1:9443');
      const password = randomUUID();
      const secret = randomUUID();
      const marker = createHash('sha256').update(secret).digest('hex');
      try {
        const sensitive = [
          password,
          secret,
          Buffer.from(secret).toString('base64'),
          marker,
          search.token,
          search.receipt,
          runner.key,
          'quarterly figure',
          'touch previous',
          'sha256sum',
          setup,
          '"responseBody"',
        ];
        await writeFile(
          config,
          JSON.stringify({
            portal: { secret: password },
            logging: { level: 'debug' },
            providers: [
              {
                name: 'Newsroom',
                protocol: harness === 'codex' ? 'responses' : 'messages',
                base_url: runner.url + (harness === 'codex' ? '/v1' : '/gateway'),
                api_key: runner.key,
                allowed_models: ['newsroom-model'],
              },
            ],
          }),
          { mode: 0o600 },
        );
        await live.start(
          { HIVE_BUILD_REVISION: 'web-test', SSL_CERT_FILE: runner.ca },
          { debug: true },
        );
        const c = await company(page, live, password);
        await c.handoff('Rowan', 'Avery');
        await c.handoff('Avery', 'Ada');
        const a = await c.act('Ada', 'claim', 'NS-1');
        const q = await c.act('Ada', 'question', 'NS-1', {
          expectedAttemptId: a.executionAttemptId,
          targetAgentId: c.ids.Ben,
          blocking: true,
          questionPrompt: 'Verify the quarterly figure for the newsroom.',
        });
        await c.act('Avery', 'dispatch', 'NS-1', { assistanceRequestId: q.assistanceRequestId });
        await c.handoff('Maya', 'Ben', 'FIN-1');
        await page.goto(live.url + '/owner/settings');
        await page.getByRole('link', { name: 'MCP connections', exact: true }).click();
        const registry = page.getByRole('region', { name: 'MCP connections', exact: true });
        await registry.getByRole('button', { name: 'Add connection' }).click();
        await registry.getByLabel('Connection name').fill('Search');
        await registry.getByLabel('MCP URL').fill(search.url);
        await registry.getByLabel('Bearer token', { exact: true }).fill(search.token);
        await registry.getByRole('button', { name: 'Save connection' }).click();
        await registry.getByRole('button', { name: 'Disable publish' }).click();
        await expect(registry.getByRole('button', { name: 'Enable publish' })).toBeEnabled();
        await expect(registry.getByText('66 of 67 tools enabled')).toBeVisible();
        await page.getByRole('button', { name: 'Access', exact: true }).click();
        await page.getByRole('link', { name: 'Environment secrets', exact: true }).click();
        const secrets = page.getByRole('region', { name: 'Environment secrets' });
        await secrets.getByRole('button', { name: 'Add secret' }).click();
        await secrets.getByLabel('Secret name').fill('Edition');
        await secrets
          .getByRole('combobox', { name: 'Secret type', exact: true })
          .selectOption('file');
        await secrets.getByLabel('Secret file', { exact: true }).setInputFiles({
          name: 'edition.txt',
          mimeType: 'text/plain',
          buffer: Buffer.from(secret),
        });
        await secrets.getByRole('button', { name: 'Save secret' }).click();
        await expect(secrets.getByText('Edition', { exact: true })).toBeVisible();
        await page.goto(live.url + '/owner/agents');
        await page.getByRole('link', { name: 'Ben', exact: true }).click();
        const editor = page.getByRole('region', { name: 'Agent environment' });
        const selected = editor.getByRole('checkbox', { name: 'Search', exact: true });
        await selected.check();
        const lock = editor.getByRole('button', { name: 'publish', exact: true });
        const excluded = editor.getByRole('checkbox', { name: 'archive', exact: true });
        await excluded.uncheck();
        await lock.focus();
        await expect(editor.getByRole('tooltip')).toHaveText('Globally disabled');
        await editor.getByRole('button', { name: 'Add binding' }).click();
        await editor
          .getByRole('combobox', { name: 'Secret', exact: true })
          .selectOption({ label: 'Edition' });
        await editor.getByLabel('File path').fill('~/edition');
        await editor.getByLabel('Setup script').fill(setup);
        await editor.getByRole('button', { name: 'Save environment' }).click();
        await expect(editor.getByText(/Confirmed revision/)).toBeVisible();
        await checkStorage(page, sensitive);
        await page.reload();
        await expect(selected).toBeChecked();
        await expect(excluded).not.toBeChecked();
        await expect(editor.getByRole('checkbox', { name: 'publish', exact: true })).toBeDisabled();
        await lock.tap();
        await expect(editor.getByRole('tooltip')).toHaveText('Globally disabled');
        const { id, token } = z
          .object({ id: z.uuid(), token: z.string() })
          .parse(await c.post('runners', { action: 'enroll', name: 'Newsroom worker' }));
        sensitive.push(token);
        await runner.launchDirect(token, live.url, 'Newsroom worker', harness);
        await approveNative(page, live, id, c.ids.Ben, harness);
        const catalog = z
          .object({ revision: z.number(), configured: z.array(z.object({ id: z.string() })) })
          .parse(await (await page.request.get(live.url + '/api/providers')).json());
        const steps = [1, 2].flatMap((revision) =>
          Array.from({ length: 5 }, () => ({
            newsroom: { marker, receipt: search.receipt, revision },
          })),
        );
        await runner.script(steps);
        await c.post('providers', {
          kind: 'direct',
          agentId: c.ids.Ben,
          connectionId: catalog.configured[0]?.id,
          model: 'newsroom-model',
          enabled: true,
          maxTurns: 6,
          seconds: 60,
          expectedRevision: catalog.revision,
        });
        for (const revision of [1, 2]) {
          const read = async () =>
            ticketResult.parse(await c.tool('Maya', 'ticket_read', { ticketKey: 'FIN-1' })).ticket
              .state;
          await expect
            .poll(async () => (await read()).revisionNumber, { timeout: 30000 })
            .toBe(revision);
          const state = await read();
          expect(search.calls).toHaveLength(revision);
          const action = search.calls.at(-1);
          expect(action?.name === 'lookup' && action.arguments.query === 'quarterly figure').toBe(
            true,
          );
          const target = { expectedRevisionNumber: revision, expectedRevisionId: state.revisionId };
          const review = await c.act('Maya', 'review_start', 'FIN-1', target);
          await c.act('Maya', 'review_decide', 'FIN-1', {
            ...target,
            expectedReviewAttemptId: review.executionAttemptId,
            ...(revision === 1
              ? { decision: 'request-changes', feedback: 'Identify the figure as synthetic.' }
              : { decision: 'approve' }),
          });
        }
        await page.goto(live.url + '/owner/tickets/NS-1');
        await page.reload();
        await expect(
          page.getByText('Verified synthetic figure is 42 units.', { exact: true }),
        ).toHaveCount(1);
        await expect(page.locator('body')).not.toContainText('Private draft');
        await expect.poll(runner.workerExits, { timeout: 30000 }).toBe(2);
        const endpoint = live.url + '/api/runtime?agentId=' + c.ids.Ben;
        const readRuns = async () =>
          runtime.parse(await (await page.request.get(endpoint)).json()).attempts;
        await expect
          .poll(async () => (await readRuns()).map((run) => run.status), { timeout: 15000 })
          .toEqual(['completed', 'completed']);
        const runs = await readRuns();
        const { connections } = z
          .object({ connections: z.array(z.object({ id: z.uuid() })).length(1) })
          .parse(await (await page.request.get(live.url + '/api/registry')).json());
        await page.goto(live.url + '/owner/agents/' + c.ids.Ben);
        await page.getByRole('tab', { name: 'Run history' }).click();
        const history = page.getByRole('region', { name: 'Run history' });
        await expect(history.locator('details.run-entry')).toHaveCount(2);
        for (const run of runs) {
          for (const call of run.externalCalls) {
            const entry = history
              .locator('details.run-entry')
              .filter({ hasText: call.operationId });
            await entry.locator('summary').first().click();
            await expect(entry).toContainText(
              'External MCP · confirmed · ' + String(call.durationMs) + ' ms',
            );
            await expect(entry).toContainText('Connection ' + call.connectionId);
          }
        }
        await checkStorage(page, sensitive);
        const worker = diagnostics(runner.collectWorkerLogs(sensitive));
        await live.stop();
        live.assertRawLogsExclude(sensitive);
        const collected = await live.allCollectedLogs();
        expect(
          sensitive.some((value) => collected.includes(value)),
          'Collected Hive diagnostics contain sensitive data',
        ).toBe(false);
        const server = diagnostics(collected);
        expect(server.find((e) => e.event === 'config.loaded')?.effectiveLevel).toBe('debug');
        const online = worker.find((e) => e.event === 'runner.status' && e.outcome === 'online');
        expect(online).toMatchObject({
          runnerId: id,
          buildRevision: 'web-test',
          protocolVersion: 2,
          stage: 'status',
        });
        expect(server.filter((e) => e.event === 'registry.call')).toHaveLength(2);
        for (const run of runs) {
          expect(run).toMatchObject({
            agentId: c.ids.Ben,
            runnerId: id,
            reason: 'tool-committed',
            connectionId: catalog.configured[0]?.id,
          });
          for (const call of run.externalCalls) {
            expect(call.connectionId).toBe(connections[0]?.id);
            const dispatch = server.find(
              (e) => e.event === 'registry.call' && e.operationId === call.operationId,
            );
            expect(dispatch).toMatchObject({
              executionAttemptId: run.id,
              connectionId: call.connectionId,
              durationMs: call.durationMs,
              outcome: call.status,
              reason: 'response-received',
              stage: 'dispatch',
              buildRevision: online?.buildRevision,
            });
            const operationId = z.uuid().parse(dispatch?.parentOperationId);
            const events = worker.filter((e) => e.executionAttemptId === run.id);
            // The runner identifies its provider connection. Hive alone knows
            // the external connection, joined by the scoped call operation.
            const common = {
              runnerId: id,
              instanceId: online?.instanceId,
              runnerEpoch: online?.runnerEpoch,
              connectionId: run.connectionId,
              agentId: run.agentId,
              ticketKey: run.ticketKey,
            };
            expect(events.find((e) => e.event === 'runner.start')).toMatchObject({
              ...common,
              operationId,
              stage: 'start',
              outcome: 'received',
            });
            expect(
              events.find((e) => e.event === 'runner.setup' && e.outcome === 'started'),
            ).toMatchObject({ ...common, operationId, stage: 'setup' });
            const finished = events.find(
              (e) => e.event === 'runner.setup' && e.outcome === 'ended',
            );
            expect(finished).toMatchObject({ ...common, operationId, stage: 'setup' });
            z.int().nonnegative().parse(finished?.durationMs);
            const calls = events.filter((e) => e.event === 'runner.tool' && e.tool === 'call_tool');
            expect(calls).toHaveLength(1);
            expect(calls[0]).toMatchObject({
              ...common,
              operationId: call.operationId,
              parentOperationId: operationId,
              outcome: 'response',
              status: 200,
              stage: 'tool',
            });
            const free = events.find((e) => e.event === 'runner.slot' && e.outcome === 'free');
            expect(free).toMatchObject({ ...common, operationId, stage: 'slot' });
            z.int().nonnegative().parse(free?.durationMs);
            // Ticket submission fences the attempt. A follow-up provider
            // request from either CLI can be denied before the CLI exits.
            expect(['cli-completed', 'cancelled', 'authorize-denied']).toContain(free?.reason);
            if (free?.reason === 'authorize-denied') {
              const submitted = events.findIndex(
                (e) => e.event === 'runner.tool' && e.tool === 'ticket_submit',
              );
              expect(submitted).toBeGreaterThan(-1);
              const denial = events
                .slice(submitted + 1)
                .find((e) => e.event === 'provider.use' && e.outcome === 'denied');
              expect(denial).toMatchObject({
                ...common,
                operationId,
                reason: 'authorize-denied',
                stage: 'worker',
              });
            }
            expect(events.find((e) => e.event === 'runner.exit')).toMatchObject({
              ...common,
              operationId,
              stage: 'exit',
              outcome: 'exited',
            });
          }
        }
      } finally {
        try {
          await runner.close();
        } finally {
          await live.stop();
        }
      }
    },
  );
}
