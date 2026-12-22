import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test as base, expect } from '@playwright/test';
import { LiveService } from './service';
import { dropResponse } from './providers';
import { startSearch } from './registry-server';

const test = base.extend<{ hive: LiveService }>({
  hive: async ({ page }, run) => {
    await using home = await mkdtempDisposable(join(tmpdir(), 'registry-'));
    const config = join(home.path, 'config.yaml');
    const hive = new LiveService(home.path, config);
    const password = randomUUID();
    await writeFile(config, 'portal:\n  secret: "' + password + '"\n', { mode: 0o600 });
    try {
      await hive.start();
      await page.goto(hive.url);
      await page.getByLabel('Password', { exact: true }).fill(password);
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await page.getByLabel('Company name').waitFor();
      const setup = await page.request.post(hive.url + '/api/company', {
        headers: { Origin: hive.url },
        data: { operationId: randomUUID(), companyName: 'News', rootManagerName: 'Rowan' },
      });
      expect(setup.ok()).toBe(true);
      await page.goto(hive.url + '/owner/settings');
      await run(hive);
    } finally {
      await hive.stop();
    }
  },
});

test('recover a secret save without keeping the value, then bind it on the profile', async ({
  page,
  hive,
}) => {
  const token = randomUUID();
  const secrets = page.getByRole('region', { name: 'Environment secrets' });
  await expect(secrets).toBeVisible();
  await secrets.getByRole('button', { name: 'Add secret' }).click();
  await secrets.getByLabel('Secret name').fill('Developer token');
  await secrets.getByLabel('Secret value').fill(token);
  await dropResponse(page, 'registry');
  await secrets.getByRole('button', { name: 'Save secret' }).click();
  await expect(page.getByRole('button', { name: 'Check operation' })).toBeVisible();
  expect(
    await page.evaluate(
      (marker) => JSON.stringify([localStorage, sessionStorage]).includes(marker),
      token,
    ),
  ).toBe(false);
  await page.reload();
  await page.getByRole('button', { name: 'Check operation' }).click();
  await expect(page.getByRole('button', { name: 'Check operation' })).toHaveCount(0);
  await expect(secrets.getByText('Developer token', { exact: true })).toHaveCount(1);
  await page.goto(hive.url + '/owner/agents');
  await page.getByRole('link', { name: 'Rowan', exact: true }).click();
  const editor = page.getByRole('region', { name: 'Agent environment' });
  await editor.getByLabel('GitHub CLI', { exact: true }).check();
  await editor.getByRole('button', { name: 'Add binding' }).click();
  await editor
    .getByRole('combobox', { name: 'Secret', exact: true })
    .selectOption({ label: 'Developer token' });
  await editor.getByLabel('Environment variable').fill('GH_TOKEN');
  await editor.getByLabel('Setup script').fill('git config --global user.name Rowan');
  await dropResponse(page, 'registry');
  await editor.getByRole('button', { name: 'Save environment' }).click();
  await editor.getByRole('button', { name: 'Check operation' }).click();
  await expect(editor.getByText(/Confirmed revision/)).toBeVisible();
  await expect(editor.getByRole('button', { name: 'Discard draft' })).toHaveCount(0);
  await page.reload();
  await expect(editor.getByLabel('GitHub CLI', { exact: true })).toBeChecked();
  await expect(editor.getByLabel('Environment variable')).toHaveValue('GH_TOKEN');
  await expect(editor.getByLabel('Setup script')).toHaveValue(
    'git config --global user.name Rowan',
  );
  await hive.stop();
  expect((await hive.logs()).includes(token)).toBe(false);
});

test.describe('MCP permissions', () => {
  test.use({ hasTouch: true });
  test('registry refresh preserves the reviewed list and saved exclusions across a two-page failure', async ({
    page,
    hive,
  }) => {
    test.setTimeout(60000);
    await using search = await startSearch();
    const registry = page.getByRole('region', { name: 'MCP connections', exact: true });
    const click = (name: string) => registry.getByRole('button', { name, exact: true }).click();
    await click('Add connection');
    await registry.getByLabel('Connection name').fill('Search');
    await registry.getByLabel('MCP URL').fill(search.url);
    await expect(registry.getByRole('alert')).toContainText('plaintext');
    await registry.getByLabel('Bearer token', { exact: true }).fill(search.token);
    await click('Test connection');
    await expect(registry.getByRole('status')).toContainText('Tools found: 2');
    await click('Save connection');
    await click('Disable publish');
    await expect(registry.getByRole('button', { name: 'Enable publish' })).toBeEnabled();
    await page.goto(hive.url + '/owner/agents');
    await page.getByRole('link', { name: 'Rowan', exact: true }).click();
    const editor = page.getByRole('region', { name: 'Agent environment' });
    const tool = (name: string) => editor.getByRole('checkbox', { name, exact: true });
    await tool('Search').check();
    await expect(tool('publish')).toBeDisabled();
    const locked = editor.getByRole('button', { name: 'publish', exact: true });
    const tooltip = editor.getByRole('tooltip');
    await locked.hover();
    await expect(tooltip).toHaveText('Globally disabled');
    await page.mouse.move(0, 0);
    await locked.focus();
    await expect(tooltip).toBeVisible();
    await locked.press('Escape');
    await expect(tooltip).toBeHidden();
    await locked.tap();
    await expect(tooltip).toBeVisible();
    await tool('lookup').uncheck();
    await editor.getByRole('button', { name: 'Save environment' }).click();
    await expect(editor.getByText(/Confirmed revision/)).toBeVisible();
    await page.goto(hive.url + '/owner/settings');
    await click('Enable publish');
    const preview = registry.getByRole('group', { name: 'Access preview' });
    await expect(preview).toContainText('Rowan');
    await click('Confirm enable');
    await expect(registry.getByRole('button', { name: 'Disable publish' })).toBeEnabled();
    search.scenario.failSecondPage = true;
    search.scenario.description = 'Changed query semantics';
    await click('Refresh tools');
    await expect(registry.getByRole('alert')).toContainText('last complete list');
    await expect(registry.getByText('Look up the latest newsroom figure.')).toBeVisible();
    await expect(registry.getByRole('button', { name: 'Disable lookup' })).toBeDisabled();
    await page.reload();
    search.scenario.failSecondPage = false;
    search.scenario.added = true;
    await click('Retry');
    await expect(registry.getByRole('button', { name: 'Enable archive' })).toBeEnabled();
    await click('Enable lookup');
    await expect(preview).toContainText('No existing agent will gain access.');
    await click('Confirm enable');
    await expect(registry.getByRole('button', { name: 'Disable lookup' })).toBeEnabled();
    await page.goto(hive.url + '/owner/agents');
    await page.getByRole('link', { name: 'Rowan', exact: true }).click();
    await expect(tool('Search')).toBeChecked();
    await expect(tool('publish')).toBeChecked();
    await expect(tool('lookup')).not.toBeChecked();
    await expect(tool('archive')).toBeDisabled();
    expect(search.calls).toHaveLength(0);
  });
});

test('wrong registry key pauses the connection until Retry without a page reload', async ({
  page,
  hive,
}) => {
  await using search = await startSearch();
  const registry = page.getByRole('region', { name: 'MCP connections', exact: true });
  const button = (name: string) => registry.getByRole('button', { name, exact: true });
  await button('Add connection').click();
  await registry.getByLabel('Connection name').fill('Search');
  await registry.getByLabel('MCP URL').fill(search.url);
  await registry.getByLabel('Bearer token', { exact: true }).fill(search.token);
  await button('Save connection').click();
  await expect(button('Refresh tools')).toBeEnabled();
  const key = join(hive.directory, 'registry.key');
  const original = await readFile(key);
  const warning = page.getByText(/The registry key is unavailable/);
  try {
    await writeFile(key, randomBytes(32));
    await button('Refresh tools').click();
    await expect(warning).toBeVisible();
    await expect(button('Retry')).toBeEnabled();
    await expect(button('Disable lookup')).toBeDisabled();
    await expect(registry.getByRole('alert')).toContainText('last complete list');
    await expect(warning).toBeVisible();
  } finally {
    await writeFile(key, original);
  }
  await button('Retry').click();
  await expect(button('Refresh tools')).toBeEnabled();
  await expect(button('Disable lookup')).toBeEnabled();
  await expect(warning).toHaveCount(0);
});
