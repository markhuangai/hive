import { checkPointerFeedback } from './motion';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test as base, expect } from '@playwright/test';
import { LiveService } from './service';
import { dropResponse } from './providers';
import { z } from 'zod';
import { startSearch } from './registry-server';

function captureState(page: import('@playwright/test').Page) {
  return page.evaluate(() => ({
    route: location.pathname,
    section: new URLSearchParams(location.search).get('section'),
    width: innerWidth,
    height: innerHeight,
    reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
    focus: document.activeElement?.tagName,
    scroll: document.querySelector('.sheet-wrap')?.scrollTop,
  }));
}

const test = base.extend<{ hive: LiveService }>({
  hive: async ({ page }, run, info) => {
    await using home = await mkdtempDisposable(join(tmpdir(), 'registry-'));
    const config = join(home.path, 'config.yaml');
    const hive = new LiveService(home.path, config);
    const password = randomUUID();
    await writeFile(config, 'portal:\n  secret: "' + password + '"\n', { mode: 0o600 });
    let completed = false;
    let stopped: Error | null;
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
      completed = true;
    } finally {
      stopped = await hive.stop().then(
        () => null,
        (error: unknown) =>
          error instanceof Error ? error : new Error('Settings service shutdown failed'),
      );
      if (!completed || stopped || info.status !== info.expectedStatus) {
        try {
          const state = await captureState(page).catch(() => null);
          // Keep request correlation, never form values, model labels or page text.
          const record = z.object({
            uiBuild: z.hash('sha256'),
            requestId: z.uuid(),
            operationId: z.uuid().optional(),
            status: z.int(),
            committed: z.boolean().optional(),
          });
          const records = (await hive.allCollectedLogs())
            .split('\n')
            .filter(Boolean)
            .flatMap((line) => {
              const event = record.safeParse(JSON.parse(line) as unknown);
              return event.success ? [event.data] : [];
            });
          await info.attach('settings-failure', {
            contentType: 'application/json',
            body: JSON.stringify({ run: info.testId, state, records }),
          });
        } catch {
          console.error('Could not collect Settings failure diagnostics');
        }
      }
    }
    if (stopped) throw stopped;
  },
});

test('recover a secret save without keeping the value, then bind it on the profile', async ({
  page,
  hive,
}) => {
  const token = randomUUID();
  await page.getByRole('button', { name: 'Access', exact: true }).click();
  await page.getByRole('link', { name: 'Environment secrets', exact: true }).click();
  const secrets = page.getByRole('region', { name: 'Environment secrets' });
  await expect(secrets).toBeVisible();
  await secrets.getByRole('button', { name: 'Add secret' }).click();
  await secrets.getByLabel('Secret name').fill('Developer token');
  await secrets.getByLabel('Secret value').fill(token);
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await dropResponse(page, 'registry', held);
  try {
    await secrets.getByRole('button', { name: 'Save secret' }).click();
    await page.getByRole('link', { name: 'Providers', exact: true }).click();
    await expect(page.getByText(/Saving Environment secrets/)).toBeVisible();
    await page.getByRole('link', { name: 'Return to Environment secrets', exact: true }).click();
    await expect(secrets).toBeVisible();
  } finally {
    release();
  }
  await expect(page.getByRole('button', { name: 'Check operation' })).toBeVisible();
  expect(
    await page.evaluate(
      (marker) => JSON.stringify([localStorage, sessionStorage]).includes(marker),
      token,
    ),
  ).toBe(false);
  await page.getByRole('link', { name: 'Providers', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Check operation' })).toBeVisible();
  await expect(page.getByText(/Confirmed revision/)).toHaveCount(0);
  const operationId = z.uuid().parse(await page.locator('.live-alert-row code').textContent());
  // Retain only the matching commit's identifiers and non-content browser state.
  const commit = z.object({
    uiBuild: z.hash('sha256'),
    requestId: z.uuid(),
    operationId: z.literal(operationId),
    routeFamily: z.literal('/api/registry'),
    // The session renewal shares these IDs but has no HTTP result (status 0).
    status: z.literal(200),
    committed: z.literal(true),
    outcome: z.literal('completed'),
  });
  const commits = async () =>
    (await hive.logs())
      .split('\n')
      .filter((line) => line.includes(operationId) && line.endsWith('}'))
      .flatMap((line) => {
        const record = commit.safeParse(JSON.parse(line) as unknown);
        return record.success ? [record.data] : [];
      });
  await expect.poll(commits).toHaveLength(1);
  const browserState = await captureState(page);
  await page.reload();
  await page.getByRole('button', { name: 'Check operation' }).click();
  await expect(page.getByRole('button', { name: 'Check operation' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Access', exact: true }).click();
  await page.getByRole('link', { name: 'Environment secrets', exact: true }).click();
  await expect(secrets.getByText('Developer token', { exact: true })).toHaveCount(1);
  const records = await commits();
  expect(records).toHaveLength(1);
  await test.info().attach('registry-recovery', {
    contentType: 'application/json',
    body: JSON.stringify({
      run: test.info().testId,
      ...browserState,
      ...records[0],
      recovered: true,
    }),
  });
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
    await page.getByRole('link', { name: 'MCP connections', exact: true }).click();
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
    await page.getByRole('link', { name: 'MCP connections', exact: true }).click();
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
  await page.getByRole('link', { name: 'MCP connections', exact: true }).click();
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

test('Settings groups stay independent and history restores one editor without losing drafts', async ({
  page,
  hive,
}) => {
  await page.setViewportSize({ width: 1280, height: 480 });
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const link = (name: string) => page.getByRole('link', { name, exact: true });
  const draft = page.getByLabel('Provider name', { exact: true });
  await draft.fill('Garden');
  await page.getByLabel('Base URL', { exact: true }).fill('https://gateway.example/v1');
  await page.getByLabel('API key', { exact: true }).fill(randomUUID());
  await button('Save provider').click();
  await expect(button('Replace key')).toBeVisible();
  await expect(
    page.getByRole('combobox', { name: 'Provider', exact: true }).locator('option:checked'),
  ).toHaveText('Garden');
  await draft.fill('Northstar');
  await expect(page.locator('[aria-label="MCP connections"]')).toBeAttached();
  await expect(page.locator('[aria-label="Remote runners"]')).toBeAttached();
  await page.evaluate(() => document.fonts.ready);
  const height = await page.getByRole('main').evaluate((el) => el.scrollHeight);
  // Same fixture, fonts and viewport on 6651555, before separating the editors.
  expect(height).toBeLessThan(1793);
  const position = () =>
    page.evaluate(() =>
      ['.topbar', '.sidebar .nav-item'].map(
        (selector) => document.querySelector(selector)?.getBoundingClientRect().top,
      ),
    );
  const initialPosition = await position();
  const content = page.locator('.sheet-wrap');
  await content.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  expect(await content.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await expect(button('Save provider')).toBeInViewport();
  await expect(button('Remove provider')).toBeInViewport();
  expect(await position()).toEqual(initialPosition);
  await expect(page.locator('.owner-panel:visible')).toHaveCount(1);
  await expect(button('Connections')).toHaveAttribute('aria-expanded', 'true');
  const changes: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST') changes.push(new URL(request.url()).pathname);
  });
  const historySize = () => page.evaluate(() => history.length);
  const initial = await historySize();
  await button('Operations').press('Enter');
  await button('Access').click();
  await expect(link('Providers')).toBeVisible();
  await expect(link('Environment secrets')).toBeVisible();
  await expect(link('Remote runners')).toBeVisible();
  expect(await historySize()).toBe(initial);
  await expect(draft).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Remote runners' })).toHaveCount(0);
  await link('Remote runners').focus();
  await expect(link('Remote runners')).toBeInViewport();
  await link('Remote runners').press('Enter');
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeInViewport();
  await expect(page).toHaveURL(hive.url + '/owner/settings?section=remote-runners');
  await expect(page.getByLabel('Runner name')).toBeVisible();
  await expect(draft).toBeHidden();
  await expect(page.getByText(/Confirmed revision/)).toHaveCount(0);
  const runnerName = page.getByLabel('Runner name');
  await runnerName.fill('Studio');
  await expect(draft).toBeAttached();
  await draft.evaluate((input: HTMLInputElement) => {
    input.focus();
  });
  await expect(runnerName).toBeFocused();
  const sections = button('Settings sections');
  await sections.press('Space');
  await expect(sections).toHaveAttribute('aria-expanded', 'false');
  await expect(link('Remote runners')).toBeHidden();
  await expect(runnerName).toBeVisible();
  await sections.press('Enter');
  await expect(sections).toHaveAttribute('aria-expanded', 'true');
  await expect(link('Remote runners')).toBeVisible();
  await expect(link('Environment secrets')).toBeVisible();
  await expect(link('Providers')).toBeVisible();
  await expect(runnerName).toHaveValue('Studio');
  await expect(page).toHaveURL(hive.url + '/owner/settings?section=remote-runners');
  expect(await historySize()).toBe(initial + 1);
  await expect(page.locator('.owner-panel:visible')).toHaveCount(1);
  await link('Remote runners').click();
  expect(await historySize()).toBe(initial + 1);
  await button('Operations').click();
  await expect(page.getByLabel('Runner name')).toBeVisible();
  await expect(link('Settings')).toHaveAttribute('aria-current', 'page');
  await page.goBack();
  await expect(draft).toHaveValue('Northstar');
  await page.goForward();
  await expect(link('Remote runners')).toHaveAttribute('aria-current', 'page');
  await expect(link('Environment secrets')).toBeVisible();
  await link('Providers').click();
  await expect(draft).toHaveValue('Northstar');
  expect(changes).toEqual([]);
  await page.reload();
  await expect(link('Providers')).toHaveAttribute('aria-current', 'page');
  await expect(draft).toHaveValue('');
});

test.describe('mobile Settings', () => {
  test.use({ hasTouch: true });
  test('Menu stays reachable and shares the expanded branches', async ({ page, hive }) => {
    await expect(page).toHaveURL(hive.url + '/owner/settings');
    for (const width of [768, 390]) {
      await page.setViewportSize({ width, height: 540 });
      const menu = page.getByRole('button', { name: 'Menu', exact: true });
      await page.locator('.sheet-wrap').evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      await expect(menu).toBeInViewport();
      const size = await menu.boundingBox();
      expect(Math.min(size?.width ?? 0, size?.height ?? 0)).toBeGreaterThanOrEqual(44);
      await menu.tap();
      const dialog = page.getByRole('dialog', { name: 'Workspace menu' });
      const close = await dialog.getByRole('button', { name: 'Close menu' }).boundingBox();
      expect(Math.min(close?.width ?? 0, close?.height ?? 0)).toBeGreaterThanOrEqual(44);
      const access = dialog.getByRole('button', { name: 'Access', exact: true });
      if ((await access.getAttribute('aria-expanded')) === 'false') await access.tap();
      await expect(dialog).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(menu).toBeFocused();
      await menu.tap();
      await dialog.getByRole('link', { name: 'Environment secrets' }).tap();
      await expect(dialog).not.toBeVisible();
      await expect(page.getByRole('button', { name: 'Add secret' })).toBeInViewport();
      await menu.tap();
      await dialog.getByRole('link', { name: 'Providers', exact: true }).tap();
      await expect(page.getByLabel('Provider name')).toBeVisible();
      expect(
        await page.locator('.sheet-wrap').evaluate((el) => el.scrollWidth <= el.clientWidth),
      ).toBe(true);
    }
  });
});

test('user navigation animates once, polls stay still and reduced motion takes effect immediately', async ({
  page,
  hive,
}) => {
  await expect(page).toHaveURL(hive.url + '/owner/settings');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.getByLabel('Provider name').waitFor();
  // Observe the animations on the committed view, even when CI is too slow to sample a frame.
  await page.evaluate(() => {
    // The initial workspace fade can still be running when the provider form appears.
    const observed = new Set(document.getAnimations());
    new MutationObserver(() => {
      for (const a of document.getAnimations()) {
        if (!a.id || observed.has(a)) continue;
        observed.add(a);
        if (a.id === 'settings-panel') {
          // Hold the actual transition open until a second navigation supersedes it.
          a.pause();
          a.addEventListener(
            'cancel',
            () => {
              document.body.dataset.interrupted = a.playState;
            },
            { once: true },
          );
        }
        document.body.dataset.animations = (document.body.dataset.animations ?? '') + a.id + ' ';
      }
    }).observe(document.body.querySelector('main') ?? document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['hidden', 'class'],
    });
  });
  const events = () => page.locator('body').getAttribute('data-animations');
  const link = (name: string) => page.getByRole('link', { name, exact: true });
  const chat = link('Root chat');
  const icon = chat.locator('svg');
  async function pointerFeedback(reduced: boolean) {
    const save = page.getByRole('button', { name: 'Save provider', exact: true });
    await checkPointerFeedback(page, save, 1, 0.97, reduced);
    await checkPointerFeedback(page, chat, 1, 0.92, reduced, icon);
  }
  await pointerFeedback(false);
  await link('MCP connections').click();
  await expect.poll(events).toBe('settings-panel ');
  await link('Root chat').click();
  await expect(page.locator('body')).toHaveAttribute('data-interrupted', 'idle');
  await page.getByLabel('Message Root').fill('Keep this draft');
  await link('Settings').click();
  await expect.poll(events).toBe('settings-panel workspace-scene workspace-scene ');
  await page.waitForResponse((r) => r.url().endsWith('/api/root'));
  expect(await events()).toBe('settings-panel workspace-scene workspace-scene ');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await pointerFeedback(true);
  await link('Root chat').click();
  await expect(page.getByLabel('Message Root')).toHaveValue('Keep this draft');
  await link('Settings').click();
  await link('MCP connections').click();
  await expect(page.getByRole('button', { name: 'Add connection' })).toBeVisible();
  expect(await events()).toBe('settings-panel workspace-scene workspace-scene ');
});

test('saving one editor keeps the other draft and confirms only the saved section', async ({
  page,
  hive,
}) => {
  await expect(page).toHaveURL(hive.url + '/owner/settings');
  const link = (name: string) => page.getByRole('link', { name, exact: true });
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await link('MCP connections').click();
  await button('Add connection').click();
  await page.getByLabel('Connection name').fill('Work tools');
  await button('Access').click();
  await link('Environment secrets').click();
  await button('Add secret').click();
  await page.getByLabel('Secret name').fill('Testing');
  await page.getByLabel('Secret value').fill(randomUUID());
  await button('Save secret').click();
  await expect(button('Rotate Testing')).toBeVisible();
  await expect(page.getByText(/Confirmed revision/)).toBeVisible();
  await link('MCP connections').click();
  await expect(page.getByLabel('Connection name')).toHaveValue('Work tools');
  await expect(page.getByText(/Confirmed revision/)).toHaveCount(0);
  await button('Operations').click();
  await link('Scheduled tasks').click();
  await page.getByLabel('Automatically activate clear schedules from chat').check();
  await expect(page.getByText('Schedule preference saved.')).toBeVisible();
});

test('agent profile is a new scene with a stable sidebar selection', async ({ page, hive }) => {
  await expect(page).toHaveURL(hive.url + '/owner/settings');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const agents = page.getByRole('link', { name: 'Agents', exact: true });
  await agents.click();
  await expect
    .poll(() => agents.evaluate((node) => getComputedStyle(node, '::before').animationDuration))
    .toBe('0.19s');
  await page.getByRole('main').evaluate((main) => {
    const animate = main.animate.bind(main);
    main.animate = (frames, options) => {
      const animation = animate(frames, options);
      if (animation.id === 'workspace-scene')
        document.body.dataset.scene = String(animation.effect?.getTiming().duration);
      return animation;
    };
  });
  await page.getByRole('link', { name: 'Rowan', exact: true }).click();
  await expect(page.locator('body')).toHaveAttribute('data-scene', '180');
});

test('a committed secret cannot look cancelled when checked from a profile', async ({
  page,
  hive,
}) => {
  await page.getByRole('button', { name: 'Access', exact: true }).click();
  await page.getByRole('link', { name: 'Environment secrets', exact: true }).click();
  await page.getByRole('button', { name: 'Add secret' }).click();
  await page.getByLabel('Secret name').fill('Workshop');
  await page.getByLabel('Secret value').fill(randomUUID());
  await dropResponse(page, 'registry');
  await page.getByRole('button', { name: 'Save secret' }).click();
  await expect(page.getByRole('button', { name: 'Check operation' })).toBeVisible();
  await page.goto(hive.url + '/owner/agents');
  await page.getByRole('link', { name: 'Rowan', exact: true }).click();
  const editor = page.getByRole('region', { name: 'Agent environment' });
  await editor.getByRole('button', { name: 'Cancel if uncommitted' }).click();
  await expect(editor.getByText(/Environment secrets · Confirmed revision/)).toBeVisible();
  await expect(editor.getByRole('button', { name: 'Check operation' })).toHaveCount(0);
});

test('a new provider save supersedes a recovered profile receipt', async ({ page, hive }) => {
  await page.goto(hive.url + '/owner/agents');
  await page.getByRole('link', { name: 'Rowan', exact: true }).click();
  const editor = page.getByRole('region', { name: 'Agent environment' });
  await editor.getByLabel('Setup script').fill('echo ready');
  await dropResponse(page, 'registry');
  await editor.getByRole('button', { name: 'Save environment' }).click();
  await expect(editor.getByRole('button', { name: 'Check operation' })).toBeVisible();
  await page.goto(hive.url + '/owner/settings');
  await page.getByRole('button', { name: 'Check operation' }).click();
  const receipt = page.getByText(/Confirmed revision/);
  await expect(receipt).toBeVisible();
  await page.getByLabel('Provider name', { exact: true }).fill('Garden');
  await page.getByLabel('Base URL', { exact: true }).fill('https://gateway.example/v1');
  await page.getByLabel('API key', { exact: true }).fill(randomUUID());
  await page.getByRole('button', { name: 'Save provider', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Replace key' })).toBeVisible();
  await expect(receipt).toHaveCount(1);
  await expect(page.locator('.registry .control-notice')).toHaveCount(0);
});
