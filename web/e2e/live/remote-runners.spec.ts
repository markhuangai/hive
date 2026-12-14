import { test, expect } from './service';
import { company } from './workflow';

test('owner enrolls independent workers and can revoke only one after restart', async ({
  page,
  live,
}) => {
  await company(page, live);
  await page.goto(live.url + '/owner/settings');
  const runners = page.getByRole('region', { name: 'Remote runners' });
  await expect(runners).toBeVisible();
  for (const name of ['Studio', 'Office']) {
    await runners.getByLabel('Runner name').fill(name);
    await runners.getByRole('button', { name: 'Add runner' }).click();
    await expect(runners.getByRole('button', { name: 'Hide credential' })).toBeVisible();
    await runners.getByRole('button', { name: 'Hide credential' }).click();
    await expect(runners.getByRole('button', { name: 'Revoke ' + name })).toBeVisible();
  }
  await live.stop();
  await live.start();
  await page.reload();
  await expect(runners.getByRole('button', { name: 'Hide credential' })).toHaveCount(0);
  await runners.getByRole('button', { name: 'Revoke Studio' }).click();
  await expect(runners.getByText('Revoked')).toBeVisible();
  await expect(runners.getByRole('button', { name: 'Revoke Office' })).toBeVisible();
});
