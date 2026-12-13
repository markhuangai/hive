import { expect, test } from 'vitest';
import { page } from 'vitest/browser';

test('the live entry loads identity from the actual HTTP service', async () => {
  const stored = await indexedDB.databases();
  const container = document.createElement('div');
  container.id = 'root';
  document.body.append(container);
  await import('./main');
  await expect.element(page.getByLabelText('Password', { exact: true })).toBeVisible();
  expect(await indexedDB.databases()).toEqual(stored);
});
