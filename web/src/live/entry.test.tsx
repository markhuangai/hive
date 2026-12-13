import { expect, test } from 'vitest';
import { page } from 'vitest/browser';

test('the live entry loads identity from the actual HTTP service', async () => {
  const container = document.createElement('div');
  container.id = 'root';
  document.body.append(container);
  await import('./main');
  await expect
    .element(page.getByRole('heading', { name: /Enroll owner|Sign in to Hive/ }))
    .toBeVisible();
  expect(await indexedDB.databases()).toEqual([]);
});
