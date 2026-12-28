import { test as base, expect, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dropResponse } from './providers';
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

test('a portal approval identifies one share that the owner can refresh and withdraw', async ({
  page,
  portable,
}) => {
  await page.getByText('Share a provider key with owner MCP').click();
  await page.getByLabel('Approved base URL').fill('https://provider.example/v1');
  const input = page.getByLabel('Key to share');
  await input.fill(randomUUID());
  await page.getByRole('checkbox', { name: /I approve/u }).check();
  await page.getByRole('button', { name: 'Share for 10 minutes' }).click();
  const share = page.locator('details .registry-row code');
  await expect(share).toHaveCount(1);
  const reference = await share.innerText();
  await expect(page.getByText('Share ' + reference + ' is ready', { exact: false })).toBeVisible();
  await expect(input).toHaveValue('');
  await page.reload();
  await page.getByText('Share a provider key with owner MCP').click();
  await page.getByRole('button', { name: 'Refresh unused shares' }).click();
  await expect(share).toHaveText(reference);
  const revoke = page.getByRole('button', { name: 'Revoke share' });
  const back = page.getByRole('link', { name: 'Return to Providers', exact: true });
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    '**/api/providers/shares',
    async (route) => {
      await held;
      await route.abort('failed');
    },
    { times: 1 },
  );
  try {
    await revoke.click();
    await page.getByRole('link', { name: 'MCP connections', exact: true }).click();
    await expect(back).toBeVisible();
  } finally {
    release();
  }
  const error = page.getByText(/Could not confirm the current shares/);
  await expect(error).toBeAttached();
  await back.click();
  await expect(error).toBeVisible();
  await page.getByRole('button', { name: 'Refresh unused shares' }).click();
  await expect(share).toHaveText(reference);
  await expect(error).toHaveCount(0);
  await page.getByRole('link', { name: 'MCP connections', exact: true }).click();
  await expect(back).toHaveCount(0);
  await page.getByRole('link', { name: 'Providers', exact: true }).click();
  await revoke.click();
  await expect(share).toHaveCount(0);
  await expect(page.getByText('Unused share revoked.')).toBeVisible();
  expect(
    await (await page.request.get(portable.url + '/api/providers/shares')).json(),
  ).toMatchObject({ items: [] });
});

for (const outcome of ['confirmed', 'lost response', 'interrupted publication'] as const) {
  test(
    'a portal owner loads and saves a shared provider without entering the key again · ' + outcome,
    async ({ page, portable }) => {
      const path = '/fixture/v1/models';
      const target = await startListingProvider(path, 'x-api-key');
      try {
        const model = 'claude-opus-4-7';
        target.state.replyIds = [model];
        await page.getByText('Share a provider key with owner MCP').click();
        await page.getByLabel('Approved base URL').fill(target.url + '/fixture');
        await page.getByLabel('Key to share').fill(target.key);
        await page.getByRole('checkbox', { name: /I approve/u }).check();
        await page.getByRole('button', { name: 'Share for 10 minutes' }).click();
        await expect(page.locator('details .registry-row code')).toHaveCount(1);
        await page.reload();
        await page.getByText('Share a provider key with owner MCP').click();
        await page.getByRole('button', { name: 'Refresh unused shares' }).click();
        await page.getByRole('button', { name: 'Load shared models' }).click();
        await page.getByLabel('New provider name').fill('Shared research');
        await page.getByRole('checkbox', { name: model, exact: true }).check();
        await expect(page.getByLabel('Key to share')).toHaveValue('');
        const add = page.getByRole('button', { name: 'Add from share' });
        if (outcome === 'interrupted publication') {
          // Stop SQLite confirmation after the real configuration file was renamed.
          const db = new DatabaseSync(join(portable.directory, 'hive.sqlite3'), { timeout: 5_000 });
          try {
            db.exec(
              "CREATE TRIGGER fail_confirmation BEFORE UPDATE OF status ON provider_writes WHEN NEW.status='committed' BEGIN SELECT RAISE(ABORT,'fixture'); END;",
            );
            const [reply] = await Promise.all([
              page.waitForResponse('**/api/providers/shares/use'),
              add.click(),
            ]);
            expect(reply.status()).toBe(500);
            db.exec('DROP TRIGGER fail_confirmation');
          } finally {
            db.close();
          }
        } else {
          if (outcome === 'lost response') await dropResponse(page, 'providers/shares/use');
          await add.click();
        }
        if (outcome === 'confirmed') {
          await expect(page.locator('.control-notice')).toHaveText(/Confirmed revision/);
          await expect(page.getByText('Provider added.')).toHaveCount(0);
        } else {
          const check = page.getByRole('button', { name: 'Check operation' });
          await expect(check).toBeVisible();
          await page.reload();
          await check.click();
          if (outcome === 'interrupted publication') {
            await expect(page.getByText(/Hive is still checking this change/u)).toBeVisible();
            await page.getByRole('button', { name: 'Cancel if uncommitted' }).click();
          }
          await expect(check).toHaveCount(0);
        }
        await expect(
          combo(page, 'Provider').getByRole('option', { name: 'Shared research' }),
        ).toHaveCount(1);
        expect(
          await (await page.request.get(portable.url + '/api/providers/shares')).json(),
        ).toMatchObject({ items: [] });
        const name = outcome === 'confirmed' ? 'Renamed research' : 'Shared research';
        if (outcome === 'confirmed') {
          const receipt = page.locator('.control-notice');
          const first = await receipt.innerText();
          await combo(page, 'Provider').selectOption({ label: 'Shared research' });
          await page.getByLabel('Provider name', { exact: true }).fill(name);
          await page.getByRole('button', { name: 'Save provider', exact: true }).click();
          await expect(combo(page, 'Provider').getByRole('option', { name })).toHaveCount(1);
          await expect(receipt).toHaveText(/Confirmed revision/);
          await expect(receipt).not.toHaveText(first);
          await expect(page.getByText('Provider added.')).toHaveCount(0);
        }
        await page.reload();
        await inspectAgent(page, name, model);
        expect(target.calls).toEqual([
          { method: 'GET', path, auth: 'x-api-key', keyMatched: true },
        ]);
      } finally {
        await target.close();
      }
    },
  );
}
