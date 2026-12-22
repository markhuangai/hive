import { test } from 'node:test';
import assert from 'node:assert/strict';
import { start } from '../src/contract.ts';

test('only reviewed installer IDs cross the assignment boundary', () => {
  const parse = (installers: string[]) =>
    start.pick({ installers: true }).safeParse({ installers });
  for (const selection of [[], ['git'], ['gh'], ['git', 'gh']]) {
    const parsed = parse(selection);
    assert.ok(parsed.success);
    assert.deepEqual(parsed.data.installers, selection);
  }
  for (const selection of [['../git'], ['git', 'git'], ['unknown'], ['git; printenv']]) {
    assert.equal(parse(selection).success, false);
  }
});
