import { expect, test, type Page } from '@playwright/test';
import { addProfile, financeWork, link, startCompany } from './organization-helpers';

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

test('Ben submits a result and two kinds of evidence for Maya to review', async ({ page }) => {
  await financeWork(page, ['Ben']);
  await page.getByLabel('Subject-matter expert').selectOption({ label: 'Ben · Finance' });
  await page.getByRole('button', { name: 'Claim FIN-1', exact: true }).click();
  await link(page, 'FIN-1').click();
  await expect(page.getByTestId('ticket-state')).toHaveText('In Progress');
  const result = page.getByLabel('Written result');
  await expect(result).toBeVisible();
  const submit = page.getByRole('button', { name: 'Submit for review' });
  await result.fill('Revenue is 90');
  await submit.click();
  await expect(page.getByRole('alert')).toContainText('evidence');
  await result.clear();
  await page.getByLabel('Evidence note').fill('**Calculation** 100 - 10');
  await submit.click();
  await expect(page.getByRole('alert')).toContainText('result');
  await expect(page.getByTestId('ticket-state')).toHaveText('In Progress');
  await result.fill('Revenue is 90');
  await page.getByLabel('Evidence note').fill('**Calculation** 100 - 10');
  // Switching tabs preserves the in-progress submission draft (Overview -> Conversation -> Overview).
  await page.getByRole('tab', { name: 'Conversation' }).click();
  await page.getByRole('tab', { name: 'Overview' }).click();
  await expect(page.getByLabel('Written result')).toHaveValue('Revenue is 90');
  await expect(page.getByLabel('Evidence note')).toHaveValue('**Calculation** 100 - 10');
  await page.getByLabel('Evidence URL').fill('https://example.org/ledger');
  await page.getByLabel('Link label').fill('Finance ledger');
  await submit.click();
  await expect(page.getByTestId('ticket-state')).toHaveText('In Review');
  await page.reload();
  await page.getByLabel('Team manager').selectOption({ label: 'Maya · Finance' });
  for (const view of ['detail', 'inbox']) {
    if (view === 'inbox') await link(page, 'Reviews').click();
    await expect(page.getByText('Revision 1', { exact: true })).toBeVisible();
    await expect(page.getByText('Revenue is 90', { exact: true })).toBeVisible();
    await expect(link(page, 'Finance ledger')).toHaveAttribute(
      'href',
      'https://example.org/ledger',
    );
    await expect(page.getByText('**Calculation** 100 - 10', { exact: true })).toBeVisible();
  }
  await link(page, 'FIN-1').click();
  await page.getByRole('button', { name: 'Start review' }).click();
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByTestId('ticket-state')).toHaveText('Done');
  // Child Work approval never auto-submits its Sales parent.
  await link(page, 'Parent AR-1').click();
  await expect(page.getByTestId('ticket-state')).toHaveText('In Progress');
  await page.getByLabel('Team manager').selectOption({ label: 'Avery · Sales' });
  await page.getByLabel('Written result').fill('Sales summary ready');
  await page.getByLabel('Evidence note').fill('Verified Finance figures');
  await page.getByRole('button', { name: 'Submit for review' }).click();
  await expect(page.getByTestId('ticket-state')).toHaveText('In Review');
});

test('arrival order enforces earlier assignment -> review -> later assignment, change request precedence, and stale revision rejection', async ({
  browser,
}) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const staleTab = await context.newPage();

  // Create Ben's FIN-1 and an earlier AR-2 for Maya (not delegated to Ben yet).
  await financeWork(page, ['Ben'], true, false);
  // Delegate AR-2 to Maya (earlier ready timestamp than Ben's upcoming submission).
  await page.goto('/owner/tickets/AR-2');
  await page.getByRole('radio', { name: 'Rowan (Root manager)' }).check();
  await page.getByRole('button', { name: 'Claim AR-2', exact: true }).click();
  await page.getByLabel('Work title', { exact: true }).fill('Earlier finance task');
  await page.getByLabel('Desired outcome', { exact: true }).fill('Deliver earlier report');
  await page.getByRole('radio', { name: /Maya.*Finance/ }).check();
  await page.getByRole('button', { name: 'Delegate ticket' }).click();
  await expect(page.getByTestId('ticket-assignee')).toHaveText('Maya');

  // Ben claims and submits FIN-1 revision 1 (queued behind AR-2).
  await page.goto('/owner/tickets/FIN-1');
  await page.getByLabel('Subject-matter expert').selectOption({ label: 'Ben · Finance' });
  await page.getByRole('button', { name: 'Claim FIN-1', exact: true }).click();
  await page.getByLabel('Written result').fill('PRIVATE-REV-1-PROSE');
  await page.getByLabel('Evidence note').fill('PRIVATE-EVIDENCE-NOTE-1');
  await page.getByRole('button', { name: 'Submit for review' }).click();
  await expect(page.getByTestId('ticket-state')).toHaveText('In Review');

  // Create a later assignment FIN-2 for Maya (ready AFTER Ben's submission).
  await page.goto('/owner/tickets/AR-1');
  await page.getByLabel('Team manager').selectOption({ label: 'Avery · Sales' });
  const form = page.getByRole('form', { name: 'Child deliverable' });
  await form.getByLabel('Receiving team').selectOption({ label: 'Finance · FIN · Maya' });
  await form.getByLabel('Child title').fill('Later finance task');
  await form.getByLabel('Child desired outcome').fill('Later calculation');
  await form.getByRole('button', { name: 'Create child deliverable' }).click();
  await expect(link(page, 'Child deliverable FIN-2')).toBeVisible();

  // Maya cannot bypass AR-2 to start FIN-1 review.
  await page.getByLabel('Team manager').selectOption({ label: 'Maya · Finance' });
  await link(page, 'Reviews').click();
  await expect(page.getByRole('link', { name: 'AR-2 (Assignment)' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'FIN-1 (Review)' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'FIN-2 (Assignment)' })).toBeVisible();
  await page.getByRole('button', { name: 'Start review' }).click();
  await expect(page.getByRole('alert')).toContainText('AR-2');

  // Maya claims and delegates AR-2 to Bea, freeing Maya's slot.
  await page.getByRole('link', { name: 'AR-2 (Assignment)' }).click();
  await page.getByRole('button', { name: 'Claim AR-2', exact: true }).click();
  await page.getByRole('radio', { name: /Bea.*Invoices/ }).check();
  await page.getByRole('button', { name: 'Delegate ticket' }).click();
  await expect(page.getByTestId('ticket-assignee')).toHaveText('Bea');

  // Now Maya cannot bypass FIN-1 review to claim later assignment FIN-2.
  await link(page, 'Back to Maya’s board').click();
  await page.getByRole('button', { name: 'Claim FIN-2', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('FIN-1');

  // Maya starts FIN-1 review; blank change-request feedback is rejected.
  await link(page, 'FIN-1').click();
  await page.getByRole('button', { name: 'Start review' }).click();
  await expect(page.getByTestId('review-summary')).toContainText('Active review');

  // Open stale second tab showing Maya's active review on Revision 1.
  await staleTab.goto('/owner/tickets/FIN-1');
  await staleTab.getByLabel('Team manager').selectOption({ label: 'Maya · Finance' });
  await expect(staleTab.getByRole('button', { name: 'Approve', exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Request changes' }).click();
  await expect(page.getByRole('alert')).toContainText('feedback');

  // Request changes with concrete alignment guidance -> returns FIN-1 to Finance To Do.
  await page.getByLabel('Alignment feedback').fill('PRIVATE-GUIDANCE-ADD-TAX');
  await page.getByRole('button', { name: 'Request changes' }).click();
  await expect(page.getByTestId('ticket-state')).toHaveText('To Do');

  // Give Ben a newer card FIN-2 so we prove FIN-1 keeps original ready precedence ahead of FIN-2.
  await link(page, 'Back to Maya’s board').click();
  await link(page, 'FIN-2').click();
  await page.getByRole('button', { name: 'Claim FIN-2', exact: true }).click();
  await page.getByRole('radio', { name: /Ben.*Invoices, tax/ }).check();
  await page.getByRole('button', { name: 'Delegate ticket' }).click();
  await expect(page.getByTestId('ticket-assignee')).toHaveText('Ben');

  // Ben switches to Finance board -> FIN-1 is ahead of FIN-2 (original ready precedence).
  await page.getByLabel('Subject-matter expert').selectOption({ label: 'Ben · Finance' });
  await link(page, 'Back to Maya’s board').click();
  await page.getByRole('button', { name: 'Claim FIN-2', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('FIN-1');
  await page.getByRole('button', { name: 'Claim FIN-1', exact: true }).click();

  // Ben submits Revision 2.
  await link(page, 'FIN-1').click();
  await page.getByLabel('Written result').fill('Revenue is 90 after tax');
  await page.getByLabel('Evidence note').fill('Tax ledger checked');
  await page.getByRole('button', { name: 'Submit for review' }).click();
  await expect(page.getByTestId('review-summary')).toContainText('Revision 2');

  // Competing stale tab tries to approve Revision 1 -> rejected at WARN!
  await staleTab.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(staleTab.getByRole('alert')).toContainText(/older revision|Start this review/i);
  await expect(page.getByTestId('ticket-state')).toHaveText('In Review');

  // Maya approves Revision 2 -> Done.
  await page.getByLabel('Team manager').selectOption({ label: 'Maya · Finance' });
  await page.getByRole('button', { name: 'Start review' }).click();
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByTestId('ticket-state')).toHaveText('Done');

  // Verify diagnostics export has WARN stale rejection and zero private prose.
  const exported = await exportDiagnostics(page);
  expect(exported.schemaVersion).toBe(6);
  expect(exported.droppedCount).toBe(0);
  expect(JSON.stringify(exported)).not.toMatch(
    /PRIVATE-REV-1-PROSE|PRIVATE-EVIDENCE-NOTE-1|PRIVATE-GUIDANCE-ADD-TAX/,
  );
  expect(
    exported.events.some(
      (event) =>
        event.event === 'ticket.review' &&
        event.level === 'warn' &&
        event.outcome === 'rejected' &&
        event.reason === 'stale-revision',
    ),
  ).toBe(true);
  await context.close();
});

test('reporting-line edit reroutes open review and root-owned deliverable is approved only by Owner', async ({
  page,
}) => {
  await startCompany(page);
  await link(page, 'Teams').click();
  await addProfile(page, 'Maya', 'Rowan', 'Finance');
  await addProfile(page, 'Dana', 'Rowan', 'Operations');
  await addProfile(page, 'Ben', 'Maya');

  // Root-owned deliverable AR-1 submitted by Rowan -> only Owner can approve.
  await page.goto('/owner/tickets/AR-1');
  await page.getByRole('radio', { name: 'Rowan (Root manager)' }).check();
  await page.getByRole('button', { name: 'Claim AR-1', exact: true }).click();
  await page.getByLabel('Written result').fill('Executive summary');
  await page.getByLabel('Evidence note').fill('Board deck section 1');
  await page.getByRole('button', { name: 'Submit for review' }).click();
  await expect(page.getByTestId('ticket-state')).toHaveText('In Review');
  // Maya cannot review Rowan's ticket.
  await page.getByLabel('Team manager').selectOption({ label: 'Maya · Finance' });
  await expect(page.getByRole('button', { name: 'Start review' })).toHaveCount(0);
  // Owner starts review and approves.
  await page.getByRole('radio', { name: 'Owner', exact: true }).check();
  await page.getByRole('button', { name: 'Start review' }).click();
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByTestId('ticket-state')).toHaveText('Done');

  // Create AR-2 -> delegate to Maya -> delegate to Ben -> submit for review.
  await page.getByRole('button', { name: 'Board', exact: true }).click();
  await page.getByRole('button', { name: 'Talk to Rowan' }).click();
  await page.getByLabel('Message to Rowan').fill('Tax filing check');
  await page.getByRole('button', { name: 'Send request' }).click();
  await link(page, 'Open AR-2').click();
  await page.getByRole('radio', { name: 'Rowan (Root manager)' }).check();
  await page.getByRole('button', { name: 'Claim AR-2', exact: true }).click();
  await page.getByLabel('Work title', { exact: true }).fill('Tax check');
  await page.getByLabel('Desired outcome', { exact: true }).fill('Verify tax numbers');
  await page.getByRole('radio', { name: /Maya.*Finance/ }).check();
  await page.getByRole('button', { name: 'Delegate ticket' }).click();
  await expect(page.getByTestId('ticket-assignee')).toHaveText('Maya');
  await page.getByLabel('Team manager').selectOption({ label: 'Maya · Finance' });
  await page.getByRole('button', { name: 'Claim AR-2', exact: true }).click();
  await page.getByRole('radio', { name: /Ben.*Invoices/ }).check();
  await page.getByRole('button', { name: 'Delegate ticket' }).click();
  await page.getByLabel('Subject-matter expert').selectOption({ label: 'Ben · Finance' });
  await page.getByRole('button', { name: 'Claim AR-2', exact: true }).click();
  await page.getByLabel('Written result').fill('Tax filing verified');
  await page.getByLabel('Evidence note').fill('Schedule A checked');
  await page.getByRole('button', { name: 'Submit for review' }).click();

  // Maya starts review, then Owner moves Ben to Dana -> Maya's claim is revoked and Dana gets the review.
  await page.getByLabel('Team manager').selectOption({ label: 'Maya · Finance' });
  await page.getByRole('button', { name: 'Start review' }).click();
  await expect(page.getByTestId('review-summary')).toContainText('Active review');

  await page.getByRole('radio', { name: 'Owner', exact: true }).check();
  await link(page, 'Agents').click();
  await link(page, 'Ben').click();
  await page.getByLabel('Direct manager').selectOption({ label: 'Dana' });
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByRole('status')).toHaveText('Changes saved.');

  // Maya no longer has AR-2 in Reviews; Dana has it as Queued for review.
  await page.getByLabel('Team manager').selectOption({ label: 'Maya · Finance' });
  await link(page, 'Reviews').click();
  await expect(page.getByText('No queued reviews')).toBeVisible();
  await expect(page.getByText('No active review')).toBeVisible();

  await page.getByLabel('Team manager').selectOption({ label: 'Dana · Operations' });
  await expect(link(page, 'AR-2')).toBeVisible();
  await link(page, 'AR-2').click();
  await expect(page.getByTestId('review-summary')).toContainText('Queued for review');
  await expect(page.getByTestId('review-summary')).toContainText('Dana');
  await page.getByRole('button', { name: 'Start review' }).click();
  await page.getByLabel('Alignment feedback').fill('Confirm state deduction');
  await page.getByRole('button', { name: 'Request changes' }).click();
  // Revised work returns to Ben's current board (Dana's board) with key AR-2 intact.
  await expect(page.getByTestId('ticket-state')).toHaveText('To Do');
  await expect(page.getByTestId('ticket-board')).toHaveText('Dana’s board');
});
