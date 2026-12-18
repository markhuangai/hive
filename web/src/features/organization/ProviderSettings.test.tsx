import { expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-react';
import { newAgentId } from '../agents/agent';
import { newBoardId } from '../tickets/board';
import { newCompanyId } from './company';
import { OrganizationSchema } from './reporting';
import { ProviderSettings } from './ProviderSettings';

test('legacy settings refresh pristine fields and keep dirty connection and key drafts bound to their revision', async () => {
  const companyId = newCompanyId(),
    rootAgentId = newAgentId(),
    boardId = newBoardId();
  const at = '2026-12-18T00:00:00.000Z';
  const org = OrganizationSchema.parse({
    companyId,
    rootAgentId,
    boardId,
    orgRevision: 1,
    agents: [
      {
        id: rootAgentId,
        companyId,
        kind: 'manager',
        managerId: null,
        role: '',
        responsibilities: '',
        name: 'Rowan',
        createdAt: at,
      },
    ],
    boards: [
      {
        id: boardId,
        companyId,
        teamName: 'Northstar',
        ownerAgentId: rootAgentId,
        prefix: 'NS',
        createdAt: at,
      },
    ],
    prefixes: [{ boardId, prefix: 'NS', issuedAt: at }],
  });
  const connection = {
    id: crypto.randomUUID(),
    name: 'Relay',
    provider: 'claude',
    protocol: 'messages',
    baseUrl: 'https://example.test',
    enabled: true,
    revision: 1,
    destinationRevision: 1,
    sharedKeyId: null,
  };
  const key = {
    id: crypto.randomUUID(),
    name: 'Studio key',
    privateOwner: null,
    revoked: false,
    version: 1,
    grants: [],
    approved: [],
  };
  let catalog = {
    companyId,
    vaultId: 'a'.repeat(32),
    revision: 1,
    portable: false,
    publicKey: 'synthetic public key',
    recoveryKeyId: 'b'.repeat(64),
    runnerAvailable: true,
    paused: false,
    capabilities: [],
    bindings: [],
    prices: [],
    connections: [connection],
    keys: [key],
  };
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation((path, request) =>
      path === '/api/providers' && request?.method === 'GET'
        ? Promise.resolve(Response.json(catalog))
        : Promise.reject(new Error('Unexpected request')),
    );
  try {
    const view = await render(<ProviderSettings organization={org} />);
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await button('Edit Relay').click();
    const name = page.getByLabelText('Connection name', { exact: true });
    await expect.element(name).toHaveValue('Relay');
    catalog = {
      ...catalog,
      revision: 2,
      connections: [{ ...connection, name: 'Renamed relay', revision: 2 }],
    };
    await button('Refresh settings').click();
    await expect.element(name).toHaveValue('Renamed relay');

    await name.fill('Unsaved connection draft');
    const keys = page.getByRole('region', { name: 'Organization keys' });
    await keys.getByRole('button', { name: 'Rotate Studio key', exact: true }).click();
    const value = keys.getByLabelText('Provider key value', { exact: true });
    await value.fill('synthetic-fixture-only');
    catalog = {
      ...catalog,
      revision: 3,
      connections: [{ ...connection, name: 'Changed elsewhere', revision: 3 }],
      keys: [{ ...key, version: 2 }],
    };
    await button('Refresh settings').click();
    await expect.element(button('Save connection')).toBeDisabled();
    await expect
      .element(keys.getByRole('button', { name: 'Save key', exact: true }))
      .toBeDisabled();
    await expect.element(name).toHaveValue('Unsaved connection draft');
    await expect.element(value).toHaveValue('synthetic-fixture-only');

    await keys.getByRole('button', { name: 'Review latest settings', exact: true }).click();
    await expect
      .element(keys.getByText('Rotate Studio key · Version 2', { exact: true }))
      .toBeVisible();
    await expect.element(button('Save connection')).toBeDisabled();
    await expect.element(value).toHaveValue('synthetic-fixture-only');
    expect(
      fetch.mock.calls.every(([uri, init]) => uri === '/api/providers' && init?.method === 'GET'),
    ).toBe(true);
    await view.unmount();
  } finally {
    fetch.mockRestore();
  }
});
