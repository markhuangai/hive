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
