import { expect, it } from 'vitest';
import { Destination } from './providers';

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

it('parses unpriced portable bindings and keeps exact case-sensitive IDs', async () => {
  const { CatalogSchema } = await import('./providers');
  const id = crypto.randomUUID();
  const result = CatalogSchema.shape.configured.parse([
    { id, auth: 'bearer', models: ['Model', 'model'], allowedModels: ['Model'] },
  ]);
  expect(result?.[0]?.models).toEqual(['Model', 'model']);
  expect(CatalogSchema.shape.bindings.element.shape.budget.parse(null)).toBeNull();
});
