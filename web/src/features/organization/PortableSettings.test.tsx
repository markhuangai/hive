import { test, expect } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-react';
import { PortableSettings } from './PortableSettings';
import { AgentSchema } from '../agents/agent';
import { CatalogSchema, type ProviderChange } from '../../live/providers';

const id = crypto.randomUUID(),
  other = crypto.randomUUID();
const agent = AgentSchema.parse({
  kind: 'manager',
  managerId: null,
  name: 'Rowan',
  role: '',
  responsibilities: '',
  createdAt: new Date().toISOString(),
  id: 'agent-' + id,
  companyId: 'company-' + id,
});
const catalog = CatalogSchema.parse({
  companyId: agent.companyId,
  revision: 1,
  portable: true,
  vaultId: 'a'.repeat(32),
  publicKey: null,
  recoveryKeyId: null,
  paused: false,
  runnerAvailable: false,
  keys: [],
  bindings: [],
  prices: [],
  connections: [id, other].map((value, i) => ({
    name: i ? 'Other' : 'Studio',
    id: value,
    provider: 'claude',
    protocol: 'messages',
    baseUrl: 'https://example.org',
    enabled: true,
    revision: 1,
    destinationRevision: 1,
    sharedKeyId: null,
  })),
  configured: [id, other].map((value) => ({
    id: value,
    auth: 'x-api-key',
    allowedModels: ['Model.A', 'Old'],
    models: ['Model.A', 'Model.B'],
  })),
  capabilities: [
    {
      connectionId: id,
      destinationRevision: 1,
      model: 'Model.A',
      levels: ['high'],
      verified: true,
    },
  ],
});
const field = (name: string) => page.getByLabelText(name, { exact: true });
const button = (name: string) => page.getByRole('button', { name, exact: true });
const combo = (name: string) => page.getByRole('combobox', { name, exact: true });
const localBase = 'http://127.0.0.1:1/fixture/v1';

async function openEditor() {
  const observed: { submissions: ProviderChange[]; refreshes: number } = {
    submissions: [],
    refreshes: 0,
  };
  await render(
    <PortableSettings
      catalog={{
        ...catalog,
        connections: catalog.connections.map((entry) => ({ ...entry, baseUrl: localBase })),
      }}
      agent={undefined}
      save={(change) => {
        observed.submissions.push(change);
        return Promise.resolve(false);
      }}
      refresh={() => {
        observed.refreshes++;
      }}
    />,
  );
  return observed;
}

test('agent selection uses exact allowed models, resets stale choices and requires paid opt-in', async () => {
  const changes: ProviderChange[] = [];
  await render(
    <PortableSettings
      catalog={catalog}
      agent={agent}
      save={(change) => {
        changes.push(change);
        return Promise.resolve(true);
      }}
      refresh={() => {}}
    />,
  );
  await page.getByRole('combobox', { name: 'Provider', exact: true }).selectOptions('Studio');
  await expect.element(page.getByRole('option', { name: 'Old' })).not.toBeInTheDocument();
  await expect.element(page.getByRole('option', { name: 'Model.B' })).not.toBeInTheDocument();
  await page.getByRole('combobox', { name: 'Model', exact: true }).selectOptions('Model.A');
  await page.getByRole('combobox', { name: 'Thinking level', exact: true }).selectOptions('high');
  await expect.element(page.getByText(/Set spending limits/u)).toBeVisible();
  await field('Enable paid automation').click();
  await page.getByRole('button', { name: 'Save automation' }).click();
  expect(changes).toEqual([
    {
      kind: 'direct',
      agentId: agent.id,
      connectionId: id,
      model: 'Model.A',
      effort: 'high',
      maxTurns: 10,
      seconds: 300,
      enabled: true,
    },
  ]);
  await page.getByRole('combobox', { name: 'Provider', exact: true }).selectOptions('Other');
  await expect.element(field('Enable paid automation')).not.toBeChecked();
  await expect.element(page.getByRole('combobox', { name: 'Model', exact: true })).toHaveValue('');
  await expect
    .element(page.getByRole('combobox', { name: 'Thinking level', exact: true }))
    .toHaveValue('');
});
test('filtering keeps picks and auth-only edits can leave the stored key unchanged', async () => {
  const changes: ProviderChange[] = [];
  await render(
    <PortableSettings
      catalog={catalog}
      agent={undefined}
      save={(change) => {
        changes.push(change);
        return Promise.resolve(true);
      }}
      refresh={() => {}}
    />,
  );
  await page.getByRole('combobox', { name: 'Provider', exact: true }).selectOptions('Studio');
  const unavailable = page.getByRole('group', { name: 'Unlisted selections' });
  await expect.element(unavailable.getByText('Unavailable in this list')).toBeVisible();
  await expect.element(unavailable.getByRole('checkbox', { name: 'Old' })).toBeChecked();
  await field('Model.B').click();
  const search = page.getByRole('searchbox', { name: 'Search models' });
  await search.fill('  mOdEl.B  ');
  await expect.element(field('Model.B')).toBeChecked();
  await expect.element(field('Model.A')).not.toBeInTheDocument();
  await expect.element(search).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  expect(changes).toHaveLength(0);
  await search.fill('no match here');
  await expect.element(page.getByText('No models match your search.')).toBeVisible();
  await expect.element(page.getByText('3 selected · 2 available')).toBeVisible();
  await page.getByRole('combobox', { name: 'Authentication', exact: true }).selectOptions('bearer');
  await page.getByRole('button', { name: 'Save provider' }).click();
  expect(changes[0]).toMatchObject({
    kind: 'file',
    auth: 'bearer',
    allowedModels: ['Model.A', 'Old', 'Model.B'],
  });
  expect(changes[0]).not.toHaveProperty('apiKey');
});

test('destination edits and provider switching clear the typed key and stale access choices', async () => {
  await render(
    <PortableSettings
      catalog={catalog}
      agent={undefined}
      save={() => Promise.resolve(false)}
      refresh={() => {}}
    />,
  );
  const provider = page.getByRole('combobox', { name: 'Provider', exact: true });
  const apiKey = field('API key');
  await provider.selectOptions('Studio');
  await apiKey.fill('synthetic-local-key');
  await field('Base URL').fill('http://127.0.0.1:21300/prefix');
  await expect.element(apiKey).toHaveValue('');
  await expect.element(page.getByRole('checkbox', { name: 'Model.A' })).not.toBeInTheDocument();
  await expect.element(page.getByText(/HTTP sends API keys, prompts and responses/u)).toBeVisible();
  await page.getByRole('button', { name: 'Load models', exact: true }).click();
  await expect
    .element(page.getByRole('alert'))
    .toHaveTextContent('Enter the API key for this URL and protocol.');
  await apiKey.fill('another-synthetic-local-key');
  await provider.selectOptions('Other');
  await expect.element(apiKey).toHaveValue('');
  await expect.element(field('Base URL')).toHaveValue('https://example.org');
});

test('a denied provider can be removed explicitly without re-enabling it', async () => {
  const changes: ProviderChange[] = [];
  await render(
    <PortableSettings
      catalog={{
        ...catalog,
        connections: catalog.connections.map((c) => ({ ...c, enabled: c.id !== id })),
      }}
      agent={undefined}
      save={(change) => {
        changes.push(change);
        return Promise.resolve(true);
      }}
      refresh={() => {}}
    />,
  );
  await page
    .getByRole('combobox', { name: 'Provider', exact: true })
    .selectOptions('Studio (disabled during recovery)');
  await expect.element(button('Load models')).not.toBeInTheDocument();
  await expect.element(button('Save provider')).not.toBeInTheDocument();
  await button('Remove provider').click();
  await button('Cancel').click();
  expect(changes).toEqual([]);
  await button('Remove provider').click();
  await button('Confirm removal').click();
  expect(changes).toEqual([{ kind: 'file', removeId: id }]);
});

test('a new Responses provider validates both actions and can be submitted without a loaded list', async () => {
  const observed = await openEditor();
  const key = crypto.randomUUID();
  const alert = page.getByRole('alert');
  await field('Provider name').fill('Local gateway');
  await field('Base URL').fill(localBase + '?unexpected=1');
  await field('API key').fill(key);
  await button('Save provider').click();
  await expect
    .element(alert)
    .toHaveTextContent(
      'Enter an explicit HTTP or HTTPS base URL without credentials, a query or a fragment.',
    );
  expect(observed.submissions.length).toBe(0);

  await field('Base URL').fill(localBase);
  await field('API key').fill(key);
  await combo('Protocol').selectOptions('responses');
  await expect.element(field('API key')).toHaveValue('');
  await expect.element(combo('Authentication')).toHaveValue('bearer');
  await expect.element(page.getByText(localBase + '/models', { exact: true })).toBeVisible();
  await field('API key').fill('not a valid key');
  await button('Load models').click();
  await expect
    .element(alert)
    .toHaveTextContent('Enter an API key with up to 8,192 printable characters and no spaces.');

  await field('API key').fill(key);
  await expect.element(page.getByRole('status')).toHaveTextContent('No list loaded.');
  await button('Save provider').click();
  expect(observed.submissions.length).toBe(1);
  const [submitted] = observed.submissions;
  if (submitted?.kind !== 'file' || !('allowedModels' in submitted))
    throw new Error('Expected the provider form submission');
  const { apiKey, ...provider } = submitted;
  expect(apiKey === key, 'the submitted key must be the one entered for Responses').toBe(true);
  expect(provider).toEqual({
    kind: 'file',
    id: null,
    name: 'Local gateway',
    baseUrl: localBase,
    auth: 'bearer',
    protocol: 'responses',
    allowedModels: [],
  });
});

test('signed-out discovery labels prior saved results but never reuses them for a rejected draft', async () => {
  const observed = await openEditor();
  const load = button('Load models');
  const status = page.getByRole('status');
  const alert = page.getByRole('alert');
  await combo('Provider').selectOptions('Studio');
  await load.click();
  await expect.element(alert).toHaveTextContent('Sign in again to manage provider settings.');
  await expect.element(status).toHaveTextContent('Previous results · 2 models');
  await expect.element(field('Model.A')).toBeChecked();
  await field('Old').click();
  await expect.element(field('Old')).not.toBeInTheDocument();
  await expect.element(page.getByText('1 selected · 2 available')).toBeVisible();
  await expect.element(button('Reload saved settings')).not.toBeInTheDocument();

  const key = crypto.randomUUID();
  await field('API key').fill(key);
  await load.click();
  await expect.element(alert).toHaveTextContent('Sign in again to manage provider settings.');
  await expect.element(status).toHaveTextContent('No list loaded.');
  await expect.element(field('Model.A')).not.toBeInTheDocument();
  await expect.element(page.getByText('0 selected · No list loaded')).toBeVisible();
  const password = document.querySelector<HTMLInputElement>('input[name="apiKey"]');
  expect(password?.value === key, 'a rejected preview must preserve its input').toBe(true);
  await expect.element(button('Save provider')).toBeEnabled();
  expect(observed.refreshes).toBe(0);
  expect(observed.submissions.length).toBe(0);
});

test('an unsettled operation leaves a draft editable but locks an unconfirmed saved refresh', async () => {
  const pending = 'hive.pending-owner-credential-mint';
  expect(sessionStorage.getItem(pending)).toBeNull();
  const record = JSON.stringify({ subject: 'owner', operationId: crypto.randomUUID() });
  sessionStorage.setItem(pending, record);
  try {
    const observed = await openEditor();
    const load = button('Load models');
    const alert = page.getByRole('alert');
    await combo('Provider').selectOptions('Studio');
    await combo('Authentication').selectOptions('bearer');
    await load.click();
    await expect
      .element(alert)
      .toHaveTextContent('Use Reconnect to check the previous change first.');
    await expect.element(load).toBeEnabled();
    await expect.element(button('Reload saved settings')).not.toBeInTheDocument();

    await combo('Authentication').selectOptions('x-api-key');
    await load.click();
    await expect
      .element(alert)
      .toHaveTextContent(
        'Use Reconnect to check the previous change first. Hive could not confirm whether the saved catalog changed.',
      );
    await expect.element(button('Reload saved settings')).toBeEnabled();
    await expect.element(load).toBeDisabled();
    await expect.element(button('Save provider')).toBeDisabled();
    await expect.element(button('Remove provider')).toBeDisabled();
    await expect.element(combo('Provider')).toBeDisabled();
    await expect.element(field('Model.A')).toBeChecked();
    await expect.element(field('Model.A')).toBeDisabled();
    expect(observed.refreshes).toBe(0);
    expect(observed.submissions.length).toBe(0);
    expect(sessionStorage.getItem(pending)).toBe(record);
  } finally {
    sessionStorage.removeItem(pending);
  }
});
