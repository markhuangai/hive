import { test as base, expect, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startListingProvider } from './runner';
import { LiveService } from './service';

const test = base.extend<{ portable: LiveService }>({
  portable: async ({ page }, runFixture) => {
    const home = await mkdtempDisposable(join(tmpdir(), 'hive-80-'));
    const directory = join(home.path, 'config');
    const config = join(directory, 'config.yaml');
    const service = new LiveService(home.path, config);
    try {
      const password = randomUUID();
      await mkdir(directory, { mode: 0o700 });
      await writeFile(config, `portal:\n  secret: "${password}"\n`, { mode: 0o600 });
      await service.start();
      await page.goto(service.url);
      await page.getByLabel('Password', { exact: true }).fill(password);
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await page.getByLabel('Company name', { exact: true }).waitFor();
      const setup = await page.request.post(service.url + '/api/company', {
        headers: { Origin: service.url },
        data: { operationId: randomUUID(), companyName: 'Fixture', rootManagerName: 'Rowan' },
      });
      expect(setup.ok()).toBe(true);
      await page.goto(service.url + '/owner/settings');
      await runFixture(service);
    } finally {
      try {
        await service.stop();
      } finally {
        await home.remove();
      }
    }
  },
});

const common = [/^Low$/i, /^Medium$/i, /^High$/i, /^Extra high$/i];
const providers = [
  {
    protocol: 'messages',
    model: 'claude-opus-4-7',
    highOnly: false,
    expected: [...common, /^Max$/i],
  },
  {
    protocol: 'responses',
    model: 'gpt-5.4',
    highOnly: false,
    expected: [/^None$/i, /^Minimal$/i, ...common],
  },
  {
    protocol: 'messages',
    model: 'claude-opus-4-7',
    highOnly: true,
    expected: [...common, /^Max$/i],
  },
] as const;

function combo(page: Page, name: string) {
  return page.getByRole('combobox', { name, exact: true });
}

async function inspectAgent(page: Page, name: string, model: string) {
  await page.getByRole('link', { name: 'Agents', exact: true }).click();
  await page.getByRole('link', { name: 'Rowan', exact: true }).click();
  await combo(page, 'Provider').selectOption({ label: name });
  await combo(page, 'Model').selectOption(model);
  await expect(combo(page, 'Model')).toHaveValue(model);
  const effort = combo(page, 'Thinking level');
  await expect(effort).toHaveValue('');
  return effort.locator('option:enabled');
}

async function listModels(page: Page) {
  const [response] = await Promise.all([
    page.waitForResponse('**/api/providers/discover'),
    page.getByRole('button', { name: 'Load models', exact: true }).click(),
  ]);
  expect(response.ok()).toBe(true);
}

for (const { protocol, model, highOnly, expected } of providers) {
  const preview = highOnly ? 'high-only' : 'ID-only';
  test(`Hive #80 ${model}: ${preview} preview on save, then ID-only refresh`, async ({
    page,
    portable,
  }) => {
    const path = '/fixture/v1/models';
    const name = `Fixture ${protocol}`;
    const messages = protocol === 'messages';
    const auth = messages ? 'x-api-key' : 'bearer';
    const target = await startListingProvider(path, auth);
    const listing = { method: 'GET', path, auth, keyMatched: true };
    const labels = [/^Provider default$/i, ...expected];
    try {
      target.state.replyIds = [model];
      target.state.supportsHighEffort = highOnly;
      await combo(page, 'Protocol').selectOption(protocol);
      await page.getByLabel('Provider name', { exact: true }).fill(name);
      await page
        .getByLabel('Base URL', { exact: true })
        .fill(target.url + (messages ? '/fixture' : '/fixture/v1'));
      await page.getByLabel('API key', { exact: true }).fill(target.key);
      await listModels(page);
      await page.getByRole('checkbox', { name: model, exact: true }).check();
      const [save] = await Promise.all([
        page.waitForResponse('**/api/providers/file'),
        page.getByRole('button', { name: 'Save provider', exact: true }).click(),
      ]);
      expect(save.ok()).toBe(true);
      const provider = combo(page, 'Provider');
      await expect(provider.getByRole('option', { name, exact: true })).toBeAttached();
      const afterSave = await inspectAgent(page, name, model);
      expect(target.calls).toEqual([listing]);
      await expect.soft(afterSave, `${model}: levels after ${preview} save`).toHaveText(labels);

      await page.getByRole('link', { name: 'Settings', exact: true }).click();
      await combo(page, 'Provider').selectOption({ label: name });
      target.state.supportsHighEffort = false;
      await listModels(page);
      await page.goto(portable.url + '/owner/settings');
      const refreshed = await inspectAgent(page, name, model);
      expect(target.calls).toEqual([listing, listing]);
      await expect(refreshed, `${model}: levels after ID-only refresh`).toHaveText(labels);
    } finally {
      await target.close();
    }
  });
}
