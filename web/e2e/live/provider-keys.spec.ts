import { test, expect } from './service';
import { company } from './workflow';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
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
    await page.getByRole('link', { name: 'Organization keys', exact: true }).click();
    await grant(page, 'Rowan');
    await grant(page, 'Ben');
    await profile(page, 'Rowan');
    await page.getByLabel('Saved connection').selectOption({ label: 'Company Claude' });
    await expect(page.getByLabel('Agent key')).toHaveValue('');
    await page.getByLabel('Agent key').selectOption(shared.id);
    await page.getByLabel('Model ID').fill('model-a');
    await expect(page.getByLabel('Thinking level').locator('option')).toHaveCount(6);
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
    await page.getByRole('link', { name: 'Organization keys', exact: true }).click();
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
    await page.getByRole('link', { name: 'Organization keys', exact: true }).click();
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
    await page.getByRole('link', { name: 'Organization keys', exact: true }).click();
    await button('Add organization key').click();
    await value.fill(runner.key);
    await button('Save key').click();
    expect(
      await value.evaluate((input) => input instanceof HTMLInputElement && input.value === ''),
    ).toBe(true);
    await value.fill(runner.key);
    await page.getByRole('link', { name: 'Agents', exact: true }).click();
    await page.getByRole('link', { name: 'Settings' }).click();
    await page.getByRole('link', { name: 'Organization keys', exact: true }).click();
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
    await page.clock.install();
    await page.goto(live.url + '/owner/agents/' + c.ids.Ben);
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const panel = page.getByRole('region', { name: 'Provider settings' });
    const runs = page.getByRole('region', { name: 'Run history' });
    const account = page.getByText('Account', { exact: true });
    const runtimePath = '/api/runtime?' + new URLSearchParams({ agentId: c.ids.Ben }).toString();
    const before = await settings(page, live);
    await expect(panel).toContainText('Host relay · Online');
    await page.getByRole('tab', { name: 'Run history' }).click();
    await expect(runs).toContainText('No provider is configured.');
    await page.getByRole('tab', { name: 'Overview' }).click();
    await button('Add private key').click();
    await page.getByLabel('Key name').fill('Private');
    await page.getByLabel('Provider key value').fill(runner.key);
    await runner.pause();
    await button('Save key').click();
    await expect(panel.getByRole('alert')).toContainText('The host relay is offline');
    await expect(button('Check operation')).toHaveCount(0);
    await expect(page.getByLabel('Provider key value')).toHaveValue('');

    await page.getByRole('tab', { name: 'Run history' }).click();
    // Suspend periodic status reads so only the owner's Reconnect can satisfy both fresh reads.
    await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1_000);
    const readOnReconnect = async (path: string) => {
      const request = await page.waitForRequest(
        (r) => r.method() === 'GET' && r.url() === live.url + path,
      );
      const response = await request.response();
      if (!response) throw new Error('Missing Reconnect response for ' + path);
      expect(response.status(), path).toBe(200);
      return (await response.json()) as unknown;
    };
    const reconnect = async (runnerAvailable: boolean) => {
      await account.press('Enter');
      const ownerId = await page.getByTestId('owner-id').textContent();
      expect(ownerId).toBeTruthy();
      const [session, credential, providers, runtime] = await Promise.all([
        readOnReconnect('/api/session'),
        readOnReconnect('/api/credential'),
        readOnReconnect('/api/providers'),
        readOnReconnect(runtimePath),
        button('Reconnect').press('Enter'),
      ]);
      expect(session).toMatchObject({ status: 'authenticated', ownerId });
      expect(credential).toMatchObject({ credential: null });
      expect(providers).toMatchObject({ runnerAvailable, revision: before.revision, keys: [] });
      expect(runtime).toMatchObject({
        runnerAvailable,
        readiness: { status: 'unconfigured', nextAction: 'save-provider' },
        attempts: [],
      });
      await expect(page.getByText('State confirmed by Hive.', { exact: true })).toBeVisible();
      await expect(page.locator('[aria-label="Provider settings"]')).toContainText(
        runnerAvailable ? 'Host relay · Online' : 'Host relay · Offline',
      );
      await expect(runs).toContainText('No provider is configured.');
      await expect(runs).toContainText('Next: Save a provider and model.');
      await expect(runs).not.toContainText(/host relay (?:is )?offline/iu);
      await account.press('Enter');
    };
    await reconnect(false);
    await runner.start();
    await reconnect(true);
    await page.getByRole('tab', { name: 'Overview' }).click();
    await expect(panel.getByRole('button', { name: 'Save key', exact: true })).toBeEnabled();
    await page.clock.resume();
    expect((await settings(page, live)).keys).toHaveLength(0);
  },
);

runtimeTest(
  'Claude support remains advisory and scoped to the selected destination and key',
  async ({ page, live, runner }) => {
    const c = await company(page, live);
    await page.goto(live.url);
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await createShared(page, runner);
    await button('Approve Company Claude').click();
    await grant(page, 'Rowan');
    await page.getByRole('link', { name: 'Connections', exact: true }).click();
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
    const privateValue = randomUUID();
    const privateKeys = page.getByRole('region', { name: 'Private keys' });
    await button('Add private key').click();
    await page.getByLabel('Key name').fill('Private');
    await page.getByLabel('Provider key value').fill(privateValue);
    await button('Save key').click();
    await expect(button('Rotate Private')).toBeVisible();
    await privateKeys.getByRole('button', { name: 'Approve Company Claude', exact: true }).click();
    await expect(privateKeys.getByText('Approved', { exact: true })).toBeVisible();

    const catalog = await settings(page, live);
    const connection = catalog.connections.find((item) => item.name === 'Company Claude');
    const shared = catalog.keys.find(
      (item) => item.name === 'Company key' && item.privateOwner === null,
    );
    const personal = catalog.keys.find(
      (item) => item.name === 'Private' && item.privateOwner === c.ids.Rowan,
    );
    if (!connection || !shared || !personal) throw new Error('Missing scoped provider fixtures');
    const connectionId = connection.id;
    const key = page.getByLabel('Agent key');
    const model = page.getByLabel('Model ID', { exact: true });
    const level = page.getByLabel('Thinking level');
    const options = level.locator('option');
    const allLevels = ['Provider default', 'Low', 'Medium', 'High', 'Extra high', 'Max'];
    const settingsHint = page.getByText(/Model support in Settings/);
    const lookupHint = page.getByText(/Provider reports · No levels listed/);
    const noSupport = page.getByText('The provider reported no supported levels.');
    const lookup = button('Look up model support');
    const wireCall = { path: '/gateway/v1/models/model-a', keyMatched: true };
    const selectModel = async () => {
      await page.getByLabel('Saved connection').selectOption(connectionId);
      await key.selectOption(shared.id);
      await model.fill('model-a');
    };
    const lookUpWith = async (keyId: string) => {
      const [response] = await Promise.all([
        page.waitForResponse(
          (r) => r.url() === live.url + '/api/providers/model' && r.request().method() === 'POST',
        ),
        lookup.click(),
      ]);
      expect(response.status()).toBe(200);
      const scope = z.strictObject({
        agentId: z.literal(c.ids.Rowan),
        connectionId: z.literal(connectionId),
        keyId: z.literal(keyId),
        model: z.literal('model-a'),
      });
      expect(scope.safeParse(response.request().postDataJSON() as unknown).success).toBe(true);
    };
    await selectModel();
    await expect(settingsHint).toBeVisible();
    await model.fill('declared');
    await expect(settingsHint).toBeVisible();
    await model.fill('model-a');
    await runner.script([{ capabilities: null }]);
    await lookUpWith(shared.id);
    await expect(noSupport).toBeVisible();
    await expect(lookupHint).toBeVisible();
    await expect(settingsHint).toHaveCount(0);
    await expect(options).toHaveText(allLevels);
    await model.fill('unknown');
    await expect(settingsHint).toBeVisible();
    await model.fill('model-a');
    await expect(lookupHint).toBeVisible();
    await key.selectOption(personal.id);
    await expect(lookup).toBeEnabled();
    await expect(settingsHint).toBeVisible();
    await expect(lookupHint).toHaveCount(0);
    await expect(noSupport).toHaveCount(0);
    await expect(options).toHaveText(allLevels);
    expect(await runner.calls()).toMatchObject([wireCall]);
    await page.getByLabel('Saved connection').selectOption({ label: 'Other Claude' });
    await model.fill('model-a');
    await expect(settingsHint).toBeVisible();
    await selectModel();
    await expect(lookupHint).toBeVisible();
    await page.reload();
    await selectModel();
    await expect(lookupHint).toBeVisible();
    await expect(settingsHint).toHaveCount(0);

    // The catalog's saved support belongs to the destination. A draft lookup belongs to its key.
    await key.selectOption(personal.id);
    await runner.expectKey(privateValue);
    await runner.script([]);
    await lookUpWith(personal.id);
    await expect(options).toHaveText(allLevels);
    expect(await runner.calls()).toMatchObject([wireCall, wireCall]);
    await key.selectOption(shared.id);
    await expect(lookupHint).toBeVisible();
    await expect(options).toHaveText(allLevels);
    await key.selectOption(personal.id);
    await expect(options).toHaveText(allLevels);
    await key.selectOption(shared.id);

    await runner.expectKey(runner.key);
    await runner.script([]);
    await lookUpWith(shared.id);
    await expect(page.getByText('Model metadata received.')).toBeVisible();
    await model.fill('unknown');
    await model.fill('model-a');
    await expect(options).toHaveText(allLevels);
    await page.reload();
    await selectModel();
    await expect(lookupHint).toHaveCount(0);
    await expect(settingsHint).toHaveCount(0);
    await level.selectOption('high');
    await runner.script([{ capabilities: null }]);
    await lookUpWith(shared.id);
    await expect(lookupHint).toBeVisible();
    await expect(level).toHaveValue('high');
    await expect(button('Save provider settings')).toBeEnabled();
    await key.selectOption(personal.id);
    await expect(options).toHaveText(allLevels);
    await key.selectOption(shared.id);
    await expect(options).toHaveText(allLevels);
    const saved = page.waitForResponse(
      (r) => r.url() === live.url + '/api/providers' && r.request().method() === 'POST',
    );
    await button('Save provider settings').click();
    expect((await saved).status()).toBe(200);
    expect((await settings(page, live)).bindings[0]).toMatchObject({
      agentId: c.ids.Rowan,
      connectionId,
      keyId: shared.id,
      model: 'model-a',
      effort: null,
    });
    expect(await runner.calls()).toMatchObject([wireCall, wireCall, wireCall, wireCall]);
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
    await page.getByRole('link', { name: 'Remote runners', exact: true }).click();
    await page.getByLabel('Runner name').fill('Studio');
    await button('Add runner').click();
    await button('Hide credential').click();
    const value = randomUUID();
    let exposed = false;
    page.on('request', (request) => {
      if (request.postData()?.includes(value)) exposed = true;
    });
    await page.getByRole('link', { name: 'Session secrets', exact: true }).click();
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
