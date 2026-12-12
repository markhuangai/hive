import { expect, type Page } from '@playwright/test';

export async function startCompany(page: Page, body = 'Prepare the annual report.') {
  await page.goto('/');
  await page.getByLabel('Company name').fill('Atlas Research');
  await page.getByLabel('Root manager name').fill('Rowan');
  await page.getByRole('button', { name: 'Create company' }).click();
  await page.getByRole('button', { name: 'Talk to Rowan' }).click();
  await page.getByLabel('Message to Rowan').fill(body);
  await page.getByRole('button', { name: 'Send request' }).click();
  await expect(page.getByRole('link', { name: 'Open AR-1' })).toBeVisible();
  await page.getByRole('button', { name: 'Close chat drawer' }).click();
}

export const link = (page: Page, name: string) => page.getByRole('link', { name, exact: true });

export async function addProfile(page: Page, name: string, manager: string, team?: string) {
  await page.getByRole('button', { name: team ? 'New team' : 'Add SME' }).click();
  if (team) await page.getByLabel('Team name').fill(team);
  await page.getByLabel('Agent name').fill(name);
  await page.getByLabel('Direct manager').selectOption({ label: manager });
  await page.getByLabel('Role instructions').fill(`Handle ${team ?? 'accounting'} requests.`);
  await page
    .getByLabel('Responsibilities')
    .fill(team ?? `Invoices, ${name === 'Ben' ? 'tax' : 'payroll'}`);
  await page.getByRole('button', { name: team ? 'Create team' : 'Create SME' }).click();
  await expect(link(page, name)).toBeVisible();
}

export async function setTicketMessageCount(page: Page, key: string, messageCount: number) {
  await page.evaluate(
    async ({ key, messageCount }) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('hive-owner');
        request.onsuccess = () => {
          resolve(request.result);
        };
        request.onerror = () => {
          reject(request.error ?? new Error('Cannot open test database'));
        };
      });
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction('tickets', 'readwrite');
          tx.oncomplete = () => {
            resolve();
          };
          tx.onabort = () => {
            reject(tx.error ?? new Error('Test transaction aborted'));
          };
          const store = tx.objectStore('tickets');
          const request = store.index('by-key').get(key);
          request.onsuccess = () => store.put({ ...(request.result as object), messageCount });
        });
      } finally {
        db.close();
      }
    },
    { key, messageCount },
  );
}
