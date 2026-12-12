import { expect, it } from 'vitest';
import { getInitials } from './agent';

it.each([
  ['𐐀na Chen', '𐐀C'],
  ['Ana 𐐀hen', 'A𐐀'],
  ['Ana Chen', 'AC'],
  ['ana middle chen', 'AC'],
  ['𐐀na', '𐐀'],
  ['ana', 'A'],
  ['  Ana   Chen  ', 'AC'],
  ['', 'H'],
  ['   ', 'H'],
])('gets whole first and last initials for %s', (name, initials) => {
  expect(getInitials(name)).toBe(initials);
});
