import { expect, it } from 'vitest';
import { CatalogSchema, Destination, PortableDestination, discoveryTarget } from './providers';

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

it('accepts explicit HTTP in portable catalogs without relaxing the legacy relay', () => {
  const id = crypto.randomUUID();
  const catalog = {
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
