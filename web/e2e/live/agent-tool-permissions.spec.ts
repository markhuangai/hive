import { test, expect } from './service';
import { company } from './workflow';
import { enrollNative, profile, runtimeTest } from './providers';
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

runtimeTest(
  'new agents confirm preselected runners once and can revoke them individually',
  async ({ page, live, runner }) => {
    await company(page, live);
    const runnerId = await enrollNative(page, live, runner, 'codex');
    await expect
      .poll(
        async () => {
          const inventory = z
            .object({ runners: z.array(z.object({ id: z.string(), available: z.boolean() })) })
            .parse(await (await page.request.get(live.url + '/api/runners')).json());
          return inventory.runners.some((r) => r.id === runnerId && r.available);
        },
        { timeout: 15000 },
      )
      .toBe(true);
    await page.goto(live.url + '/owner/agents');
    await page.getByRole('button', { name: 'Add SME' }).click();
    await page.getByLabel('Agent name').fill('Jess');
    const choice = page.getByRole('checkbox', { name: /Browser · Codex/ });
    await expect(choice).toBeChecked();
    const create = page.getByRole('button', { name: 'Create SME' });
    await expect(create).toBeDisabled();
    const allow = page.getByRole('checkbox', { name: /Allow this agent/ });
    await allow.check();
    await choice.uncheck();
    await expect(create).toBeEnabled();
    await choice.check();
    await expect(allow).not.toBeChecked();
    await allow.check();
    await create.click();
    await page.getByRole('link', { name: 'Jess', exact: true }).click();
    await page.reload();
    const policy = page.getByRole('region', { name: 'Tool permissions' });
    await expect(policy.getByRole('list')).toContainText(runnerId);
    await policy.getByRole('button', { name: 'Revoke native runtime' }).click();
    await expect(policy.getByRole('list')).toHaveCount(0);
    await page.reload();
    await expect(policy.getByRole('option', { name: /Browser · Codex/ })).toHaveCount(1);
    await page.getByRole('link', { name: 'Teams', exact: true }).click();
    await page.getByRole('button', { name: 'New team' }).click();
    await page.getByLabel('Team name').fill('Planning');
    await page.getByLabel('Agent name').fill('Sam');
    await expect(choice).toBeChecked();
    const createTeam = page.getByRole('button', { name: 'Create team' });
    await expect(createTeam).toBeDisabled();
    await allow.check();
    await createTeam.click();
    await page.getByRole('link', { name: 'Sam', exact: true }).click();
    await page.reload();
    await expect(policy.getByRole('list')).toContainText(runnerId);
    await page.getByRole('link', { name: 'Teams', exact: true }).click();
    await page.getByRole('button', { name: 'New team' }).click();
    await page.getByLabel('Team name').fill('Research');
    await page.getByLabel('Agent name').fill('Rae');
    await expect(choice).toBeChecked();
    await choice.uncheck();
    await page.getByRole('button', { name: 'Create team' }).click();
    await page.getByRole('link', { name: 'Rae', exact: true }).click();
    await expect(policy.getByRole('option', { name: /Browser · Codex/ })).toHaveCount(1);
    await expect(policy.getByRole('list')).toHaveCount(0);
  },
);
