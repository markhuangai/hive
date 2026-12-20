import { expect } from './service';
import { company } from './workflow';
import {
  approveNative,
  enrollNative,
  createShared,
  grant,
  profile,
  runtimeTest,
} from './providers';

runtimeTest(
  'Responses uses the selected destination, commits once through scoped MCP and survives restart',
  async ({ page, live, runner }) => {
    const c = await company(page, live);
    await page.goto(live.url);
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await createShared(page, runner);
    await grant(page, 'Rowan');
    await button('New connection').click();
    await page.getByLabel('Connection name').fill('Gateway');
    await page.getByLabel('API protocol').selectOption('responses');
    await page.getByLabel('Base URL').fill(runner.url + '/routing/v1');
    await button('Save connection').click();
    await button('Approve Gateway').click();
    await expect(page.getByText('Approved', { exact: true })).toBeVisible();
    await button('Model pricing for Gateway').click();
    await page.getByLabel('Model ID or alias').fill('custom-model');
    await page.getByLabel('Input price', { exact: true }).fill('1');
    await page.getByLabel('Output price', { exact: true }).fill('2');
    await button('Save custom price').click();
    await expect(page.getByText(/custom-model · manual/)).toBeVisible();
    await runner.script([
      { status: 201, tool: 'ticket_read', input: { ticketKey: '$ticketKey' } },
      {
        tool: 'ticket_submit',
        input: {
          ticketKey: '$ticketKey',
          operationId: '$operationId',
          expectedAttemptId: '$claimId',
          result: 'Estimate complete',
          evidence: [{ kind: 'note', body: 'Reviewed figures' }],
        },
      },
    ]);
    const runnerId = await enrollNative(page, live, runner, 'codex');
    await profile(page, 'Rowan');
    await page.getByLabel('CLI harness').selectOption('codex');
    await approveNative(page, live, runnerId, c.ids.Rowan, 'codex');
    await page.getByLabel('Saved connection').selectOption({ label: 'Gateway' });
    await page.getByLabel('Agent key').selectOption({ label: 'Company key · Organization' });
    await page.getByLabel('Model ID').fill('custom-model');
    await page.getByLabel('Enable automation').check();
    await button('Save provider settings').click();
    await expect(page.getByText('Automation enabled', { exact: true })).toBeVisible();
    await expect.poll(async () => (await runner.calls()).length, { timeout: 15000 }).toBe(2);
    const requests = await runner.calls();
    expect(
      requests.every(
        (call) =>
          call.path === '/routing/v1/responses' &&
          call.model === 'custom-model' &&
          call.effort === null &&
          call.tools.includes('mcp__hive') &&
          call.keyMatched,
      ),
    ).toBe(true);
    await page.getByRole('tab', { name: 'Run history' }).click();
    await expect(async () => {
      await button('Refresh runs').click();
      await expect(page.getByRole('region', { name: 'Run history' })).toContainText('completed', {
        timeout: 1000,
      });
    }).toPass({ timeout: 8000 });
    const history = page.getByRole('region', { name: 'Run history' });
    await history.locator('summary').first().click();
    const attempt = (await history.innerText()).match(/Attempt [a-f0-9-]{36}/)?.[0];
    if (!attempt) throw new Error('Missing completed attempt ID');
    await live.stop();
    await live.start();
    await page.goto(live.url + '/owner/tickets/NS-1');
    await page.getByRole('tab', { name: 'Run history' }).click();
    const restored = history.getByRole('article').filter({ hasText: attempt });
    await expect(restored).toContainText('completed');
    await restored.locator('summary').first().click();
    await expect(restored.getByText(/ticket_submit/).first()).toBeVisible();
    await expect(restored).toContainText('OpenAI-compatible · custom-model');
    await expect(restored).toContainText('30 input tokens · 16 output tokens');
    await expect(restored).toContainText('HTTP 201');
    await expect(restored).toContainText('Estimated spend · $0.000062 · manual');
    await expect(page.getByTestId('ticket-state')).toContainText('In Review');
    expect(await runner.calls()).toHaveLength(2);
  },
);
