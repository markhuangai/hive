import { expect, test } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build, preview, type PreviewServer } from 'vite';

test.describe.configure({ mode: 'default' });
let server: PreviewServer | undefined;
let output: string;
test.beforeAll(async () => {
  output = await mkdtemp(join(tmpdir(), 'hive-root-review-'));
  const config = {
    root: 'review',
    build: { outDir: output, emptyOutDir: false },
    logLevel: 'error' as const,
  };
  await build(config);
  server = await preview({ ...config, preview: { host: '127.0.0.1', port: 0 } });
});
test.afterAll(async () => {
  await server?.close();
  if (output) await rm(output, { recursive: true, force: true });
});
test.beforeEach(async ({ page }) => {
  const address = server?.httpServer.address();
  if (!address || typeof address === 'string') throw new Error('No review port');
  await page.goto('http://127.0.0.1:' + String(address.port) + '/?view=root');
});

test('chat stays continuous and a schedule requires confirmation before it can create work', async ({
  page,
}) => {
  const input = page.getByRole('textbox', { name: 'Message Root' });
  await expect(input).toBeVisible();
  await input.fill('How do reviews work?');
  await input.press('Enter');
  const log = page.getByRole('log');
  await expect(log).toContainText('manager');
  await input.fill('Every Monday at 9 AM, check overdue invoices and ask me for approval.');
  await input.press('Enter');
  await expect(log).toContainText('Monday');
  await expect(log.getByRole('button', { name: 'Approval request' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(log.getByRole('button', { name: 'Try a run' })).toHaveCount(0);
  await page.reload();
  await log.getByRole('button', { name: 'Confirm schedule' }).click();
  await expect(log.getByRole('button', { name: 'Try a run' })).toBeVisible();
  await page.getByRole('button', { name: 'Tickets', exact: true }).click();
  await expect(page.getByText('No tickets yet')).toBeVisible();
  await page.getByRole('button', { name: 'Root chat' }).click();
  await expect(log).toContainText('How do reviews work?');
  await log.getByRole('button', { name: 'Try a run' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Start sample run' }).click();
  await expect(log).toContainText('FIN-1');
  await expect(log).toContainText('Finance manager');
  await input.fill('What is in progress?');
  await input.press('Enter');
  await expect(log).toContainText('What is in progress?');
  await expect(log.getByRole('button', { name: 'Approve', exact: true })).toBeVisible({
    timeout: 12500,
  });
  await log.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(log).toContainText('Approved by you');
  await page.getByRole('button', { name: 'Tickets', exact: true }).click();
  await expect(page.getByText('FIN-1', { exact: true })).toHaveCount(1);
});

test('ambiguous timing stays off even with automatic scheduling, and edits survive a pause', async ({
  page,
}) => {
  await page.clock.setFixedTime(new Date('2030-01-01T12:00:00Z'));
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByLabel('Automatic scheduling').check();
  await page.getByRole('button', { name: 'Root chat' }).click();
  const input = page.getByLabel('Message Root');
  const log = page.getByRole('log');
  await input.fill('Every Monday, check website traffic.');
  await input.press('Enter');
  await expect(log).toContainText('What time');
  await expect(log.getByText('Active', { exact: true })).toHaveCount(0);
  await input.fill('9 AM');
  await input.press('Enter');
  await expect(log).toContainText('Mon, Jan 7');
  await page.getByRole('button', { name: 'Schedules', exact: true }).first().click();
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const editor = page.getByRole('dialog');
  await editor
    .getByRole('combobox', { name: 'Repeat' })
    .selectOption({ label: 'Monthly by weekday' });
  await editor.getByLabel('Week of month').selectOption({ label: 'Last' });
  await editor.getByLabel('Day of week').selectOption({ label: 'Friday' });
  await editor.getByLabel('Time', { exact: true }).fill('14:30');
  await expect(editor).toContainText('Fri, Jan 25');
  await editor.getByRole('button', { name: 'Save changes' }).click();
  await page.reload();
  await page.getByRole('button', { name: 'Schedules', exact: true }).first().click();
  await expect(page.getByText('Paused', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Try a run' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Resume' }).click();
  await expect(page.getByRole('main')).toContainText('Last Friday');
  await expect(page.getByRole('main')).toContainText('2:30 PM');
  await expect(page.getByRole('main')).toContainText('Fri, Jan 25');
});

test('a quiet result has a reason and ordered review history without a message to the owner', async ({
  page,
}) => {
  await page.clock.install();
  await page.getByRole('button', { name: /check website traffic every Monday/i }).click();
  await page.getByLabel('Message Root').press('Enter');
  const log = page.getByRole('log');
  await log.getByRole('button', { name: 'Confirm schedule' }).click();
  await log.getByRole('button', { name: 'Try a run' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('No significant change').check();
  await dialog.getByRole('button', { name: 'Start sample run' }).click();
  await page.clock.runFor(12000);
  await expect(log).not.toContainText('MKT-1');
  await page.getByRole('button', { name: 'Schedules', exact: true }).first().click();
  await page.getByRole('button', { name: /Run history/ }).click();
  await expect(dialog).toContainText('Closed quietly');
  await dialog.getByRole('button', { name: /MKT-1/ }).click();
  await expect(dialog).toContainText('Traffic stayed within');
  await expect(dialog).toContainText(/Marketing manager approved.*Root approved/s);
});

test('a narrow screen supports keyboard drafts, cancellation and the workspace menu', async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 720 });
  const input = page.getByLabel('Message Root');
  await input.fill('Every other Tuesday at 10:00, review invoices.');
  await input.press('Shift+Enter');
  await expect(input).toHaveValue(/\n/);
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByRole('log')).toContainText('Every other Tuesday');
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByRole('log')).toContainText('Schedule canceled');
  await page.getByRole('button', { name: 'Menu' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Schedules' }).click();
  await expect(page.getByText('No schedules yet')).toBeVisible();
  await expect(page.getByRole('button', { name: 'New schedule' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Go to chat' }).click();
  await expect(page.getByLabel('Message Root')).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
});

test('questions do not create schedules and an incomplete instruction can be finished in chat', async ({
  page,
}) => {
  const input = page.getByLabel('Message Root');
  const log = page.getByRole('log');
  await input.fill('What is on my schedule?');
  await input.press('Enter');
  await expect(log).toContainText('no active schedules');
  await input.fill('Every Tuesday check website traffic.');
  await input.press('Enter');
  await expect(log).toContainText('What time');
  await input.fill('at 8:30 AM');
  await input.press('Enter');
  await expect(log).toContainText('Every Tuesday at 8:30 AM');
  await log.getByRole('button', { name: 'Confirm schedule' }).click();
  await input.fill('Every 2 hours');
  await input.press('Enter');
  await expect(log).toContainText('What should the team do');
  await input.fill('Check overdue invoices. Never dismiss a result.');
  await input.press('Enter');
  const second = log.getByRole('region', { name: 'Overdue invoices' });
  await expect(second).toContainText('Every 2 hours');
  await second.getByRole('button', { name: 'Confirm schedule' }).click();
  await second.getByRole('button', { name: 'Try a run' }).click();
  await expect(page.getByRole('dialog').getByLabel('No significant change')).toHaveCount(0);
});

test('a revised report goes through the actual chain again, and the owner can return the same ticket', async ({
  page,
}) => {
  await page.clock.install();
  const input = page.getByLabel('Message Root');
  await input.fill('First Monday of every month at 9 AM, check overdue invoices.');
  await input.press('Enter');
  const log = page.getByRole('log');
  await log.getByRole('button', { name: 'Approval request' }).click();
  await log.getByRole('button', { name: 'Confirm schedule' }).click();
  await log.getByRole('button', { name: 'Try a run' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Root asks for a correction').check();
  await dialog.getByRole('button', { name: 'Start sample run' }).click();
  await expect(log.getByRole('button', { name: 'Try a run' })).toHaveCount(0);
  await page.clock.runFor(16000);
  await page.getByRole('button', { name: 'Reviews', exact: true }).click();
  await page.getByRole('button', { name: 'Ticket history' }).click();
  await expect(dialog).toContainText(
    /Billing manager approved revision 1.*Finance manager approved revision 1.*Root requested.*Returned to the Finance manager.*Billing manager approved revision 2.*Finance manager approved revision 2.*Root approved revision 2/s,
  );
  await expect(dialog).not.toContainText('Root approved revision 1');
  await dialog.getByRole('button', { name: 'Request changes' }).click();
  const send = dialog.getByRole('button', { name: 'Send back to Finance' });
  await expect(send).toBeDisabled();
  await dialog.getByRole('textbox').fill('Show the payment dates.');
  await send.click();
  await expect(page.getByText('Nothing needs your approval')).toBeVisible();
  await page.clock.runFor(9000);
  await page.getByRole('button', { name: 'Ticket history' }).click();
  await expect(dialog).toContainText(
    /Show the payment dates.*Finance manager approved revision 3.*Root approved revision 3/s,
  );
  await dialog.getByRole('button', { name: 'Approve', exact: true }).click();
  await page.getByRole('button', { name: 'Tickets', exact: true }).click();
  await expect(page.getByRole('region')).toHaveCount(1);
  await expect(page.getByText('FIN-1')).toBeVisible();
});

test('a manager working alone sends one summary, with no invented reviews or duplicate run', async ({
  page,
}) => {
  await page.clock.install();
  const input = page.getByLabel('Message Root');
  await input.fill('Tomorrow at 4 PM, ask Finance to check overdue invoices.');
  await input.press('Enter');
  const log = page.getByRole('log');
  await log.getByRole('button', { name: 'Confirm schedule' }).click();
  await log.getByRole('button', { name: 'Try a run' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Manager handles it directly').check();
  await dialog.getByRole('button', { name: 'Start sample run' }).click();
  await page.clock.runFor(6000);
  await expect(log).toContainText('Summary sent');
  await expect(log).toContainText('Completed');
  await expect(log.getByRole('button', { name: 'Try a run' })).toHaveCount(0);
  await log.getByRole('button', { name: 'Ticket history' }).click();
  await expect(dialog).toContainText(
    /Finance manager submitted revision 1.*Root approved revision 1/s,
  );
  await expect(dialog).not.toContainText('Billing');
  await expect(dialog).not.toContainText('Finance manager approved');
});

test('expired one-time tasks stay editable on confirmation, resume and save', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2030-01-01T10:00:00Z'));
  const input = page.getByLabel('Message Root');
  await input.fill('Tomorrow at 9 AM UTC, ask Finance to check invoices.');
  await input.press('Enter');
  const log = page.getByRole('log');
  const confirm = log.getByRole('button', { name: 'Confirm schedule' });
  await expect(confirm).toBeEnabled();
  await page.clock.setFixedTime(new Date('2030-01-02T10:00:00Z'));
  await confirm.click();
  await expect(log.getByRole('alert')).toContainText('future');
  await expect(log).toContainText('Preview');
  const edit = log.getByRole('button', { name: 'Edit', exact: true });
  const editor = page.getByRole('dialog');
  const save = editor.getByRole('button', { name: 'Save changes' });
  await edit.click();
  await editor.getByLabel('Date', { exact: true }).fill('2030-01-03');
  await save.click();
  await confirm.click();
  await log.getByRole('button', { name: 'Pause' }).click();
  await page.clock.setFixedTime(new Date('2030-01-03T10:00:00Z'));
  await log.getByRole('button', { name: 'Resume' }).click();
  await expect(log.getByRole('alert')).toContainText('future');
  await expect(log).toContainText('Paused');
  await edit.click();
  await editor.getByLabel('Date', { exact: true }).fill('2030-01-06');
  await save.click();
  await log.getByRole('button', { name: 'Resume' }).click();
  await edit.click();
  await editor.getByLabel('Date', { exact: true }).fill('2030-01-04');
  await page.clock.setFixedTime(new Date('2030-01-04T10:00:00Z'));
  await save.click();
  await expect(editor.getByRole('alert')).toContainText('future');
  await expect(log).toContainText('2030-01-06');
});

test('finishing a sample run leaves a newly scheduled one-time occurrence intact', async ({
  page,
}) => {
  await page.clock.install({ time: new Date('2030-01-01T10:00:00Z') });
  const input = page.getByLabel('Message Root');
  await input.fill('Every Monday at 9 AM UTC, ask Finance to check invoices.');
  await input.press('Enter');
  const log = page.getByRole('log');
  await log.getByRole('button', { name: 'Confirm schedule' }).click();
  await log.getByRole('button', { name: 'Try a run' }).click();
  const editor = page.getByRole('dialog');
  await editor.getByRole('button', { name: 'Start sample run' }).click();
  await log.getByRole('button', { name: 'Edit', exact: true }).click();
  await editor.getByLabel('Repeat').selectOption('Once');
  await editor.getByLabel('Date', { exact: true }).fill('2030-01-02');
  await editor.getByRole('button', { name: 'Save changes' }).click();
  await page.clock.runFor(10000);
  await expect(log).toContainText('Summary sent');
  await expect(log).toContainText('Active');
  await page.clock.fastForward(
    new Date('2030-01-02T09:00:01Z').valueOf() - (await page.evaluate(() => Date.now())),
  );
  await expect(log).toContainText('FIN-2');
});

test('fortnightly work starts on the next matching weekday and keeps local time across daylight saving', async ({
  page,
}) => {
  await page.clock.setFixedTime(new Date('2027-03-06T18:00:00Z'));
  const input = page.getByLabel('Message Root');
  await input.fill('Every other Tuesday at 9 AM America/New_York, check website traffic.');
  await input.press('Enter');
  const log = page.getByRole('log');
  await expect(log).toContainText('Tue, Mar 9, 9:00 AM');
  await log.getByRole('button', { name: 'Edit', exact: true }).click();
  const editor = page.getByRole('dialog');
  await expect(editor).toContainText('Tue, Mar 23, 9:00 AM');
  await expect(editor).toContainText('Tue, Apr 6, 9:00 AM');
  await editor.getByLabel('Start date').fill('2027-03-02');
  await expect(editor).toContainText('Tue, Mar 16, 9:00 AM');
  await expect(editor).toContainText('Tue, Mar 30, 9:00 AM');
  await editor.getByRole('combobox', { name: 'Repeat' }).selectOption({ label: 'Once' });
  await editor.getByLabel('Date', { exact: true }).fill('2027-03-01');
  await expect(editor.getByRole('alert')).toContainText('future');
  await expect(editor.getByRole('button', { name: 'Save changes' })).toBeDisabled();
});

test('fortnightly work keeps its first week when only the time changes', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2027-03-09T14:30:00Z'));
  const input = page.getByLabel('Message Root');
  await input.fill('Every other Tuesday at 9 AM America/New_York, check website traffic.');
  await input.press('Enter');
  const log = page.getByRole('log');
  await expect(log).toContainText('Tue, Mar 16, 9:00 AM');
  await log.getByRole('button', { name: 'Edit', exact: true }).click();
  const editor = page.getByRole('dialog');
  await editor.getByLabel('Time', { exact: true }).fill('10:00');
  await expect(editor).toContainText('Tue, Mar 16, 10:00 AM');
  await expect(editor).toContainText('Tue, Mar 30, 10:00 AM');
});

test('only a confirmed chat request can start recurring work under the default preference', async ({
  page,
}) => {
  await page.clock.install();
  const input = page.getByLabel('Message Root');
  await expect(input).toBeVisible();
  await expect(page.getByRole('button', { name: 'Schedule task' })).toHaveCount(0);
  await input.fill(
    'Every minute, ask Operations to check the invoice export for missing rows and ask me for approval.',
  );
  await input.press('Enter');
  const log = page.getByRole('log');
  await expect(log).toContainText('Operations manager');
  await expect(input).toHaveValue('');
  await page.clock.runFor(65000);
  await expect(log).not.toContainText('OPS-1');
  await log.getByRole('button', { name: 'Confirm schedule' }).click();
  await page.clock.runFor(65000);
  await expect(log).toContainText('OPS-1');
  await page.clock.runFor(6000);
  await expect(log).toContainText('Needs your approval');
  await page.clock.runFor(61000);
  await expect(log).not.toContainText('OPS-2');
  await log.getByRole('button', { name: 'Approve', exact: true }).click();
  await page.clock.runFor(62000);
  await expect(log).toContainText('OPS-2');
  await expect(log.getByRole('article', { name: 'You' })).toHaveCount(1);
  await page.getByRole('button', { name: 'Tickets', exact: true }).click();
  await expect(page.getByRole('region')).toHaveCount(2);
  await expect(page.getByText('FIN-1')).toHaveCount(0);
});

test('a team named in chat takes precedence over the topic and activation does not dispatch early', async ({
  page,
}) => {
  await page.clock.install();
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByLabel('Automatic scheduling').check();
  await page.getByRole('button', { name: 'Root chat' }).click();
  const input = page.getByLabel('Message Root');
  await input.fill('Every minute, ask Operations to check website traffic.');
  await input.press('Enter');
  const log = page.getByRole('log');
  await expect(log).toContainText('Operations manager');
  await expect(log).toContainText('Active');
  await expect(log).not.toContainText('OPS-1');
  await page.clock.runFor(61000);
  await expect(log).toContainText('OPS-1');
  await page.clock.runFor(6000);
  await expect(log.getByRole('article', { name: 'You' })).toHaveCount(1);
  await log.getByRole('button', { name: 'Pause', exact: true }).click();
  await page.clock.runFor(120000);
  await expect(log).not.toContainText('OPS-2');
  await expect(log).not.toContainText('MKT-1');
  await log.getByRole('button', { name: 'Resume' }).click();
  await expect(log).not.toContainText('OPS-2');
});

test('a follow-up reuses the brief, team and approval requirement across turns', async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 720 });
  const input = page.getByLabel('Message Root');
  const log = page.getByRole('log');
  await input.fill(
    'Ask Finance to review overdue invoices and send me the follow-up plan for approval.',
  );
  await input.press('Enter');
  await expect(log).toContainText('FIN-1');
  await input.fill('Do that every Monday.');
  await input.press('Enter');
  await expect(log).toContainText('What time');
  await page.reload();
  await input.fill('9 AM');
  await input.press('Enter');
  const card = log.getByRole('region', { name: 'Overdue invoices' });
  await expect(card).toContainText('Finance manager');
  await expect(card).toContainText('Every Monday at 9:00 AM');
  await expect(card.getByRole('button', { name: 'Approval request' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(card.getByRole('button', { name: 'Confirm schedule' })).toBeInViewport();
  await expect(log).not.toContainText('FIN-2');
  await card.getByRole('button', { name: 'Edit', exact: true }).click();
  const editor = page.getByRole('dialog');
  await expect(editor.getByLabel('Task instructions')).toHaveValue(
    'Ask Finance to review overdue invoices and send me the follow-up plan for approval.',
  );
  await expect(editor.getByRole('combobox', { name: 'Team' })).toHaveValue('Finance');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
});

test('Root asks what to repeat when a follow-up has no work to refer to', async ({ page }) => {
  const input = page.getByLabel('Message Root');
  await input.fill('How do reviews work?');
  await input.press('Enter');
  await input.fill('Do that every Monday at 9 AM.');
  await input.press('Enter');
  const log = page.getByRole('log');
  await expect(log).toContainText('What should the team do');
  await expect(log.getByRole('button', { name: 'Confirm schedule' })).toHaveCount(0);
  await input.fill('Ask Finance to check overdue invoices.');
  await input.press('Enter');
  await expect(log.getByRole('region', { name: 'Overdue invoices' })).toContainText(
    'Finance manager',
  );
  await expect(log).not.toContainText('FIN-1');
});

test('a task discussed in chat can become a schedule before its first ticket exists', async ({
  page,
}) => {
  const input = page.getByLabel('Message Root');
  const log = page.getByRole('log');
  await input.fill('I need Finance to check overdue invoices and ask me for approval.');
  await input.press('Enter');
  await expect(log).toContainText('When');
  await input.fill('Every Monday at 9 AM.');
  await input.press('Enter');
  const card = log.getByRole('region', { name: 'Overdue invoices' });
  await expect(card).toContainText('Finance manager');
  await expect(card.getByRole('button', { name: 'Approval request' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(card.getByRole('button', { name: 'Confirm schedule' })).toBeVisible();
  await page.getByRole('button', { name: 'Tickets', exact: true }).click();
  await expect(page.getByText('No tickets yet')).toBeVisible();
});

test('timing mentioned in a question or declined by the owner does not schedule work', async ({
  page,
}) => {
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByLabel('Automatic scheduling').check();
  await page.getByRole('button', { name: 'Root chat' }).click();
  const input = page.getByLabel('Message Root');
  for (const message of [
    'How would a check every Monday at 9 AM work?',
    'Do not run the report every Monday at 9 AM.',
  ]) {
    await input.fill(message);
    await input.press('Enter');
  }
  await page.getByRole('button', { name: 'Schedules', exact: true }).click();
  await expect(page.getByText('No schedules yet')).toBeVisible();
});
