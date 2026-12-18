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
  await history(
    () => page.goto(live.url + '/owner/agents/' + c.ids.Rowan),
    'agentId=' + c.ids.Rowan,
  );
  await history(
    () => page.getByRole('button', { name: 'Refresh runs' }).click(),
    'agentId=' + c.ids.Rowan,
  );
  await expect(page.getByRole('heading', { name: 'Run history' })).toBeVisible();
  await expect(page.getByText('Automation off', { exact: true })).toBeVisible();
  await c.act('Rowan', 'claim', 'NS-1');
  await page.getByRole('button', { name: 'Refresh work' }).click();
  await expect(page.getByRole('region', { name: 'Now' })).toContainText('NS-1');
  await history(() => page.goto(live.url + '/owner/tickets/NS-1'), 'ticketKey=NS-1');
  await history(() => page.reload(), 'ticketKey=NS-1');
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
    await page.getByLabel('Model ID').fill('claude-sonnet-4-6');
    await page.getByLabel('Enable automation').check();
    await button('Save provider settings').click();
    await expect(page.getByText('Automation enabled', { exact: true })).toBeVisible();
    await expect.poll(async () => (await runner.calls()).length, { timeout: 20_000 }).toBe(1);
    await button('Refresh runs').click();
    await expect(history).toContainText('running');
    await expect(history).toContainText('Claude · claude-sonnet-4-6');
    await expect(history).toContainText(/Runner [a-f0-9-]{36}/);
    await dropResponse(page, 'runtime');
    await button('Cancel attempt').click();
    await expect(button('Check operation')).toBeVisible();
    await page.reload();
    await button('Check operation').click();
    await expect(button('Check operation')).toHaveCount(0);
    await expect.poll(attempts, { timeout: 20_000 }).toMatchObject([{ status: 'cancelled' }]);
    await button('Refresh runs').click();
    await button('Retry work').click();
    await expect
      .poll(attempts, { timeout: 20_000 })
      .toMatchObject([{ status: 'completed', tool: 'ticket_message_append' }, { status: 'retry' }]);
    await page.goto(live.url + '/owner/tickets/NS-1');
    await expect(history).toContainText('ticket_message_append');
    await expect(history.getByRole('article')).toHaveCount(2);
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
      ]);
    await page.reload();
    await expect(history).toContainText('ticket_submit');
    await expect(page.getByTestId('ticket-state')).toContainText('In Review');
    const calls = await runner.calls();
    expect(calls).toHaveLength(3);
    expect(
      calls.every(
        (call) => call.keyMatched && call.model === 'claude-sonnet-4-6' && call.effort === null,
      ),
    ).toBe(true);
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
    await button('Refresh runs').click();
    await expect(history).toContainText('uncertain');
    await expect(button('Retry work')).toHaveCount(0);
    expect(await runner.calls()).toHaveLength(1);
    await page.getByLabel('Reconciliation note').fill('Reviewed the ticket. No changes were made.');
    await button('Record resolution').click();
    await expect(history).toContainText('resolved');
    await c.post('providers', {
      kind: 'off',
      agentId: c.ids.Ben,
      expectedRevision: (await settings(page, live)).revision,
    });
    expect(await runner.calls()).toHaveLength(1);
    await approveNative(page, live, replacement, c.ids.Rowan, 'claude');
    await button('Retry work').click();
    await expect.poll(latest, { timeout: 20_000 }).toBe('failed');
    await button('Refresh runs').click();
    await expect(history).toContainText('no submission');
    expect(await runner.calls()).toHaveLength(2);
    await button('Turn automation off').click();
    await expect(page.getByRole('alert')).toContainText('Settings changed elsewhere');
    const refreshed = page.waitForResponse(
      (r) => new URL(r.url()).pathname === '/api/providers' && r.request().method() === 'GET',
    );
    await button('Refresh settings').click();
    expect(await (await refreshed).finished()).toBeNull();
    await button('Turn automation off').click();
    await expect(page.getByText('Automation off', { exact: true })).toBeVisible();
  },
);
