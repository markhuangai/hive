import { test, expect } from './service';
import { company } from './workflow';
import { profile } from './providers';

test('native tool approval is explicit for the instance and each agent', async ({ page, live }) => {
  await company(page, live);
  await page.goto(live.url);
  await profile(page, 'Ben');
  const policy = page.getByRole('region', { name: 'Tool permissions' });
  const instance = policy.getByRole('button', {
    name: 'Allow native execution for this installation',
  });
  const agent = policy.getByRole('button', { name: 'Allow native execution for this agent' });
  await expect(instance).toBeVisible();
  await expect(agent).toBeDisabled();
  await instance.click();
  await agent.click();
  await expect(policy.getByText('Confirmed revision 2.')).toBeVisible();
  await page.reload();
  await expect(
    policy.getByRole('button', { name: 'Disable native execution for this agent' }),
  ).toBeVisible();
  await profile(page, 'Rowan');
  await expect(agent).toBeEnabled();
});
