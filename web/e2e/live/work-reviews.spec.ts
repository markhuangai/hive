import { test, expect } from './service';
import { company } from './workflow';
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
