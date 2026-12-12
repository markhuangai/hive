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
