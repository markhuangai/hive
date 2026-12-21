import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import type { Request, Route } from '@playwright/test';
import { test, expect } from './service';
import { company } from './workflow';
import { z } from 'zod';
import {
  approveNative,
  enrollNative,
  priceClaude,
  createShared,
  dropResponse,
  grant,
  profile,
  runtimeTest,
  settings,
} from './providers';

test('agent history loads on demand, pages by run and keeps work on the board', async ({
  page,
  live,
}) => {
  const c = await company(page, live);
  const db = new DatabaseSync(join(live.directory, 'hive.sqlite3'), { timeout: 5_000 });
  try {
    db.exec('BEGIN IMMEDIATE');
    const add = db.prepare(`INSERT INTO runtime_attempts
        (id,installation_id,agent_id,ticket_key,action_id,action_kind,claim_id,slot,status,
         reason,operation_id,started_at,lease_until,config,generation)
        SELECT ?,installation_id,?,'NS-1',?,'assignment',?,1,?,'no-submission',?,1,1,
         json_object('model','fixture','connectionId',?),1 FROM hive_runtime`);
    for (let i = 0; i < 26; i++) {
      const id = crypto.randomUUID();
      add.run(id, c.ids.Rowan, id, id, i === 0 ? 'failed' : 'completed', id, crypto.randomUUID());
      if (i === 25) {
        const event = db.prepare(
          'INSERT INTO runtime_events(attempt_id, kind, at, detail) VALUES (?, ?, 1, ?)',
        );
        const requestId = crypto.randomUUID();
        event.run(id, 'provider.send', JSON.stringify({ requestId }));
        event.run(
          id,
          'provider.usage',
          JSON.stringify({ requestId, usage: { inputTokens: 18, outputTokens: 7 } }),
        );
        event.run(id, 'provider.send', JSON.stringify({ requestId: crypto.randomUUID() }));
      }
    }
    db.exec('COMMIT');
  } finally {
    db.close();
  }
  const reads: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/runtime') reads.push(request.url());
  });
  await page.goto(live.url + '/owner/agents/' + c.ids.Rowan);
  await expect(page.getByRole('heading', { name: 'Profile', exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Now' })).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Run history' })).toHaveCount(0);
  expect(reads).toHaveLength(0);
  await page.getByRole('tab', { name: 'Overview' }).press('ArrowRight');
  await expect(page.getByRole('tab', { name: 'Run history' })).toBeFocused();
  const history = page.getByRole('region', { name: 'Run history' });
  const runs = history.locator('details.run-entry');
  await expect(runs).toHaveCount(25);
  await expect(history.locator('details[open]')).toHaveCount(0);
  await runs.first().locator('summary').first().press('Enter');
  await expect(history.locator('details[open]')).toHaveCount(1);
  await expect(runs.first()).toContainText('Incomplete usage');
  await expect(runs.first()).toContainText('18 input tokens · 7 output tokens');
  await history.getByRole('button', { name: 'Older' }).click();
  await expect(runs).toHaveCount(1);
  await expect(runs).toContainText('failed');
  await history.getByRole('button', { name: 'Newer' }).click();
  await expect(runs).toHaveCount(25);
  await history.getByLabel('Run status').selectOption('failed');
  await expect(runs).toHaveCount(1);
  await page.getByRole('tab', { name: 'Run history' }).press('Home');
  await expect(page.getByRole('tab', { name: 'Overview' })).toBeFocused();
  await expect(history).toHaveCount(0);
  await page.getByRole('link', { name: 'View work on board' }).click();
  await expect(page.getByLabel('Filter by agent')).toHaveValue(c.ids.Rowan);
  await expect(page.getByRole('link', { name: 'NS-1', exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByLabel('Filter by agent')).toHaveValue(c.ids.Rowan);
  await page.getByRole('link', { name: 'NS-1', exact: true }).click();
  await page.reload();
  await page.getByRole('tab', { name: 'Run history' }).click();
  await expect(history.locator('details[open]')).toHaveCount(0);
  await runs.first().locator('summary').first().click();
  await expect(runs.first()).toContainText('Incomplete usage');
  await expect(runs.first()).toContainText('18 input tokens · 7 output tokens');
});

test('an unconfigured runtime leaves ready work visible and manual pickup available', async ({
  page,
  live,
}) => {
  const c = await company(page, live);
  const history = async (navigate: () => Promise<unknown>, selector: string) => {
    const response = page.waitForResponse(
      (r) => new URL(r.url()).pathname === '/api/runtime' && r.request().method() === 'GET',
    );
    await navigate();
    expect((await response).url()).toBe(live.url + '/api/runtime?' + selector);
    await expect(page.getByText('No automated attempts yet.')).toBeVisible();
  };
  await page.goto(live.url + '/owner/agents/' + c.ids.Rowan);
  await expect(page.getByText('Automation off', { exact: true })).toBeVisible();
  await history(
    () => page.getByRole('tab', { name: 'Run history' }).click(),
    'agentId=' + c.ids.Rowan,
  );
  await history(
    () => page.getByRole('button', { name: 'Refresh runs' }).click(),
    'agentId=' + c.ids.Rowan,
  );
  await expect(page.getByRole('heading', { name: 'Run history' })).toBeVisible();
  await c.act('Rowan', 'claim', 'NS-1');
  await page.getByRole('link', { name: 'View work on board' }).click();
  await expect(page.getByRole('region', { name: 'In Progress' })).toContainText('NS-1');
  await page.goto(live.url + '/owner/tickets/NS-1');
  const openRuns = () => page.getByRole('tab', { name: 'Run history' }).click();
  for (const visit of [1, 2]) {
    if (visit === 2) await page.reload();
    await expect(page.getByRole('tab', { name: 'Overview' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(page.getByRole('region', { name: 'Run history' })).toHaveCount(0);
    await history(openRuns, 'ticketKey=NS-1');
  }
});

runtimeTest(
  'cancel, reconcile a lost receipt and retry through Rowan’s real conversation and submission',
  async ({ page, live, runner }) => {
    runtimeTest.setTimeout(75_000);
    const c = await company(page, live);
    await page.goto(live.url);
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const history = page.getByRole('region', { name: 'Run history' });
    const schema = z.object({
      attempts: z.array(
        z.object({
          id: z.uuid(),
          generation: z.int().positive(),
          status: z.string(),
          reason: z.string(),
          tool: z.string().nullable(),
        }),
      ),
    });
    async function attempts() {
      const response = await page.request.get(live.url + '/api/runtime');
      expect(response.status()).toBe(200);
      return schema.parse(await response.json()).attempts;
    }
    await runner.script([
      { stall: true },
      {
        status: 400,
        text: 'Function tools with reasoning_effort are not supported for this route',
      },
      {
        tool: 'ticket_message_append',
        input: { operationId: '$operationId', ticketKey: '$ticketKey', body: 'Which currency?' },
      },
      {
        tool: 'ticket_submit',
        input: {
          operationId: '$operationId',
          ticketKey: '$ticketKey',
          expectedAttemptId: '$claimId',
          result: 'Quote in USD',
          evidence: [{ kind: 'note', body: 'Owner chose dollars' }],
        },
      },
    ]);
    await createShared(page, runner);
    await button('Approve Company Claude').click();
    await grant(page, 'Rowan');
    await priceClaude(page);
    const runnerId = await enrollNative(page, live, runner, 'claude');
    await profile(page, 'Rowan');
    await approveNative(page, live, runnerId, c.ids.Rowan, 'claude');
    await page.getByLabel('Saved connection').selectOption({ label: 'Company Claude' });
    await page.getByLabel('Agent key').selectOption({ label: 'Company key · Organization' });
    const model = 'claude-sonnet-4-6';
    await page.getByLabel('Model ID').fill(model);
    await expect(page.getByLabel('Thinking level')).toHaveValue('');
    await page.getByLabel('Enable automation').check();
    await button('Save provider settings').click();
    await expect(page.getByText('Automation enabled', { exact: true })).toBeVisible();
    const binding = (await settings(page, live)).bindings.find(
      (item) => item.agentId === c.ids.Rowan,
    );
    if (!binding) throw new Error('Rowan has no persisted provider binding');
    expect(binding.enabled).toBe(true);
    expect(binding.model === model).toBe(true);
    expect(binding.effort, 'Provider default persists without a Hive override').toBeNull();
    await expect.poll(async () => (await runner.calls()).length, { timeout: 20_000 }).toBe(1);
    await page.getByRole('tab', { name: 'Run history' }).click();
    await expect(history).toContainText('running');
    await history.locator('summary').first().click();
    await expect(history).toContainText('Claude · claude-sonnet-4-6');
    await expect(history).toContainText(/Runner [a-f0-9-]{36}/);
    await dropResponse(page, 'runtime');
    await button('Cancel attempt').click();
    await expect(button('Check operation')).toBeVisible();
    await page.reload();
    await page.getByRole('tab', { name: 'Run history' }).click();
    await button('Check operation').click();
    await expect(button('Check operation')).toHaveCount(0);
    await expect.poll(attempts, { timeout: 20_000 }).toMatchObject([{ status: 'cancelled' }]);
    await button('Refresh runs').click();
    await history.locator('summary').first().click();
    await button('Retry work').click();
    await expect
      .poll(attempts, { timeout: 20_000 })
      .toMatchObject([{ status: 'failed' }, { status: 'retry' }]);
    await button('Refresh runs').click();
    await history
      .getByRole('article')
      .filter({ hasText: 'HTTP 400' })
      .locator('summary')
      .first()
      .click();
    const rejection = history.getByText(/HTTP 400 .*function tools with reasoning/);
    await expect(rejection).toBeVisible();
    const trace = await rejection.locator('code').innerText();
    await button('Retry work').filter({ visible: true }).and(page.locator(':enabled')).click();
    await expect
      .poll(attempts, { timeout: 20_000 })
      .toMatchObject([
        { status: 'completed', tool: 'ticket_message_append' },
        { status: 'retry' },
        { status: 'retry' },
      ]);
    await page.goto(live.url + '/owner/tickets/NS-1');
    const runsTab = page.getByRole('tab', { name: 'Run history' });
    await runsTab.click();
    const first = history.getByRole('article').first();
    const previous = history.getByRole('article').nth(1);
    await expect(history.locator('details.run-entry:not([open])')).toHaveCount(3);
    await expect(first.getByText(/ticket_message_append/)).toBeHidden();
    await first.locator('summary').first().click();
    await expect(first.getByText(/ticket_message_append/)).toBeVisible();
    await expect(previous.getByText(trace)).toBeHidden();
    await previous.locator('summary').first().click();
    await expect(previous.getByText(trace)).toBeVisible();
    await expect(first.getByText(/ticket_message_append/)).toBeVisible();
    await first.locator('summary').first().click();
    await expect(first.getByText(/ticket_message_append/)).toBeHidden();
    await expect(history).toContainText(/HTTP 200 · \d+ ms · Usage confirmed Trace [a-f0-9-]{36}/);
    await expect(history.getByRole('article')).toHaveCount(3);
    await expect(history.getByRole('article').nth(1)).toContainText(trace);
    await expect(history.getByRole('article').first()).toContainText('ticket_message_append');
    await expect(history.getByRole('article').last()).toContainText('retry');
    await expect(history.getByText(/Tool activity/)).toHaveCount(0);
    await page.getByRole('tab', { name: 'Conversation' }).click();
    await expect(page.getByText('Which currency?', { exact: true })).toHaveCount(1);
    await page.getByLabel('Reply as Owner').fill('US dollars.');
    await button('Send reply').click();
    await expect
      .poll(attempts, { timeout: 20_000 })
      .toMatchObject([
        { status: 'completed', tool: 'ticket_submit' },
        { status: 'completed', tool: 'ticket_message_append' },
        { status: 'retry' },
        { status: 'retry' },
      ]);
    await page.reload();
    await runsTab.click();
    await history.getByRole('article').first().locator('summary').first().click();
    await expect(history.getByText(/ticket_submit/).first()).toBeVisible();
    await expect(page.getByTestId('ticket-state')).toContainText('In Review');
    const calls = await runner.calls();
    expect(calls).toHaveLength(4);
    // The pinned Claude CLI owns the API effort when Hive does not override it
    // (the same finite default contract as runners/claude/test/native.mjs).
    const vendorDefault = z.enum(['auto', 'low', 'medium', 'high', 'xhigh', 'max']).nullable();
    for (const [index, call] of calls.entries()) {
      expect(
        {
          messagesRoute: call.path === '/gateway/v1/messages',
          fixtureModel: call.model === model,
          fixtureKey: call.keyMatched,
          knownVendorDefault: vendorDefault.safeParse(call.effort).success,
        },
        'synthetic provider call ' + String(index + 1),
      ).toEqual({
        messagesRoute: true,
        fixtureModel: true,
        fixtureKey: true,
        knownVendorDefault: true,
      });
    }

    const ordered = (await attempts()).toSorted((a, b) => a.generation - b.generation);
    expect(ordered.map(({ generation }) => generation)).toEqual([1, 2, 3, 4]);
    expect(new Set(ordered.map((run) => run.id)).size).toBe(4);
    await expect(rejection).toContainText(trace);
    const ids = new Set(ordered.map(({ id }) => id));
    const entry = z.record(z.string(), z.unknown());
    await expect
      .poll(async () => {
        const log = await live.logs();
        const admissions = log
          .split('\n')
          .slice(0, -1) // The collector may still be writing its final line.
          .filter(Boolean)
          .flatMap((line) => {
            const row = entry.parse(JSON.parse(line) as unknown);
            const { event, executionAttemptId } = row;
            if (
              (event !== 'runtime.launch' && event !== 'provider.use') ||
              typeof executionAttemptId !== 'string' ||
              !ids.has(executionAttemptId)
            )
              return [];
            return [
              {
                event,
                executionAttemptId,
                generation: row.generation,
                expectedBinding:
                  row.agentId === c.ids.Rowan &&
                  row.ticketKey === 'NS-1' &&
                  row.keyId === binding.keyId &&
                  row.connectionId === binding.connectionId,
                authorized:
                  row.outcome === 'authorized' && row.admitted === true && row.committed === true,
                providerDefault: row.effort === 'default' && row.effectiveEffort === 'default',
                modelOmitted: row.model === undefined && row.omittedModelCount === 1,
              },
            ];
          });
        return { fixtureKeyOmitted: !log.includes(runner.key), admissions };
      })
      .toEqual({
        fixtureKeyOmitted: true,
        admissions: ordered.flatMap(({ id, generation }) =>
          ['runtime.launch', 'provider.use'].map((event) => ({
            event,
            executionAttemptId: id,
            generation,
            expectedBinding: true,
            authorized: true,
            providerDefault: true,
            modelOmitted: true,
          })),
        ),
      });
  },
);

runtimeTest(
  'runner replacement requires an owner resolution before a fresh attempt',
  async ({ page, live, runner }) => {
    runtimeTest.setTimeout(60_000);
    const c = await company(page, live);
    await page.goto(live.url);
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const history = page.getByRole('region', { name: 'Run history' });
    await runner.script([{ stall: true }, { text: 'No Hive submission' }]);
    await createShared(page, runner);
    await button('Approve Company Claude').click();
    await grant(page, 'Rowan');
    await priceClaude(page);
    const runnerId = await enrollNative(page, live, runner, 'claude');
    await profile(page, 'Rowan');
    await approveNative(page, live, runnerId, c.ids.Rowan, 'claude');
    await page.getByLabel('Saved connection').selectOption({ label: 'Company Claude' });
    await page.getByLabel('Agent key').selectOption({ label: 'Company key · Organization' });
    await page.getByLabel('Model ID').fill('claude-sonnet-4-6');
    await page.getByLabel('Enable automation').check();
    await button('Save provider settings').click();
    await expect.poll(async () => (await runner.calls()).length, { timeout: 20_000 }).toBe(1);
    runner.stopWorker();
    const replacement = await enrollNative(page, live, runner, 'claude', 'Replacement');
    const latest = async () => {
      const response = await page.request.get(live.url + '/api/runtime');
      const data = z
        .object({ attempts: z.array(z.object({ status: z.string() })) })
        .parse(await response.json());
      return data.attempts[0]?.status;
    };
    await expect.poll(latest, { timeout: 25_000 }).toBe('uncertain');
    await page.getByRole('tab', { name: 'Run history' }).click();
    await expect(history).toContainText('uncertain');
    await history.locator('summary').first().click();
    await expect(button('Retry work')).toHaveCount(0);
    expect(await runner.calls()).toHaveLength(1);
    await page.getByLabel('Reconciliation note').fill('Reviewed the ticket. No changes were made.');
    await button('Record resolution').click();
    await expect(history).toContainText('resolved');
    expect(await runner.calls()).toHaveLength(1);
    await approveNative(page, live, replacement, c.ids.Rowan, 'claude');
    await button('Retry work').click();
    await expect.poll(latest, { timeout: 20_000 }).toBe('failed');
    await button('Refresh runs').click();
    await expect(history).toContainText('no submission');
    expect(await runner.calls()).toHaveLength(2);
    // A runtime control can itself refresh the settings catalog. Resynchronize
    // before the race, then commit Ben's real, unrelated Off only after the
    // browser has constructed Rowan's request and before that request is sent.
    await page.reload();
    const providerArea = page.getByRole('region', { name: 'Provider settings' });
    const turnOff = providerArea.getByRole('button', { name: 'Turn automation off', exact: true });
    await expect(turnOff).toBeEnabled();
    const providersUrl = live.url + '/api/providers';
    const isProviderPost = (request: Request) =>
      request.url() === providersUrl && request.method() === 'POST';
    const offRequest = z.object({
      kind: z.literal('off'),
      agentId: z.literal(c.ids.Rowan),
      operationId: z.uuid(),
      expectedRevision: z.int(),
    });
    const receipt = z.object({ operationId: z.uuid(), revision: z.int() });
    const before = await settings(page, live);
    const binding = (catalog: typeof before, agentId: string) => {
      const row = catalog.bindings.find((item) => item.agentId === agentId);
      return row && { ...row, reason: undefined }; // Readiness is not a saved setting.
    };
    const rowanBinding = (catalog: typeof before) => binding(catalog, c.ids.Rowan);
    const benBinding = (catalog: typeof before) => binding(catalog, c.ids.Ben);
    expect(rowanBinding(before)?.enabled).toBe(true);
    expect(benBinding(before)?.enabled ?? false).toBe(false);
    const race: { receipt?: z.infer<typeof receipt>; error?: unknown } = {};
    const interpose = async (route: Route) => {
      const request = route.request();
      if (isProviderPost(request)) {
        try {
          if (race.receipt || race.error !== undefined)
            throw new Error('More than one Rowan Off request was intercepted');
          const intent = offRequest.parse(request.postDataJSON() as unknown);
          expect(request.headers()['x-operation-id']).toBe(intent.operationId);
          expect(intent.expectedRevision).toBe(before.revision);
          race.receipt = receipt.parse(
            await c.post('providers', {
              kind: 'off',
              agentId: c.ids.Ben,
              expectedRevision: before.revision,
            }),
          );
        } catch (error) {
          race.error = error;
        }
      }
      await route.continue(); // Never rewrite the browser's intent or its response.
    };
    await page.route(providersUrl, interpose);
    const [rejected] = await Promise.all([
      page.waitForResponse((r) => isProviderPost(r.request())),
      turnOff.click(),
    ]).finally(() => page.unroute(providersUrl, interpose));
    if (race.error !== undefined)
      throw new Error('Could not interpose the Ben edit', { cause: race.error });
    const competing = race.receipt;
    if (!competing) throw new Error('No confirmed competing Ben edit');
    expect(competing.revision).toBe(before.revision + 1);
    expect(rejected.status()).toBe(409);
    expect(z.object({ code: z.string() }).parse(await rejected.json()).code).toBe('stale-revision');
    await expect(providerArea.getByRole('alert')).toContainText('Settings changed elsewhere');
    const afterRejection = await settings(page, live);
    expect(afterRejection.revision).toBe(competing.revision);
    expect(rowanBinding(afterRejection)).toEqual(rowanBinding(before));
    expect(benBinding(afterRejection)).toEqual(benBinding(before));

    const [refreshed] = await Promise.all([
      page.waitForResponse((r) => r.url() === providersUrl && r.request().method() === 'GET'),
      providerArea.getByRole('button', { name: 'Refresh settings', exact: true }).click(),
    ]);
    expect(refreshed.status()).toBe(200);
    expect(z.object({ revision: z.int() }).parse(await refreshed.json()).revision).toBe(
      competing.revision,
    );
    const [accepted] = await Promise.all([
      page.waitForResponse((r) => isProviderPost(r.request())),
      turnOff.click(),
    ]);
    const retry = offRequest.parse(accepted.request().postDataJSON() as unknown);
    expect(retry.expectedRevision).toBe(competing.revision);
    expect(retry.operationId).not.toBe(
      offRequest.parse(rejected.request().postDataJSON() as unknown).operationId,
    );
    expect(accepted.status()).toBe(200);
    expect(receipt.parse(await accepted.json())).toEqual({
      operationId: retry.operationId,
      revision: competing.revision + 1,
    });
    await expect(providerArea.getByText('Automation off', { exact: true })).toBeVisible();
    const afterOff = await settings(page, live);
    expect(afterOff.revision).toBe(competing.revision + 1);
    expect(rowanBinding(afterOff)?.enabled).toBe(false);
    expect(benBinding(afterOff)).toEqual(benBinding(before));
    const persisted = await page.request.get(providersUrl + '/operations/' + competing.operationId);
    expect(persisted.status()).toBe(200);
    expect(receipt.parse(await persisted.json())).toEqual(competing);
    expect(await runner.calls()).toHaveLength(2);
  },
);
