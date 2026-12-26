import { test, expect, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-react';
import { PortableSettings } from './PortableSettings';
import { AgentSchema } from '../agents/agent';
import { ProviderForm } from '../agents/ProviderForm';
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
      source: 'provider',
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

test('agent selection uses exact allowed models, resets stale choices and enables only on Save', async () => {
  const changes: ProviderChange[] = [];
  await render(
    <PortableSettings
      catalog={{
        ...catalog,
        connections: catalog.connections.map((c) =>
          c.id === id ? { ...c, baseUrl: localBase } : c,
        ),
      }}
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
  const cleartext = page.getByText(/HTTP sends API keys, prompts and responses/u);
  await expect.element(cleartext).toBeVisible();
  await expect.element(button('Test')).toBeEnabled();
  await page.getByRole('combobox', { name: 'Thinking level', exact: true }).selectOptions('high');
  await expect.element(page.getByText(/Set spending limits/u)).toBeVisible();
  await expect.element(field('Enable paid automation')).not.toBeInTheDocument();
  expect(changes).toHaveLength(0);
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
    },
  ]);
  await page.getByRole('combobox', { name: 'Provider', exact: true }).selectOptions('Other');
  await expect.element(cleartext).not.toBeInTheDocument();
  await expect.element(field('Enable paid automation')).not.toBeInTheDocument();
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
  await expect.element(apiKey).toBeDisabled();
  await expect.element(apiKey).toHaveValue('*****');
  await button('Replace key').click();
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
  await expect.element(apiKey).toBeDisabled();
  await button('Replace key').click();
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
  await button('Replace key').click();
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

test('worker status preserves the draft and a changed settings revision requires owner review', async () => {
  const changes: { change: ProviderChange; expectedRevision: number | undefined }[] = [];
  const editor = (updated: typeof catalog) => (
    <PortableSettings
      catalog={updated}
      agent={undefined}
      save={(change, expectedRevision) => {
        changes.push({ change, expectedRevision });
        return Promise.resolve(false);
      }}
      refresh={() => {}}
    />
  );
  const view = await render(editor(catalog));
  await combo('Provider').selectOptions('Studio');
  await field('Provider name').fill('My still-open draft');
  await field('Model.B').click();
  const liveStatus = { ...catalog, runnerAvailable: true };
  await view.rerender(editor(liveStatus));
  await expect.element(field('Provider name')).toHaveValue('My still-open draft');
  await expect.element(field('Model.B')).toBeChecked();
  await expect.element(button('Save provider')).toBeEnabled();

  await view.rerender(editor({ ...liveStatus, revision: catalog.revision + 1 }));
  await expect.element(field('Provider name')).toHaveValue('My still-open draft');
  await expect.element(button('Save provider')).toBeDisabled();
  await expect.element(button('Load models')).toBeDisabled();
  expect(changes).toEqual([]);

  await button('Review latest settings').click();
  await expect.element(field('Provider name')).toHaveValue('My still-open draft');
  await button('Save provider').click();
  expect(changes).toEqual([
    {
      expectedRevision: catalog.revision + 1,
      change: {
        kind: 'file',
        id,
        name: 'My still-open draft',
        protocol: 'messages',
        baseUrl: 'https://example.org',
        auth: 'x-api-key',
        allowedModels: ['Model.A', 'Old', 'Model.B'],
      },
    },
  ]);
});

test('a pristine selected provider picks up changed fields and selections before the first edit', async () => {
  const sent: { change: ProviderChange; revision: number | undefined }[] = [];
  const editor = (value: typeof catalog) => (
    <PortableSettings
      catalog={value}
      agent={undefined}
      refresh={() => {}}
      save={(change, revision) => {
        sent.push({ change, revision });
        return Promise.resolve(false);
      }}
    />
  );
  const view = await render(editor(catalog));
  await combo('Provider').selectOptions('Studio');
  await expect.element(field('Provider name')).toHaveValue('Studio');
  const updated = {
    ...catalog,
    revision: catalog.revision + 1,
    connections: catalog.connections.map((entry) =>
      entry.id === id ? { ...entry, name: 'Renamed' } : entry,
    ),
    configured: catalog.configured?.map((entry) =>
      entry.id === id ? { ...entry, allowedModels: ['Model.B'] } : entry,
    ),
  };
  await view.rerender(editor(updated));
  await expect.element(field('Provider name')).toHaveValue('Renamed');
  await expect.element(field('Model.B')).toBeChecked();
  await expect.element(field('Old')).not.toBeInTheDocument();
  await field('Provider name').fill('Reviewed');
  await button('Save provider').click();
  expect(sent).toEqual([
    {
      change: {
        id,
        kind: 'file',
        name: 'Reviewed',
        protocol: 'messages',
        baseUrl: 'https://example.org',
        auth: 'x-api-key',
        allowedModels: ['Model.B'],
      },
      revision: updated.revision,
    },
  ]);
});

function withBinding(portable: boolean) {
  const keyId = crypto.randomUUID();
  return CatalogSchema.parse({
    ...catalog,
    portable,
    bindings: [
      {
        harness: 'claude',
        agentId: agent.id,
        connectionId: id,
        keyId,
        model: 'Model.A',
        effort: null,
        maxTurns: 10,
        seconds: 300,
        budget: portable ? null : 1,
        enabled: true,
        destinationRevision: 1,
        levels: [],
        reason: null,
      },
    ],
  });
}

test('a protocol change on the same provider resets saved and draft effort', async () => {
  const initial = withBinding(true);
  initial.bindings = initial.bindings.map((b) => ({ ...b, effort: 'high' }));
  const editor = (value: typeof catalog) => (
    <PortableSettings
      catalog={value}
      agent={agent}
      refresh={() => {}}
      save={() => Promise.resolve(false)}
    />
  );
  const changed = CatalogSchema.parse({
    ...initial,
    revision: 2,
    connections: initial.connections.map((c) =>
      c.id === id ? { ...c, provider: 'openai', protocol: 'responses', destinationRevision: 2 } : c,
    ),
    bindings: initial.bindings.map((b) => ({
      ...b,
      enabled: false,
      reason: 'provider-destination-changed',
    })),
  });
  const view = await render(editor(initial));
  const level = combo('Thinking level');
  await expect.element(level).toHaveValue('high');
  await level.selectOptions('medium');
  await view.rerender(editor(changed));
  await expect.element(level).toHaveValue('');
  await button('Use latest settings revision').click();
  await expect.element(level).toHaveValue('');
  await level.selectOptions('minimal');
  await expect.element(level).toHaveValue('minimal');
  await view.unmount();
  await render(editor(changed));
  await expect.element(level).toHaveValue('');
});

test('agent limits use the pristine current snapshot but preserve a revision-pinned edit', async () => {
  const initial = withBinding(true);
  const sent: { change: ProviderChange; revision: number | undefined }[] = [];
  const editor = (value: typeof catalog) => (
    <PortableSettings
      catalog={value}
      agent={agent}
      refresh={() => {}}
      save={(change, revision) => {
        sent.push({ change, revision });
        return Promise.resolve(false);
      }}
    />
  );
  const view = await render(editor(initial));
  await expect.element(field('Maximum turns')).toHaveValue(10);
  const revised = {
    ...initial,
    revision: initial.revision + 1,
    bindings: initial.bindings.map((binding) => ({ ...binding, maxTurns: 12, seconds: 240 })),
  };
  await view.rerender(editor(revised));
  await expect.element(field('Maximum turns')).toHaveValue(12);
  await expect.element(field('Time limit in seconds')).toHaveValue(240);
  await field('Maximum turns').fill('15');
  await view.rerender(
    editor({
      ...revised,
      revision: revised.revision + 1,
      bindings: revised.bindings.map((binding) => ({ ...binding, maxTurns: 18 })),
    }),
  );
  await expect.element(field('Maximum turns')).toHaveValue(15);
  await expect.element(button('Save automation')).toBeDisabled();
  expect(sent).toHaveLength(0);
  await button('Use latest settings revision').click();
  await button('Save automation').click();
  expect(sent).toEqual([
    {
      revision: revised.revision + 1,
      change: {
        kind: 'direct',
        agentId: agent.id,
        connectionId: id,
        model: 'Model.A',
        effort: null,
        maxTurns: 15,
        seconds: 240,
      },
    },
  ]);
});

test('legacy agent provider reports the draft harness and does not infer capacity from saved Claude', async () => {
  await render(
    <ProviderForm
      agent={agent}
      catalog={withBinding(false)}
      protocolAvailability={{ messages: 'available', responses: 'busy' }}
      save={() => Promise.resolve(false)}
    />,
  );
  await expect.element(page.getByText(/Required runner: Claude Code.*has room/u)).toBeVisible();
  await combo('CLI harness').selectOptions('codex');
  await expect.element(page.getByText(/Required runner: Codex.*busy/u)).toBeVisible();
  await expect.element(page.getByText(/Required runner: Claude Code/u)).not.toBeInTheDocument();
});

test('portable binding distinguishes model withdrawal, effort withdrawal, destination change and intentional Off', async () => {
  const initial = withBinding(true);
  const editor = (reason: string) => (
    <PortableSettings
      catalog={{
        ...initial,
        bindings: initial.bindings.map((b) => ({ ...b, enabled: false, reason })),
      }}
      agent={agent}
      refresh={() => {}}
      save={() => Promise.resolve(false)}
    />
  );
  const view = await render(editor('provider-model-withdrawn'));
  const notice = page
    .getByRole('status')
    .filter({ hasText: 'The saved model is no longer available.' });
  await expect.element(notice).toBeVisible();
  await view.rerender(editor('provider-effort-withdrawn'));
  await expect
    .element(page.getByText(/Automation stopped after a past thinking level change/u))
    .toBeVisible();
  await view.rerender(editor('provider-destination-changed'));
  await expect.element(page.getByText(/saved provider destination changed/u)).toBeVisible();
  await view.rerender(editor('automation-off'));
  await expect.element(page.getByText('Automation off.', { exact: true })).toBeVisible();
  await expect
    .element(page.getByText(/saved provider destination changed/u))
    .not.toBeInTheDocument();
  await view.unmount();
});

test('portable removal must be confirmed again for a changed provider without losing the editor draft', async () => {
  const changes: { change: ProviderChange; expectedRevision: number | undefined }[] = [];
  let refreshes = 0;
  const editor = (data: typeof catalog) => (
    <PortableSettings
      catalog={data}
      agent={undefined}
      save={(change, expectedRevision) => {
        changes.push({ change, expectedRevision });
        return Promise.resolve(false);
      }}
      refresh={() => {
        refreshes++;
      }}
    />
  );
  const view = await render(editor(catalog));
  await combo('Provider').selectOptions('Studio');
  await field('Provider name').fill('Unrelated unsaved name');
  await field('Model.B').click();
  await button('Remove provider').click();
  await expect.element(page.getByText(/Remove Studio and its key/u)).toBeVisible();
  await view.rerender(editor({ ...catalog, runnerAvailable: true }));
  await expect.element(button('Confirm removal')).toBeEnabled();

  const revised = {
    ...catalog,
    revision: 2,
    connections: catalog.connections.map((connection) =>
      connection.id === id
        ? { ...connection, revision: 2, destinationRevision: 2, name: 'Revised studio' }
        : connection,
    ),
  };
  await view.rerender(editor(revised));
  // The existing prompt never changes which exact version it is asking about.
  await expect.element(page.getByText(/Remove Studio and its key/u)).toBeVisible();
  await expect.element(button('Confirm removal')).toBeDisabled();
  await expect.element(page.getByText(/This removal is no longer current/u)).toBeVisible();
  await expect.element(field('Provider name')).toHaveValue('Unrelated unsaved name');
  await expect.element(field('Model.B')).toBeChecked();
  expect(changes).toEqual([]);

  await button('Cancel').click();
  await button('Remove provider').click();
  await expect.element(page.getByText(/Remove Revised studio and its key/u)).toBeVisible();
  await button('Confirm removal').click();
  await expect.element(button('Confirm removal')).toBeDisabled();
  expect(changes).toEqual([{ change: { kind: 'file', removeId: id }, expectedRevision: 2 }]);
  expect(refreshes).toBe(1);
  // An unconfirmed removal also leaves the editor intact.
  await button('Cancel').click();
  await expect.element(field('Provider name')).toHaveValue('Unrelated unsaved name');
  await expect.element(field('Model.B')).toBeChecked();
});

test('fresh removal review shows the changed saved protocol and origin for the same provider name, not the draft or private path', async () => {
  const changes: { change: ProviderChange; expectedRevision: number | undefined }[] = [];
  const editor = (data: typeof catalog) => (
    <PortableSettings
      catalog={data}
      agent={undefined}
      save={(change, expectedRevision) => {
        changes.push({ change, expectedRevision });
        return Promise.resolve(false);
      }}
      refresh={() => {}}
    />
  );
  const view = await render(editor(catalog));
  await combo('Provider').selectOptions('Studio');
  const draftUrl = 'https://draft.example.org/unsaved-route';
  const savedPath = 'synthetic-private-proxy-path';
  await field('Base URL').fill(draftUrl);
  await button('Remove provider').click();
  const review = page.getByRole('region', { name: 'Provider removal review' });
  await expect
    .element(
      review.getByText('Saved protocol: Messages. Saved destination origin: https://example.org.', {
        exact: false,
      }),
    )
    .toBeVisible();
  await expect
    .element(review.getByText('draft.example.org', { exact: false }))
    .not.toBeInTheDocument();
  const revised = {
    ...catalog,
    revision: 3,
    connections: catalog.connections.map((connection) =>
      connection.id === id
        ? {
            ...connection,
            provider: 'openai' as const,
            protocol: 'responses' as const,
            baseUrl: 'https://revised.example.org:8443/' + savedPath,
            revision: 3,
            destinationRevision: 3,
          }
        : connection,
    ),
  };
  await view.rerender(editor(revised));
  await expect.element(button('Confirm removal')).toBeDisabled();
  await expect
    .element(review.getByText('Saved protocol: Messages', { exact: false }))
    .toBeVisible();
  expect(changes).toEqual([]);
  await button('Cancel').click();
  await button('Remove provider').click();
  await expect
    .element(review.getByText('Remove Studio and its key', { exact: false }))
    .toBeVisible();
  await expect
    .element(
      review.getByText(
        'Saved protocol: Responses. Saved destination origin: https://revised.example.org:8443. Destination revision: 3.',
        { exact: false },
      ),
    )
    .toBeVisible();
  await expect
    .element(review.getByText('The custom path is hidden', { exact: false }))
    .toBeVisible();
  await expect
    .element(
      review.getByText('The current saved destination differs from the open draft.', {
        exact: false,
      }),
    )
    .toBeVisible();
  await expect.element(review.getByText(savedPath, { exact: false })).not.toBeInTheDocument();
  await expect
    .element(review.getByText('draft.example.org', { exact: false }))
    .not.toBeInTheDocument();
  await expect.element(field('Base URL')).toHaveValue(draftUrl);
  await button('Confirm removal').click();
  expect(changes).toEqual([{ change: { kind: 'file', removeId: id }, expectedRevision: 3 }]);
});

test('path-only saved destination changes are distinct from a preserved same-origin draft', async () => {
  const changes: { change: ProviderChange; expectedRevision: number | undefined }[] = [];
  const priorPath = 'synthetic-previous-hidden-route';
  const rotatedPath = 'synthetic-current-hidden-route';
  const draft = 'https://example.org/synthetic-unsaved-hidden-route';
  const saved = (path: string, revision: number) => ({
    ...catalog,
    revision,
    connections: catalog.connections.map((entry) =>
      entry.id === id
        ? {
            ...entry,
            revision,
            destinationRevision: revision,
            baseUrl: 'https://example.org/' + path,
          }
        : entry,
    ),
  });
  const editor = (data: typeof catalog) => (
    <PortableSettings
      catalog={data}
      agent={undefined}
      save={(change, expectedRevision) => {
        changes.push({ change, expectedRevision });
        return Promise.resolve(false);
      }}
      refresh={() => {}}
    />
  );
  const view = await render(editor(saved(priorPath, 1)));
  await combo('Provider').selectOptions('Studio');
  await field('Base URL').fill(draft);
  await button('Remove provider').click();
  const review = page.getByRole('region', { name: 'Provider removal review' });
  await expect
    .element(review.getByText('Destination revision: 1.', { exact: false }))
    .toBeVisible();
  await view.rerender(editor(saved(rotatedPath, 2)));
  await expect.element(button('Confirm removal')).toBeDisabled();
  await button('Cancel').click();
  await button('Remove provider').click();
  await expect
    .element(
      review.getByText('Saved destination origin: https://example.org. Destination revision: 2.', {
        exact: false,
      }),
    )
    .toBeVisible();
  await expect
    .element(
      review.getByText('The current saved destination differs from the open draft.', {
        exact: false,
      }),
    )
    .toBeVisible();
  await expect
    .element(review.getByText('cancel and review the saved connection first', { exact: false }))
    .toBeVisible();
  for (const value of [priorPath, rotatedPath, 'synthetic-unsaved-hidden-route']) {
    await expect.element(review.getByText(value, { exact: false })).not.toBeInTheDocument();
  }
  await expect.element(field('Base URL')).toHaveValue(draft);
  await button('Confirm removal').click();
  expect(changes).toEqual([{ change: { kind: 'file', removeId: id }, expectedRevision: 2 }]);
});

test('sharing requires review of the complete destination and warns about HTTP', async () => {
  await openEditor();
  await page.getByText('Share a provider key with owner MCP').click();
  await field('Approved base URL').fill(localBase);
  await field('Key to share').fill(crypto.randomUUID());
  await expect.element(page.getByText(/HTTP exposes this key/u)).toBeVisible();
  await expect.element(button('Share for 10 minutes')).toBeDisabled();
  await page.getByRole('checkbox', { name: /I approve/u }).click();
  await expect.element(button('Share for 10 minutes')).toBeEnabled();
  await field('Approved base URL').fill(localBase + '/other');
  await expect.element(button('Share for 10 minutes')).toBeDisabled();
});

test('an approved share passes the preview and selected models from later pages to the provider editor', async () => {
  const shareId = crypto.randomUUID(),
    previewReceipt = crypto.randomUUID();
  const preview = { previewReceipt, revision: 1, catalogReachable: true, inferenceTested: false };
  const post = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(
      Response.json({ revision: 1, items: [{ shareId, expiresAt: 1900000000 }] }),
    )
    .mockResolvedValueOnce(Response.json({ ...preview, items: ['First'], nextCursor: 'page2' }))
    .mockResolvedValueOnce(Response.json({ ...preview, items: ['Second'], nextCursor: null }));
  try {
    const editor = await openEditor();
    await page.getByText('Share a provider key with owner MCP').click();
    await button('Refresh unused shares').click();
    await button('Load shared models').click();
    await field('New provider name').fill('Research');
    await expect.element(button('Add from share')).toBeDisabled();
    await page.getByRole('checkbox', { name: 'Second' }).click();
    await button('Add from share').click();
    expect(post.mock.calls[2]?.[1]?.body).toBe(
      JSON.stringify({
        action: 'discover',
        shareId,
        expectedRevision: 1,
        previewReceipt,
        cursor: 'page2',
      }),
    );
    expect(editor.submissions).toEqual([
      {
        kind: 'share',
        action: 'add',
        shareId,
        previewReceipt,
        name: 'Research',
        allowedModels: ['Second'],
      },
    ]);
  } finally {
    post.mockRestore();
  }
});
