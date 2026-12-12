import { readFile } from 'node:fs/promises';
import { expect, test, type ConsoleMessage, type Page } from '@playwright/test';

interface WorkspaceIds {
  companyId: string;
  rootAgentId: string;
  boardId: string;
}

interface DiagnosticEvent {
  sequence: number;
  level: string;
  event: string;
  operationId: string;
  workspaceKind: string;
  outcome: string;
  companyId?: string;
  rootAgentId?: string;
  boardId?: string;
  reason?: string;
}

interface DiagnosticExport {
  workspaceKind: string;
  capacity: number;
  retainedCount: number;
  droppedCount: number;
  firstRetainedSequence: number | null;
  events: DiagnosticEvent[];
}

async function openHive(page: Page): Promise<void> {
  await page.goto('/');
  await expect(page).toHaveTitle('Hive');
}

async function fillSetup(page: Page, company: string, rootManager: string): Promise<void> {
  await page.getByLabel('Company name').fill(company);
  await page.getByLabel('Root manager name').fill(rootManager);
}

async function expectRootBoard(
  page: Page,
  company: string,
  rootManager: string,
  prefix: string,
  options: { empty?: boolean } = { empty: true },
): Promise<void> {
  await expect(page.getByRole('heading', { level: 1, name: company })).toBeVisible();
  await expect(page.getByRole('heading', { name: `${rootManager}’s board` })).toBeVisible();
  await expect(page.getByTestId('ticket-prefix')).toHaveText(prefix);
  if (options.empty !== false) {
    await expect(page.getByText('No tickets yet')).toBeVisible();
  } else {
    await expect(page.locator('[data-ticket-card-id="NS-1"]')).toBeVisible();
    await expect(page.locator('[data-ticket-card-id="NS-2"]')).toBeVisible();
    await expect(page.locator('[data-ticket-card-id]')).toHaveCount(2);
  }
  await expect(page.getByText(/(company|agent|board|ticket)-[0-9a-f]{8}-/)).toHaveCount(0);
}

/** IDs are internal, so tests read them from the workspace's diagnostics export instead of the screen. */
async function readIds(page: Page): Promise<WorkspaceIds> {
  const { events } = await exportDiagnostics(page);
  const latest = events.findLast(
    (event) =>
      (event.event === 'workspace.setup' || event.event === 'workspace.reopen') &&
      event.companyId !== undefined,
  );
  const ids = {
    companyId: latest?.companyId ?? '',
    rootAgentId: latest?.rootAgentId ?? '',
    boardId: latest?.boardId ?? '',
  };
  expect(ids.companyId).toMatch(/^company-/);
  expect(ids.rootAgentId).toMatch(/^agent-/);
  expect(ids.boardId).toMatch(/^board-/);
  return ids;
}

async function countRecords(page: Page, database: string): Promise<Record<string, number>> {
  return page.evaluate(async (name) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onsuccess = () => {
        resolve(request.result);
      };
      request.onerror = () => {
        reject(new Error(request.error?.name ?? 'open failed'));
      };
    });
    const stores = ['companies', 'agents', 'boards', 'prefixes'];
    const transaction = db.transaction(stores, 'readonly');
    const counts: Record<string, number> = {};
    await Promise.all(
      stores.map(
        (store) =>
          new Promise<void>((resolve, reject) => {
            const request = transaction.objectStore(store).count();
            request.onsuccess = () => {
              counts[store] = request.result;
              resolve();
            };
            request.onerror = () => {
              reject(new Error(request.error?.name ?? 'count failed'));
            };
          }),
      ),
    );
    db.close();
    return counts;
  }, database);
}

async function exportDiagnostics(page: Page): Promise<DiagnosticExport> {
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export diagnostics' }).click();
  const download = await downloadPromise;
  return JSON.parse(await readFile(await download.path(), 'utf8')) as DiagnosticExport;
}

test('a missing company name is identified and setup stays available after reload', async ({
  page,
}) => {
  await openHive(page);
  await expect(page.getByLabel('Company name')).toHaveAttribute('required', '');
  await expect(page.getByLabel('Root manager name')).toHaveAttribute('required', '');
  await fillSetup(page, '', 'Dana Ruiz');
  await page.getByRole('button', { name: 'Create company' }).click();

  const companyName = page.getByLabel('Company name');
  await expect(companyName).toHaveAttribute('aria-invalid', 'true');
  await expect(companyName).toHaveAccessibleDescription('Enter a company name.');
  await expect(page.getByLabel('Root manager name')).not.toHaveAttribute('aria-invalid', 'true');

  await page.reload();
  await expect(page.getByRole('heading', { name: 'Set up your company' })).toBeVisible();
  await expect(page.getByLabel('Company name')).toBeVisible();
});

test('a missing root manager name is identified and setup stays available after reload', async ({
  page,
}) => {
  await openHive(page);
  await expect(page.getByLabel('Company name')).toHaveAttribute('required', '');
  await expect(page.getByLabel('Root manager name')).toHaveAttribute('required', '');
  await fillSetup(page, 'Acme Robotics', '   ');
  await page.getByRole('button', { name: 'Create company' }).click();

  const rootManager = page.getByLabel('Root manager name');
  await expect(rootManager).toHaveAttribute('aria-invalid', 'true');
  await expect(rootManager).toHaveAccessibleDescription('Enter the root manager’s name.');
  await expect(page.getByLabel('Company name')).not.toHaveAttribute('aria-invalid', 'true');

  const diagnostics = await exportDiagnostics(page);
  const rejected = diagnostics.events.filter((event) => event.outcome === 'rejected');
  expect(rejected).toHaveLength(1);
  expect(rejected[0]).toMatchObject({ level: 'warn', reason: 'root-manager-name-missing' });
  expect(JSON.stringify(diagnostics)).not.toContain('Acme Robotics');

  await page.reload();
  await expect(page.getByRole('heading', { name: 'Set up your company' })).toBeVisible();
});

test('setup opens the empty root board and reload or retry keeps the same IDs', async ({
  page,
  context,
}) => {
  await openHive(page);
  const staleTab = await context.newPage();
  await openHive(staleTab);
  await expect(staleTab.getByRole('heading', { name: 'Set up your company' })).toBeVisible();

  await fillSetup(page, 'Acme Robotics', 'Dana Ruiz');
  await page.getByRole('button', { name: 'Create company' }).click();
  await expectRootBoard(page, 'Acme Robotics', 'Dana Ruiz', 'AR');
  const created = await readIds(page);

  await page.reload();
  await expectRootBoard(page, 'Acme Robotics', 'Dana Ruiz', 'AR');
  expect(await readIds(page)).toEqual(created);

  await fillSetup(staleTab, 'Other Company', 'Someone Else');
  await staleTab.getByRole('button', { name: 'Create company' }).click();
  await expectRootBoard(staleTab, 'Acme Robotics', 'Dana Ruiz', 'AR');
  expect(await readIds(staleTab)).toEqual(created);

  expect(await countRecords(page, 'hive-owner')).toEqual({
    companies: 1,
    agents: 1,
    boards: 1,
    prefixes: 1,
  });

  const diagnostics = await exportDiagnostics(page);
  expect(diagnostics.events.map((event) => [event.event, event.outcome])).toEqual([
    ['workspace.reopen', 'setup-required'],
    ['workspace.reopen', 'setup-required'],
    ['workspace.setup', 'created'],
    ['ticket.list', 'loaded'],
    ['workspace.reopen', 'reopened'],
    ['ticket.list', 'loaded'],
    ['workspace.setup', 'existing'],
    ['ticket.list', 'loaded'],
  ]);
});

test('two tabs submitting setup together create exactly one company and root board', async ({
  page,
  context,
}) => {
  const otherTab = await context.newPage();
  await openHive(page);
  await openHive(otherTab);
  await fillSetup(page, 'Acme Robotics', 'Dana Ruiz');
  await fillSetup(otherTab, 'Beacon Labs', 'Lee Park');

  await Promise.all([
    page.getByRole('button', { name: 'Create company' }).click(),
    otherTab.getByRole('button', { name: 'Create company' }).click(),
  ]);

  const companyHeading = page.getByRole('heading', { level: 1 });
  await expect(companyHeading).toHaveText(/^(Acme Robotics|Beacon Labs)$/);
  await expect(otherTab.getByRole('heading', { level: 1 })).toHaveText(
    await companyHeading.innerText(),
  );
  const first = await readIds(page);
  expect(await readIds(otherTab)).toEqual(first);
  expect(await countRecords(page, 'hive-owner')).toEqual({
    companies: 1,
    agents: 1,
    boards: 1,
    prefixes: 1,
  });

  const diagnostics = await exportDiagnostics(otherTab);
  const setups = diagnostics.events.filter((event) => event.event === 'workspace.setup');
  const winner = setups.filter((event) => event.outcome === 'created');
  const loser = setups.filter((event) => event.outcome === 'existing');
  expect(winner).toHaveLength(1);
  expect(loser).toHaveLength(1);
  expect(winner[0]).toMatchObject({ level: 'info', companyId: first.companyId });
  expect(loser[0]).toMatchObject({
    level: 'warn',
    companyId: first.companyId,
    reason: 'workspace-already-set-up',
  });
  expect(loser[0]?.operationId).not.toBe(winner[0]?.operationId);
});

test('the sample opened before setup returns to setup and keeps its own records', async ({
  page,
}) => {
  await openHive(page);
  await page.getByRole('button', { name: 'Explore the Northstar Studio sample' }).click();
  await expectRootBoard(page, 'Northstar Studio', 'Mira Chen', 'NS', { empty: false });
  await expect(page.getByText('You are viewing the Northstar Studio sample.')).toBeVisible();
  const sample = await readIds(page);

  await page.getByRole('button', { name: 'Leave sample' }).click();
  await expect(page.getByRole('heading', { name: 'Set up your company' })).toBeVisible();

  await page.getByRole('button', { name: 'Explore the Northstar Studio sample' }).click();
  await expectRootBoard(page, 'Northstar Studio', 'Mira Chen', 'NS', { empty: false });
  expect(await readIds(page)).toEqual(sample);
  await page.getByRole('button', { name: 'Leave sample' }).click();
  await expect(page.getByRole('heading', { name: 'Set up your company' })).toBeVisible();

  expect(await countRecords(page, 'hive-owner')).toEqual({
    companies: 0,
    agents: 0,
    boards: 0,
    prefixes: 0,
  });
});

test('the sample opened after setup returns to the same real board', async ({ page }) => {
  await openHive(page);
  await page.getByRole('button', { name: 'Explore the Northstar Studio sample' }).click();
  await expectRootBoard(page, 'Northstar Studio', 'Mira Chen', 'NS', { empty: false });
  const sample = await readIds(page);
  await page.getByRole('button', { name: 'Leave sample' }).click();

  await fillSetup(page, 'Acme Robotics', 'Dana Ruiz');
  await page.getByRole('button', { name: 'Create company' }).click();
  await expectRootBoard(page, 'Acme Robotics', 'Dana Ruiz', 'AR');
  const owner = await readIds(page);

  await page.getByRole('button', { name: 'Explore the Northstar Studio sample' }).click();
  await expectRootBoard(page, 'Northstar Studio', 'Mira Chen', 'NS', { empty: false });
  expect(await readIds(page)).toEqual(sample);

  await page.getByRole('button', { name: 'Leave sample' }).click();
  await expectRootBoard(page, 'Acme Robotics', 'Dana Ruiz', 'AR');
  expect(await readIds(page)).toEqual(owner);
  expect(owner.companyId).not.toBe(sample.companyId);

  const ownerDiagnostics = await exportDiagnostics(page);
  expect(ownerDiagnostics.workspaceKind).toBe('owner');
  expect(ownerDiagnostics.events.every((event) => event.workspaceKind === 'owner')).toBe(true);

  expect(await countRecords(page, 'hive-owner')).toEqual({
    companies: 1,
    agents: 1,
    boards: 1,
    prefixes: 1,
  });
  expect(await countRecords(page, 'hive-sample')).toEqual({
    companies: 1,
    agents: 5,
    boards: 3,
    prefixes: 3,
  });
});

test('a reopen failure still lets the owner export diagnostics', async ({ page }) => {
  await openHive(page);
  await fillSetup(page, 'Acme Robotics', 'Dana Ruiz');
  await page.getByRole('button', { name: 'Create company' }).click();
  await expectRootBoard(page, 'Acme Robotics', 'Dana Ruiz', 'AR');
  const { companyId } = await readIds(page);

  await page.evaluate(async (id) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('hive-owner');
      request.onsuccess = () => {
        resolve(request.result);
      };
      request.onerror = () => {
        reject(new Error(request.error?.name ?? 'open failed'));
      };
    });
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction('companies', 'readwrite');
      const companies = transaction.objectStore('companies');
      const read = companies.get(id);
      read.onsuccess = () => {
        companies.put({ ...(read.result as object), name: '' });
      };
      transaction.oncomplete = () => {
        resolve();
      };
      transaction.onerror = () => {
        reject(new Error(transaction.error?.name ?? 'write failed'));
      };
    });
    db.close();
  }, companyId);

  await page.reload();
  await expect(page.getByRole('alert')).toContainText('InvalidStoredData');
  const diagnostics = await exportDiagnostics(page);
  expect(diagnostics.events.at(-1)).toMatchObject({
    level: 'error',
    event: 'workspace.reopen',
    outcome: 'failed',
    attemptedOperation: 'reopen',
    errorType: 'InvalidStoredData',
  });
});

test('storage cleared by another tab is reported on screen and in the console', async ({
  page,
  context,
}) => {
  const consoleErrors: string[] = [];
  page.on('console', (message: ConsoleMessage) => {
    if (message.type() === 'error') {
      consoleErrors.push(message.text());
    }
  });
  await openHive(page);
  await expect(page.getByLabel('Company name')).toBeVisible();

  const otherTab = await context.newPage();
  await otherTab.goto('/');
  await otherTab.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const request = indexedDB.deleteDatabase('hive-owner');
        request.onsuccess = () => {
          resolve();
        };
        request.onerror = () => {
          reject(new Error(request.error?.name ?? 'delete failed'));
        };
      }),
  );

  await expect(page.getByRole('status')).toContainText('Browser storage was cleared');
  await fillSetup(page, 'Acme Robotics', 'Dana Ruiz');
  await page.getByRole('button', { name: 'Create company' }).click();
  await expect(page.getByRole('alert')).toContainText('InvalidStateError');

  await expect
    .poll(() => consoleErrors.some((text) => text.includes('could not record a diagnostic')))
    .toBe(true);
  const failure = consoleErrors.find((text) => text.includes('could not record a diagnostic'));
  expect(failure).toContain('"attemptedOperation":"setup"');
  expect(failure).toContain('"errorType":"InvalidStateError"');
  expect(failure).not.toContain('Acme Robotics');
});

async function setDroppedCount(page: Page, droppedCount: number) {
  await page.evaluate(async (value) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open('hive-owner');
      open.onsuccess = () => {
        resolve(open.result);
      };
      open.onerror = () => {
        reject(open.error ?? new Error('Cannot open test database'));
      };
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('diagnosticCounters', 'readwrite');
        tx.oncomplete = () => {
          resolve();
        };
        tx.onabort = () => {
          reject(tx.error ?? new Error('Test transaction aborted'));
        };
        tx.objectStore('diagnosticCounters').put({ droppedCount: value }, 'counters');
      });
    } finally {
      db.close();
    }
  }, droppedCount);
}

test('a failed export cannot cross workspaces and a current success clears the alert', async ({
  page,
}) => {
  await openHive(page);
  await fillSetup(page, 'Atlas Research', 'Rowan');
  await page.getByRole('button', { name: 'Create company' }).click();
  await expect(page.getByRole('heading', { name: 'Rowan’s board' })).toBeVisible();
  await setDroppedCount(page, -1);
  const failed = page.waitForEvent('console', {
    predicate: (message) => message.text().startsWith('Hive could not export diagnostics'),
  });
  await page.evaluate(() => {
    const buttons = Array.from(document.querySelectorAll('button'));
    buttons.find((button) => button.textContent === 'Export diagnostics')?.click();
    buttons.find((button) => button.textContent === 'Explore the Northstar Studio sample')?.click();
  });
  await failed;
  await expect(page.getByRole('heading', { name: 'Mira Chen’s board' })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await page.getByRole('button', { name: 'Leave sample' }).click();
  await expect(page.getByRole('heading', { name: 'Rowan’s board' })).toBeVisible();
  await page.getByRole('button', { name: 'Export diagnostics' }).click();
  await expect(page.getByRole('alert')).toContainText('couldn’t export diagnostics');
  await setDroppedCount(page, 0);
  await exportDiagnostics(page);
  await expect(page.getByRole('alert')).toHaveCount(0);
});
