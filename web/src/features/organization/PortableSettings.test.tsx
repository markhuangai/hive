import { test, expect } from 'vitest';
import { page } from 'vitest/browser';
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
  await page.getByRole('searchbox', { name: 'Search models' }).fill('no match here');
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
  const button = (name: string) => page.getByRole('button', { name, exact: true });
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
