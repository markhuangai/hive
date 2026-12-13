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

test('peer brief clarification, multi-hop escalation through owner chat, dual blockers, and cross-surface diagnosis', async ({
  page,
}) => {
  await startCompany(page, 'Prepare Q4 enterprise deal.');
  await link(page, 'Teams').click();
  await addProfile(page, 'Avery', 'Rowan', 'Sales');
  await addProfile(page, 'Maya', 'Rowan', 'Finance');
  await addProfile(page, 'Elena', 'Rowan', 'Legal');
  await addProfile(page, 'Ben', 'Maya');

  // Delegate AR-1 to Avery (Sales), Avery claims AR-1 and creates peer child FIN-1 for Maya (Finance).
  await page.goto('/owner/tickets/AR-1');
  await page.getByRole('radio', { name: 'Rowan (Root manager)' }).check();
  await page.getByRole('button', { name: 'Claim AR-1', exact: true }).click();
  await page.getByLabel('Work title', { exact: true }).fill('Q4 deal');
  await page.getByLabel('Desired outcome', { exact: true }).fill('Close Q4 deal');
  await page.getByRole('radio', { name: /Avery.*Sales/ }).check();
  await page.getByRole('button', { name: 'Delegate ticket' }).click();
  await expect(page.getByTestId('ticket-assignee')).toHaveText('Avery');

  await page.getByLabel('Team manager').selectOption({ label: 'Avery · Sales' });
  await page.getByRole('button', { name: 'Claim AR-1', exact: true }).click();
  const childForm = page.getByRole('form', { name: 'Child deliverable' });
  await childForm.getByLabel('Receiving team').selectOption({ label: 'Finance · FIN · Maya' });
  await childForm.getByLabel('Child title').fill('Q4 forecast');
  await childForm.getByLabel('Child desired outcome').fill('Build revenue forecast');
  await childForm.getByRole('button', { name: 'Create child deliverable' }).click();
  await expect(link(page, 'Child deliverable FIN-1')).toBeVisible();

  // 1) Peer brief clarification: Maya claims FIN-1 and asks Avery directly (not Rowan).
  await link(page, 'Child deliverable FIN-1').click();
  await page.getByLabel('Team manager').selectOption({ label: 'Maya · Finance' });
  await page.getByRole('button', { name: 'Claim FIN-1', exact: true }).click();

  const clarForm = page.getByRole('form', { name: 'Clarify assignment' });
  await expect(clarForm).toBeVisible();
  await clarForm.getByLabel('Clarification route').selectOption('brief');
  await clarForm.getByLabel('Blocking (wait for direction)').check();
  await clarForm
    .getByLabel('Clarification question')
    .fill('PRIVATE-BRIEF-Q: Should forecast include renewals?');
  await clarForm.getByRole('button', { name: 'Ask for clarification' }).click();

  // FIN-1 waits on Avery without transferring assignee (still Maya) or key (still FIN-1).
  await expect(page.getByTestId('ticket-state')).toHaveText('Waiting');
  await expect(page.getByTestId('ticket-assignee')).toHaveText('Maya');
  await expect(page.getByTestId('ticket-next-actor')).toHaveText('Avery');

  // Avery answers while still holding AR-1 In Progress (no second work slot needed).
  await page.getByLabel('Team manager').selectOption({ label: 'Avery · Sales' });
  await page.getByLabel('Clarification direction').fill('Yes, include annual renewals.');
  await page.getByRole('button', { name: 'Record direction' }).click();
  await expect(page.getByTestId('ticket-state')).toHaveText('To Do');
  await expect(page.getByTestId('ticket-assignee')).toHaveText('Maya');

  // Maya claims FIN-1 and delegates to Ben.
  await page.getByLabel('Team manager').selectOption({ label: 'Maya · Finance' });
  await page.getByRole('button', { name: 'Claim FIN-1', exact: true }).click();
  await page.getByRole('radio', { name: /Ben/ }).check();
  await page.getByRole('button', { name: 'Delegate ticket' }).click();
  await expect(page.getByTestId('ticket-assignee')).toHaveText('Ben');

  // 2) Dual blockers + Authority escalation (Ben -> Maya -> Rowan -> Owner chat) + Legal Question.
  await page.getByLabel('Subject-matter expert').selectOption({ label: 'Ben · Finance' });
  await page.getByRole('button', { name: 'Claim FIN-1', exact: true }).click();

  // Nonblocking clarification leaves FIN-1 In Progress.
  await page.getByLabel('Clarification route').selectOption('brief');
  await page.getByLabel('Blocking (wait for direction)').uncheck();
  await page.getByLabel('Clarification question').fill('Confirm currency formatting.');
  await page.getByRole('button', { name: 'Ask for clarification' }).click();
  await expect(page.getByTestId('ticket-state')).toHaveText('In Progress');

  // Blocking Legal Question request (Ben -> Maya -> Elena).
  await page.getByLabel('Search colleagues').fill('Elena');
  await page
    .getByRole('listbox', { name: 'Colleague directory results' })
    .getByRole('option', { name: /Elena/ })
    .click();
  await page.getByLabel('Blocking (wait for approved answer)').check();
  await page.getByLabel('Question for colleague').fill('Is indemnification cap approved?');
  await page.getByRole('button', { name: 'Request Question' }).click();
  await expect(page.getByTestId('ticket-state')).toHaveText('Waiting');

  // While FIN-1 is already Waiting on the Legal request, Ben adds a blocking authority escalation!
  await page.getByLabel('Clarification route').selectOption('escalation');
  await page.getByLabel('Blocking (wait for direction)').check();
  await page
    .getByLabel('Clarification question')
    .fill('PRIVATE-DISCOUNT-ESC: Discount exceeds Maya limit.');
  await page.getByRole('button', { name: 'Ask for clarification' }).click();
  await expect(page.getByText('Waiting on (2)')).toBeVisible();

  // Maya dispatches the Legal Question (creating LEG-1) AND escalates the discount one hop to Rowan (no skip to owner!).
  await page.getByLabel('Team manager').selectOption({ label: 'Maya · Finance' });
  await page.getByRole('button', { name: 'Dispatch Question' }).click();
  await expect(link(page, 'Blocking Question LEG-1')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Escalate to Owner' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Escalate to Rowan' }).click();

  // Rowan opens the linked owner-chat escalation thread (AR-2) in Talk to Rowan.
  await page.getByRole('radio', { name: 'Rowan (Root manager)' }).check();
  await page.getByRole('button', { name: 'Escalate to Owner' }).click();
  await expect(
    page
      .getByRole('region', { name: 'Waiting on blockers' })
      .getByRole('link', { name: 'Owner thread AR-2', exact: true }),
  ).toBeVisible();

  // Owner opens Talk to Rowan, selects AR-2, sees link to FIN-1, and replies.
  await page.getByRole('radio', { name: 'Owner', exact: true }).check();
  await page.getByRole('button', { name: 'Root chat', exact: true }).click();
  await page.getByRole('button', { name: /AR-2/ }).click();
  await expect(link(page, 'FIN-1')).toBeVisible();
  await page.getByLabel('Reply as Owner').fill('Approved 20% discount for Q4 deal.');
  await page.getByRole('button', { name: 'Send reply' }).click();
  await expect(page.getByText('Approved 20% discount for Q4 deal.')).toBeVisible();

  // Rowan links owner reply back to FIN-1 -> clears ONLY the clarification (2 -> 1); FIN-1 stays Waiting on LEG-1!
  await page.getByRole('radio', { name: 'Rowan (Root manager)' }).check();
  await page.getByRole('button', { name: 'Link owner reply to FIN-1' }).click();
  await expect(page.getByRole('button', { name: 'Link owner reply to FIN-1' })).toHaveCount(0);
  await page.getByRole('link', { name: 'FIN-1', exact: true }).click();
  await expect(page.getByTestId('ticket-state')).toHaveText('Waiting');
  await expect(page.getByText('Waiting on (1)')).toBeVisible();
  await expect(page.getByTestId('ticket-next-actor')).toHaveText('Elena');
  await expect(page.getByText('Approved 20% discount for Q4 deal.')).toBeVisible();

  // Cross-surface diagnosis: Ben's agent detail shows FIN-1 in Waiting, keyboard + phone viewport check!
  await link(page, 'Agents').click();
  await link(page, 'Ben').click();
  await expect(
    page.getByRole('region', { name: 'Waiting' }).getByRole('link', { name: 'FIN-1' }),
  ).toBeVisible();

  // Elena answers LEG-1 -> Rowan reviews & approves LEG-1 -> FIN-1 returns to Finance To Do (1 -> 0)!
  await page.goto('/owner/tickets/LEG-1');
  await page.getByLabel('Team manager').selectOption({ label: 'Elena · Legal' });
  await page.getByRole('button', { name: 'Claim LEG-1', exact: true }).click();
  await page.getByLabel('Written answer').fill('Indemnification cap is approved at 2x fees.');
  await page.getByRole('button', { name: 'Submit for review' }).click();
  await page.getByRole('radio', { name: 'Rowan (Root manager)' }).check();
  await link(page, 'Reviews').click();
  await link(page, 'LEG-1').click();
  await page.getByRole('button', { name: 'Start review' }).click();
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByTestId('ticket-state')).toHaveText('Done');

  await link(page, 'Parent FIN-1').click();
  await expect(page.getByTestId('ticket-state')).toHaveText('To Do');

  // Diagnostics prove 2 -> 1 -> 0 blocker counts and zero message prose leaked.
  const exported = await exportDiagnostics(page);
  expect(JSON.stringify(exported)).not.toMatch(/PRIVATE-BRIEF-Q|PRIVATE-DISCOUNT-ESC/);
  expect(
    exported.events.some(
      (event) =>
        event.event === 'ticket.clarification' &&
        event.level === 'info' &&
        event.outcome === 'resolved' &&
        event.blockerCountBefore === 2 &&
        event.blockerCountAfter === 1,
    ),
  ).toBe(true);
  expect(
    exported.events.some(
      (event) =>
        event.event === 'ticket.review' &&
        event.level === 'info' &&
        event.outcome === 'approved' &&
        event.blockerCountBefore === 1 &&
        event.blockerCountAfter === 0,
    ),
  ).toBe(true);

  // Phone viewport (390px) check: zero horizontal overflow and Back restores focus to originating card.
  await page.setViewportSize({ width: 390, height: 844 });
  await link(page, 'Back to Maya’s board').click();
  const hasOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth,
  );
  expect(hasOverflow).toBe(false);
  const card = page.locator('[data-ticket-card-id="FIN-1"]');
  await card.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('link', { name: 'Full page ↗' })).toBeVisible();
  await page.getByRole('link', { name: 'Full page ↗' }).click();
  await expect(page.getByTestId('ticket-id')).toHaveText('FIN-1');
  await link(page, 'Back to Maya’s board').click();
  await expect(page.locator('[data-ticket-card-id="FIN-1"]')).toBeFocused();
});

test('Northstar Studio sample runs Work review, routed Question, and clarification walkthrough isolated from owner data', async ({
  page,
}) => {
  test.slow();
  // 1) Initialize an owner workspace first so we prove bidirectional isolation after sample mutations.
  await startCompany(page, 'Owner private initiative.');
  await expect(link(page, 'AR-1')).toBeVisible();

  // 2) Enter the Northstar Studio sample and verify seeded structure (Mira Chen, NS-1, NS-2, Sales/Legal/Finance).
  await page.getByRole('button', { name: 'Explore the Northstar Studio sample' }).click();
  await expect(page.getByRole('heading', { name: 'Northstar Studio', exact: true })).toBeVisible();
  await expect(link(page, 'NS-1')).toBeVisible();
  await expect(link(page, 'NS-2')).toBeVisible();

  await link(page, 'Teams').click();
  await expect(link(page, 'Mira Chen')).toBeVisible();
  await expect(page.getByRole('link', { name: /Sales board/ })).toBeVisible();
  await expect(page.getByRole('link', { name: /Legal board/ })).toBeVisible();
  await expect(page.getByRole('link', { name: /Finance board/ })).toBeVisible();

  // 3) Run Work submission & Owner review on NS-1 (already In Progress for Mira Chen).
  await page.getByRole('button', { name: 'Board', exact: true }).click();
  await link(page, 'NS-1').click();
  await page.getByRole('radio', { name: 'Mira Chen (Root manager)' }).check();
  await page.getByLabel('Written result').fill('Autumn checklist complete.');
  await page.getByLabel('Evidence note').fill('Press kit and QA signed off.');
  await page.getByRole('button', { name: 'Submit for review' }).click();
  await expect(page.getByTestId('ticket-state')).toHaveText('In Review');
  await page.getByRole('radio', { name: 'Owner', exact: true }).check();
  await page.getByRole('button', { name: 'Start review' }).click();
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByTestId('ticket-state')).toHaveText('Done');

  // 4) Delegate NS-2 -> Avery (Sales) -> Ada (Sales SME), run clarification + manager-routed Finance Question.
  await page.getByRole('button', { name: 'Board', exact: true }).click();
  await link(page, 'NS-2').click();
  await page.getByRole('radio', { name: 'Mira Chen (Root manager)' }).check();
  await page.getByRole('button', { name: 'Claim NS-2', exact: true }).click();
  await page.getByLabel('Work title', { exact: true }).fill('Onboarding email audit');
  await page.getByLabel('Desired outcome', { exact: true }).fill('Audit customer tier emails');
  await page.getByRole('radio', { name: /Avery.*Sales/ }).check();
  await page.getByRole('button', { name: 'Delegate ticket' }).click();
  await expect(page.getByTestId('ticket-assignee')).toHaveText('Avery');

  await page.getByLabel('Team manager').selectOption({ label: 'Avery · Sales' });
  await page.getByRole('button', { name: 'Claim NS-2', exact: true }).click();
  await page.getByRole('radio', { name: /Ada/ }).check();
  await page.getByRole('button', { name: 'Delegate ticket' }).click();
  await expect(page.getByTestId('ticket-assignee')).toHaveText('Ada');

  await page.getByLabel('Subject-matter expert').selectOption({ label: 'Ada · Sales' });
  await page.getByRole('button', { name: 'Claim NS-2', exact: true }).click();

  // Brief clarification Ada -> Avery -> recorded direction.
  await page.getByLabel('Clarification route').selectOption('brief');
  await page.getByLabel('Blocking (wait for direction)').check();
  await page.getByLabel('Clarification question').fill('Include legacy enterprise tier?');
  await page.getByRole('button', { name: 'Ask for clarification' }).click();
  await expect(page.getByTestId('ticket-state')).toHaveText('Waiting');

  await page.getByLabel('Team manager').selectOption({ label: 'Avery · Sales' });
  await page.getByLabel('Clarification direction').fill('Focus on the new tier only.');
  await page.getByRole('button', { name: 'Record direction' }).click();
  await expect(page.getByTestId('ticket-state')).toHaveText('To Do');

  // Manager-routed Question Ada -> Avery -> Maya -> Ben -> Maya approves -> delivered to NS-2.
  await page.getByLabel('Subject-matter expert').selectOption({ label: 'Ada · Sales' });
  await page.getByRole('button', { name: 'Claim NS-2', exact: true }).click();
  await page.getByLabel('Search colleagues').fill('Ben');
  await page
    .getByRole('listbox', { name: 'Colleague directory results' })
    .getByRole('option', { name: /Ben/ })
    .click();
  await page.getByLabel('Blocking (wait for approved answer)').check();
  await page.getByLabel('Question for colleague').fill('What tax footnote applies to tier 2?');
  await page.getByRole('button', { name: 'Request Question' }).click();
  await expect(page.getByTestId('ticket-state')).toHaveText('Waiting');

  await page.getByLabel('Team manager').selectOption({ label: 'Avery · Sales' });
  await page.getByRole('button', { name: 'Dispatch Question' }).click();
  await expect(link(page, 'Blocking Question FIN-1')).toBeVisible();
  await link(page, 'Blocking Question FIN-1').click();

  await page.getByLabel('Team manager').selectOption({ label: 'Maya · Finance' });
  await page.getByRole('button', { name: 'Claim FIN-1', exact: true }).click();
  await page.getByRole('radio', { name: /Ben/ }).check();
  await page.getByRole('button', { name: 'Delegate ticket' }).click();
  await expect(page.getByTestId('ticket-assignee')).toHaveText('Ben');

  await page.getByLabel('Subject-matter expert').selectOption({ label: 'Ben · Finance' });
  await page.getByRole('button', { name: 'Claim FIN-1', exact: true }).click();
  await page.getByLabel('Written answer').fill('Use standard VAT footnote B.');
  await page.getByRole('button', { name: 'Submit for review' }).click();

  await page.getByLabel('Team manager').selectOption({ label: 'Maya · Finance' });
  await page.getByRole('button', { name: 'Start review' }).click();
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByTestId('ticket-state')).toHaveText('Done');
  await link(page, 'Parent NS-2').click();
  await expect(page.getByTestId('ticket-state')).toHaveText('To Do');

  // 5) Leave sample and prove owner workspace stayed completely untouched!
  await page.getByRole('button', { name: 'Leave sample', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Atlas Research', exact: true })).toBeVisible();
  await expect(link(page, 'AR-1')).toBeVisible();
  await expect(page.getByRole('link', { name: 'NS-1' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'FIN-1' })).toHaveCount(0);
  await link(page, 'AR-1').click();
  await expect(page.getByTestId('ticket-state')).toHaveText('To Do');
});
