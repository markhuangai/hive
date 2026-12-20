import { afterEach, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { cleanup, render } from 'vitest-browser-react';
import { CatalogSchema, type Catalog, type SaveProvider } from '../../live/providers';
import { AgentSchema, newAgentId } from '../agents/agent';
import { newCompanyId } from './company';
import { PortableSettings } from './PortableSettings';

const id = crypto.randomUUID();
const baseUrl = 'https://studio.example.test/proxy';
const catalog = CatalogSchema.parse({
  companyId: newCompanyId(),
  revision: 10,
  portable: true,
  vaultId: 'a'.repeat(32),
  publicKey: null,
  recoveryKeyId: null,
  paused: false,
  runnerAvailable: false,
  keys: [],
  bindings: [],
  capabilities: [],
  prices: [],
  connections: [
    {
      id,
      name: 'Studio',
      provider: 'claude',
      protocol: 'messages',
      baseUrl,
      enabled: true,
      revision: 1,
      destinationRevision: 1,
      sharedKeyId: null,
    },
  ],
  configured: [{ id, auth: 'x-api-key', allowedModels: ['core'], models: ['core'] }],
});
const field = (name: string) => page.getByLabelText(name, { exact: true });
const combo = (name: string) => page.getByRole('combobox', { name, exact: true });
const button = (name: string) => page.getByRole('button', { name, exact: true });

afterEach(async () => {
  await cleanup();
  vi.restoreAllMocks();
});

function discovery(...replies: (Response | Promise<Response>)[]) {
  const bodies: unknown[] = [];
  vi.spyOn(Storage.prototype, 'getItem').mockReturnValue(null);
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation((path, init) => {
    const reply = replies.shift();
    if (
      path !== '/api/providers/discover' ||
      init?.method !== 'POST' ||
      typeof init.body !== 'string' ||
      !reply
    )
      return Promise.reject(new Error('Unexpected discovery request'));
    bodies.push(JSON.parse(init.body) as unknown);
    return Promise.resolve(reply);
  });
  return { bodies, fetch };
}

test('a saved model refresh waits for its catalog revision and preserves a pending rename and newly selected model', async () => {
  const models = ['core', 'vision'];
  const http = discovery(Response.json({ models, revision: 11 }));
  const save = vi.fn<SaveProvider>().mockResolvedValue(true);
  const refresh = vi.fn<() => void>();
  const editor = (data: Catalog) => (
    <PortableSettings catalog={data} agent={undefined} save={save} refresh={refresh} />
  );
  const view = await render(editor(catalog));
  await combo('Provider').selectOptions(id);
  await field('Provider name').fill('Reviewed studio');
  await button('Load models').click();
  const status = page.getByRole('status');
  await expect
    .element(status)
    .toMatchTextContent(/Saved refresh.*Waiting for the settings revision/u);
  await expect.element(button('Save provider')).toBeDisabled();
  await expect.element(field('vision')).toBeDisabled();
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(http.bodies).toEqual([{ id, expectedRevision: 10 }]);
  expect(save).not.toHaveBeenCalled();

  await view.rerender(
    editor({
      ...catalog,
      revision: 11,
      configured: [{ id, auth: 'x-api-key', models, allowedModels: ['core'] }],
    }),
  );
  await expect.element(status).toHaveTextContent('Connected via GET · 2 models · Saved refresh');
  await expect.element(field('Provider name')).toHaveValue('Reviewed studio');
  await expect.element(field('core')).toBeChecked();
  await field('vision').click();
  await button('Save provider').click();
  expect(save.mock.calls).toEqual([
    [
      {
        kind: 'file',
        id,
        name: 'Reviewed studio',
        baseUrl,
        protocol: 'messages',
        auth: 'x-api-key',
        allowedModels: models,
      },
      11,
      expect.any(Function),
    ],
  ]);
  await expect.element(combo('Provider')).toHaveValue(id);
  await expect.element(button('Save provider')).toBeDisabled();
  await expect.element(field('vision')).toBeChecked();
  await view.rerender(
    editor({
      ...catalog,
      revision: 12,
      connections: catalog.connections.map((c) => ({ ...c, name: 'Reviewed studio' })),
      configured: [{ id, auth: 'x-api-key', models, allowedModels: models }],
    }),
  );
  await expect.element(field('Provider name')).toHaveValue('Reviewed studio');
  await expect.element(field('vision')).toBeChecked();
  await expect.element(button('Save provider')).toBeEnabled();
  expect(http.fetch).toHaveBeenCalledTimes(1);
});

test('a delayed catalog cannot select a later provider that reused the saved name', async () => {
  const editor = (value: Catalog) => (
    <PortableSettings
      catalog={value}
      agent={undefined}
      save={() => Promise.resolve(true)}
      refresh={() => {}}
    />
  );
  const view = await render(editor({ ...catalog, connections: [], configured: [] }));
  await field('Provider name').fill('Studio');
  await field('Base URL').fill(baseUrl);
  await field('API key').fill('synthetic-first');
  await button('Save provider').click();
  await expect.element(field('API key')).toHaveValue('');
  await expect.element(button('Save provider')).toBeDisabled();
  await view.rerender(
    editor({
      ...catalog,
      revision: 13,
      connections: catalog.connections.map((c) => ({
        ...c,
        revision: 13,
        destinationRevision: 13,
      })),
    }),
  );
  await expect.element(combo('Provider')).toHaveValue('');
  await expect.element(field('Provider name')).toHaveValue('');
  await expect.element(button('Remove provider')).not.toBeInTheDocument();
  await expect.element(button('Save provider')).toBeEnabled();
});

test('a rejected save retires the preview receipt and clears preview-only picks without dropping saved access', async () => {
  const previewReceipt = crypto.randomUUID();
  const http = discovery(
    Response.json({ revision: 10, models: ['core', 'vision'], previewReceipt }),
  );
  const save = vi.fn<SaveProvider>().mockResolvedValue(false);
  const refresh = vi.fn<() => void>();
  await render(
    <PortableSettings catalog={catalog} agent={undefined} save={save} refresh={refresh} />,
  );
  await combo('Provider').selectOptions(id);
  await combo('Authentication').selectOptions('bearer');
  await button('Load models').click();
  await expect
    .element(page.getByRole('status'))
    .toHaveTextContent('Connected via GET · 2 models · Preview');
  await field('vision').click();
  await button('Save provider').click();
  await expect
    .element(page.getByText('Load models again and review the preview before saving.'))
    .toBeVisible();
  await expect.element(page.getByRole('status')).toHaveTextContent('No list loaded.');
  await expect.element(field('vision')).not.toBeInTheDocument();
  await expect.element(field('core')).toBeChecked();
  expect(http.bodies).toEqual([
    { expectedRevision: 10, draft: { id, baseUrl, protocol: 'messages', auth: 'bearer' } },
  ]);
  expect(http.fetch).toHaveBeenCalledTimes(1);
  const savedFields = {
    kind: 'file',
    id,
    name: 'Studio',
    baseUrl,
    protocol: 'messages',
    auth: 'bearer',
  };
  expect(save.mock.calls).toEqual([
    [
      { ...savedFields, allowedModels: ['core', 'vision'], previewReceipt },
      10,
      expect.any(Function),
    ],
  ]);
  await button('Save provider').click();
  expect(save.mock.calls[1]).toEqual([
    { ...savedFields, allowedModels: ['core'] },
    10,
    expect.any(Function),
  ]);
  expect(save).toHaveBeenCalledTimes(2);
  expect(refresh).not.toHaveBeenCalled();
});

test('editing a new destination abandons an in-flight preview; only the replacement model and its receipt can be saved', async () => {
  let finish: (r: Response) => void = () => {
    throw new Error('Missing pending preview');
  };
  const first = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const receipt = { previewReceipt: crypto.randomUUID(), draftId: crypto.randomUUID() };
  const replacement = 'https://reviewed.example.test/models-gateway';
  const http = discovery(first, Response.json({ models: ['new-model'], revision: 10, ...receipt }));
  const save = vi.fn<SaveProvider>().mockResolvedValue(true);
  const refresh = vi.fn<() => void>();
  await render(
    <PortableSettings catalog={catalog} agent={undefined} save={save} refresh={refresh} />,
  );
  await field('Provider name').fill('New studio');
  await field('Base URL').fill(baseUrl);
  await field('API key').fill('synthetic-first');
  await button('Load models').click();
  const status = page.getByRole('status');
  await expect.element(status).toHaveTextContent('Loading models via GET…');
  await field('Base URL').fill(replacement);
  await expect
    .element(status)
    .toHaveTextContent('The previous request is finishing. Its results will not be used.');
  await expect.element(field('API key')).toHaveValue('');
  finish(
    Response.json({
      models: ['obsolete'],
      revision: 10,
      previewReceipt: crypto.randomUUID(),
      draftId: crypto.randomUUID(),
    }),
  );
  await expect.element(status).toHaveTextContent('No list loaded.');
  await expect.element(field('obsolete')).not.toBeInTheDocument();
  expect(save).not.toHaveBeenCalled();

  await field('API key').fill('synthetic-second');
  await button('Load models').click();
  await field('new-model').click();
  await button('Save provider').click();
  const wire = { protocol: 'messages', auth: 'x-api-key' };
  expect(http.bodies).toEqual([
    { expectedRevision: 10, draft: { ...wire, baseUrl, apiKey: 'synthetic-first' } },
    { expectedRevision: 10, draft: { ...wire, baseUrl: replacement, apiKey: 'synthetic-second' } },
  ]);
  expect(http.fetch).toHaveBeenCalledTimes(2);
  expect(save.mock.calls).toEqual([
    [
      {
        ...wire,
        ...receipt,
        kind: 'file',
        id: null,
        name: 'New studio',
        baseUrl: replacement,
        apiKey: 'synthetic-second',
        allowedModels: ['new-model'],
      },
      10,
      expect.any(Function),
    ],
  ]);
  expect(refresh).not.toHaveBeenCalled();
});

test('discarding stale automation limits restores the saved limit and distinguishes inferred from unknown model support', async () => {
  const http = discovery();
  const agent = AgentSchema.parse({
    id: newAgentId(),
    companyId: catalog.companyId,
    kind: 'manager',
    managerId: null,
    name: 'Rowan',
    role: '',
    responsibilities: '',
    createdAt: '2026-12-18T00:00:00.000Z',
  });
  const binding = {
    agentId: agent.id,
    harness: 'claude' as const,
    keyId: crypto.randomUUID(),
    connectionId: id,
    destinationRevision: 1,
    model: 'core',
    effort: null,
    levels: [],
    enabled: true,
    maxTurns: 10,
    seconds: 120,
    budget: null,
    reason: null,
  };
  const capability = { connectionId: id, destinationRevision: 1, model: 'core', verified: false };
  const save = vi.fn<SaveProvider>().mockResolvedValue(true);
  const refresh = vi.fn<() => void>();
  const editor = (data: Catalog) => (
    <PortableSettings catalog={data} agent={agent} save={save} refresh={refresh} />
  );
  const view = await render(
    editor({
      ...catalog,
      bindings: [binding],
      capabilities: [{ ...capability, source: 'known-model', levels: ['high'] }],
    }),
  );
  await expect
    .element(page.getByText('Inferred from the known model ID, not reported by the provider.'))
    .toBeVisible();
  await field('Time limit in seconds').fill('75');
  await view.rerender(
    editor({
      ...catalog,
      revision: 11,
      bindings: [{ ...binding, seconds: 90 }],
      capabilities: [{ ...capability, source: 'unknown-model', levels: [] }],
    }),
  );
  await expect.element(button('Save automation')).toBeDisabled();
  await expect.element(field('Time limit in seconds')).toHaveValue(75);
  await button('Discard automation draft').click();
  await expect.element(field('Time limit in seconds')).toHaveValue(90);
  await expect
    .element(page.getByText('Unknown model support. Use Provider default.'))
    .toBeVisible();
  expect(save).not.toHaveBeenCalled();
  await button('Turn off automation').click();
  expect(save.mock.calls).toEqual([[{ kind: 'off', agentId: agent.id }]]);
  expect(http.fetch).not.toHaveBeenCalled();
});
