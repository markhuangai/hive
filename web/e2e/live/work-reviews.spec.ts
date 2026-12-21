import { test, expect } from './service';
import { company, ticketResult } from './workflow';

test('review updates in place without a recovery warning or waiting for a ticket refresh', async ({
  page,
  live,
}) => {
  const c = await company(page, live);
  const claim = await c.act('Rowan', 'claim', 'NS-1');
  await c.act('Rowan', 'submit', 'NS-1', {
    expectedAttemptId: claim.executionAttemptId,
    result: 'Forecast completed',
    evidence: [{ kind: 'note', body: '17' }],
  });
  await page.goto(live.url + '/owner/tickets/NS-1');
  const header = await page.getByTestId('ticket-header').evaluateHandle((element) => element);
  const headerTop = () =>
    header.evaluate((element) =>
      element instanceof HTMLElement && element.isConnected ? element.offsetTop : null,
    );
  const top = await headerTop();
  let refresh!: () => void;
  const waiting = new Promise<void>((resolve) => {
    refresh = resolve;
  });
  await page.route('**/api/tickets/NS-1', async (route) => {
    await waiting;
    await route.continue();
  });
  try {
    for (const [name, path] of [
      ['Start review', 'review_start'],
      ['Approve', 'review_decide'],
    ] as const) {
      const button = page.getByRole('button', { name, exact: true });
      await expect(button).toBeEnabled();
      const url = '**/api/tickets/NS-1/' + path;
      let release!: () => void;
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route(url, async (route) => {
        await hold;
        await route.continue();
      });
      try {
        await Promise.all([page.waitForRequest(url), button.click()]);
        await expect(button).toBeDisabled();
        expect.soft(await page.getByText(/Unconfirmed review decision/).count()).toBe(0);
        expect.soft(await headerTop()).toBe(top);
        await page.getByRole('tab', { name: 'History', exact: true }).click();
        await page.getByRole('tab', { name: 'Overview' }).click();
        await expect(button).toBeDisabled();
      } finally {
        release();
      }
    }
    await expect(page.getByTestId('ticket-state')).toHaveText('Done');
    expect(await headerTop()).toBe(top);
    await expect(page.getByRole('tab', { name: 'Overview' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
  } finally {
    refresh();
  }
});

test('owner reviews a persisted root submission', async ({ page, live }) => {
  const c = await company(page, live);
  const a = await c.act('Rowan', 'claim', 'NS-1');
  await c.act('Rowan', 'submit', 'NS-1', {
    expectedAttemptId: a.executionAttemptId,
    result: 'Forecast completed',
    evidence: [{ kind: 'note', body: '**17**' }],
  });
  await page.goto(live.url + '/owner/reviews');
  await expect(page.getByText('Forecast completed')).toBeVisible();
  await page.getByRole('link', { name: 'NS-1' }).click();
  await expect(page.getByText('**17**')).toBeVisible();
  await page.getByRole('button', { name: 'Start review' }).click();
  const decisions: string[] = [];
  page.on('request', (request) => {
    if (request.url().endsWith('/review_decide')) decisions.push(request.postData() ?? '');
  });
  await page.route(
    '**/api/tickets/NS-1/review_decide',
    async (route) => {
      await route.fetch();
      await route.abort();
    },
    { times: 1 },
  );
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'connection-failed' })).toBeVisible();
  await page.getByRole('button', { name: 'Retry unconfirmed review' }).click();
  await expect(page.getByRole('button', { name: 'Retry unconfirmed review' })).toHaveCount(0);
  expect(decisions).toHaveLength(2);
  expect(decisions[1]).toEqual(decisions[0]);
  await expect(page.getByText('connection-failed')).toHaveCount(0);
  await expect(page.getByTestId('ticket-state')).toHaveText('Done');
  await page.reload();
  await expect(page.getByTestId('ticket-state')).toHaveText('Done');
});

test('a rejected retry reports the conflict and reloads the decision', async ({ page, live }) => {
  const c = await company(page, live);
  const a = await c.act('Rowan', 'claim', 'NS-1');
  await c.act('Rowan', 'submit', 'NS-1', {
    expectedAttemptId: a.executionAttemptId,
    result: 'Forecast',
    evidence: [{ kind: 'note', body: '17' }],
  });
  const url = live.url + '/owner/tickets/NS-1';
  await page.goto(url);
  await page.getByRole('button', { name: 'Start review' }).click();
  await page.route('**/api/tickets/NS-1/review_decide', (route) => route.abort(), { times: 1 });
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  const retry = page.getByRole('button', { name: 'Retry unconfirmed review' });
  await expect(retry).toBeVisible();
  await page.reload();
  await expect(retry).toBeVisible();
  const other = await page.context().newPage();
  await other.goto(url);
  await other.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(other.getByTestId('ticket-state')).toHaveText('Done');
  await other.close();
  await retry.click();
  await expect(page.getByRole('alert').filter({ hasText: 'stale-revision' })).toBeVisible();
  await expect(retry).toHaveCount(0);
  await expect(page.getByTestId('ticket-state')).toHaveText('Done');
});

test('a blocking child links to Work and approval returns its parent to the board', async ({
  page,
  live,
}) => {
  const c = await company(page, live);
  const a = await c.act('Rowan', 'claim', 'NS-1');
  const { ticket } = ticketResult.parse(a);
  await c.act('Rowan', 'child', 'NS-1', {
    expectedRevision: 4,
    expectedAttemptId: a.executionAttemptId,
    expectedActivityCount: ticket.activityCount,
    expectedMessageCount: ticket.messageCount,
    recipientId: c.ids.Maya,
    title: 'Forecast',
    outcome: 'Calculate the estimate',
    blocking: true,
  });
  await page.goto(live.url + '/owner/tickets/NS-1');
  await expect(page.getByTestId('ticket-state')).toHaveText('Waiting');
  await page.getByRole('link', { name: 'Approval of FIN-1' }).click();
  await expect(page.getByTestId('ticket-assignee')).toHaveText('Maya');
  await c.handoff('Maya', 'Ben', 'FIN-1');
  const claim = await c.act('Ben', 'claim', 'FIN-1');
  const rev = await c.act('Ben', 'submit', 'FIN-1', {
    expectedAttemptId: claim.executionAttemptId,
    result: 'Estimate 17',
    evidence: [{ kind: 'note', body: 'Verified' }],
  });
  const target = { expectedRevisionId: rev.revisionId, expectedRevisionNumber: rev.revisionNumber };
  const review = await c.act('Maya', 'review_start', 'FIN-1', target);
  await c.act('Maya', 'review_decide', 'FIN-1', {
    ...target,
    expectedReviewAttemptId: review.executionAttemptId,
    decision: 'approve',
  });
  await page.goto(live.url + '/owner/tickets/NS-1');
  await expect(page.getByTestId('ticket-state')).toHaveText('To Do');
  await page.getByRole('tab', { name: 'History', exact: true }).click();
  await expect(page.getByText(/Maya approved FIN-1 revision 1/)).toBeVisible();
});
