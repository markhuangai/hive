import { test, expect } from './service';
import { company } from './workflow';
import { createShared, grant, profile, runtimeTest, settings } from './providers';

test('owner saves several named connections per provider and keeps them across restart', async ({
  page,
  live,
}) => {
  await company(page, live);
  await page.goto(live.url);
  const settings = page.getByRole('link', { name: 'Settings' });
  await expect(settings).toBeVisible();
  await settings.click();
  for (const [i, provider] of ['messages', 'responses', 'messages', 'responses'].entries()) {
    await page.getByRole('button', { name: 'New connection' }).click();
    await page.getByLabel('Connection name').fill('Service ' + String(i));
    await page.getByLabel('API protocol').selectOption(provider);
    await page.getByLabel('Base URL').fill('https://example.org/gateway/v1');
    await page.getByRole('button', { name: 'Save connection' }).click();
    await expect(page.getByRole('button', { name: 'Edit Service ' + String(i) })).toBeVisible();
  }
  await live.stop();
  await live.start();
  await page.reload();
  for (const i of [0, 1, 2, 3])
    await expect(page.getByRole('button', { name: 'Edit Service ' + String(i) })).toBeVisible();
  await page.getByRole('button', { name: 'Edit Service 0' }).click();
  await page.getByLabel('Connection name').fill('Renamed');
  await page.getByLabel('Enabled').uncheck();
  await page.getByRole('button', { name: 'Save connection' }).click();
  await expect(page.getByRole('button', { name: 'Edit Renamed' })).toBeVisible();
  await page.getByRole('button', { name: 'Remove Service 3' }).click();
  await expect(page.getByRole('button', { name: 'Edit Service 3' })).toHaveCount(0);
});

test('invalid destinations remain local and stale edits never replace a newer connection', async ({
  page,
  live,
  context,
}) => {
  await company(page, live);
  await page.goto(live.url + '/owner/settings');
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await button('New connection').click();
  await page.getByLabel('Connection name').fill('News');
  const input = page.getByLabel('Base URL');
  let writes = 0;
  page.on('request', (request) => {
    if (request.url().endsWith('/api/providers') && request.method() === 'POST') writes++;
  });
  for (const url of [
    'bad',
    'https:example.org',
    'http://example.org',
    'https://user@example.org',
    'https://example.org?x',
    'https://example.org#frag',
  ]) {
    await input.fill(url);
    await button('Save connection').click();
    await expect(page.getByText(/Enter an HTTPS/)).toBeVisible();
  }
  expect(writes).toBe(0);
  await input.fill('https://example.org/prefix');
  await button('Save connection').click();
  await expect(button('Edit News')).toBeVisible();
  const second = await context.newPage();
  await second.goto(page.url());
  await second.getByRole('button', { name: 'Edit News' }).click();
  await second.getByLabel('Connection name').fill('Outdated');
  await button('Edit News').click();
  await page.getByLabel('Connection name').fill('New name');
  await button('Save connection').click();
  await expect(button('Edit New name')).toBeVisible();
  await second.getByRole('button', { name: 'Save connection' }).click();
  await expect(second.getByRole('alert')).toContainText('Settings changed elsewhere');
  await second.getByRole('button', { name: 'Refresh settings' }).click();
  await expect(second.getByRole('button', { name: 'Edit New name' })).toBeVisible();
  await second.getByRole('link', { name: 'Organization keys' }).click();
  await second.getByRole('link', { name: 'Return to Connections', exact: true }).click();
  await expect(second.getByLabel('Connection name')).toHaveValue('Outdated');
  await second.getByRole('button', { name: 'Discard draft' }).click();
  await second.getByRole('link', { name: 'Organization keys' }).click();
  await expect(
    second.getByRole('link', { name: 'Return to Connections', exact: true }),
  ).toHaveCount(0);
  await second.close();

  await button('Edit New name').click();
  await page.getByLabel('Connection name').fill('Never sent');
  await page.route('**/api/providers', (route) => route.abort('failed'), { times: 1 });
  await button('Save connection').click();
  await button('Check operation').click();
  await expect(button('Cancel if uncommitted')).toBeVisible();
  await button('Cancel if uncommitted').click();
  await expect(page.getByRole('alert')).toContainText('Hive cancelled');
  await page.reload();
  await expect(button('Edit New name')).toBeVisible();
});

runtimeTest(
  'renames preserve pinned choices while a changed destination invalidates approval and model support',
  async ({ page, live, runner }) => {
    await company(page, live);
    await page.goto(live.url);
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const base = runner.url + '/openai/v1';
    await createShared(page, runner);
    await grant(page, 'Rowan');
    await page.getByRole('link', { name: 'Connections', exact: true }).click();
    await button('New connection').click();
    await page.getByLabel('Connection name').fill('Planning');
    await page.getByLabel('API protocol').selectOption('responses');
    await page.getByLabel('Base URL').fill(base);
    await page.getByLabel('Shared key').selectOption({ label: 'Company key' });
    await button('Save connection').click();
    await button('Model support for Planning').click();
    await page.getByLabel('Model ID or alias').fill('planning-model');
    await page.getByLabel('none', { exact: true }).check();
    await button('Save model support').click();
    await expect(page.getByLabel('Model ID or alias')).toHaveCount(0);
    await page.getByRole('link', { name: 'Organization keys', exact: true }).click();
    await button('Approve Planning').click();
    await expect(page.getByText('Approved', { exact: true })).toBeVisible();
    await profile(page, 'Rowan');
    await page.getByLabel('CLI harness').selectOption('codex');
    await page.getByLabel('Saved connection').selectOption({ label: 'Planning' });
    await page.getByLabel('Agent key').selectOption({ label: 'Company key · Organization' });
    await page.getByLabel('Model ID').fill('planning-model');
    await expect(button('Look up model support')).toHaveCount(0);
    await page.getByLabel('Thinking level').selectOption('none');
    await page.getByLabel('Enable automation').check();
    await button('Save provider settings').click();
    await expect(page.getByText('Automation enabled', { exact: true })).toBeVisible();
    await page.getByLabel('Model ID').fill('another-model');
    await expect(page.getByLabel('Enable automation')).not.toBeChecked();
    await page.getByLabel('Model ID').fill('planning-model');
    await expect(page.getByLabel('Enable automation')).not.toBeChecked();
    const binding = (await settings(page, live)).bindings[0];
    if (!binding) throw new Error('Missing saved binding');
    expect(binding).toMatchObject({
      model: 'planning-model',
      effort: 'none',
      reason: null,
    });
    await page.getByRole('link', { name: 'Settings' }).click();
    await button('Edit Planning').click();
    await page.getByLabel('Connection name').fill('Analysis');
    await page.getByLabel('Shared key').selectOption('');
    await button('Save connection').click();
    await expect(button('Edit Analysis')).toBeVisible();
    expect((await settings(page, live)).bindings[0]).toEqual(binding);
    await button('Model support for Analysis').click();
    await page.getByLabel('Model ID or alias').fill(binding.model);
    await page.getByLabel('none', { exact: true }).uncheck();
    await button('Save model support').click();
    await expect(page.getByLabel('Model ID or alias')).toHaveCount(0);
    await profile(page, 'Rowan');
    await expect(page.getByLabel('Estimated spend (USD)')).toHaveCount(0);
    await expect(page.getByLabel('Thinking level')).toHaveValue('none');
    await expect(button('Save provider settings')).toBeEnabled();
    await runner.script([{ text: 'Hi' }]);
    await button('Test').click();
    await expect(page.getByText('Provider replied.')).toBeVisible();
    expect(await runner.calls()).toMatchObject([
      {
        path: '/openai/v1/responses',
        keyMatched: true,
        tools: [],
        model: binding.model,
        effort: 'none',
        greeting: true,
      },
    ]);
    await button('Save provider settings').click();
    await expect(page.getByText(/Confirmed revision/)).toBeVisible();
    expect((await settings(page, live)).bindings[0]).toMatchObject({
      effort: 'none',
      reason: null,
    });
    await page.getByRole('link', { name: 'Settings' }).click();
    for (const url of [base + '/new', base]) {
      await button('Edit Analysis').click();
      await page.getByLabel('Base URL').fill(url);
      await button('Save connection').click();
      await page.getByRole('link', { name: 'Organization keys', exact: true }).click();
      await expect(button('Approve Analysis')).toBeVisible();
      expect((await settings(page, live)).bindings[0]?.reason).toBe('destination-unapproved');
      await button('Approve Analysis').click();
      await expect(page.getByText('Approved', { exact: true })).toBeVisible();
      await page.getByRole('link', { name: 'Connections', exact: true }).click();
    }
    await profile(page, 'Rowan');
    await expect(page.getByLabel('Agent key')).toHaveValue('');
    await page.getByLabel('Agent key').selectOption(binding.keyId);
    await expect(page.getByLabel('Model ID')).toHaveValue(binding.model);
    await expect(page.getByLabel('Thinking level')).toHaveValue('');
    await expect(page.getByLabel('Thinking level').locator('option')).toHaveCount(7);
    await button('Save provider settings').click();
    await expect(page.getByText(/Confirmed revision/)).toBeVisible();
    expect((await settings(page, live)).bindings[0]).toMatchObject({
      effort: null,
      reason: 'automation-off',
    });
    expect(await runner.calls()).toHaveLength(1);
  },
);

test('native API protocol shows the effective destination and filters harnesses', async ({
  page,
  live,
}) => {
  await company(page, live);
  await page.goto(live.url + '/owner/settings');
  await page.getByRole('button', { name: 'New connection' }).click();
  await page.getByLabel('Connection name').fill('Gateway');
  await page.getByLabel('API protocol').selectOption('responses');
  await page.getByLabel('Base URL').fill('https://example.org/custom/v1');
  await expect(page.getByText('https://example.org/custom/v1/responses')).toBeVisible();
  await page.getByRole('button', { name: 'Save connection' }).click();
  await expect(page.getByRole('button', { name: 'Edit Gateway' })).toBeVisible();
  await profile(page, 'Ben');
  const options = page.getByLabel('Saved connection').locator('option');
  await expect(options.filter({ hasText: 'Gateway' })).toHaveCount(0);
  await page.getByLabel('CLI harness').selectOption('codex');
  await expect(options.filter({ hasText: 'Gateway' })).toHaveCount(1);
});

runtimeTest(
  'a relay agent tests an unsaved level and saves it even after rejection',
  async ({ page, live, runner }) => {
    runtimeTest.setTimeout(50_000);
    await company(page, live);
    await page.goto(live.url);
    await createShared(page, runner);
    await page.getByRole('button', { name: 'Approve Company Claude' }).click();
    await grant(page, 'Ben');
    await profile(page, 'Ben');
    await page.getByLabel('Saved connection').selectOption({ label: 'Company Claude' });
    await page.getByLabel('Agent key').selectOption({ label: 'Company key · Organization' });
    await page.getByLabel('Model ID').fill('opc');
    const level = page.getByLabel('Thinking level');
    await expect(level.locator('option:enabled')).toHaveCount(6);
    await level.selectOption('max');
    const before = await settings(page, live);
    const check = page.getByRole('button', { name: 'Test', exact: true });
    await runner.script([
      { text: 'Hello' },
      { status: 400, param: 'output_config.effort' },
      { text: '' },
      { stall: true },
    ]);
    await check.click();
    await expect(page.getByText('Provider replied.')).toBeVisible();
    await level.selectOption('low');
    await expect(page.getByText('Provider replied.')).toHaveCount(0);
    await check.click();
    await expect(page.getByText(/provider rejected the thinking setting/i)).toBeVisible();
    await check.click();
    await expect(page.getByText(/no text reply/i)).toBeVisible();
    await check.click();
    await expect(page.getByText(/provider test timed out/i)).toBeVisible({ timeout: 20_000 });
    expect(await runner.calls()).toMatchObject(
      ['max', 'low', 'low', 'low'].map((effort) => ({
        path: '/gateway/v1/messages',
        model: 'opc',
        effort,
        greeting: true,
        keyMatched: true,
        tools: [],
      })),
    );
    expect(await settings(page, live)).toEqual(before);
    await page.getByRole('button', { name: 'Save provider settings' }).click();
    await expect(page.getByText(/Saved with Company key/)).toBeVisible();
    await page.reload();
    await expect(level).toHaveValue('low');
  },
);
