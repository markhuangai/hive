import { test, expect } from './service';
import { company } from './workflow';
import { profile } from './providers';
import { z } from 'zod';

test('an owner cannot authorize an unenrolled runner from an agent profile', async ({
  page,
  live,
}) => {
  await company(page, live);
  await page.goto(live.url);
  await profile(page, 'Ben');
  const policy = page.getByRole('region', { name: 'Tool permissions' });
  await expect(policy.getByRole('button', { name: 'Authorize native runtime' })).toBeDisabled();
  await expect(policy.getByRole('button', { name: 'Revoke native runtime' })).toHaveCount(0);
  await expect(policy).toContainText(/commands|network/iu);
  const read = await page.request.get(live.url + '/api/tool-policy');
  expect(read.status()).toBe(200);
  const parsed = z
    .object({ revision: z.int(), authorizations: z.array(z.unknown()) })
    .parse(await read.json());
  expect(parsed.authorizations).toHaveLength(0);
  await page.reload();
  await expect(policy.getByRole('button', { name: 'Authorize native runtime' })).toBeDisabled();
  await profile(page, 'Rowan');
  await expect(policy.getByRole('button', { name: 'Authorize native runtime' })).toBeDisabled();
});
