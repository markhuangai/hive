import { test, expect } from './service';
import { company } from './workflow';

test('owner enrolls independent workers and can revoke only one after restart', async ({
  page,
  live,
}) => {
  await company(page, live);
  await page.goto(live.url + '/owner/settings');
  await page.getByRole('link', { name: 'Remote runners', exact: true }).click();
  const runners = page.getByRole('region', { name: 'Remote runners' });
  await expect(runners).toBeVisible();
  for (const name of ['Studio', 'Office']) {
    await runners.getByLabel('Runner name').fill(name);
    await runners.getByRole('button', { name: 'Add runner' }).click();
    await expect(runners.getByRole('button', { name: 'Hide credential' })).toBeVisible();
    await page.getByRole('link', { name: 'Connections', exact: true }).click();
    await expect(page.getByRole('textbox', { name: 'Runner credential' })).toHaveCount(0);
    await page.getByRole('link', { name: 'Remote runners', exact: true }).click();
    await runners.getByRole('button', { name: 'Hide credential' }).click();
    await expect(runners.getByRole('button', { name: 'Revoke ' + name })).toBeVisible();
  }
  await page.route('**/api/runners', async (route) => {
    if (route.request().method() === 'POST') return route.abort();
    await route.continue();
  });
  await runners.getByRole('button', { name: 'Revoke Studio' }).click();
  await expect(runners.getByRole('alert')).toContainText('could not confirm revocation');
  await expect(runners.getByRole('button', { name: 'Revoke Office' })).toBeEnabled();
  await page.unroute('**/api/runners');
  const cookies = await page.context().cookies();
  await page.context().clearCookies();
  await runners.getByRole('button', { name: 'Revoke Office' }).click();
  await expect(runners.getByText(/Sign in again/)).toBeVisible();
  await expect(runners.getByText(/credential you did not receive/)).toHaveCount(0);
  await page.context().addCookies(cookies);
  await live.stop();
  await live.start();
  await page.reload();
  await expect(runners.getByRole('button', { name: 'Hide credential' })).toHaveCount(0);
  await runners.getByRole('button', { name: 'Revoke Studio' }).click();
  await expect(runners.getByText('Revoked')).toBeVisible();
  await expect(runners.getByRole('button', { name: 'Revoke Office' })).toBeVisible();
});
