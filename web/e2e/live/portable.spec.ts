import { test as base, expect, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtempDisposable, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { z } from 'zod';
import { LiveService } from './service';
import { startListingProvider, startRunner } from './runner';

type Portable = {
  config: string;
  directory: string;
  service: LiveService;
  password: string;
  runner: Awaited<ReturnType<typeof startRunner>>;
};
const test = base.extend<{ portable: Portable }>({
  portable: async ({ page }, runFixture) => {
    const home = await mkdtempDisposable(join(tmpdir(), 'portable-web-'));
    const directory = join(home.path, 'config');
    const config = join(directory, 'config.yaml');
    const service = new LiveService(home.path, config);
    const runner = await startRunner({ startRelay: false });
    const password = randomUUID();
    try {
      await mkdir(directory, { mode: 0o700 });
      await writeFile(config, 'portal:\n  secret: "' + password + '"\n', { mode: 0o600 });
      await service.start({ SSL_CERT_FILE: runner.ca });
      const label = (name: string) => page.getByLabel(name, { exact: true });
      const button = (name: string) => page.getByRole('button', { name, exact: true });
      await page.goto(service.url);
      await label('Password').fill(password);
      await button('Sign in').click();
      await label('Company name').waitFor();
      const setup = await page.request.post(service.url + '/api/company', {
        headers: { Origin: service.url },
        data: { operationId: randomUUID(), companyName: 'Example', rootManagerName: 'Rowan' },
      });
      expect(setup.ok()).toBe(true);
      await page.goto(service.url + '/owner/settings');
      await label('Provider name').waitFor();
      await runFixture({ config, directory, service, password, runner });
    } finally {
      try {
        await service.stop();
      } finally {
        try {
          await runner.close();
        } finally {
          await home.remove();
        }
      }
    }
  },
});

async function unchangedProviderState(page: Page, { service, config }: Portable) {
  const catalog = async () => {
    const result = await page.request.get(service.url + '/api/providers');
    expect(result.ok()).toBe(true);
    return result.body();
  };
  const originalView = await catalog();
  const originalFile = await readFile(config);
  return async () => {
    expect((await readFile(config)).equals(originalFile), 'preview changed config.yaml').toBe(true);
    expect((await catalog()).equals(originalView), 'preview changed the saved catalog').toBe(true);
  };
}

async function modelResponse(page: Page) {
  const [reply] = await Promise.all([
    page.waitForResponse(
      (r) => r.url().endsWith('/api/providers/discover') && r.request().method() === 'POST',
    ),
    page.getByRole('button', { name: 'Load models', exact: true }).click(),
  ]);
  return reply;
}

async function loadModels(page: Page) {
  return (await modelResponse(page)).ok();
}

async function expectSavedKey(page: Page, key: string) {
  const input = page.getByLabel('API key', { exact: true });
  await expect(input).toBeDisabled();
  await expect(input).toHaveAttribute('type', 'text');
  await expect(input).toHaveValue(
    key.length <= 6 ? '*****' : key.slice(0, 2) + '*****' + key.slice(-4),
  );
}

function checkBrowserDiagnostics(page: Page, markers: readonly string[]) {
  let leaked = false;
  const check = (value: string) => {
    leaked ||= markers.some((marker) => value.includes(marker));
  };
  page.on('console', (message) => {
    check(message.text());
  });
  page.on('pageerror', (error) => {
    check(error.message);
  });
  return () => {
    expect(leaked, 'browser diagnostics exposed a synthetic credential').toBe(false);
  };
}

const syntheticModel = /^studio\//iu;

async function checkModelPicker(page: Page) {
  const results = page.getByRole('region', { name: 'Model results', exact: true });
  const grid = results.getByRole('group', { name: 'Returned models' });
  const save = page.getByRole('button', { name: 'Save provider', exact: true });
  const search = page.getByRole('searchbox', { name: 'Search models' });
  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(results).toBeVisible();
    const geometry = await results.evaluate((region) => {
      const root = document.documentElement;
      const limit = Math.min(20 * parseFloat(getComputedStyle(root).fontSize), 0.45 * innerHeight);
      return {
        scrolls: region.scrollHeight > region.clientHeight,
        fits: region.scrollWidth <= region.clientWidth && root.scrollWidth <= innerWidth,
        height: region.getBoundingClientRect().height,
        limit,
      };
    });
    expect(geometry.scrolls).toBe(true);
    expect(geometry.fits).toBe(true);
    expect(geometry.height).toBeLessThanOrEqual(geometry.limit + 1);
    const columns = await grid.evaluate(
      (element) => getComputedStyle(element).gridTemplateColumns.split(' ').length,
    );
    expect(columns).toBe(width === 375 ? 1 : 2);
    expect(
      await results
        .getByRole('checkbox')
        .first()
        .evaluate((input) => {
          const row = input.closest('label');
          const id = row?.querySelector('code');
          if (!row || !id) return false;
          const luminance = (color: string) => {
            const channels = color.match(/\d+(?:\.\d+)?/gu)?.map(Number) ?? [];
            return [0.2126, 0.7152, 0.0722].reduce((sum, weight, index) => {
              const channel = (channels[index] ?? 0) / 255;
              return (
                sum +
                weight * (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4)
              );
            }, 0);
          };
          const foreground = luminance(getComputedStyle(id).color);
          const background = luminance(getComputedStyle(row).backgroundColor);
          const contrast =
            (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
          return (
            contrast >= 4.5 && (innerWidth !== 375 || row.getBoundingClientRect().height >= 44)
          );
        }),
    ).toBe(true);
    await expect(results.getByRole('button', { name: 'Save provider' })).toHaveCount(0);
    await save.scrollIntoViewIfNeeded();
    await expect(save).toBeInViewport();
    await search.press('Tab');
    await expect(results).toBeFocused();
    await page.keyboard.press('Tab');
    const first = results.getByRole('checkbox').first();
    await expect(first).toBeFocused();
    expect(
      await first.evaluate((element) => {
        const style = getComputedStyle(element);
        return style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) >= 2;
      }),
    ).toBe(true);
    await page.keyboard.press('Space');
    await expect(first).toBeChecked();
    if (width === 1280) {
      await page.keyboard.press('Space');
      await expect(first).not.toBeChecked();
    }
  }
}

async function observePreview405(live: LiveService, operation: string) {
  const failure = z.object({
    event: z.literal('provider.discovery'),
    operationId: z.literal(operation),
    mode: z.literal('preview'),
    method: z.literal('GET'),
    status: z.literal(405),
    outcome: z.literal('rejected'),
    dispatched: z.literal(true),
    committed: z.literal(false),
  });
  await expect
    .poll(async () =>
      (await live.logs())
        .split('\n')
        .slice(0, -1)
        .some((line) => failure.safeParse(JSON.parse(line) as unknown).success),
    )
    .toBe(true);
}

test('unsaved portable Add previews the current HTTP listing without a name or a save', async ({
  page,
  portable,
}) => {
  const path = '/gateway/v1/models';
  const target = await startListingProvider(path, 'x-api-key');
  const otherKey = randomUUID();
  const checkConsole = checkBrowserDiagnostics(page, [target.key, otherKey, portable.password]);
  try {
    const unchanged = await unchangedProviderState(page, portable);
    const load = page.getByRole('button', { name: 'Load models', exact: true });
    const rows = page.getByRole('checkbox', { name: syntheticModel });
    let saves = 0;
    page.on('request', (request) => {
      if (request.url().endsWith('/api/providers/file') && request.method() === 'POST') saves++;
    });
    await expect(load).toBeVisible();
    await page.getByLabel('Base URL', { exact: true }).fill(target.url + '/gateway/');
    await page.getByLabel('API key', { exact: true }).fill(target.key);
    await expect(page.getByLabel('Provider name', { exact: true })).toHaveValue('');
    await expect(page.getByText(target.url + path, { exact: false })).toBeVisible();
    await expect(
      page.getByText(/HTTP sends API keys, prompts and responses in cleartext/u),
    ).toBeVisible();
    expect(target.calls).toHaveLength(0);
    const request = { method: 'GET', path, auth: 'x-api-key', keyMatched: true };
    expect(await loadModels(page)).toBe(true);
    expect(target.calls).toEqual([request]);
    const first = [...target.state.ids];
    await expect(rows).toHaveCount(38);
    expect(first.every((id) => id.length === 200)).toBe(true);
    expect(first[0]?.toLowerCase()).toBe(first[1]?.toLowerCase());
    expect(first[0]).not.toBe(first[1]);
    for (const [i, id] of first.entries()) await expect(rows.nth(i)).toHaveAccessibleName(id);
    await expect(page.getByRole('checkbox', { name: syntheticModel, checked: true })).toHaveCount(
      0,
    );
    await expect(page.getByRole('status').filter({ hasText: 'Connected via GET' })).toContainText(
      '38 models · Preview',
    );
    expect(await loadModels(page)).toBe(true);
    expect(target.calls).toEqual([request, request]);
    expect(target.state.ids).not.toEqual(first);
    await expect(rows).toHaveCount(38);
    for (const [i, id] of target.state.ids.entries())
      await expect(rows.nth(i)).toHaveAccessibleName(id);
    await checkModelPicker(page);
    const search = page.getByRole('searchbox', { name: 'Search models' });
    await search.fill('does not exist');
    await expect(rows).toHaveCount(0);
    await expect(page.getByText('No models match your search.')).toBeVisible();
    await expect(page.getByText('1 selected · 38 available')).toBeVisible();
    await page.getByLabel('Provider name', { exact: true }).fill('Still a draft');
    await search.press('Enter');
    await search.fill('');
    await expect(rows.first()).toBeChecked();
    target.state.status = 405;
    const denied = await modelResponse(page);
    expect(denied.ok()).toBe(false);
    const browserOperation = z.uuid().parse(denied.request().headers()['x-operation-id']);
    await observePreview405(portable.service, browserOperation);
    await expect(page.getByRole('alert')).toContainText('405');
    await expect(page.getByRole('status').filter({ hasText: 'Previous results' })).toContainText(
      '38 models',
    );
    await expect(rows.first()).toBeChecked();
    expect(target.calls).toEqual([request, request, request]);
    target.state.status = 200;
    target.state.replyIds = ['fixture-echo/' + target.key];
    const rejected = await modelResponse(page);
    expect(rejected.ok()).toBe(false);
    expect(
      (await rejected.text()).includes(target.key),
      'preview response exposed a credential',
    ).toBe(false);
    await expect
      .poll(async () => (await page.getByRole('alert').textContent())?.includes('safe model IDs'))
      .toBe(true);
    expect(
      (await page.getByRole('main').textContent())?.includes(target.key),
      'preview rendered a credential as text',
    ).toBe(false);
    target.state.replyIds = null;
    target.state.count = 0;
    expect(await loadModels(page)).toBe(true);
    await expect(page.getByRole('status').filter({ hasText: 'Connected via GET' })).toContainText(
      '0 models · Preview',
    );
    const missing = page.getByRole('group', { name: 'Unlisted selections' });
    const unavailable = missing.getByRole('checkbox', { name: syntheticModel });
    await expect(unavailable).toBeChecked();
    await unavailable.click();
    await expect(unavailable).toHaveCount(0);
    await expect(page.getByText('The provider returned no models.')).toBeVisible();
    expect(target.calls).toEqual([request, request, request, request, request]);
    target.state.count = 2;
    expect(await loadModels(page)).toBe(true);
    await rows.first().check();
    await search.fill('no models match this');
    await expect(page.getByText('1 selected · 2 available')).toBeVisible();
    await page.getByLabel('API key', { exact: true }).fill(otherKey);
    await expect(page.getByText('0 selected · No list loaded')).toBeVisible();
    await expect(
      page.getByText('API key changed. Load and select models for this key.'),
    ).toBeVisible();
    await search.fill('');
    await expect(rows).toHaveCount(0);
    expect(target.calls).toEqual([request, request, request, request, request, request]);
    expect(saves).toBe(0);
    await unchanged();
    await page.reload();
    await expect(page.getByLabel('Base URL', { exact: true })).toHaveValue('');
    await expect(rows).toHaveCount(0);
    await unchanged();
    checkConsole();
  } finally {
    await target.close();
  }
});

test('portable picker saves only exact checked IDs from a 4096-model preview across reload and restart', async ({
  page,
  portable: { service },
}) => {
  const path = '/large/v1/models';
  const target = await startListingProvider(path, 'x-api-key');
  const providerName = 'Portable 4096';
  const request = { method: 'GET', path, auth: 'x-api-key', keyMatched: true };
  const combobox = (name: string) => page.getByRole('combobox', { name, exact: true });
  const selectProvider = () => combobox('Provider').selectOption({ label: providerName });
  const save = page.getByRole('button', { name: 'Save provider', exact: true });
  const savedView = z.object({
    configured: z.array(
      z.object({ allowedModels: z.array(z.string()), models: z.array(z.string()).nullable() }),
    ),
    capabilities: z.array(
      z.object({
        model: z.string(),
        levels: z.array(z.string()),
        verified: z.boolean(),
        source: z.string(),
      }),
    ),
  });
  const catalog = async () => {
    const response = await page.request.get(service.url + '/api/providers');
    expect(response.ok()).toBe(true);
    const body = await response.text();
    expect(body.includes(target.key), 'saved catalog exposed a synthetic key').toBe(false);
    return savedView.parse(JSON.parse(body) as unknown);
  };
  try {
    target.state.count = 4096;
    target.state.idLength = 64;
    target.state.supportsHighEffort = true;
    await page.getByLabel('Base URL', { exact: true }).fill(target.url + '/large');
    await page.getByLabel('API key', { exact: true }).fill(target.key);
    expect(await loadModels(page)).toBe(true);
    expect(target.calls).toEqual([request]);
    const { ids } = target.state;
    const [first, middle, last] = [ids[0], ids[2048], ids[4095]];
    if (!first || !middle || !last) throw new Error('Expected three samples from a full listing');
    const picked = [first, last];
    const rows = page.getByRole('group', { name: 'Returned models' }).getByRole('checkbox');
    await expect(rows).toHaveCount(4096);
    await expect(rows.first()).toHaveAccessibleName(first);
    await expect(rows.nth(2048)).toHaveAccessibleName(middle);
    await expect(rows.last()).toHaveAccessibleName(last);
    await expect(page.getByText('0 selected · 4096 available')).toBeVisible();
    await rows.first().check();
    await page.getByRole('searchbox', { name: 'Search models' }).fill(last);
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toHaveAccessibleName(last);
    await rows.first().check();
    await expect(page.getByText('2 selected · 4096 available')).toBeVisible();

    await page.getByLabel('Provider name', { exact: true }).fill(providerName);
    const [receipt] = await Promise.all([
      page.waitForResponse('**/api/providers/file'),
      save.click(),
    ]);
    expect(receipt.ok()).toBe(true);
    await expect(combobox('Provider').locator('option:checked')).toHaveText(providerName);
    await expectSavedKey(page, target.key);
    expect(target.calls).toEqual([request]);
    await page.reload();
    await selectProvider();
    const choices = page.getByRole('group', { name: 'Unlisted selections' }).getByRole('checkbox');
    await expect(choices).toHaveCount(2);
    for (const id of picked) {
      await expect(page.getByRole('checkbox', { name: id, exact: true })).toBeChecked();
    }

    await service.stop();
    await service.start();
    await page.reload();
    const persisted = await catalog();
    expect(persisted.configured).toEqual([{ allowedModels: picked, models: null }]);
    expect(persisted.capabilities).toHaveLength(2);
    for (const model of picked)
      expect(persisted.capabilities).toContainEqual({
        model,
        levels: ['high'],
        verified: true,
        source: 'provider',
      });
    const chooseAgentModel = async () => {
      await page.getByRole('link', { name: 'Agents', exact: true }).click();
      await page.getByRole('link', { name: 'Rowan', exact: true }).click();
      await selectProvider();
      await expect(combobox('Model').getByRole('option')).toHaveText([
        'Choose allowed model',
        ...picked,
      ]);
      await combobox('Model').selectOption(first);
      return combobox('Thinking level').getByRole('option');
    };
    await expect(await chooseAgentModel()).toHaveText([
      'Provider default',
      'Low',
      'Medium',
      'High',
      'Extra high',
      'Max',
    ]);
    expect(target.calls).toEqual([request]);

    target.state.replyIds = [first, middle, last];
    await page.getByRole('link', { name: 'Settings', exact: true }).click();
    await selectProvider();
    expect(await loadModels(page)).toBe(true);
    await expect(save).toBeEnabled();
    const refreshed = await catalog();
    expect(refreshed.configured).toEqual([
      { allowedModels: picked, models: target.state.replyIds },
    ]);
    expect(refreshed.capabilities).toHaveLength(3);
    expect(refreshed.capabilities).toContainEqual({
      model: first,
      levels: ['high'],
      verified: true,
      source: 'provider',
    });
    await expect(await chooseAgentModel()).toHaveText([
      'Provider default',
      'Low',
      'Medium',
      'High',
      'Extra high',
      'Max',
    ]);
    expect(target.calls).toEqual([request, request]);
  } finally {
    await target.close();
  }
});

test('edited portable connection uses B and its new key without refreshing saved A', async ({
  page,
  portable,
}) => {
  const { runner } = portable;
  const path = '/proxy/v1/models';
  const target = await startListingProvider(path, 'bearer');
  try {
    const label = (name: string) => page.getByLabel(name, { exact: true });
    const combobox = (name: string) => page.getByRole('combobox', { name, exact: true });
    await label('Provider name').fill('Saved A');
    await label('Base URL').fill(runner.url + '/initial');
    await label('API key').fill(runner.key);
    await page.getByRole('button', { name: 'Save provider', exact: true }).click();
    const chooseA = () => combobox('Provider').selectOption({ label: 'Saved A' });
    await expect(combobox('Provider').locator('option:checked')).toHaveText('Saved A');
    await expectSavedKey(page, runner.key);
    await runner.script([{ page: { data: [{ id: 'Saved-A-only' }], has_more: false } }]);
    const unchanged = await unchangedProviderState(page, portable);
    await label('Base URL').fill(target.url + '/proxy/v1');
    await combobox('Protocol').selectOption('responses');
    const load = page.getByRole('button', { name: 'Load models', exact: true });
    await load.click();
    await expect(page.getByRole('alert')).toContainText('Enter the API key for this URL');
    expect((await runner.calls()).length).toBe(0);
    expect(target.calls).toHaveLength(0);
    await label('API key').fill(target.key);
    expect(target.calls).toHaveLength(0);
    expect(await loadModels(page)).toBe(true);
    expect((await runner.calls()).length, 'edited discovery contacted saved destination A').toBe(0);
    expect(target.calls).toEqual([{ method: 'GET', path, auth: 'bearer', keyMatched: true }]);
    await expect(page.getByRole('checkbox', { name: 'Saved-A-only' })).toHaveCount(0);
    const rows = page.getByRole('checkbox', { name: syntheticModel });
    await expect(rows).toHaveCount(38);
    await expect(rows.first()).toHaveAccessibleName(target.state.ids[0] ?? 'missing first result');
    await rows.first().check();
    await unchanged();
    let release!: () => void;
    target.state.wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const late = page.waitForResponse('**/api/providers/discover');
    try {
      await load.click();
      await expect.poll(() => target.calls.length).toBe(2);
      await expect(load).toBeDisabled();
      await combobox('Provider').selectOption({ label: 'Add provider' });
      await expect(label('API key')).toHaveValue('');
    } finally {
      release();
    }
    expect((await late).ok()).toBe(true);
    await expect(load).toBeEnabled();
    await expect(rows).toHaveCount(0);
    await page.reload();
    await chooseA();
    await expect(label('Base URL')).toHaveValue(runner.url + '/initial');
    await expectSavedKey(page, runner.key);
    await expect(rows).toHaveCount(0);
    await unchanged();
  } finally {
    await target.close();
  }
});

test('saved keys stay masked across replacement, failed saves and provider switches', async ({
  page,
  portable: { service, runner, config },
}) => {
  const name = page.getByLabel('Provider name', { exact: true });
  const provider = page.getByRole('combobox', { name: 'Provider', exact: true });
  const key = page.getByLabel('API key', { exact: true });
  const save = page.getByRole('button', { name: 'Save provider', exact: true });
  const replace = page.getByRole('button', { name: 'Replace key' });
  const short = 'xy' + randomUUID().slice(0, 4);
  const next = 'sk' + randomUUID().slice(0, 5);
  const saveProvider = async (valid = true) => {
    const [response] = await Promise.all([
      page.waitForResponse('**/api/providers/file'),
      save.click(),
    ]);
    expect(response.ok()).toBe(valid);
    await expect(save).toBeEnabled();
  };
  for (const [label, value] of [
    ['First', runner.key],
    ['Second', short],
  ] as const) {
    await provider.selectOption({ label: 'Add provider' });
    await name.fill(label);
    await page.getByLabel('Base URL', { exact: true }).fill(runner.url);
    await key.fill(value);
    await saveProvider();
    await expect(provider.locator('option:checked')).toHaveText(label);
    await expectSavedKey(page, value);
  }
  await replace.click();
  await expect(key).toHaveAttribute('type', 'password');
  await expect(key).toHaveValue('');
  await key.fill(randomUUID());
  await provider.selectOption({ label: 'First' });
  await expectSavedKey(page, runner.key);
  await replace.click();
  await expect(key).toHaveValue('');
  await key.fill(next);
  await name.fill('Second');
  await saveProvider(false);
  await expect(provider.locator('option:checked')).toHaveText('First');
  expect((await key.inputValue()) === next).toBe(true);
  expect((await readFile(config, 'utf8')).includes(runner.key)).toBe(true);
  await name.fill('Renamed');
  await page.route('**/api/providers', (route) => route.abort(), { times: 1 });
  await save.click();
  await expect(page.getByRole('alert')).toContainText('Hive could not load these settings');
  await expect(save).toBeDisabled();
  await expect(key).toBeDisabled();
  await expect(key).toHaveValue('*****');
  await page.getByRole('button', { name: 'Refresh settings' }).click();
  await expect(provider.locator('option:checked')).toHaveText('Renamed');
  await expectSavedKey(page, next);
  const body = await (await page.request.get(service.url + '/api/providers')).text();
  expect([short, next, runner.key].some((value) => body.includes(value))).toBe(false);
  expect(body.includes(next.slice(0, 2) + '*****' + next.slice(-4))).toBe(true);
  await runner.expectKey(next);
  await runner.script([{ page: { data: [], has_more: false } }]);
  const response = await modelResponse(page);
  expect(response.ok()).toBe(true);
  expect(response.request().postDataJSON()).toEqual({
    id: await provider.inputValue(),
    expectedRevision: z.object({ revision: z.int() }).parse(JSON.parse(body) as unknown).revision,
  });
  expect(await runner.calls()).toMatchObject([{ keyMatched: true }]);
});

test('portal writes a portable provider, retains models after failed discovery and rotates login', async ({
  page,
  portable: { directory, config, service, password, runner },
}) => {
  const label = (name: string) => page.getByLabel(name, { exact: true });
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await label('Provider name').fill('Studio');
  await label('Base URL').fill(runner.url + '/prefix');
  await label('API key').fill(runner.key);
  if (process.getuid?.() !== 0) {
    await chmod(directory, 0o300);
    try {
      await button('Save provider').click();
      await expect(button('Cancel if uncommitted')).toBeVisible();
    } finally {
      await chmod(directory, 0o700);
    }
    await button('Cancel if uncommitted').click();
  } else {
    await button('Save provider').click();
  }
  const provider = page.getByRole('combobox', { name: 'Provider', exact: true });
  await expect(provider.locator('option:checked')).toHaveText('Studio');
  await expectSavedKey(page, runner.key);
  expect((await readFile(config, 'utf8')).includes(runner.key)).toBe(true);
  const savedRequest = {
    method: 'GET',
    path: '/prefix/v1/models',
    auth: 'x-api-key',
    keyMatched: true,
  };
  expect(await runner.calls()).toHaveLength(0);
  await runner.script([
    { page: { data: [{ id: 'exact-1' }], has_more: false } },
    { page: { data: [{ id: 'exact-1' }, { id: 'exact-2' }], has_more: false } },
    { status: 503 },
  ]);
  const discovery = page.waitForResponse((r) => r.url().endsWith('/api/providers/discover'));
  let releaseCatalog!: () => void;
  const holdCatalog = new Promise<void>((resolve) => {
    releaseCatalog = resolve;
  });
  const loadingCatalog = page.waitForRequest('**/api/providers');
  await page.route(
    '**/api/providers',
    async (route) => {
      await holdCatalog;
      await route.abort('failed');
    },
    { times: 1 },
  );
  await button('Load models').click();
  expect((await discovery).status()).toBe(200);
  await loadingCatalog;
  try {
    expect(await runner.calls()).toMatchObject([savedRequest]);
    await expect(button('Save provider')).toBeDisabled();
  } finally {
    releaseCatalog();
  }
  await expect(page.getByRole('alert')).toContainText('Hive could not load these settings');
  await expect(button('Save provider')).toBeDisabled();
  await button('Refresh settings').click();
  await label('exact-1').check();
  await button('Load models').click();
  await expect(label('exact-2')).toBeVisible();
  expect(await runner.calls()).toMatchObject([savedRequest, savedRequest]);
  await expect(label('exact-1')).toBeChecked();
  await label('exact-2').check();
  const id = await provider.inputValue();
  const [saved] = await Promise.all([
    page.waitForResponse('**/api/providers/file'),
    button('Save provider').click(),
  ]);
  expect(saved.ok()).toBe(true);
  expect(saved.request().postDataJSON()).not.toHaveProperty('apiKey');
  await expect(button('Save provider')).toBeEnabled();
  await expect(provider).toHaveValue(id);
  await expectSavedKey(page, runner.key);
  await expect(label('exact-2')).toBeChecked();
  await button('Load models').click();
  await expect(page.getByRole('alert')).toContainText('rejected by the provider');
  expect(await runner.calls()).toMatchObject([savedRequest, savedRequest, savedRequest]);
  await expect(label('exact-1')).toBeChecked();
  await button('Remove provider').click();
  await button('Confirm removal').click();
  await expect(page.getByRole('option', { name: 'Studio' })).toHaveCount(0);
  await expect(provider).toHaveValue('');
  await expect(label('API key')).toBeEditable();
  await expect(label('API key')).toHaveValue('');
  expect((await readFile(config, 'utf8')).includes(runner.key)).toBe(false);
  await service.stop();
  await writeFile(config, (await readFile(config, 'utf8')).replace(password, randomUUID()));
  await service.start();
  await page.reload();
  await expect(button('Sign in')).toBeVisible();
});

test('registry keeps reusable secrets out of reads and resumes a lost save by ID', async ({
  page,
  portable: { service },
}) => {
  const url = service.url + '/api/registry';
  const headers = { Origin: service.url };
  const read = await page.request.get(url);
  expect(read.status()).toBe(200);
  const initial = z
    .object({ revision: z.number(), secrets: z.array(z.unknown()) })
    .parse(await read.json());
  expect(initial.secrets).toEqual([]);
  const operationId = randomUUID();
  const value = randomUUID();
  const save = await page.request.post(url, {
    headers,
    data: {
      operationId,
      expectedRevision: initial.revision,
      action: 'secret',
      name: 'Test token',
      kind: 'string',
      value,
    },
  });
  expect(save.status()).toBe(200);
  const receipt = await page.request.get(url + '/operations/' + operationId);
  expect(receipt.status()).toBe(200);
  expect(await receipt.json()).toMatchObject({ revision: initial.revision + 1 });
  const current = await page.request.get(url);
  expect(await current.json()).toMatchObject({
    secrets: [{ name: 'Test token', kind: 'string', version: 1 }],
  });
  for (const response of [save, receipt, current])
    expect((await response.text()).includes(value)).toBe(false);
});

test('root manager tests provider levels on an undiscovered alias without changing automation', async ({
  page,
  portable,
}) => {
  test.setTimeout(50_000);
  const { service, config, runner } = portable;
  await service.stop();
  await writeFile(
    config,
    JSON.stringify({
      portal: { secret: portable.password },
      providers: ['messages', 'responses'].map((protocol) => ({
        name: protocol,
        protocol,
        api_key: runner.key,
        base_url: runner.url + '/gateway',
        allowed_models: ['opc'],
      })),
    }),
  );
  await service.start();
  await page.goto(service.url + '/owner/agents');
  await page.getByRole('link', { name: 'Rowan', exact: true }).click();
  const combo = (name: string) => page.getByRole('combobox', { name, exact: true });
  const effort = combo('Thinking level');
  const testButton = page.getByRole('button', { name: 'Test', exact: true });
  const unchanged = await unchangedProviderState(page, portable);
  const calls = [];
  for (const [protocol, choices] of [
    ['messages', ['low', 'medium', 'high', 'xhigh', 'max']],
    ['responses', ['none', 'minimal', 'low', 'medium', 'high', 'xhigh']],
  ] as const) {
    await combo('Provider').selectOption({ label: protocol });
    await expect(effort).toHaveValue('');
    await combo('Model').selectOption('opc');
    await expect(effort.locator('option:enabled')).toHaveCount(choices.length + 1);
    await expect(page.getByText(/may (cost|charge)/i)).toBeVisible();
    for (const level of ['', ...choices]) {
      await effort.selectOption(level);
      await runner.script([{ text: 'Hello' }]);
      await testButton.click();
      await expect(page.getByText('Provider replied.')).toBeVisible();
      calls.push({
        path: protocol === 'messages' ? '/gateway/v1/messages' : '/gateway/responses',
        keyMatched: true,
        model: 'opc',
        tools: [],
        effort: level || null,
        greeting: true,
        override: Boolean(level),
      });
      expect(await runner.calls()).toMatchObject(calls);
    }
  }
  await unchanged();
  await runner.script([
    { status: 401 },
    { status: 422, param: 'reasoning.effort' },
    { stall: true },
  ]);
  await testButton.click();
  await expect(page.getByText(/rejected the selected key/)).toBeVisible();
  await testButton.click();
  await expect(page.getByText(/provider rejected the thinking setting/i)).toBeVisible();
  await testButton.click();
  await expect(page.getByText(/provider test timed out/i)).toBeVisible({ timeout: 20_000 });
  expect(await runner.calls()).toHaveLength(calls.length + 3);
  await unchanged();
  const save = page.getByRole('button', { name: 'Save automation' });
  await save.click();
  await expect(page.getByRole('button', { name: 'Turn off automation' })).toBeVisible();
  await service.stop();
  await service.start();
  await page.reload();
  await expect(effort).toHaveValue('xhigh');
});
