import { afterEach, expect, it, vi } from 'vitest';
import { newAgentId } from '../features/agents/agent';
import * as api from './api';
import { explain, explainPortable } from './controls';
import {
  CatalogSchema,
  Destination,
  PortableDestination,
  canEncrypt,
  discoverPortable,
  discoveryTarget,
  encodeChange,
  refreshModels,
} from './providers';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('accepts HTTPS prefixes and rejects malformed, insecure and credential-bearing destinations without throwing', () => {
  const valid = 'https://example.org:444/team/v1';
  expect(Destination.parse(valid)).toBe(valid);
  for (const invalid of [
    'bad',
    'https:example.org',
    'https:///example.org',
    'https://@example.org',
    'https://example.org?',
    'https://example.org#',
    'https://user@example.org',
    'http://example.org',
    'https://example.org/ x',
  ]) {
    expect(Destination.safeParse(invalid).success, invalid).toBe(false);
  }
});

it('parses unpriced portable bindings and keeps exact case-sensitive IDs', () => {
  const id = crypto.randomUUID();
  const result = CatalogSchema.shape.configured.parse([
    { id, auth: 'bearer', models: ['Model', 'model'], allowedModels: ['Model'] },
  ]);
  expect(result?.[0]?.models).toEqual(['Model', 'model']);
  expect(CatalogSchema.shape.bindings.element.shape.budget.parse(null)).toBeNull();
});

function emptyCatalog(id: string) {
  return CatalogSchema.parse({
    companyId: 'company-' + id,
    revision: 0,
    vaultId: 'a'.repeat(32),
    publicKey: null,
    recoveryKeyId: null,
    paused: false,
    runnerAvailable: false,
    capabilities: [],
    prices: [],
    keys: [],
    bindings: [],
    connections: [],
  });
}

it('accepts explicit HTTP in portable catalogs without relaxing the legacy relay', () => {
  const id = crypto.randomUUID();
  const catalog = {
    ...emptyCatalog(id),
    connections: [
      {
        id,
        baseUrl: 'http://127.0.0.1:21300/gateway/v1',
        name: 'Local',
        provider: 'openai',
        protocol: 'responses',
        enabled: true,
        revision: 0,
        destinationRevision: 0,
        sharedKeyId: null,
      },
    ],
  };
  expect(CatalogSchema.safeParse({ ...catalog, portable: true }).success).toBe(true);
  expect(CatalogSchema.safeParse({ ...catalog, portable: false }).success).toBe(false);
  expect(CatalogSchema.safeParse(catalog).success).toBe(false);
});

it('shows the actual models URL without guessing a protocol prefix or relaxing URL validation', () => {
  const base = 'http://127.0.0.1:21300/gateway/v1//';
  expect(PortableDestination.parse(base)).toBe(base);
  expect(discoveryTarget(base, 'messages')).toBe('http://127.0.0.1:21300/gateway/v1/v1/models');
  expect(discoveryTarget(base, 'responses')).toBe('http://127.0.0.1:21300/gateway/v1/models');
  expect(discoveryTarget('https://Example.org:443/v1/', 'responses')).toBe(
    'https://example.org/v1/models',
  );
  for (const invalid of [
    'ftp://example.org',
    'http:example.org',
    'http:///example.org',
    'http://user:pass@example.org/a',
    'http://@example.org/a',
    'http://example.org/a?',
    'http://example.org/a#',
    'http://example.org/a b',
    'http://example.org/a\\b',
    'http://example.org/a' + String.fromCharCode(0),
    'https://example.org/' + 'é'.repeat(1024),
  ]) {
    expect(PortableDestination.safeParse(invalid).success).toBe(false);
    expect(discoveryTarget(invalid, 'messages')).toBeNull();
  }
});

function pendingCredential() {
  const pending = JSON.stringify({ operationId: crypto.randomUUID(), subject: 'owner' });
  vi.stubGlobal('window', {
    sessionStorage: {
      getItem: (key: string) => (key === 'hive.pending-owner-credential-mint' ? pending : null),
    },
  });
  return { transport: vi.spyOn(globalThis, 'fetch'), request: vi.spyOn(api, 'request') };
}

it.each(['draft', 'new', 'saved'])(
  'fences %s discovery and requires an exact receipt',
  async (mode) => {
    const { transport, request } = pendingCredential();
    const expectedRevision = 7;
    const id = crypto.randomUUID();
    const draft = {
      id,
      protocol: 'responses',
      baseUrl: 'http://127.0.0.1/prefix',
      auth: 'bearer',
    } as const;
    const newDraft = { protocol: draft.protocol, baseUrl: draft.baseUrl, auth: draft.auth };
    const input =
      mode === 'saved'
        ? { id, expectedRevision }
        : { draft: mode === 'new' ? newDraft : draft, expectedRevision };
    await expect(discoverPortable(input)).rejects.toMatchObject({
      code: 'reconciliation-required',
      unconfirmed: true,
    });
    expect(transport).not.toHaveBeenCalled();

    // Inspect the actual boundary schema without fabricating an HTTP response.
    const call = request.mock.lastCall;
    if (!call) throw new Error('Discovery did not reach the Hive request boundary');
    const [path, receipt, body] = call;
    expect(path).toBe('/api/providers/discover');
    expect(body).toEqual(input);
    const revision = mode === 'saved' ? expectedRevision + 1 : expectedRevision;
    const models = ['Vendor/Q:V1@east', 'vendor/Q:V1@east', 'x'.repeat(200)];
    const handle =
      mode === 'saved'
        ? {}
        : {
            previewReceipt: crypto.randomUUID(),
            ...(mode === 'new' ? { draftId: crypto.randomUUID() } : {}),
          };
    expect(receipt.parse({ models, revision, ...handle })).toEqual({ models, revision, ...handle });
    expect(receipt.parse({ models: [], revision, ...handle })).toEqual({
      models: [],
      revision,
      ...handle,
    });
    expect(receipt.safeParse({ models, revision }).success).toBe(mode === 'saved');
    expect(receipt.safeParse({ models, revision, ...handle, capabilities: [] }).success).toBe(
      false,
    );
    expect(
      receipt.safeParse({ models, revision, ...handle, draftId: crypto.randomUUID() }).success,
    ).toBe(mode === 'new');
    expect(
      receipt.safeParse({ models, revision, ...handle, previewReceipt: 'not-a-receipt' }).success,
    ).toBe(false);
    const atLimit = Array.from({ length: 4096 }, (_, i) => 'model-' + String(i));
    expect(receipt.safeParse({ models: atLimit, revision, ...handle }).success).toBe(true);
    const otherRevision = mode === 'saved' ? expectedRevision : expectedRevision + 1;
    expect(receipt.safeParse({ models, revision: otherRevision, ...handle }).success).toBe(false);
    for (const [reason, invalid] of [
      ['duplicate', ['Model', 'Model']],
      ['dot', ['.']],
      ['parent', ['..']],
      ['leading dash', ['-not-a-model']],
      ['space', ['embedded whitespace']],
      ['overlong ID', ['x'.repeat(201)]],
      ['oversized list', [...atLimit, 'one-too-many']],
    ] as const) {
      expect(receipt.safeParse({ models: invalid, revision, ...handle }).success, reason).toBe(
        false,
      );
    }
  },
);

it('keeps relay model refresh scoped to the agent, connection and key during reconciliation', async () => {
  const { transport, request } = pendingCredential();
  const input = {
    agentId: newAgentId(),
    connectionId: crypto.randomUUID(),
    keyId: crypto.randomUUID(),
  };
  await expect(refreshModels(input)).rejects.toMatchObject({
    code: 'reconciliation-required',
    unconfirmed: true,
  });
  expect(request.mock.lastCall?.[0]).toBe('/api/providers/models');
  expect(request.mock.lastCall?.[2]).toEqual(input);
  expect(transport).not.toHaveBeenCalled();
});

it('refuses to wrap a relay key before encryption when any relay prerequisite is missing', async () => {
  const id = crypto.randomUUID();
  const catalog = {
    ...emptyCatalog(id),
    runnerAvailable: true,
    publicKey: 'fixture-public-key',
    recoveryKeyId: '1'.repeat(64),
  };
  const key = { id, name: 'Test key', version: 1, privateOwner: null, value: 'fixture-value' };
  const operation = crypto.randomUUID();
  vi.stubGlobal('window', { isSecureContext: true });
  expect(canEncrypt(catalog)).toBe(true);
  for (const unavailable of [
    { ...catalog, runnerAvailable: false },
    { ...catalog, publicKey: null },
    { ...catalog, recoveryKeyId: null },
    { ...catalog, paused: true },
  ]) {
    await expect(encodeChange(unavailable, { kind: 'key', key }, operation)).rejects.toMatchObject({
      code: 'runner-offline',
      unconfirmed: false,
    });
  }
  vi.stubGlobal('window', { isSecureContext: false });
  await expect(encodeChange(catalog, { kind: 'key', key }, operation)).rejects.toMatchObject({
    code: 'runner-offline',
    unconfirmed: false,
  });
  const remove = { kind: 'file', removeId: id } as const;
  await expect(encodeChange(catalog, remove, operation)).resolves.toEqual(remove);
});

it('gives portable discovery errors their own URL policy and GET route diagnostics', () => {
  expect(explain('invalid-url')).toContain('Enter an HTTPS base URL');
  expect(explainPortable('invalid-url')).toContain('Enter an explicit HTTP or HTTPS base URL');
  expect(explainPortable('provider-not-found')).toContain('GET returned 404');
  expect(explainPortable('provider-method-not-allowed')).toContain('GET returned 405');
  expect(explainPortable('provider-authentication')).toContain('Check its access or rotate it');
});

it('never displays unknown provider text or treats inherited names as error messages', () => {
  const fallback = 'Could not complete this provider request. Check the settings and try again.';
  for (const code of ['unrecognized synthetic provider detail', 'constructor', 'toString']) {
    expect(explainPortable(code)).toBe(fallback);
  }
});
