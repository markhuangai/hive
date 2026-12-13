import { expect, test, type Page } from '@playwright/test';
import { addProfile, link, startCompany } from './organization-helpers';

async function exportDiagnostics(page: Page) {
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Export diagnostics', exact: true }).click(),
  ]);
  const stream = await download.createReadStream();
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Uint8Array));
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
    schemaVersion: number;
    droppedCount: number;
    events: Record<string, unknown>[];
  };
}

async function setupSalesAndFinance(page: Page) {
  await startCompany(page, 'Prepare enterprise pricing proposal.');
  await link(page, 'Teams').click();
  await addProfile(page, 'Avery', 'Rowan', 'Sales');
  await addProfile(page, 'Maya', 'Rowan', 'Finance');
  await addProfile(page, 'Ada', 'Avery');
  await addProfile(page, 'Ben', 'Maya');
  await addProfile(page, 'Dana', 'Maya', 'Billing');
  // Scale Ben to 2 so colleague directory search proves Ben appears once.
  await link(page, 'Ben').click();
  await page.getByLabel('Scale', { exact: true }).fill('2');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByRole('status')).toHaveText('Changes saved.');

  // Create AR-2 and AR-3 (newer Sales cards) so Ada can continue work while AR-1 waits
  // and later prove AR-1 returns ahead of newer card AR-3 (original ready precedence).
  await page.getByRole('button', { name: 'Board', exact: true }).click();
  await page.getByRole('button', { name: 'Talk to Rowan' }).click();
  await page.getByLabel('Message to Rowan').fill('Prepare renewal deck.');
  await page.getByRole('button', { name: 'Send request' }).click();
  await expect(link(page, 'Open AR-2')).toBeVisible();
  await page.getByRole('button', { name: 'New request' }).click();
  await page.getByLabel('Message to Rowan').fill('Prepare partner sheet.');
  await page.getByRole('button', { name: 'Send request' }).click();
  await expect(link(page, 'Open AR-3')).toBeVisible();
  await page.getByRole('button', { name: 'Close chat drawer' }).click();

  // Delegate AR-1, AR-2, and AR-3 from Rowan -> Avery -> Ada.
  for (const [key, title] of [
    ['AR-1', 'Enterprise pricing'],
    ['AR-2', 'Renewal deck'],
    ['AR-3', 'Partner sheet'],
  ] as const) {
    await page.goto(`/owner/tickets/${key}`);
    await page.getByRole('radio', { name: 'Rowan (Root manager)' }).check();
    await page.getByRole('button', { name: `Claim ${key}`, exact: true }).click();
    await page.getByLabel('Work title', { exact: true }).fill(title);
    await page.getByLabel('Desired outcome', { exact: true }).fill(`Complete ${title}`);
    await page.getByRole('radio', { name: /Avery.*Sales/ }).check();
    await page.getByRole('button', { name: 'Delegate ticket' }).click();
    await expect(page.getByTestId('ticket-assignee')).toHaveText('Avery');
    await page.getByLabel('Team manager').selectOption({ label: 'Avery · Sales' });
    await page.getByRole('button', { name: `Claim ${key}`, exact: true }).click();
    await page.getByRole('radio', { name: /Ada/ }).check();
    await page.getByRole('button', { name: 'Delegate ticket' }).click();
    await expect(page.getByTestId('ticket-assignee')).toHaveText('Ada');
  }
}

test('manager-routed cross-team Question enforces draft privacy, stale rejection, single delivery, and original precedence', async ({
  browser,
}) => {
  test.slow();
  const context = await browser.newContext();
  const page = await context.newPage();
  const staleTab = await context.newPage();

  await setupSalesAndFinance(page);

  // Ada claims AR-1, searches directory (Ben once at Scale 2, Dana unavailable), asks blocking Question via Avery.
  await page.goto('/owner/tickets/AR-1');
  await page.getByLabel('Subject-matter expert').selectOption({ label: 'Ada · Sales' });
  await page.getByRole('button', { name: 'Claim AR-1', exact: true }).click();
  await expect(page.getByTestId('ticket-state')).toHaveText('In Progress');

  const directory = page.getByRole('listbox', { name: 'Colleague directory results' });
  const search = page.getByLabel('Search colleagues');
  await expect(search).toBeVisible();
  await search.fill('Dana');
  await expect(directory.getByRole('option', { name: /Dana.*Unavailable/i })).toBeDisabled();
  await search.fill('Ben');
  const benOptions = directory.getByRole('option', { name: /Ben/ });
  await expect(benOptions).toHaveCount(1);
  await benOptions.click();
  await page.getByLabel('Blocking (wait for approved answer)').check();
  await page.getByLabel('Question for colleague').fill('What is the approved net discount floor?');
  await page.getByRole('button', { name: 'Request Question' }).click();

  // AR-1 moves immediately to Waiting (next actor Avery) and frees Ada's slot for AR-2.
  await expect(page.getByTestId('ticket-state')).toHaveText('Waiting');
  await expect(page.getByTestId('ticket-next-actor')).toHaveText('Avery');

  await link(page, 'Back to Avery’s board').click();
  await page.getByRole('button', { name: 'Claim AR-2', exact: true }).click();
  await link(page, 'AR-2').click();
  await expect(page.getByTestId('ticket-state')).toHaveText('In Progress');

  // From AR-2, Ada asks a nonblocking Question to Avery (own manager) -> AR-2 stays In Progress.
  await page.getByLabel('Search colleagues').fill('Avery');
  await page
    .getByRole('listbox', { name: 'Colleague directory results' })
    .getByRole('option', { name: /Avery/ })
    .click();
  await page.getByLabel('Blocking (wait for approved answer)').uncheck();
  await page.getByLabel('Question for colleague').fill('Should renewal deck include Q4 chart?');
  await page.getByRole('button', { name: 'Ask Question' }).click();
  await expect(page.getByTestId('ticket-state')).toHaveText('In Progress');

  // Avery verifies Ada's pending request and dispatches it to Maya -> creates FIN-1 in Finance To Do.
  await page.getByLabel('Team manager').selectOption({ label: 'Avery · Sales' });
  await link(page, 'Reviews').click();
  await page.getByRole('button', { name: 'Dispatch Question' }).click();
  await expect(page.getByRole('button', { name: 'Dispatch Question' })).toHaveCount(0);

  // Maya claims FIN-1 and delegates to Ben.
  await page.goto('/owner/tickets/FIN-1');
  await page.getByLabel('Team manager').selectOption({ label: 'Maya · Finance' });
  await expect(page.getByTestId('ticket-kind')).toHaveText('Question');
  await expect(page.getByTestId('ticket-requester')).toHaveText('Ada');
  await page.getByRole('button', { name: 'Claim FIN-1', exact: true }).click();
  await page.getByRole('radio', { name: /Ben.*Invoices, tax/ }).check();
  await page.getByRole('button', { name: 'Delegate ticket' }).click();
  await expect(page.getByTestId('ticket-assignee')).toHaveText('Ben');

  // Ben claims FIN-1 and submits draft Revision 1 containing DRAFT-ONLY-90.
  await page.getByLabel('Subject-matter expert').selectOption({ label: 'Ben · Finance' });
  await page.getByRole('button', { name: 'Claim FIN-1', exact: true }).click();
  await page.getByLabel('Written answer').fill('DRAFT-ONLY-90 provisional floor');
  await page.getByRole('button', { name: 'Submit for review' }).click();
  await expect(page.getByTestId('ticket-state')).toHaveText('In Review');

  // Switch to Ada and reload: Ada sees public review status & queue position, ZERO DRAFT-ONLY-90 anywhere.
  await page.getByLabel('Subject-matter expert').selectOption({ label: 'Ada · Sales' });
  await expect(page.getByTestId('review-summary')).toContainText('Maya');
  await expect(page.getByTestId('review-summary')).toContainText('#1 in queue');
  await expect(page.locator('body')).not.toContainText('DRAFT-ONLY-90');
  await page.reload();
  await page.getByLabel('Subject-matter expert').selectOption({ label: 'Ada · Sales' });
  await expect(page.getByTestId('review-summary')).toContainText('Maya');
  await expect(page.locator('body')).not.toContainText('DRAFT-ONLY-90');
  await page.getByRole('tab', { name: 'Conversation' }).click();
  await expect(page.locator('body')).not.toContainText('DRAFT-ONLY-90');
  await page.getByRole('tab', { name: 'History' }).click();
  await expect(page.locator('body')).not.toContainText('DRAFT-ONLY-90');

  // Maya starts review, rejects blank feedback, requests changes with private guidance.
  await page.getByLabel('Team manager').selectOption({ label: 'Maya · Finance' });
  await page.getByRole('tab', { name: 'Overview' }).click();
  await page.getByRole('button', { name: 'Start review' }).click();
  await expect(page.getByRole('button', { name: 'Approve', exact: true })).toBeVisible();

  // Open stale second tab for Maya on Revision 1.
  await staleTab.goto('/owner/tickets/FIN-1');
  await staleTab.getByLabel('Team manager').selectOption({ label: 'Maya · Finance' });
  await expect(staleTab.getByRole('button', { name: 'Approve', exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Request changes' }).click();
  await expect(page.getByRole('alert')).toContainText('feedback');
  await page.getByLabel('Alignment feedback').fill('PRIVATE-FEEDBACK-CHECK-FLOOR');
  await page.getByRole('button', { name: 'Request changes' }).click();
  await expect(page.getByTestId('ticket-state')).toHaveText('To Do');

  // Ben submits Revision 2.
  await page.getByLabel('Subject-matter expert').selectOption({ label: 'Ben · Finance' });
  await page.getByRole('button', { name: 'Claim FIN-1', exact: true }).click();
  await page.getByLabel('Written answer').fill('FINAL-ANSWER-95 confirmed discount floor');
  await page.getByRole('button', { name: 'Submit for review' }).click();
  await expect(page.getByTestId('ticket-state')).toHaveText('In Review');

  // Stale tab approval of Revision 1 is rejected and AR-1 remains Waiting with no delivered answer.
  await staleTab.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(staleTab.getByRole('alert')).toContainText(/older revision|Start this review/i);
  const checkOrigin = await context.newPage();
  await checkOrigin.goto('/owner/tickets/AR-1');
  await expect(checkOrigin.getByTestId('ticket-state')).toHaveText('Waiting');
  await expect(checkOrigin.getByText('Delivered answers')).toHaveCount(0);
  await checkOrigin.close();

  // Maya approves Revision 2 -> FIN-1 Done, delivered ONCE to AR-1, AR-1 returns to To Do, AR-2 uninterrupted.
  await page.getByLabel('Team manager').selectOption({ label: 'Maya · Finance' });
  await page.getByRole('button', { name: 'Start review' }).click();
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByTestId('ticket-state')).toHaveText('Done');

  // Switch back to Ada and confirm ZERO DRAFT-ONLY-90 / PRIVATE-FEEDBACK even after approval.
  await page.getByLabel('Subject-matter expert').selectOption({ label: 'Ada · Sales' });
  await expect(page.locator('body')).not.toContainText('DRAFT-ONLY-90');
  await expect(page.locator('body')).not.toContainText('PRIVATE-FEEDBACK-CHECK-FLOOR');

  await link(page, 'Parent AR-1').click();
  await expect(page.getByTestId('ticket-state')).toHaveText('To Do');
  await expect(page.getByText(/FINAL-ANSWER-95 confirmed discount floor/)).toHaveCount(1);

  // AR-2 is still In Progress uninterrupted. Submit AR-2 so Ada's slot opens, then prove AR-1 beats newer AR-3!
  await link(page, 'Back to Avery’s board').click();
  await link(page, 'AR-2').click();
  await expect(page.getByTestId('ticket-state')).toHaveText('In Progress');
  await page.getByLabel('Written result').fill('Renewal deck finished');
  await page.getByLabel('Evidence note').fill('Deck slides verified');
  await page.getByRole('button', { name: 'Submit for review' }).click();
  await expect(page.getByTestId('ticket-state')).toHaveText('In Review');

  await link(page, 'Back to Avery’s board').click();
  await page.getByRole('button', { name: 'Claim AR-3', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('AR-1');
  await page.getByRole('button', { name: 'Claim AR-1', exact: true }).click();
  await link(page, 'AR-1').click();
  await expect(page.getByTestId('ticket-state')).toHaveText('In Progress');

  // Diagnostics export proves stale rejection + single delivery + ZERO draft/feedback text.
  const exported = await exportDiagnostics(page);
  expect(JSON.stringify(exported)).not.toMatch(/DRAFT-ONLY-90|PRIVATE-FEEDBACK-CHECK-FLOOR/);
  expect(
    exported.events.some(
      (event) =>
        event.event === 'ticket.review' &&
        event.level === 'warn' &&
        event.outcome === 'rejected' &&
        event.reason === 'stale-revision',
    ),
  ).toBe(true);
  expect(
    exported.events.some(
      (event) =>
        event.event === 'ticket.review' &&
        event.level === 'info' &&
        event.outcome === 'approved' &&
        typeof event.deliveryId === 'string',
    ),
  ).toBe(true);
  await context.close();
});

test('paused active review resumes in In Review after Question to Rowan is approved by Owner', async ({
  page,
}) => {
  await startCompany(page, 'Check vendor contract.');
  await link(page, 'Teams').click();
  await addProfile(page, 'Maya', 'Rowan', 'Finance');
  await addProfile(page, 'Ben', 'Maya');

  // Delegate AR-1 -> Maya -> Ben, Ben submits Revision 1, Maya starts active review.
  await page.goto('/owner/tickets/AR-1');
  await page.getByRole('radio', { name: 'Rowan (Root manager)' }).check();
  await page.getByRole('button', { name: 'Claim AR-1', exact: true }).click();
  await page.getByLabel('Work title', { exact: true }).fill('Vendor contract');
  await page.getByLabel('Desired outcome', { exact: true }).fill('Approve contract terms');
  await page.getByRole('radio', { name: /Maya.*Finance/ }).check();
  await page.getByRole('button', { name: 'Delegate ticket' }).click();
  await expect(page.getByTestId('ticket-assignee')).toHaveText('Maya');
  await page.getByLabel('Team manager').selectOption({ label: 'Maya · Finance' });
  await page.getByRole('button', { name: 'Claim AR-1', exact: true }).click();
  await page.getByRole('radio', { name: /Ben/ }).check();
  await page.getByRole('button', { name: 'Delegate ticket' }).click();
  await expect(page.getByTestId('ticket-assignee')).toHaveText('Ben');
  await page.getByLabel('Subject-matter expert').selectOption({ label: 'Ben · Finance' });
  await page.getByRole('button', { name: 'Claim AR-1', exact: true }).click();
  await page.getByLabel('Written result').fill('Contract checked');
  await page.getByLabel('Evidence note').fill('Clause 4 verified');
  await page.getByRole('button', { name: 'Submit for review' }).click();

  await page.getByLabel('Team manager').selectOption({ label: 'Maya · Finance' });
  await page.getByRole('button', { name: 'Start review' }).click();
  await expect(page.getByTestId('review-summary')).toContainText('Active review');

  // Maya asks Rowan (own manager) a blocking Question while actively reviewing AR-1 -> AR-1 pauses in Waiting.
  await page.getByLabel('Search colleagues').fill('Rowan');
  await page
    .getByRole('listbox', { name: 'Colleague directory results' })
    .getByRole('option', { name: /Rowan/ })
    .click();
  await page.getByLabel('Blocking (wait for approved answer)').check();
  await page.getByLabel('Question for colleague').fill('Does policy allow 60-day terms?');
  await page.getByRole('button', { name: 'Ask Question' }).click();
  await expect(page.getByTestId('ticket-state')).toHaveText('Waiting');

  // Rowan claims AR-2, submits answer -> Human Owner approves AR-2 -> AR-1 resumes as Queued in In Review!
  await link(page, 'Question AR-2').click();
  await page.getByRole('radio', { name: 'Rowan (Root manager)' }).check();
  await page.getByRole('button', { name: 'Claim AR-2', exact: true }).click();
  await page.getByLabel('Written answer').fill('Yes, 60-day terms are approved.');
  await page.getByRole('button', { name: 'Submit for review' }).click();
  await page.getByRole('radio', { name: 'Owner', exact: true }).check();
  await page.getByRole('button', { name: 'Start review' }).click();
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByTestId('ticket-state')).toHaveText('Done');

  await link(page, 'Parent AR-1').click();
  await expect(page.getByTestId('ticket-state')).toHaveText('In Review');
  await expect(page.getByTestId('review-summary')).toContainText('Queued for review');
});
