import { afterEach, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { DATABASE_NAMES } from './workspace/database';

afterEach(async () => {
  await new Promise<void>((accept, reject) => {
    const request = indexedDB.deleteDatabase(DATABASE_NAMES.owner);
    request.onsuccess = () => {
      accept();
    };
    request.onerror = () => {
      reject(request.error ?? new Error('Prototype cleanup failed'));
    };
    request.onblocked = () => {
      reject(new Error('Prototype store did not close for cleanup'));
    };
  });
});

test('the prototype entry creates the real application and persists setup through navigation', async () => {
  window.history.replaceState({}, '', '/');
  const container = document.createElement('div');
  container.id = 'root';
  document.body.append(container);
  await import('./main');
  await page.getByLabelText('Company name').fill('Entry Company');
  await page.getByLabelText('Root manager name').fill('Entry Manager');
  await page.getByRole('button', { name: 'Create company' }).click();
  await expect
    .element(page.getByRole('heading', { name: 'Entry Company', exact: true }))
    .toBeVisible();
  await page.getByRole('link', { name: 'Teams', exact: true }).click();
  await expect.element(page.getByRole('heading', { name: 'Teams', exact: true })).toBeVisible();
});
