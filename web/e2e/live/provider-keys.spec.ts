import { test, expect } from './service';
import { company } from './workflow';
import { randomUUID } from 'node:crypto';
import { createShared, dropResponse, grant, profile, runtimeTest, settings } from './providers';

test('owner distinguishes provider access from Hive credentials even when the runner is offline', async ({
  page,
  live,
}) => {
  const c = await company(page, live);
  await page.goto(live.url + '/owner/agents/' + c.ids.Ben);
  await expect(page.getByRole('heading', { name: 'Provider settings' })).toBeVisible();
  await expect(page.getByLabel('Saved connection')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Private keys' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add private key' })).toBeDisabled();
});

runtimeTest(
  'named grants, private overrides, rotation receipts and offline revocation persist',
  async ({ page, live, runner }) => {
    const c = await company(page, live);
    await page.goto(live.url);
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const replacement = randomUUID();
    const privateValue = randomUUID();
    const secrets = [runner.key, replacement, privateValue];
    const leaks = (text: string) => secrets.some((secret) => text.includes(secret));
    let exposed = false;
    page.on('request', (request) => {
      if (leaks(request.postData() ?? '')) exposed = true;
    });
    page.on('console', (message) => {
      if (leaks(message.text())) exposed = true;
    });
    await createShared(page, runner);
    const saved = await settings(page, live);
    expect(saved.keys).toMatchObject([{ grants: [], privateOwner: null, version: 1 }]);
    const shared = saved.keys[0];
    if (!shared) throw new Error('Missing shared key');
    await button('Approve Company Claude').click();
    await expect(page.getByText('Approved', { exact: true })).toBeVisible();
    await profile(page, 'Ben');
    await page.getByLabel('Saved connection').selectOption({ label: 'Company Claude' });
    await expect(page.getByLabel('Agent key')).toHaveValue('');
    await expect(button('Save provider settings')).toBeDisabled();
    await page.getByRole('link', { name: 'Settings' }).click();
    await grant(page, 'Rowan');
    await grant(page, 'Ben');
    await profile(page, 'Rowan');
    await page.getByLabel('Saved connection').selectOption({ label: 'Company Claude' });
    await expect(page.getByLabel('Agent key')).toHaveValue('');
    await page.getByLabel('Agent key').selectOption(shared.id);
    await page.getByLabel('Model ID').fill('model-a');
    await expect(page.getByLabel('Thinking level').locator('option')).toHaveCount(1);
    expect(await runner.calls()).toHaveLength(0);
    await button('Look up model support').click();
    await expect(page.getByText('Model metadata received.')).toBeVisible();
    await page.getByLabel('Thinking level').selectOption('high');
    await page.getByLabel('Maximum turns').fill('6');
    await button('Save provider settings').click();
    await expect(page.getByText(/Saved with Company key/)).toBeVisible();
    expect(await runner.calls()).toMatchObject([
      { path: '/gateway/v1/models/model-a', keyMatched: true },
    ]);
    await profile(page, 'Ben');
    await page.getByLabel('Saved connection').selectOption({ label: 'Company Claude' });
    await page.getByLabel('Agent key').selectOption(shared.id);
    await page.getByLabel('Model ID').fill('model-b');
    await page.getByLabel('Time limit').fill('91');
    await page.getByLabel('Estimated spend').fill('1.5');
    await button('Save provider settings').click();
    await expect(page.getByText(/Saved with Company key/)).toBeVisible();
    await live.stop();
    await runner.pause();
    await runner.start();
    await live.start();
    await page.reload();
    const bindings = (await settings(page, live)).bindings;
    expect(bindings.find((binding) => binding.agentId === c.ids.Rowan)).toMatchObject({
      model: 'model-a',
      effort: 'high',
      maxTurns: 6,
      keyId: shared.id,
    });
    expect(bindings.find((binding) => binding.agentId === c.ids.Ben)).toMatchObject({
      model: 'model-b',
      effort: null,
      seconds: 91,
      budget: 1.5,
      keyId: shared.id,
    });

    await button('Add private key').click();
    await page.getByLabel('Key name').fill('Ben only');
    await page.getByLabel('Provider key value').fill(privateValue);
    await button('Save key').click();
    await button('Approve Company Claude').click();
    await expect(page.getByText('Approved', { exact: true })).toBeVisible();
    await page.getByRole('link', { name: 'Settings' }).click();
    await button('Remove Company Claude').click();
    await expect(page.getByRole('alert')).toContainText('An agent uses this connection');
    await button('Remove grant for Ben').click();
    await expect(button('Grant Ben')).toBeVisible();
    await profile(page, 'Ben');
    await expect(page.getByLabel('Agent key')).toHaveValue(shared.id);
    await expect(button('Save provider settings')).toBeDisabled();
    await page.getByLabel('Agent key').selectOption({ label: 'Ben only · Private' });
    await button('Save provider settings').click();
    await expect(page.getByText(/Saved with Ben only/)).toBeVisible();
    await profile(page, 'Rowan');
    await expect(page.getByLabel('Agent key')).toHaveValue(shared.id);
    await expect(page.getByLabel('Agent key').locator('option')).toHaveCount(2);
    await page.getByRole('link', { name: 'Settings' }).click();
    await button('Rotate Company key').click();
    const value = page.getByLabel('Provider key value');
    await value.fill(replacement);
    await dropResponse(page, 'providers');
    await button('Save key').click();
    await expect(button('Check operation')).toBeVisible();
    await expect(value).toHaveValue('');
    await page.getByText('Account', { exact: true }).click();
    await button('Reconnect').click();
    await page.getByText('Account', { exact: true }).click();
    await expect(button('Check operation')).toBeVisible();
    await page.reload();
    await button('Check operation').click();
    await expect(page.getByText('Company key · Version 2')).toBeVisible();
    await expect(button('Check operation')).toHaveCount(0);
    expect((await settings(page, live)).keys.find((key) => key.id === shared.id)).toMatchObject({
      version: 2,
      grants: [c.ids.Rowan],
    });
    await runner.pause();
    await button('Refresh settings').click();
    await expect(button('Rotate Company key')).toBeDisabled();
    await button('Revoke Company key').click();
    await expect(page.getByText('Company key · Version 2 · Revoked')).toBeVisible();
    await runner.start();
    await page.reload();
    await expect(page.getByText('Company key · Version 2 · Revoked')).toBeVisible();
    const read = await (await page.request.get(live.url + '/api/providers')).text();
    expect(read.includes('ciphertext') || leaks(read)).toBe(false);
    expect(leaks(await page.evaluate(() => JSON.stringify([sessionStorage, localStorage])))).toBe(
      false,
    );
    expect(leaks(await live.logs()) || exposed).toBe(false);
    expect(await runner.calls()).toHaveLength(1);
  },
);

runtimeTest(
  'key fields clear when browser validation interrupts submission and on navigation',
  async ({ page, live, runner }) => {
    await company(page, live);
    await page.goto(live.url + '/owner/settings');
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const value = page.getByLabel('Provider key value');
    await button('Add organization key').click();
    await value.fill(runner.key);
    await button('Save key').click();
    expect(
      await value.evaluate((input) => input instanceof HTMLInputElement && input.value === ''),
    ).toBe(true);
    await value.fill(runner.key);
    await page.getByRole('link', { name: 'Agents', exact: true }).click();
    await page.getByRole('link', { name: 'Settings' }).click();
    await button('Add organization key').click();
    expect(
      await value.evaluate((input) => input instanceof HTMLInputElement && input.value === ''),
    ).toBe(true);
    expect((await settings(page, live)).keys).toHaveLength(0);
  },
);

runtimeTest(
  'offline validation rejects a key without locking settings and Reconnect reloads both panels',
  async ({ page, live, runner }) => {
    const c = await company(page, live);
    await page.goto(live.url + '/owner/agents/' + c.ids.Ben);
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const panel = page.getByRole('region', { name: 'Provider settings' });
    const runs = page.getByRole('region', { name: 'Run history' });
    await button('Add private key').click();
    await page.getByLabel('Key name').fill('Private');
    await page.getByLabel('Provider key value').fill(runner.key);
    await runner.pause();
    await button('Save key').click();
    await expect(panel.getByRole('alert')).toContainText('The host relay is offline');
    await expect(button('Check operation')).toHaveCount(0);
    await expect(page.getByLabel('Provider key value')).toHaveValue('');
    await page.getByText('Account', { exact: true }).click();
    await button('Reconnect').click();
    await page.getByText('Account', { exact: true }).click();
    await expect(panel).toContainText('Host relay · Offline');
    await expect(runs).toContainText('Host relay offline');
    await runner.start();
    await page.getByText('Account', { exact: true }).click();
    await button('Reconnect').click();
    await page.getByText('Account', { exact: true }).click();
    await expect(panel).toContainText('Host relay · Online');
    await expect(runs).not.toContainText('Host relay offline');
    expect((await settings(page, live)).keys).toHaveLength(0);
  },
);

runtimeTest(
  'empty Claude support points to the action that can change it',
  async ({ page, live, runner }) => {
    await company(page, live);
    await page.goto(live.url);
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await createShared(page, runner);
    await button('Approve Company Claude').click();
    await grant(page, 'Rowan');
    await button('Model support for Company Claude').click();
    await page.getByLabel('Model ID or alias').fill('declared');
    await button('Save model support').click();
    await expect(page.getByLabel('Model ID or alias')).toHaveCount(0);
    await button('New connection').click();
    await page.getByLabel('Connection name').fill('Other Claude');
    await page.getByLabel('Base URL').fill(runner.url + '/other');
    await button('Save connection').click();
    await expect(button('Edit Other Claude')).toBeVisible();
    await profile(page, 'Rowan');
    await button('Add private key').click();
    await page.getByLabel('Key name').fill('Private');
    await page.getByLabel('Provider key value').fill(randomUUID());
    await button('Save key').click();
    await expect(button('Rotate Private')).toBeVisible();
    const model = page.getByLabel('Model ID', { exact: true });
    const settingsHint = page.getByText(/Set model support for this connection in Settings/);
    const lookupHint = page.getByText(/Use Look up model support to refresh/);
    const selectModel = async () => {
      await page.getByLabel('Saved connection').selectOption({ label: 'Company Claude' });
      await page.getByLabel('Agent key').selectOption({ label: 'Company key · Organization' });
      await model.fill('model-a');
    };
    await selectModel();
    await expect(settingsHint).toBeVisible();
    await model.fill('declared');
    await expect(settingsHint).toBeVisible();
    await model.fill('model-a');
    await runner.script([{ capabilities: null }]);
    await button('Look up model support').click();
    await expect(page.getByText('The provider reported no supported levels.')).toBeVisible();
    await expect(lookupHint).toBeVisible();
    await expect(settingsHint).toHaveCount(0);
    await expect(page.getByLabel('Thinking level').locator('option')).toHaveText([
      'Provider default',
    ]);
    await model.fill('unknown');
    await expect(settingsHint).toBeVisible();
    await model.fill('model-a');
    await expect(lookupHint).toBeVisible();
    await page.getByLabel('Agent key').selectOption({ label: 'Private · Private' });
    await expect(lookupHint).toBeVisible();
    await page.getByLabel('Saved connection').selectOption({ label: 'Other Claude' });
    await model.fill('model-a');
    await expect(settingsHint).toBeVisible();
    await selectModel();
    await expect(lookupHint).toBeVisible();
    await page.reload();
    await selectModel();
    await expect(lookupHint).toBeVisible();
    await expect(settingsHint).toHaveCount(0);
    await runner.script([]);
    await button('Look up model support').click();
    await expect(page.getByText('Model metadata received.')).toBeVisible();
    await model.fill('unknown');
    await model.fill('model-a');
    await expect(page.getByLabel('Thinking level').locator('option')).toHaveCount(6);
    await page.reload();
    await selectModel();
    await expect(lookupHint).toHaveCount(0);
    await expect(settingsHint).toHaveCount(0);
    const level = page.getByLabel('Thinking level');
    await level.selectOption('high');
    await runner.script([{ capabilities: null }]);
    await button('Look up model support').click();
    await expect(lookupHint).toBeVisible();
    await expect(button('Save provider settings')).toBeDisabled();
    await level.selectOption('');
    await page.getByLabel('Agent key').selectOption({ label: 'Private · Private' });
    await page.getByLabel('Agent key').selectOption({ label: 'Company key · Organization' });
    await expect(level.locator('option')).toHaveText(['Provider default']);
    const saved = page.waitForResponse(
      (r) => r.url() === live.url + '/api/providers' && r.request().method() === 'POST',
    );
    await button('Save provider settings').click();
    expect((await saved).status()).toBe(200);
    expect((await settings(page, live)).bindings[0]).toMatchObject({
      model: 'model-a',
      effort: null,
    });
    expect(await runner.calls()).toHaveLength(3);
  },
);

runtimeTest(
  'refresh models uses the chosen key and restores the list on reload',
  async ({ page, live, runner }) => {
    await company(page, live);
    await page.goto(live.url);
    await createShared(page, runner);
    await page.getByRole('button', { name: 'Approve Company Claude' }).click();
    await expect(page.getByText('Approved', { exact: true })).toBeVisible();
    await grant(page, 'Ben');
    const key = (await settings(page, live)).keys[0];
    if (!key) throw new Error('Missing shared key');
    const keyId = key.id;
    await profile(page, 'Ben');
    async function choose() {
      await page.getByLabel('Saved connection').selectOption({ label: 'Company Claude' });
      await page.getByLabel('Agent key').selectOption(keyId);
    }
    await choose();
    await runner.script([{ page: { data: [{ id: 'vendor/agent-model' }], has_more: false } }]);
    const refresh = page.getByRole('button', { name: 'Refresh models', exact: true });
    await expect(refresh).toBeEnabled();
    await refresh.click();
    const option = page.locator('#known-models option[value="vendor/agent-model"]');
    await expect(option).toHaveCount(1);
    await page.reload();
    await choose();
    await expect(option).toHaveCount(1);
    await runner.script([{ status: 503 }]);
    await refresh.click();
    await expect(page.getByText(/Model refresh failed/)).toBeVisible();
    await page.reload();
    await choose();
    await expect(page.getByText(/The relay rejected the request/)).toBeVisible();
    await expect(option).toHaveCount(1);
  },
);

runtimeTest(
  'session secrets are encrypted before storage and scoped in Agent Detail',
  async ({ page, live, runner }) => {
    expect(runner.url).toMatch(/^https:/);
    await company(page, live);
    await page.goto(live.url + '/owner/settings');
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await page.getByLabel('Runner name').fill('Studio');
    await button('Add runner').click();
    await button('Hide credential').click();
    const value = randomUUID();
    let exposed = false;
    page.on('request', (request) => {
      if (request.postData()?.includes(value)) exposed = true;
    });
    await expect(page.getByLabel('Session secret name')).toBeVisible();
    await page.getByLabel('Session secret name').fill('Reporting');
    await page.getByLabel('Session secret value').fill(value);
    await button('Save session secret').click();
    await expect(button('Rotate Reporting')).toBeVisible();
    await profile(page, 'Ben');
    await page
      .getByRole('combobox', { name: 'Session secret', exact: true })
      .selectOption({ label: 'Reporting' });
    await page.getByLabel('Authorized runner').selectOption({ label: 'Studio' });
    await page.getByLabel('Variable name').fill('REPORTING_TOKEN');
    await button('Grant session access').click();
    await expect(button('Remove REPORTING_TOKEN')).toBeVisible();
    await page.reload();
    await button('Remove REPORTING_TOKEN').click();
    await expect(button('Remove REPORTING_TOKEN')).toHaveCount(0);
    expect(exposed).toBe(false);
  },
);
