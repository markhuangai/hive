import { afterEach, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { cleanup, render } from 'vitest-browser-react';
import { CatalogSchema, type Catalog, type SaveProvider } from '../../live/providers';
import { newCompanyId } from '../organization/company';
import { AgentSchema, newAgentId } from './agent';
import { ProviderForm } from './ProviderForm';

afterEach(async () => {
  await cleanup();
  vi.restoreAllMocks();
});

test('legacy model discovery retains last-known choices on failure and saves only reviewed limits and supported effort', async () => {
  const agent = AgentSchema.parse({
    id: newAgentId(),
    companyId: newCompanyId(),
    kind: 'manager',
    managerId: null,
    name: 'Rowan',
    role: '',
    responsibilities: '',
    createdAt: '2026-12-18T00:00:00.000Z',
  });
  const connectionId = crypto.randomUUID(),
    keyId = crypto.randomUUID();
  const model = 'studio-text';
  const selection = { agentId: agent.id, keyId, connectionId };
  const match = { connectionId, destinationRevision: 1, model };
  const catalog = CatalogSchema.parse({
    companyId: agent.companyId,
    revision: 7,
    vaultId: 'a'.repeat(32),
    publicKey: null,
    recoveryKeyId: null,
    runnerAvailable: true,
    paused: false,
    connections: [
      {
        id: connectionId,
        name: 'Studio',
        baseUrl: 'https://relay.example.test',
        protocol: 'messages',
        provider: 'claude',
        enabled: true,
        revision: 1,
        destinationRevision: 1,
        sharedKeyId: null,
      },
    ],
    keys: [
      {
        id: keyId,
        name: 'Agent key',
        privateOwner: agent.id,
        version: 1,
        revoked: false,
        grants: [],
        approved: [{ connectionId, destinationRevision: 1 }],
      },
    ],
    bindings: [
      {
        ...selection,
        model,
        destinationRevision: 1,
        harness: 'claude',
        effort: null,
        maxTurns: 10,
        seconds: 120,
        budget: 1,
        enabled: true,
        levels: ['low'],
        reason: null,
      },
    ],
    capabilities: [{ ...match, levels: ['low'], verified: true }],
    prices: [
      {
        ...match,
        catalog: null,
        price: { source: 'manual', revision: 1, rates: { input: 1, output: 2, tiers: [] } },
      },
    ],
  });
  const replies = [
    { path: '/api/providers/models', response: Response.json({ models: [model, 'studio-audio'] }) },
    {
      path: '/api/providers/models',
      response: Response.json({ code: 'provider-rate-limit' }, { status: 429 }),
    },
    {
      path: '/api/providers/model',
      response: Response.json({ code: 'provider-authentication' }, { status: 403 }),
    },
    { path: '/api/providers/model', response: Response.json({ levels: ['low', 'xhigh'] }) },
  ];
  const sent: { path: string; body: unknown }[] = [];
  vi.spyOn(Storage.prototype, 'getItem').mockReturnValue(null);
  const transport = vi.spyOn(globalThis, 'fetch').mockImplementation((path, init) => {
    const reply = replies.shift();
    if (!reply || path !== reply.path || init?.method !== 'POST' || typeof init.body !== 'string')
      return Promise.reject(new Error('Unexpected model request'));
    sent.push({ path: reply.path, body: JSON.parse(init.body) as unknown });
    return Promise.resolve(reply.response);
  });
  const save = vi.fn<SaveProvider>().mockResolvedValue(true);
  const editor = (data: Catalog) => <ProviderForm agent={agent} catalog={data} save={save} />;
  const view = await render(editor(catalog));
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const field = (name: string) => page.getByLabelText(name, { exact: true });
  const effort = page.getByRole('combobox', { name: 'Thinking level', exact: true });
  const list = button('Refresh models');
  await list.click();
  await expect.element(page.getByText('Model list updated.', { exact: true })).toBeVisible();
  await list.click();
  await expect
    .element(page.getByRole('status'))
    .toMatchTextContent(/rate limit.*Showing the last saved list\./u);
  const input = field('Model ID').element();
  if (!(input instanceof HTMLInputElement) || !input.list)
    throw new Error('Missing model suggestions');
  expect(Array.from(input.list.options, (option) => option.value)).toContain('studio-audio');

  const lookup = button('Look up model support');
  await lookup.click();
  await expect
    .element(
      page.getByText('The provider rejected the selected key. Check its access or rotate it.'),
    )
    .toBeVisible();
  await lookup.click();
  await expect.element(page.getByText('Model metadata received.')).toBeVisible();
  await effort.selectOptions('xhigh');
  await field('Maximum turns').fill('17');
  await field('Time limit (seconds)').fill('210');
  await field('Estimated spend (USD)').fill('0');
  const submit = button('Save provider settings');
  await submit.click();
  await expect.element(page.getByText('Estimated spend must be greater than zero.')).toBeVisible();
  expect(save).not.toHaveBeenCalled();
  await field('Estimated spend (USD)').fill('2.5');
  await view.rerender(editor({ ...catalog, revision: 8 }));
  await expect.element(submit).toBeDisabled();
  await expect.element(list).toBeDisabled();
  await button('Review latest settings').click();
  await expect
    .element(page.getByText('Choose another thinking level or Provider default before saving.'))
    .toBeVisible();
  await expect.element(submit).toBeDisabled();
  await effort.selectOptions('low');
  await submit.click();
  expect(save.mock.calls).toEqual([
    [
      {
        kind: 'binding',
        ...selection,
        model,
        harness: 'claude',
        effort: 'low',
        levels: ['low'],
        enabled: true,
        maxTurns: 17,
        seconds: 210,
        budget: 2.5,
      },
      8,
    ],
  ]);
  expect(transport).toHaveBeenCalledTimes(4);
  expect(sent).toEqual([
    { path: '/api/providers/models', body: selection },
    { path: '/api/providers/models', body: selection },
    { path: '/api/providers/model', body: { ...selection, model } },
    { path: '/api/providers/model', body: { ...selection, model } },
  ]);

  await field('Maximum turns').fill('25');
  await view.rerender(
    editor({
      ...catalog,
      revision: 9,
      bindings: catalog.bindings.map((b) => ({ ...b, maxTurns: 19 })),
    }),
  );
  await button('Discard draft').click();
  await expect.element(field('Maximum turns')).toHaveValue(19);
  expect(save).toHaveBeenCalledTimes(1);
});
