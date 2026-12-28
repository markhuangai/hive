import { checkPointerFeedback } from './motion';
import { test, expect } from './service';
import { company, ticketResult } from './workflow';
test('a delegated quote retains its brief and appears on the receiving board after restart', async ({
  live,
  page,
}) => {
  const c = await company(page, live);
  await c.handoff('Rowan', 'Maya');
  await c.handoff('Maya', 'Ben');
  await live.stop();
  await live.start();
  await page.goto(live.url + '/owner/tickets/NS-1');
  await expect(page.getByTestId('ticket-assignee')).toHaveText('Ben');
  await expect(page.getByText('Calculate cost')).toBeVisible();
  await page.getByRole('tab', { name: 'History', exact: true }).click();
  await expect(page.getByText(/Forecast experience/)).toHaveCount(2);
  await page.getByRole('link', { name: 'Back to Maya’s board' }).click();
  await expect(page.getByRole('link', { name: 'NS-1', exact: true })).toBeVisible();
  await page.reload();
  await page.getByRole('link', { name: 'Agents', exact: true }).click();
  await page.getByRole('link', { name: 'Ben', exact: true }).click();
  await page.getByRole('link', { name: 'View work on board' }).click();
  await expect(page.getByLabel('Filter by agent')).toHaveValue(c.ids.Ben);
  await expect(page.getByRole('link', { name: 'NS-1', exact: true })).toBeVisible();
});

test('returning from a full ticket reveals the later page on its receiving team board', async ({
  live,
  page,
}) => {
  const c = await company(page, live);
  for (let i = 1; i <= 21; i++) {
    if (i > 1) await c.post('tickets', { body: 'Quote ' + String(i) });
    await c.handoff('Rowan', 'Maya', 'NS-' + String(i));
  }
  await page.goto(live.url + '/owner/teams');
  await page
    .getByRole('link', { name: /Finance board/ })
    .first()
    .click();
  const lane = page.getByRole('region', { name: 'To Do' });
  await lane.getByRole('button', { name: 'Show more To Do tickets' }).click();
  const last = lane.getByRole('article').nth(20);
  const key = await last.locator('.ticket-key-link').innerText();
  await last.locator('.ticket-key-link').press('Enter');
  await page.getByRole('link', { name: 'Back to Maya’s board' }).click();
  await expect(lane.locator(`[data-ticket-card-id="${key}"]`)).toBeFocused();
});

test('peer Work has independent links and brief questions return to the author', async ({
  live,
  page,
}) => {
  const c = await company(page, live);
  await c.handoff('Rowan', 'Avery');
  const parent = ticketResult.parse(await c.act('Avery', 'claim', 'NS-1')).ticket;
  const brief = {
    expectedRevision: 4,
    expectedActivityCount: parent.activityCount,
    expectedMessageCount: parent.messageCount,
    expectedAttemptId: parent.state.executionAttemptId,
    title: 'Prepare quote',
    outcome: 'Budget by line',
    context: 'Use the finance team’s estimate to prepare the customer quote.',
  };
  await c.act('Avery', 'child', 'NS-1', { ...brief, recipientId: c.ids.Maya });
  await c.act('Avery', 'delegate', 'NS-1', { ...brief, recipientId: c.ids.Ada });
  const claim = await c.act('Maya', 'claim', 'FIN-1');
  for (const blocking of [false, true]) {
    const q = await c.act('Maya', 'clarify', 'FIN-1', {
      expectedAttemptId: claim.executionAttemptId,
      question: 'Currency?',
      routeKind: 'brief',
      blocking,
    });
    expect(q.ticket).toMatchObject({ state: { status: blocking ? 'waiting' : 'in-progress' } });
    await page.goto(live.url + '/owner/tickets/FIN-1');
    const overview = page.getByRole('tabpanel', { name: 'Overview' });
    const section = blocking ? 'Waiting on blockers' : 'Open clarifications';
    await expect(overview.getByRole('region', { name: section })).toContainText('Awaiting Avery');
    await expect(overview.getByText('Currency?', { exact: true })).toHaveCount(1);
    await expect(overview).not.toContainText('EUR');
    await expect(overview.getByRole('heading', { name: 'Child tickets' })).toHaveCount(0);
    const d = await c.act('Avery', 'clarification_claim', 'FIN-1', {
      clarificationId: q.clarificationId,
    });
    await c.act('Avery', 'direction', 'FIN-1', {
      clarificationId: q.clarificationId,
      expectedAttemptId: d.executionAttemptId,
      action: 'resolve',
      decision: 'EUR',
    });
  }
  await page.goto(live.url + '/owner/tickets/NS-1');
  await page.getByRole('link', { name: 'Child deliverable FIN-1' }).click();
  await expect(page.getByTestId('ticket-state')).toHaveText('To Do');
  await page.getByRole('link', { name: 'Parent NS-1' }).click();
  await expect(page.getByTestId('ticket-assignee')).toHaveText('Ada');
});

test('board cards lift on hover and compress on press unless motion is reduced', async ({
  page,
  live,
}) => {
  await company(page, live);
  await page.goto(live.url + '/owner/tickets');
  const card = page.locator('.ticket-card').filter({ hasText: 'NS-1' }).first();
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await checkPointerFeedback(page, card, 2, 0.985, false);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await checkPointerFeedback(page, card, 2, 0.985, true);
});
