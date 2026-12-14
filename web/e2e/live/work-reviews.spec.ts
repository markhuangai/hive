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
  await page.route(
    '**/api/tickets/NS-1/review_decide',
    async (route) => {
      await route.fetch();
      await route.abort();
    },
    { times: 1 },
  );
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Retry unconfirmed review' })).toBeVisible();
  await page.reload();
  await page.getByRole('button', { name: 'Retry unconfirmed review' }).click();
  await expect(page.getByRole('button', { name: 'Retry unconfirmed review' })).toHaveCount(0);
  await expect(page.getByTestId('ticket-state')).toHaveText('Done');
  await page.reload();
  await expect(page.getByTestId('ticket-state')).toHaveText('Done');
});
