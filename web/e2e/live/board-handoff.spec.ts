import { test, expect } from './service';
import { company } from './workflow';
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
  await page.getByRole('tab', { name: 'History' }).click();
  await expect(page.getByText(/Forecast experience/)).toHaveCount(2);
  await page.getByRole('link', { name: 'Back to Maya’s board' }).click();
  await expect(page.getByRole('link', { name: 'NS-1', exact: true })).toBeVisible();
  await page.reload();
  await page.getByRole('link', { name: 'Agents', exact: true }).click();
  await page.getByRole('link', { name: 'Ben', exact: true }).click();
  await expect(page.getByRole('link', { name: 'NS-1', exact: true })).toBeVisible();
});
