import { test, expect } from './service';
import { company } from './workflow';

test('an empty handoff stays hidden and a failed file lookup can be retried', async ({
  page,
  live,
}) => {
  await company(page, live);
  const url = '**/api/tickets/NS-1/attachments';
  await page.route(url, (route) => route.abort('connectionreset'), { times: 1 });
  await page.goto(live.url + '/owner/tickets/NS-1');
  const files = page.getByRole('region', { name: 'Handoff files' });
  await expect(files.getByRole('alert')).toHaveText('Could not load handoff files.');
  const [response] = await Promise.all([
    page.waitForResponse(url),
    files.getByRole('button', { name: 'Refresh files' }).click(),
  ]);
  expect(response.ok()).toBe(true);
  await expect(files).toHaveCount(0);
});

import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { startRunner } from './runner';
import {
  approveNative,
  enrollNative,
  priceClaude,
  createShared,
  grant,
  profile,
} from './providers';

test('the owner downloads only the selected handoff after delegation and restart', async ({
  page,
  live,
}) => {
  test.setTimeout(60000);
  const runner = await startRunner();
  try {
    await live.stop();
    await live.start(runner.environment);
    const c = await company(page, live);
    const content = randomUUID();
    await runner.script([
      { tool: 'Bash', input: { command: 'printf %s ' + content + ' > notes.txt' } },
      { tool: 'attachment_publish', input: { operationId: '$operationId', path: 'notes.txt' } },
      {
        tool: 'ticket_delegate',
        input: {
          ticketKey: 'NS-1',
          operationId: '$operationId',
          expectedRevision: '$orgRevision',
          expectedMessageCount: '$messageCount',
          expectedActivityCount: '$activityCount',
          expectedAttemptId: '$claimId',
          recipientId: c.ids.Maya,
          title: 'Quote',
          outcome: 'Read the estimate',
          context: 'Figures attached',
        },
      },
    ]);
    await page.goto(live.url);
    await createShared(page, runner);
    const button = (name: string) => page.getByRole('button', { name, exact: true });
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
    await page.getByRole('tab', { name: 'Run history' }).click();
    const history = page.getByRole('region', { name: 'Run history' });
    await expect(async () => {
      await button('Refresh runs').click();
      await expect(history).toContainText('ticket_delegate', { timeout: 1000 });
    }).toPass({ timeout: 20000 });
    await live.stop();
    await live.start();
    await page.goto(live.url + '/owner/tickets/NS-1');
    const files = page.getByRole('region', { name: 'Handoff files' });
    await button('Refresh files').click();
    await expect(files.getByRole('link')).toHaveCount(1);
    await expect(files).not.toContainText(content);
    const pending = page.waitForEvent('download');
    await files.getByRole('link', { name: 'Download notes.txt' }).click();
    const download = await pending;
    expect(download.suggestedFilename()).toBe('notes.txt');
    expect((await readFile(await download.path(), 'utf8')) === content).toBe(true);
  } finally {
    try {
      await live.stop();
    } finally {
      await runner.close();
    }
  }
});

test('owner reads Work progress and can restrict a single ticket', async ({ page, live }) => {
  const c = await company(page, live);
  await c.handoff('Rowan', 'Maya');
  await c.handoff('Maya', 'Ben');
  const claim = await c.act('Ben', 'claim', 'NS-1');
  await c.act('Ben', 'progress', 'NS-1', {
    expectedAttemptId: claim.executionAttemptId,
    completed: 'Checked sources',
    next: 'Calculate quote',
  });
  const permissions = page.getByRole('region', { name: 'Ticket permissions' });
  await page.route(
    '**/api/tool-policy',
    async (route) => {
      await expect(permissions).toContainText('Loading permissions');
      await route.abort('connectionreset');
    },
    { times: 1 },
  );
  await page.goto(live.url + '/owner/tickets/NS-1');
  const progress = page.getByRole('region', { name: 'Work progress' });
  await expect(progress).toContainText('Checked sources');
  await expect(progress).toContainText('Calculate quote');
  await expect(permissions).toContainText('Restriction unknown');
  await expect(permissions).not.toContainText('No ticket restriction');
  await permissions.getByRole('button', { name: 'Refresh permissions' }).click();
  await expect(permissions).toContainText('No ticket restriction');
  await page.getByRole('button', { name: 'Block native execution on this ticket' }).click();
  const allow = page.getByRole('button', { name: 'Remove ticket restriction' });
  await expect(allow).toBeVisible();
  await page.reload();
  await expect(permissions.getByText('Blocked', { exact: true })).toBeVisible();
  await allow.click();
  await expect(permissions).toContainText('No ticket restriction');
  await expect(
    page.getByRole('button', { name: 'Block native execution on this ticket' }),
  ).toBeVisible();
});
