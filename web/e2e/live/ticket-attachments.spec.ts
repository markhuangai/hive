import { test, expect } from './service';
import { company } from './workflow';

test('the owner sees handoff files on Work tickets', async ({ page, live }) => {
  await company(page, live);
  await page.goto(live.url + '/owner/tickets/NS-1');
  await expect(page.getByRole('region', { name: 'Handoff files' })).toContainText(
    'No files attached',
  );
});

import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { startRunner } from './runner';
import { createShared, grant, profile } from './providers';

test('the owner downloads only the selected handoff after delegation and restart', async ({
  page,
  live,
}) => {
  test.setTimeout(60000);
  const runner = await startRunner(true);
  try {
    await live.stop();
    await live.start(runner.environment);
    const c = await company(page, live);
    const content = randomUUID();
    await runner.script([
      { tool: 'file_write', input: { path: 'notes.txt', content } },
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
    await profile(page, 'Rowan');
    const policy = page.getByRole('region', { name: 'Tool permissions' });
    await policy.getByRole('combobox', { name: 'Files', exact: true }).selectOption('read_write');
    await button('Save tool permissions').click();
    await expect(policy.getByText(/Confirmed revision/)).toBeVisible();
    await page.getByLabel('Saved connection').selectOption({ label: 'Company Claude' });
    await page.getByLabel('Agent key').selectOption({ label: 'Company key · Organization' });
    await page.getByLabel('Model ID').fill('model-a');
    await page.getByLabel('Enable automation').check();
    await button('Save provider settings').click();
    const history = page.getByRole('region', { name: 'Run history' });
    await expect(async () => {
      await button('Refresh runs').click();
      await expect(history).toContainText('ticket_delegate', { timeout: 1000 });
    }).toPass({ timeout: 20000 });
    await history.getByText(/Tool activity/).click();
    await expect(history.getByRole('listitem')).toHaveText([/file read/, /file write/]);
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
