import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import type { DiagnosticExport } from '../src/workspace/diagnostics';
import { addProfile, link, startCompany, setTicketMessageCount } from './organization-helpers';

async function renewal(page: Page) {
  await startCompany(page, 'Prepare a renewal quote.');
  await link(page, 'Teams').click();
  await addProfile(page, 'Maya', 'Rowan', 'Finance');
  await addProfile(page, 'Ben', 'Maya');
  await addProfile(page, 'Bea', 'Maya');
  await link(page, 'Ben').click();
  await page.getByLabel('Scale', { exact: true }).fill('2');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByRole('status')).toHaveText('Changes saved.');
  await page.getByRole('button', { name: 'Board', exact: true }).click();
  await page.getByRole('radio', { name: 'Rowan (Root manager)' }).check();
}

const preview = (page: Page) => page.getByRole('link', { name: /Preview AR-1/ });
const handoff = (page: Page) => page.getByRole('button', { name: 'Delegate ticket' });

test('Rowan and Maya delegate one renewal from drawer and page, retaining the owner thread', async ({
  page,
}) => {
  await renewal(page);
  await preview(page).press('Enter');
  await page.getByTestId('ticket-header').getByRole('button', { name: 'Claim AR-1' }).click();
  await page.getByRole('tab', { name: 'Overview' }).click();
  await expect(handoff(page)).toBeVisible();
  await handoff(page).click();
  const title = page.getByLabel('Work title');
  const outcome = page.getByLabel('Desired outcome');
  await expect(title).toBeFocused();
  await expect(title).toHaveAccessibleDescription(/title/i);
  await expect(outcome).toHaveAccessibleDescription(/outcome/i);
  await expect(outcome).toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByRole('radio', { name: /Maya.*Finance/ })).toHaveAccessibleDescription(
    'Choose a direct report.',
  );
  await page.getByRole('radio', { name: /Maya.*Finance/ }).check();
  await title.fill('Renewal');
  await handoff(page).click();
  await expect(outcome).toBeFocused();
  await expect(outcome).toHaveAccessibleDescription(/outcome/i);
  await expect(page.getByText('Prepare a renewal quote.', { exact: true }).last()).toBeVisible();
  await outcome.fill('Price the annual plan');
  await page.getByLabel('Acceptance criteria').fill('Include all taxes');
  await page.getByLabel('Choice context').fill('Finance handles quotes');
  await handoff(page).click();
  await expect(page.getByRole('heading', { name: 'Maya’s board' })).toBeVisible();
  await expect(preview(page)).toBeFocused();
  await expect(page.getByRole('region', { name: 'To Do' })).toContainText('AR-1');
  await expect(page.getByRole('button', { name: /Claim/ })).toHaveCount(0);
  await page.getByRole('button', { name: 'Board', exact: true }).click();
  await expect(preview(page)).toHaveCount(0);
  await page.getByRole('button', { name: 'Talk to Rowan' }).click();
  await link(page, 'Open AR-1').click();
  await page.getByLabel('Team manager').selectOption({ label: 'Maya · Finance' });
  await page.getByRole('button', { name: 'Claim AR-1' }).click();
  await expect(page.getByRole('radio', { name: /Ben.*Invoices, tax/ })).toHaveCount(1);
  await expect(page.getByRole('radio', { name: /Bea.*Invoices, payroll/ })).not.toBeChecked();
  await page.getByRole('radio', { name: /Ben.*Invoices, tax/ }).check();
  await page.getByLabel('Choice context').fill('Check the tax rate');
  await handoff(page).click();
  await expect(page.getByTestId('ticket-assignee')).toHaveText('Ben');
  await link(page, 'Back to Maya’s board').click();
  await expect(preview(page)).toBeFocused();
  await page.reload();
  await expect(preview(page)).toHaveCount(1);
  await expect(page.getByRole('region', { name: 'To Do' })).toContainText('Next: Ben');
  await page.getByRole('button', { name: 'Board', exact: true }).click();
  await page.getByRole('button', { name: 'Talk to Rowan' }).click();
  await link(page, 'Open AR-1').click();
  await expect(page).toHaveURL(/\/owner\/tickets\/AR-1$/);
  await expect(page.getByTestId('ticket-requester')).toHaveText('Owner');
  await expect(page.getByTestId('ticket-assignee')).toHaveText('Ben');
  await expect(page.getByTestId('ticket-board')).toHaveText('Maya’s board');
  const panel = page.getByRole('tabpanel');
  await expect(panel).toContainText(/Direct reviewer\s*Maya/);
  await expect(panel).toContainText('Price the annual plan');
  await expect(panel).toContainText('Include all taxes');
  await page.getByRole('tab', { name: 'History' }).click();
  for (const text of [
    /Rowan delegated AR-1 to Maya.*Finance handles quotes/,
    /Maya delegated AR-1 to Ben.*Check the tax rate/,
  ]) {
    await expect(
      panel.getByRole('listitem').filter({ hasText: text }).locator('time'),
    ).toHaveAttribute('datetime', /T/);
  }
  await page.getByRole('tab', { name: 'Conversation' }).click();
  await expect(panel).toContainText('Prepare a renewal quote.');
  await expect(panel.getByRole('button', { name: 'Send reply' })).toHaveCount(0);
});

test('page then drawer delegation rejects a stale tab and works by keyboard on a narrow dark board', async ({
  page,
  context,
}) => {
  await renewal(page);
  await link(page, 'AR-1').click();
  await page.getByRole('button', { name: 'Claim AR-1', exact: true }).click();
  await page.getByLabel('Work title').fill('Renewal');
  await page.getByLabel('Desired outcome').fill('Price the annual plan');
  await page.getByRole('radio', { name: /Maya.*Finance/ }).check();
  const stale = await context.newPage();
  await stale.goto('/owner/tickets/AR-1');
  await stale.getByRole('radio', { name: 'Rowan (Root manager)' }).check();
  await stale.getByLabel('Work title').fill('Obsolete renewal');
  await stale.getByLabel('Desired outcome').fill('Obsolete quote');
  await stale.getByRole('radio', { name: /Maya.*Finance/ }).check();
  await handoff(page).click();
  await expect(page.getByTestId('ticket-assignee')).toHaveText('Maya');
  await handoff(stale).click();
  await expect(stale.getByRole('alert')).toContainText('ticket changed');
  await stale.reload();
  await expect(stale.getByTestId('ticket-assignee')).toHaveText('Maya');
  await stale.close();
  await page.getByLabel('Team manager').selectOption({ label: 'Maya · Finance' });
  await link(page, 'Back to Maya’s board').click();
  await expect(preview(page)).toBeFocused();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.getByRole('button', { name: 'Dark mode', exact: true }).click();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  for (const lane of ['To Do', 'In Progress', 'Waiting', 'In Review', 'Done']) {
    await expect(page.getByRole('region', { name: lane, exact: true })).toHaveCount(1);
  }
  await preview(page).focus();
  await page.keyboard.press('Enter');
  await page
    .getByTestId('ticket-header')
    .getByRole('button', { name: 'Claim AR-1', exact: true })
    .click();
  const overview = page.getByRole('tab', { name: 'Overview' });
  await overview.focus();
  await page.keyboard.press('Enter');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  const ben = page.getByRole('radio', { name: /Ben.*Invoices, tax/ });
  await ben.focus();
  await page.keyboard.press('Space');
  await expect(ben).toBeChecked();
  await handoff(page).focus();
  await page.keyboard.press('Enter');
  await expect(preview(page)).toBeFocused();
  await page.reload();
  await expect(preview(page)).toHaveCount(1);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await preview(page).press('Enter');
  await page.getByRole('tab', { name: 'Overview' }).click();
  await expect(page.getByRole('tabpanel')).toContainText('Price the annual plan');
  await expect(
    page.getByRole('tabpanel').getByText('Acceptance criteria', { exact: true }),
  ).toHaveCount(0);
  await expect(page.getByTestId('ticket-assignee')).toHaveText('Ben');
  await expect(page.getByRole('button', { name: /Claim|Delegate/ })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(preview(page)).toBeFocused();
});

test('diagnostics reconstruct stale delegation and read-only refresh recovery without ticket prose', async ({
  page,
  context,
}, testInfo) => {
  const consoleEvents: { level: string; text: string }[] = [];
  context.on('console', (message) =>
    consoleEvents.push({ level: message.type(), text: message.text() }),
  );
  await renewal(page);
  await page.getByRole('radio', { name: 'Owner', exact: true }).check();
  await page.getByRole('button', { name: 'Talk to Rowan' }).click();
  await page.getByLabel('Message to Rowan').fill('Private other request');
  await page.getByRole('button', { name: 'Send request' }).click();
  await page.getByRole('button', { name: /AR-1 To Do/ }).click();
  await setTicketMessageCount(page, 'AR-2', 0);
  await page.getByLabel('Reply as Owner').fill('Private deadline');
  await page.getByRole('button', { name: 'Send reply' }).click();
  const recovery = page.getByRole('alert').filter({ hasText: 'couldn’t refresh' });
  await expect(recovery).toBeVisible();
  await setTicketMessageCount(page, 'AR-2', 1);
  await recovery.getByRole('button', { name: 'Retry board refresh' }).click();
  await expect(recovery).toHaveCount(0);
  await link(page, 'Open AR-1').click();
  await page.getByRole('radio', { name: 'Rowan (Root manager)' }).check();
  await page.getByRole('button', { name: 'Claim AR-1', exact: true }).click();
  await page.getByLabel('Work title').fill('Private renewal');
  await page.getByLabel('Desired outcome').fill('Private quote');
  await page.getByRole('radio', { name: /Maya.*Finance/ }).check();
  const stale = await context.newPage();
  await stale.goto('/owner/tickets/AR-1');
  await stale.getByRole('radio', { name: 'Rowan (Root manager)' }).check();
  await stale.getByLabel('Work title').fill('Private stale');
  await stale.getByLabel('Desired outcome').fill('Private stale quote');
  await stale.getByRole('radio', { name: /Maya.*Finance/ }).check();
  await handoff(page).click();
  await expect(page.getByTestId('ticket-assignee')).toHaveText('Maya');
  await handoff(stale).click();
  await expect(stale.getByRole('alert')).toContainText('ticket changed');
  await stale.close();
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export diagnostics' }).click();
  const download = await downloadPromise;
  const diagnostics = JSON.parse(await readFile(await download.path(), 'utf8')) as DiagnosticExport;
  await testInfo.attach('workspace-export', {
    body: JSON.stringify(diagnostics, null, 2),
    contentType: 'application/json',
  });
  expect(diagnostics).toMatchObject({
    workspaceKind: 'owner',
    capacity: 500,
    droppedCount: 0,
    firstRetainedSequence: 1,
  });
  expect(diagnostics.retainedCount).toBe(diagnostics.events.length);
  const winner = diagnostics.events.find(
    (event) => event.event === 'ticket.delegate' && event.outcome === 'delegated',
  );
  const loser = diagnostics.events.find(
    (event) => event.event === 'ticket.delegate' && event.reason === 'stale-ticket',
  );
  expect(winner).toBeDefined();
  expect(loser).toMatchObject({
    level: 'warn',
    ticketId: winner?.ticketId,
    previousAssigneeId: winner?.resultingAssigneeId,
    boardId: winner?.resultingBoardId,
    expectedAssigneeId: winner?.previousAssigneeId,
  });
  expect(loser?.expectedActivityCount).toBeLessThan(loser?.observedActivityCount ?? 0);
  expect(winner?.operationId).not.toBe(loser?.operationId);
  const related = diagnostics.events
    .filter((event) => event.workspaceKind === 'owner' && event.ticketId === winner?.ticketId)
    .sort((a, b) => a.sequence - b.sequence);
  const groups = new Map<string, typeof related>();
  for (const event of related) {
    const key = `${event.operationId}:${String(event.attempt ?? 1)}`;
    groups.set(key, [...(groups.get(key) ?? []), event]);
  }
  for (const transition of [winner, loser]) {
    if (!transition) throw new Error('Missing transition');
    expect(transition.sequence).toBeGreaterThan(0);
    expect(transition).toMatchObject({
      schemaVersion: 4,
      companyId: expect.stringMatching(/^company-/),
      actor: { kind: 'agent' },
      elapsedMs: expect.any(Number),
      attempt: 1,
    });
    expect(groups.get(`${transition.operationId}:1`)?.map((event) => event.outcome)).toContain(
      'started',
    );
  }
  const failedRead = related.find(
    (event) => event.event === 'ticket.list' && event.outcome === 'failed',
  );
  expect(failedRead).toMatchObject({ level: 'error', errorType: 'InvalidStoredData', attempt: 1 });
  const recoveryEvents = related.filter((event) => event.operationId === failedRead?.operationId);
  expect(recoveryEvents.map((event) => [event.event, event.outcome, event.attempt ?? 1])).toEqual([
    ['ticket.message.append', 'appended', 1],
    ['ticket.list', 'failed', 1],
    ['ticket.list', 'loaded', 2],
  ]);
  expect(recoveryEvents[2]?.sequence).toBeGreaterThan(recoveryEvents[1]?.sequence ?? 0);
  expect(JSON.stringify(diagnostics)).not.toMatch(/Private|Prepare a renewal quote|Rowan|Maya/);
  const warnings = consoleEvents
    .filter((event) => event.level === 'warning')
    .map((event) => event.text);
  expect(warnings.some((text) => text.startsWith('Hive ticket.delegate rejected'))).toBe(true);
  expect(
    consoleEvents.some(
      (event) => event.level === 'info' && event.text.startsWith('Hive ticket.delegate delegated'),
    ),
  ).toBe(true);
  expect(
    consoleEvents.some(
      (event) => event.level === 'error' && event.text.startsWith('Hive ticket.list failed'),
    ),
  ).toBe(true);
  await page.evaluate(async () => {
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open('hive-owner', 5);
      request.onsuccess = () => {
        request.result.close();
        resolve();
      };
      request.onerror = () => {
        reject(request.error ?? new Error('Cannot upgrade test database'));
      };
    });
  });
  await expect(page.getByRole('status')).toContainText('storage was cleared or changed');
  await page.getByLabel('Team manager').selectOption({ label: 'Maya · Finance' });
  await page.getByRole('button', { name: 'Claim AR-1', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('InvalidStateError');
  await page.getByRole('button', { name: 'Export diagnostics' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'couldn’t export' })).toBeVisible();
  expect(
    consoleEvents.filter((event) => event.level === 'error').map((event) => event.text),
  ).toEqual(
    expect.arrayContaining([
      expect.stringContaining('Hive could not record a diagnostic event'),
      expect.stringContaining('Hive could not export diagnostics'),
    ]),
  );
  expect(consoleEvents.map((event) => event.text).join('\n')).not.toMatch(
    /Private|Prepare a renewal quote|Rowan|Maya/,
  );
  await testInfo.attach('runtime-console', {
    body: JSON.stringify(consoleEvents, null, 2),
    contentType: 'application/json',
  });
});

test('a clean revisit clears the affected team refresh error', async ({ page }) => {
  await renewal(page);
  await page.getByRole('radio', { name: 'Owner', exact: true }).check();
  await page.getByRole('button', { name: 'Talk to Rowan' }).click();
  await page.getByLabel('Message to Rowan').fill('Unrelated request');
  await page.getByRole('button', { name: 'Send request' }).click();
  await link(page, 'Open AR-1').click();
  await page.getByRole('radio', { name: 'Rowan (Root manager)' }).check();
  await page.getByRole('button', { name: 'Claim AR-1', exact: true }).click();
  await page.getByLabel('Work title').fill('Renewal');
  await page.getByLabel('Desired outcome').fill('Quote the renewal');
  await page.getByRole('radio', { name: /Maya.*Finance/ }).check();
  await handoff(page).click();
  await link(page, 'Back to Maya’s board').click();
  await page.getByLabel('Team manager').selectOption({ label: 'Maya · Finance' });
  await setTicketMessageCount(page, 'AR-2', 0);
  await preview(page).click();
  await page
    .getByTestId('ticket-header')
    .getByRole('button', { name: 'Claim AR-1', exact: true })
    .click();
  const banner = page.getByRole('alert').filter({ hasText: 'couldn’t refresh' });
  await expect(banner).toBeVisible();
  await link(page, 'Agents').click();
  await expect(banner).toHaveCount(0);
  await setTicketMessageCount(page, 'AR-2', 1);
  await link(page, 'Teams').click();
  await page.getByRole('link', { name: /Finance board/ }).click();
  await expect(preview(page)).toBeVisible();
  await expect(banner).toHaveCount(0);
});
