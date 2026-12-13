import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import type { DiagnosticExport } from '../src/workspace/diagnostics';

export async function exportDiagnostics(page: Page, filename = 'diagnostics.json') {
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Export diagnostics', exact: true }).click(),
  ]);
  const path = test.info().outputPath(filename);
  await download.saveAs(path);
  const saved = JSON.parse(await readFile(path, 'utf8')) as DiagnosticExport;
  expect(saved.retainedCount).toBe(saved.events.length);
  expect(saved.firstRetainedSequence).toBe(saved.events[0]?.sequence ?? null);
  return saved;
}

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

export async function holdWorkspaceStore(page: Page, storeName: 'tickets' | 'diagnostics') {
  await page.evaluate(async (storeName) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('hive-owner');
      request.onsuccess = () => {
        resolve(request.result);
      };
      request.onerror = () => {
        reject(request.error ?? new Error('IndexedDB request failed'));
      };
    });
    const tx = db.transaction(storeName, 'readwrite');
    let held = true;
    const completion = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onabort = () => {
        db.close();
        reject(tx.error ?? Error('Held transaction aborted'));
      };
    });
    (window as typeof window & { releaseTicketHold?: () => Promise<void> }).releaseTicketHold =
      () => {
        held = false;
        return completion;
      };
    await new Promise<void>((resolve, reject) => {
      const keepAlive = () => {
        const request = tx.objectStore(storeName).get('keep-alive');
        request.onsuccess = () => {
          resolve();
          if (held) keepAlive();
        };
        request.onerror = () => {
          reject(request.error ?? new Error('IndexedDB request failed'));
        };
      };
      keepAlive();
    });
  }, storeName);
}

export async function holdTickets(page: Page) {
  await holdWorkspaceStore(page, 'tickets');
}

export async function releaseTickets(page: Page) {
  await page.evaluate(async () => {
    const target = window as typeof window & { releaseTicketHold?: () => Promise<void> };
    if (!target.releaseTicketHold) throw Error('No held ticket transaction');
    await target.releaseTicketHold();
    delete target.releaseTicketHold;
  });
}

export async function setTeamReadFailure(page: Page, invalid: boolean) {
  await page.evaluate(async (invalid) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('hive-owner');
      request.onsuccess = () => {
        resolve(request.result);
      };
      request.onerror = () => {
        reject(request.error ?? new Error('IndexedDB request failed'));
      };
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(['tickets', 'boards', 'agents'], 'readwrite');
        const agents = tx.objectStore('agents').getAll();
        const boards = tx.objectStore('boards').getAll();
        const ticket = tx.objectStore('tickets').index('by-key').get('AR-2');
        let remaining = 3;
        const update = () => {
          remaining -= 1;
          if (remaining) return;
          const ben = (agents.result as { id: string; name: string }[]).find(
            (agent) => agent.name === 'Ben',
          );
          const finance = (boards.result as { id: string; teamName: string }[]).find(
            (board) => board.teamName === 'Finance',
          );
          if (!ben || !finance || !ticket.result) {
            tx.abort();
            return;
          }
          tx.objectStore('tickets').put({
            ...(ticket.result as object),
            assigneeAgentId: ben.id,
            boardId: finance.id,
            messageCount: invalid ? 0 : 1,
          });
        };
        agents.onsuccess = update;
        boards.onsuccess = update;
        ticket.onsuccess = update;
        tx.oncomplete = () => {
          resolve();
        };
        tx.onabort = () => {
          reject(tx.error ?? Error('Invalid fixture'));
        };
      });
    } finally {
      db.close();
    }
  }, invalid);
}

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

export async function fillLocalStorage(page: Page): Promise<void> {
  await page.evaluate(() => {
    let key = 0;
    for (const size of [65536, 1024, 16, 1]) {
      const value = 'x'.repeat(size);
      try {
        while (key < 1024) {
          key += 1;
          localStorage.setItem(`quota-${String(key)}`, value);
        }
        throw new Error('Chromium did not reach its local storage quota');
      } catch (error) {
        if (!(error instanceof DOMException && error.name === 'QuotaExceededError')) throw error;
      }
    }
  });
}

export async function financeWork(
  page: Page,
  recipients = ['Ben', 'Ben', 'Bea', 'Ben'],
  mixedPrefix = false,
  delegateOlder = true,
) {
  await startCompany(page);
  await link(page, 'Teams').click();
  await addProfile(page, 'Avery', 'Rowan', 'Sales');
  await addProfile(page, 'Maya', 'Rowan', 'Finance');
  await addProfile(page, 'Ben', 'Maya');
  await addProfile(page, 'Bea', 'Maya');
  await link(page, 'Ben').click();
  await page.getByLabel('Scale', { exact: true }).fill('2');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByRole('status')).toHaveText('Changes saved.');
  await page.goto('/owner/tickets/AR-1');
  await page.getByRole('radio', { name: 'Rowan (Root manager)' }).check();
  await page.getByRole('button', { name: 'Claim AR-1', exact: true }).click();
  await page.getByLabel('Work title', { exact: true }).fill('Plan');
  await page.getByLabel('Desired outcome', { exact: true }).fill('PRIVATE-OUTCOME');
  await page.getByRole('radio', { name: /Avery.*Sales/ }).check();
  await page.getByRole('button', { name: 'Delegate ticket' }).click();
  await expect(page.getByTestId('ticket-assignee')).toHaveText('Avery');
  await page.getByLabel('Team manager').selectOption({ label: 'Avery · Sales' });
  await page.getByRole('button', { name: 'Claim AR-1', exact: true }).click();
  await expect(page.getByRole('form', { name: 'Child deliverable' })).toBeVisible();
  if (mixedPrefix) {
    await page.getByRole('radio', { name: 'Owner', exact: true }).check();
    await page.getByRole('button', { name: 'Board', exact: true }).click();
    await page.getByRole('button', { name: 'Talk to Rowan' }).click();
    await page.getByLabel('Message to Rowan').fill('Older work');
    await page.getByRole('button', { name: 'Send request' }).click();
    await link(page, 'Open AR-2').click();
    if (delegateOlder) {
      await page.getByRole('radio', { name: 'Rowan (Root manager)' }).check();
      await page.getByRole('button', { name: 'Claim AR-2', exact: true }).click();
      await page.getByLabel('Work title', { exact: true }).fill('Older work');
      await page.getByLabel('Desired outcome', { exact: true }).fill('Original result');
      await page.getByRole('radio', { name: /Maya.*Finance/ }).check();
      await page.getByRole('button', { name: 'Delegate ticket' }).click();
      await expect(page.getByTestId('ticket-assignee')).toHaveText('Maya');
      await page.getByLabel('Team manager').selectOption({ label: 'Maya · Finance' });
      await page.getByRole('button', { name: 'Claim AR-2', exact: true }).click();
      await page.getByRole('radio', { name: /Ben.*Invoices, tax/ }).check();
      await page.getByRole('button', { name: 'Delegate ticket' }).click();
      await expect(page.getByTestId('ticket-assignee')).toHaveText('Ben');
    }
  }
  for (const [index, recipient] of recipients.entries()) {
    await page.goto('/owner/tickets/AR-1');
    await page.getByLabel('Team manager').selectOption({ label: 'Avery · Sales' });
    const form = page.getByRole('form', { name: 'Child deliverable' });
    await form.getByLabel('Receiving team').selectOption({ label: 'Finance · FIN · Maya' });
    await form.getByLabel('Child title').fill(`PRIVATE-FINANCE-${String(index + 1)}`);
    await form.getByLabel('Child desired outcome').fill('PRIVATE-CALCULATION');
    await form.getByRole('button', { name: 'Create child deliverable' }).click();
    const key = `FIN-${String(index + 1)}`;
    await link(page, `Child deliverable ${key}`).click();
    await page.getByLabel('Team manager').selectOption({ label: 'Maya · Finance' });
    await page.getByRole('button', { name: `Claim ${key}`, exact: true }).click();
    await page.getByRole('radio', { name: new RegExp(`${recipient}.*Invoices`) }).check();
    await page.getByRole('button', { name: 'Delegate ticket' }).click();
    await expect(page.getByTestId('ticket-assignee')).toHaveText(recipient);
  }
  await link(page, 'Back to Maya’s board').click();
}
