import { test, expect } from './service';
import { company } from './workflow';
import { profile } from './providers';

test('an owner grants and withdraws bounded tools independently for each agent', async ({
  page,
  live,
}) => {
  await company(page, live);
  await page.goto(live.url);
  await profile(page, 'Ben');
  const policy = page.getByRole('region', { name: 'Tool permissions' });
  const files = policy.getByRole('combobox', { name: 'Files', exact: true });
  const web = policy.getByRole('combobox', { name: 'Web', exact: true });
  const shell = policy.getByRole('combobox', { name: 'Shell', exact: true });
  const save = policy.getByRole('button', { name: 'Save tool permissions' });
  for (const select of [files, web, shell]) await expect(select).toHaveValue('off');
  await files.selectOption('read_write');
  await web.selectOption('allowlist');
  await policy.getByLabel('Allowed hosts').fill('example.com');
  await shell.selectOption('allowlisted');
  const input = policy.getByLabel('Allowed commands');
  for (const invalid of ['   ', '[]', '["echo",""]']) {
    await input.fill(invalid);
    await expect(save).toBeDisabled();
    await expect(policy.getByRole('alert')).toBeVisible();
  }
  const commands = 'echo\nls\n["grep","hello world"]';
  await input.fill(commands.replace('echo\n', 'echo\n  \n'));
  await save.click();
  await expect(policy.getByText(/Confirmed revision/)).toBeVisible();
  await page.reload();
  await expect(files).toHaveValue('read_write');
  await expect(policy.getByLabel('Allowed hosts')).toHaveValue('example.com');
  await expect(policy.getByLabel('Allowed commands')).toHaveValue(commands);
  await files.selectOption('read_only');
  await save.click();
  await expect(policy.getByText(/Confirmed revision/)).toBeVisible();
  await page.reload();
  await expect(files).toHaveValue('read_only');
  await expect(policy.getByLabel('Allowed commands')).toHaveValue(commands);
  await profile(page, 'Rowan');
  for (const select of [files, web, shell]) await expect(select).toHaveValue('off');
  await profile(page, 'Ben');
  for (const select of [files, web, shell]) await select.selectOption('off');
  await save.click();
  await expect(policy.getByText(/Confirmed revision/)).toBeVisible();
  await page.reload();
  for (const select of [files, web, shell]) await expect(select).toHaveValue('off');
});
