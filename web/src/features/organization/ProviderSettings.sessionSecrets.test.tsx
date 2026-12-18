import { compactDecrypt, exportSPKI, generateKeyPair } from 'jose';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { cleanup, render } from 'vitest-browser-react';
import { z } from 'zod';
import { CatalogSchema, type Catalog } from '../../live/providers';
import { AgentSchema, newAgentId } from '../agents/agent';
import { newBoardId } from '../tickets/board';
import { newCompanyId } from './company';
import { ProviderSettings } from './ProviderSettings';
import { OrganizationSchema } from './reporting';

const companyId = newCompanyId();
const boardId = newBoardId();
const createdAt = '2026-12-18T00:00:00.000Z';
const agent = AgentSchema.parse({
  id: newAgentId(),
  companyId,
  name: 'Rowan',
  kind: 'manager',
  managerId: null,
  role: '',
  responsibilities: '',
  createdAt,
});
const organization = OrganizationSchema.parse({
  companyId,
  rootAgentId: agent.id,
  boardId,
  orgRevision: 1,
  agents: [agent],
  boards: [
    { id: boardId, companyId, teamName: 'Studio', ownerAgentId: agent.id, prefix: 'ST', createdAt },
  ],
  prefixes: [{ boardId, prefix: 'ST', issuedAt: createdAt }],
});
const secret = { id: crypto.randomUUID(), name: 'Build credential', version: 1 };
const workshop = { id: crypto.randomUUID(), name: 'Workshop' };
const spare = { id: crypto.randomUUID(), name: 'Spare runner' };
const base = CatalogSchema.parse({
  companyId,
  revision: 1,
  vaultId: 'a'.repeat(32),
  publicKey: null,
  recoveryKeyId: null,
  runnerAvailable: true,
  paused: false,
  capabilities: [],
  bindings: [],
  prices: [],
  connections: [],
  keys: [],
  environment: [secret],
  enrolled: [workshop, spare],
  environmentGrants: [],
});
const region = () => page.getByRole('region', { name: 'Session secrets', exact: true });
const field = (name: string) => region().getByLabelText(name, { exact: true });
const button = (name: string) => region().getByRole('button', { name, exact: true });
const combo = (name: string) => region().getByRole('combobox', { name, exact: true });
const refresh = () => page.getByRole('button', { name: 'Refresh settings', exact: true }).click();

beforeEach(() => {
  const data = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return data.size;
    },
    key: (i) => [...data.keys()][i] ?? null,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
    clear: () => {
      data.clear();
    },
  };
  vi.stubGlobal('sessionStorage', storage);
});

afterEach(async () => {
  await cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const writeEnvelope = z.looseObject({ operationId: z.uuid(), expectedRevision: z.int() });

// Reads return the last advertised catalog. A write needs its own explicitly queued receipt
// and snapshot; the fixture never derives a successful mutation from the submitted payload.
function serve(initial: Catalog) {
  let current = initial;
  let next: Catalog | undefined;
  const writes: z.infer<typeof writeEnvelope>[] = [];
  const unexpected: unknown[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation((path, init) => {
    if (init?.method === 'GET' && path === '/api/providers')
      return Promise.resolve(Response.json(current));
    if (init?.method === 'GET' && path === '/api/agents/' + agent.id + '/start-mode')
      return Promise.resolve(Response.json({ agentId: agent.id, mode: 'manual', revision: 1 }));
    if (init?.method === 'POST' && path === '/api/providers' && typeof init.body === 'string') {
      const body = writeEnvelope.parse(JSON.parse(init.body) as unknown);
      writes.push(body);
      if (next && body.expectedRevision === current.revision) {
        current = next;
        next = undefined;
        return Promise.resolve(
          Response.json({ operationId: body.operationId, revision: current.revision }),
        );
      }
    }
    unexpected.push([path, init?.method]);
    return Promise.reject(new Error('Unexpected settings request'));
  });
  return {
    writes,
    unexpected,
    advertise(snapshot: Catalog) {
      current = snapshot;
    },
    confirmWith(snapshot: Catalog) {
      next = snapshot;
    },
  };
}

test('session secret rotation requires reviewing the current version and never submits a cancelled or discarded value', async () => {
  const { publicKey, privateKey } = await generateKeyPair('RSA-OAEP-256');
  const initial = {
    ...base,
    publicKey: await exportSPKI(publicKey),
    recoveryKeyId: 'b'.repeat(64),
  };
  const server = serve(initial);
  await render(<ProviderSettings organization={organization} />);
  const value = field('Session secret value');
  await button('Rotate Build credential').click();
  await value.fill('fixture-cancelled');
  await button('Cancel').click();
  await expect.element(field('Session secret name')).toHaveValue('');
  await expect.element(value).toHaveValue('');
  expect(server.writes).toEqual([]);

  await button('Rotate Build credential').click();
  await value.fill('fixture-reviewed');
  server.advertise({ ...initial, revision: 2, environment: [{ ...secret, version: 2 }] });
  await refresh();
  await expect.element(button('Save session secret')).toBeDisabled();
  await expect.element(region().getByText('Rotate Build credential · Version 1')).toBeVisible();
  await button('Review latest settings').click();
  await expect.element(region().getByText('Rotate Build credential · Version 2')).toBeVisible();
  await expect.element(value).toHaveValue('fixture-reviewed');
  server.confirmWith({ ...initial, revision: 3, environment: [{ ...secret, version: 3 }] });
  await button('Save session secret').click();
  await expect
    .element(region().getByText('Build credential · Version 3', { exact: true }))
    .toBeVisible();
  await expect.element(value).toHaveValue('');
  expect(server.writes).toHaveLength(1);
  const written = z
    .object({ ciphertext: z.string(), operationId: z.uuid() })
    .parse(server.writes[0]);
  expect(server.writes[0]).toEqual({
    kind: 'environment',
    expectedRevision: 2,
    id: secret.id,
    name: secret.name,
    privateOwner: null,
    version: 3,
    ...written,
  });
  const { plaintext, protectedHeader } = await compactDecrypt(written.ciphertext, privateKey);
  expect(new TextDecoder().decode(plaintext)).toBe('fixture-reviewed');
  expect(protectedHeader.hive).toMatchObject({
    purpose: 'session-environment',
    companyId,
    secretId: secret.id,
    operationId: written.operationId,
    version: 3,
  });

  await button('Rotate Build credential').click();
  await value.fill('fixture-discarded');
  server.advertise({ ...initial, revision: 4, environment: [{ ...secret, version: 4 }] });
  await refresh();
  await button('Discard draft').click();
  await expect.element(value).toHaveValue('');
  expect(server.writes).toHaveLength(1);
  server.confirmWith({ ...initial, revision: 5, environment: [] });
  await button('Revoke Build credential').click();
  await expect.element(button('Rotate Build credential')).not.toBeInTheDocument();
  expect(server.writes).toHaveLength(2);
  expect(server.writes[1]).toMatchObject({
    kind: 'environmentRevoke',
    id: secret.id,
    expectedRevision: 4,
  });
  expect(server.unexpected).toEqual([]);
});

test('an agent grant stays pinned to its reviewed runner and secret; removal and discarded unavailable choices do not regrant it', async () => {
  const server = serve(base);
  await render(<ProviderSettings organization={organization} agent={agent} />);
  const grant = {
    id: secret.id,
    runnerId: workshop.id,
    agentId: agent.id,
    variable: 'BUILD_TOKEN',
  };
  const submit = button('Grant session access');
  await expect.element(submit).toBeDisabled();
  await combo('Session secret').selectOptions(secret.id);
  await combo('Authorized runner').selectOptions(workshop.id);
  await field('Variable name').fill(grant.variable);
  server.advertise({ ...base, revision: 2 });
  await refresh();
  await expect.element(submit).toBeDisabled();
  expect(server.writes).toEqual([]);
  await button('Review latest settings').click();
  await expect.element(field('Variable name')).toHaveValue(grant.variable);
  server.confirmWith({ ...base, revision: 3, environmentGrants: [grant] });
  await submit.click();
  await expect
    .element(region().getByText('BUILD_TOKEN · Build credential · Workshop'))
    .toBeVisible();
  await expect
    .element(
      combo('Authorized runner').getByRole('option', {
        name: spare.name,
        exact: true,
        includeHidden: true,
      }),
    )
    .toBeDisabled();
  expect(server.writes).toHaveLength(1);
  expect(server.writes[0]).toMatchObject({
    kind: 'environmentGrant',
    grant: true,
    ...grant,
    expectedRevision: 2,
  });

  server.confirmWith({ ...base, revision: 4 });
  await button('Remove BUILD_TOKEN').click();
  await expect.element(button('Remove BUILD_TOKEN')).not.toBeInTheDocument();
  expect(server.writes).toHaveLength(2);
  expect(server.writes[1]).toMatchObject({
    kind: 'environmentGrant',
    grant: false,
    ...grant,
    expectedRevision: 3,
  });

  await combo('Session secret').selectOptions(secret.id);
  await combo('Authorized runner').selectOptions(spare.id);
  await field('Variable name').fill('SECOND_TOKEN');
  server.advertise({ ...base, revision: 5, environment: [], enrolled: [workshop] });
  await refresh();
  await expect
    .element(
      combo('Session secret').getByRole('option', {
        name: 'Selected secret is no longer available',
        exact: true,
        includeHidden: true,
      }),
    )
    .toBeDisabled();
  await expect
    .element(
      combo('Authorized runner').getByRole('option', {
        name: 'Selected runner is no longer available',
        exact: true,
        includeHidden: true,
      }),
    )
    .toBeDisabled();
  await expect.element(submit).toBeDisabled();
  await button('Discard draft').click();
  await expect
    .element(region().getByText('Add a secret and enroll a runner in Settings to grant access.'))
    .toBeVisible();
  expect(server.writes).toHaveLength(2);
  expect(server.unexpected).toEqual([]);
});
