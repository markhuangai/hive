import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import type { DiagnosticExport } from '../src/workspace/diagnostics';
import {
  addProfile,
  link,
  startCompany,
  holdTickets,
  holdWorkspaceStore,
  releaseTickets,
  setTicketMessageCount,
} from './organization-helpers';

async function financeWork(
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

test('Ben fills two replicas in order while Bea claims only her own work', async ({ page }) => {
  test.setTimeout(60_000);
  await financeWork(page);
  const sme = page.getByLabel('Subject-matter expert');
  await expect(sme).toBeVisible();
  await sme.selectOption({ label: 'Ben · Finance' });
  await page.getByRole('button', { name: 'Claim oldest ticket', exact: true }).click();
  await expect(page.getByRole('region', { name: 'In Progress', exact: true })).toContainText(
    'FIN-1',
  );
  await page.getByRole('button', { name: 'Claim oldest ticket', exact: true }).click();
  const active = page.getByRole('region', { name: 'In Progress', exact: true });
  await expect(active).toContainText('FIN-2');
  await page.getByRole('button', { name: 'Claim FIN-4', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('2 of 2');
  await sme.selectOption({ label: 'Bea · Finance' });
  await page.getByRole('button', { name: 'Claim oldest ticket', exact: true }).click();
  await expect(active).toContainText('FIN-3');
  await expect(page.getByRole('region', { name: 'To Do', exact: true })).toContainText('FIN-4');
  await link(page, 'Agents').click();
  await link(page, 'Ben').click();
  await expect(page.getByRole('region', { name: 'Now' })).toContainText('FIN-1');
  await expect(page.getByRole('region', { name: 'Now' })).toContainText('FIN-2');
  await expect(page.getByRole('region', { name: 'Now' })).toContainText('PRIVATE-FINANCE-1');
  await expect(page.getByRole('region', { name: 'Now' })).toContainText('PRIVATE-FINANCE-2');
  await expect(page.getByRole('region', { name: 'Next', exact: true })).toContainText('FIN-4');
  await expect(page.getByRole('region', { name: 'Next', exact: true })).toContainText(
    'PRIVATE-FINANCE-4',
  );
});

async function returnToReady(page: Page, keys: string[]) {
  await page.evaluate(async (keys) => {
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
        for (const key of keys) {
          const store = tx.objectStore('tickets');
          const request = store.index('by-key').get(key);
          request.onsuccess = () => store.put({ ...request.result, state: { status: 'todo' } });
        }
      });
    } finally {
      db.close();
    }
  }, keys);
}

test('busy Scale drains across reload and returning work keeps its original precedence', async ({
  page,
}) => {
  test.setTimeout(60_000);
  await financeWork(page);
  await page.getByLabel('Subject-matter expert').selectOption({ label: 'Ben · Finance' });
  for (const key of ['FIN-1', 'FIN-2']) {
    await page.getByRole('button', { name: `Claim ${key}`, exact: true }).click();
    await expect(page.getByRole('region', { name: 'In Progress', exact: true })).toContainText(key);
  }
  await page.getByRole('radio', { name: 'Owner', exact: true }).check();
  await link(page, 'Agents').click();
  await link(page, 'Ben').click();
  const profileUrl = page.url();
  await page.getByLabel('Scale', { exact: true }).fill('1');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByRole('status')).toHaveText('Changes saved.');
  await page.reload();
  await expect(page.getByRole('main')).toContainText('Scale 1 · 2 active · draining');
  await expect(page.getByRole('region', { name: 'Now' }).getByRole('link')).toHaveText([
    'FIN-1',
    'FIN-2',
  ]);
  await page.getByRole('link', { name: /Finance board/ }).click();
  const boardUrl = page.url();
  await page.getByLabel('Subject-matter expert').selectOption({ label: 'Ben · Finance' });
  await page.getByRole('button', { name: 'Claim FIN-4', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('2 of 1');
  await returnToReady(page, ['FIN-1']);
  await page.reload();
  await page.getByLabel('Subject-matter expert').selectOption({ label: 'Ben · Finance' });
  await page.getByRole('button', { name: 'Claim FIN-1', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('1 of 1');
  await returnToReady(page, ['FIN-2']);
  await page.goto(profileUrl);
  await expect(page.getByRole('region', { name: 'Now' })).toContainText('No active tickets');
  await expect(page.getByRole('region', { name: 'Next', exact: true })).toContainText('FIN-1');
  await page.goto(boardUrl);
  await page.getByLabel('Subject-matter expert').selectOption({ label: 'Ben · Finance' });
  await expect(
    page.getByRole('region', { name: 'To Do', exact: true }).locator('.ticket-key-link'),
  ).toHaveText(['FIN-1', 'FIN-2', 'FIN-3', 'FIN-4']);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.getByRole('button', { name: 'Dark mode', exact: true }).click();
  await expect(page.getByLabel('Active work slot')).toBeVisible();
  const preview = page.getByRole('link', { name: /Preview FIN-1/ });
  await preview.press('Enter');
  await page
    .getByTestId('ticket-header')
    .getByRole('button', { name: 'Claim FIN-1', exact: true })
    .click();
  await expect(page.getByTestId('ticket-state')).toHaveText('In Progress');
  await page.keyboard.press('Escape');
  await expect(preview).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await link(page, 'FIN-1').click();
  await page.getByRole('tab', { name: 'History' }).click();
  await expect(
    page.getByRole('tabpanel').getByRole('listitem').filter({ hasText: 'Ben claimed FIN-1' }),
  ).toHaveCount(2);
});

test('diagnostics identify the winning attempt from a real two-tab claim race', async ({
  page,
  context,
}, testInfo) => {
  const consoleEvents: { level: string; text: string }[] = [];
  context.on('console', (message) =>
    consoleEvents.push({ level: message.type(), text: message.text() }),
  );
  await financeWork(page, ['Ben']);
  const boardUrl = page.url();
  await page.getByLabel('Subject-matter expert').selectOption({ label: 'Ben · Finance' });
  const other = await context.newPage();
  await other.goto(boardUrl);
  await other.getByLabel('Subject-matter expert').selectOption({ label: 'Ben · Finance' });
  await holdTickets(page);
  try {
    await Promise.all(
      [page, other].map((tab) =>
        tab.getByRole('button', { name: 'Claim FIN-1', exact: true }).click(),
      ),
    );
    await Promise.all(
      [page, other].map((tab) =>
        expect(tab.getByRole('button', { name: 'Claim FIN-1', exact: true })).toBeDisabled(),
      ),
    );
  } finally {
    await releaseTickets(page);
  }
  await expect
    .poll(
      async () =>
        (await page.getByRole('alert').count()) + (await other.getByRole('alert').count()),
    )
    .toBe(1);
  for (const tab of [page, other]) {
    await expect(tab.getByRole('region', { name: 'In Progress', exact: true })).toContainText(
      'FIN-1',
    );
  }
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export diagnostics' }).click();
  const exportPath = testInfo.outputPath('claim-diagnostics.json');
  await (await download).saveAs(exportPath);
  const exported = JSON.parse(await readFile(exportPath, 'utf8')) as DiagnosticExport;
  const claims = exported.events.filter(
    (event) => event.event === 'ticket.claim' && event.ticketKey === 'FIN-1',
  );
  const winner = claims.findLast((event) => event.outcome === 'claimed');
  const loser = claims.find(
    (event) => event.reason === 'ticket-already-claimed' && event.outcome === 'rejected',
  );
  expect(winner).toMatchObject({ level: 'info', activeCapacity: 0, targetCapacity: 2 });
  expect(loser).toMatchObject({
    level: 'warn',
    observedExecutionAttemptId: winner?.executionAttemptId,
    activeCapacity: 1,
    targetCapacity: 2,
    previousState: 'in-progress',
  });
  expect(loser?.executionAttemptId).not.toBe(winner?.executionAttemptId);
  expect(loser?.operationId).not.toBe(winner?.operationId);
  for (const result of [winner, loser]) {
    expect(result).toMatchObject({
      schemaVersion: 5,
      agentId: expect.stringMatching(/^agent-/),
      originalReadyAt: expect.any(String),
      elapsedMs: expect.any(Number),
      attempt: 1,
    });
    const operation = exported.events.filter(
      (event) => event.event === 'ticket.claim' && event.operationId === result?.operationId,
    );
    expect(operation.map((event) => event.outcome)).toEqual([
      'started',
      'evaluated',
      result?.outcome,
    ]);
    expect(operation[1]).toMatchObject({ level: 'info', decisionParts: 1 });
  }
  expect(exported.droppedCount).toBe(0);
  expect(JSON.stringify(exported)).not.toMatch(/PRIVATE|Ben|Bea|Maya|Avery/);
  expect(
    consoleEvents.some(
      (event) => event.level === 'warning' && event.text.includes('ticket-already-claimed'),
    ),
  ).toBe(true);
  await testInfo.attach('claim-diagnostics', {
    body: JSON.stringify(exported, null, 2),
    contentType: 'application/json',
  });
  await testInfo.attach('claim-console', {
    body: JSON.stringify(consoleEvents, null, 2),
    contentType: 'application/json',
  });
  await page.reload();
  await link(page, 'FIN-1').click();
  await page.getByRole('tab', { name: 'History' }).click();
  await expect(
    page.getByRole('tabpanel').getByRole('listitem').filter({ hasText: 'Ben claimed FIN-1' }),
  ).toHaveCount(1);
});

test('diagnostics preserve a failed claim cause and prove transaction rollback', async ({
  page,
}, testInfo) => {
  await financeWork(page, ['Ben']);
  await page.getByLabel('Subject-matter expert').selectOption({ label: 'Ben · Finance' });
  await page.evaluate(async () => {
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
        const tx = db.transaction(['tickets', 'ticketActivities'], 'readwrite');
        tx.oncomplete = () => {
          resolve();
        };
        tx.onabort = () => {
          reject(tx.error ?? new Error('Test transaction aborted'));
        };
        const ticket = tx.objectStore('tickets').index('by-key').get('FIN-1');
        ticket.onsuccess = () => {
          const value = ticket.result as {
            id: string;
            activityCount: number;
            assigneeAgentId: string;
          };
          tx.objectStore('ticketActivities').add({
            id: 'activity-collision',
            ticketId: value.id,
            sequence: value.activityCount + 1,
            at: new Date().toISOString(),
            operationId: 'test-collision',
            kind: 'ticket-claimed',
            actor: { kind: 'agent', agentId: value.assigneeAgentId },
            fromStatus: 'todo',
            toStatus: 'in-progress',
          });
        };
      });
    } finally {
      db.close();
    }
  });
  await page.getByRole('button', { name: 'Claim FIN-1', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('ConstraintError');
  await page.reload();
  await expect(page.getByRole('region', { name: 'To Do', exact: true })).toContainText('FIN-1');
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export diagnostics' }).click();
  const exportPath = testInfo.outputPath('claim-failure.json');
  await (await download).saveAs(exportPath);
  const log = JSON.parse(await readFile(exportPath, 'utf8')) as DiagnosticExport;
  const failure = log.events.find(
    (event) => event.event === 'ticket.claim' && event.outcome === 'failed',
  );
  expect(failure).toMatchObject({
    level: 'error',
    stage: 'write',
    errorType: 'ConstraintError',
    ticketKey: 'FIN-1',
    activeCapacity: 0,
    targetCapacity: 2,
  });
  expect(
    log.events.some(
      (event) => event.operationId === failure?.operationId && event.outcome === 'claimed',
    ),
  ).toBe(false);
  expect(JSON.stringify(log)).not.toMatch(/PRIVATE/);
  await testInfo.attach('claim-failure', {
    body: JSON.stringify(log, null, 2),
    contentType: 'application/json',
  });
});

test('the isolated sample uses two Ben replicas without changing owner tickets', async ({
  page,
}) => {
  await startCompany(page);
  for (const key of ['NS-1', 'NS-2']) {
    await page.goto(`/sample/tickets/${key}`);
    await page.getByRole('radio', { name: 'Mira Chen (Root manager)' }).check();
    if (key === 'NS-2') {
      await page.getByRole('button', { name: `Claim ${key}`, exact: true }).click();
      await expect(page.getByTestId('ticket-state')).toHaveText('In Progress');
    }
    await page.getByLabel('Work title', { exact: true }).fill('Sample work');
    await page.getByLabel('Desired outcome', { exact: true }).fill('Review sample invoices');
    await page.getByRole('radio', { name: /Maya.*Reporting/ }).check();
    await page.getByRole('button', { name: 'Delegate ticket' }).click();
    await expect(page.getByTestId('ticket-assignee')).toHaveText('Maya');
    await page.getByLabel('Team manager').selectOption({ label: 'Maya · Finance' });
    await page.getByRole('button', { name: `Claim ${key}`, exact: true }).click();
    await page.getByRole('radio', { name: /Ben.*Invoices, tax/ }).check();
    await page.getByRole('button', { name: 'Delegate ticket' }).click();
    await expect(page.getByTestId('ticket-assignee')).toHaveText('Ben');
  }
  await link(page, 'Back to Maya’s board').click();
  await page.getByLabel('Subject-matter expert').selectOption({ label: 'Ben · Finance' });
  for (const key of ['NS-1', 'NS-2']) {
    await page.getByRole('button', { name: `Claim ${key}`, exact: true }).click();
    await expect(page.getByRole('region', { name: 'In Progress', exact: true })).toContainText(key);
  }
  await page.reload();
  await expect(
    page.getByRole('region', { name: 'In Progress', exact: true }).locator('.ticket-key-link'),
  ).toHaveText(['NS-1', 'NS-2']);
  await page.goto('/owner/tickets/AR-1');
  await expect(page.getByTestId('ticket-state')).toHaveText('To Do');
  await expect(page.getByTestId('ticket-assignee')).toHaveText('Rowan');
});

test('a v4 browser upgrade preserves claim history and restores active attempts', async ({
  page,
  context,
  browser,
}) => {
  await financeWork(page, ['Ben']);
  await page.getByLabel('Subject-matter expert').selectOption({ label: 'Ben · Finance' });
  await page.getByRole('button', { name: 'Claim FIN-1', exact: true }).click();
  await expect(page.getByRole('region', { name: 'In Progress', exact: true })).toContainText(
    'FIN-1',
  );
  const state = await context.storageState({ indexedDB: true });
  const origin = state.origins[0] as {
    indexedDB?: {
      name: string;
      version: number;
      stores: { name: string; records: { value: Record<string, unknown> }[] }[];
    }[];
  };
  const database = origin.indexedDB?.find((db) => db.name === 'hive-owner');
  if (!database) throw Error('Missing browser database');
  database.version = 4;
  for (const store of database.stores)
    if (store.name === 'tickets')
      for (const { value } of store.records) {
        delete value.originalReadyAt;
        delete (value.state as Record<string, unknown>).executionAttemptId;
      }
  const upgraded = await browser.newContext({
    storageState: state,
    baseURL: new URL(page.url()).origin,
  });
  try {
    const tab = await upgraded.newPage();
    await tab.goto('/owner/tickets/FIN-1');
    await expect(tab.getByTestId('ticket-state')).toHaveText('In Progress');
    await tab.getByRole('tab', { name: 'History' }).click();
    await expect(
      tab.getByRole('tabpanel').getByRole('listitem').filter({ hasText: 'Ben claimed FIN-1' }),
    ).toHaveCount(1);
    await link(tab, 'Agents').click();
    await link(tab, 'Ben').click();
    await expect(tab.getByRole('region', { name: 'Now' })).toContainText('FIN-1');
    await tab.reload();
    await expect(tab.getByRole('region', { name: 'Now' })).toContainText('FIN-1');
  } finally {
    await upgraded.close();
  }
});

test('full-page SME claims refresh the losing page and keep manager slots visible on other boards', async ({
  page,
  context,
}) => {
  await financeWork(page, ['Ben']);
  await link(page, 'FIN-1').click();
  await page.getByLabel('Subject-matter expert').selectOption({ label: 'Ben · Finance' });
  const other = await context.newPage();
  await other.goto('/owner/tickets/FIN-1');
  await other.getByLabel('Subject-matter expert').selectOption({ label: 'Ben · Finance' });
  await holdTickets(page);
  try {
    await Promise.all(
      [page, other].map((tab) =>
        tab.getByRole('button', { name: 'Claim FIN-1', exact: true }).click(),
      ),
    );
  } finally {
    await releaseTickets(page);
  }
  await expect
    .poll(
      async () =>
        (await page.getByRole('alert').count()) + (await other.getByRole('alert').count()),
    )
    .toBe(1);
  for (const tab of [page, other]) {
    await expect(tab.getByTestId('ticket-state')).toHaveText('In Progress');
    await expect(tab.getByRole('button', { name: 'Claim FIN-1', exact: true })).toHaveCount(0);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Board', exact: true }).click();
  await expect(page.getByLabel('Active work slot')).toBeVisible();
  await expect(page.getByLabel('Active work slot')).toContainText('Rowan is ready');
  await expect(page.getByRole('button', { name: 'Claim oldest ticket', exact: true })).toHaveCount(
    0,
  );
});

test('a losing claim reports a failed recovery read and reload only reads the winning claim', async ({
  page,
  context,
}) => {
  await startCompany(page);
  await link(page, 'AR-1').click();
  await page.getByRole('radio', { name: 'Rowan (Root manager)' }).check();
  const winner = await context.newPage();
  await winner.goto('/owner/tickets/AR-1');
  await winner.getByRole('radio', { name: 'Rowan (Root manager)' }).check();
  await winner.getByRole('button', { name: 'Claim AR-1', exact: true }).click();
  await expect(winner.getByTestId('ticket-state')).toHaveText('In Progress');
  await setTicketMessageCount(winner, 'AR-1', 2);
  await page.getByRole('button', { name: 'Claim AR-1', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('couldn’t refresh');
  await expect(page.getByRole('alert')).not.toContainText('has been refreshed');
  await setTicketMessageCount(winner, 'AR-1', 1);
  await page.getByRole('button', { name: 'Reload', exact: true }).click();
  await expect(page.getByTestId('ticket-state')).toHaveText('In Progress');
  await page.getByRole('tab', { name: 'History' }).click();
  await expect(
    page.getByRole('tabpanel').getByRole('listitem').filter({ hasText: 'Rowan claimed AR-1' }),
  ).toHaveCount(1);
});

test('an older AR-2 keeps board precedence over the newer Finance prefix', async ({ page }) => {
  await financeWork(page, ['Ben'], true);
  await page.getByLabel('Subject-matter expert').selectOption({ label: 'Ben · Finance' });
  await expect(
    page.getByRole('region', { name: 'To Do', exact: true }).locator('.ticket-key-link'),
  ).toHaveText(['AR-2', 'FIN-1']);
  await page.getByRole('button', { name: 'Claim FIN-1', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('AR-2');
  await page.getByRole('button', { name: 'Claim oldest ticket', exact: true }).click();
  await expect(page.getByRole('region', { name: 'In Progress', exact: true })).toContainText(
    'AR-2',
  );
});

test('failed agent work reads show unknown capacity and recover after reload', async ({ page }) => {
  await financeWork(page, ['Ben']);
  await setTicketMessageCount(page, 'FIN-1', 0);
  await link(page, 'Agents').click();
  await link(page, 'Ben').click();
  await expect(page.getByRole('alert')).toContainText('InvalidStoredData');
  await expect(page.getByLabel('Active work slot')).toContainText('? / 2');
  await expect(page.getByRole('region', { name: 'Now' })).toContainText('Work unavailable');
  await setTicketMessageCount(page, 'FIN-1', 1);
  await page.reload();
  await expect(page.getByRole('region', { name: 'Next', exact: true })).toContainText('FIN-1');
});

test('unresolved ticket routes show unknown capacity for a root-reporting SME', async ({
  page,
}) => {
  await startCompany(page);
  await link(page, 'Teams').click();
  await addProfile(page, 'Rae', 'Rowan');
  await page.getByLabel('Subject-matter expert').selectOption({ label: 'Rae · Atlas Research' });
  await page.evaluate(() => {
    history.pushState({}, '', '/owner/tickets/AR-999');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await expect(page.getByRole('heading', { name: 'Ticket not found' })).toBeVisible();
  await expect(page.getByLabel('Active work slot')).toContainText('? / 1');
});

test('claim rejection refreshes an older assignment before the next pickup', async ({
  page,
  context,
}) => {
  await financeWork(page, ['Ben'], true, false);
  await page.getByLabel('Subject-matter expert').selectOption({ label: 'Ben · Finance' });
  const other = await context.newPage();
  await other.goto('/owner/tickets/AR-2');
  await other.getByRole('radio', { name: 'Rowan (Root manager)' }).check();
  await other.getByRole('button', { name: 'Claim AR-2', exact: true }).click();
  await other.getByLabel('Work title', { exact: true }).fill('Older work');
  await other.getByLabel('Desired outcome', { exact: true }).fill('Original result');
  await other.getByRole('radio', { name: /Maya.*Finance/ }).check();
  await other.getByRole('button', { name: 'Delegate ticket' }).click();
  await expect(other.getByTestId('ticket-assignee')).toHaveText('Maya');
  await other.getByLabel('Team manager').selectOption({ label: 'Maya · Finance' });
  await other.getByRole('button', { name: 'Claim AR-2', exact: true }).click();
  await other.getByRole('radio', { name: /Ben.*Invoices, tax/ }).check();
  await other.getByRole('button', { name: 'Delegate ticket' }).click();
  await expect(other.getByTestId('ticket-assignee')).toHaveText('Ben');
  await expect(page.getByRole('button', { name: 'Claim AR-2', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Claim oldest ticket', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('AR-2');
  await expect(
    page.getByRole('region', { name: 'To Do', exact: true }).locator('.ticket-key-link'),
  ).toHaveText(['AR-2', 'FIN-1']);
  await page.getByRole('button', { name: 'Claim oldest ticket', exact: true }).click();
  await expect(page.getByRole('region', { name: 'In Progress', exact: true })).toContainText(
    'AR-2',
  );
});

test('claim rejection refreshes the persisted capacity after a Scale cut', async ({
  page,
  context,
}) => {
  await financeWork(page, ['Ben', 'Ben']);
  await page.getByLabel('Subject-matter expert').selectOption({ label: 'Ben · Finance' });
  await page.getByRole('button', { name: 'Claim FIN-1', exact: true }).click();
  await expect(page.getByLabel('Active work slot')).toContainText('1 / 2');
  const other = await context.newPage();
  await other.goto(page.url());
  await link(other, 'Agents').click();
  await link(other, 'Ben').click();
  await other.getByLabel('Scale', { exact: true }).fill('1');
  await other.getByRole('button', { name: 'Save changes' }).click();
  await expect(other.getByRole('status')).toHaveText('Changes saved.');
  await expect(page.getByLabel('Active work slot')).toContainText('1 / 2');
  await page.getByRole('button', { name: 'Claim oldest ticket', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('1 of 1');
  await expect(page.getByLabel('Active work slot')).toContainText('1 / 1');
});

test('agent profile refreshes when a claim commits during same-tab navigation', async ({
  page,
}) => {
  await financeWork(page, ['Ben']);
  await page.getByLabel('Subject-matter expert').selectOption({ label: 'Ben · Finance' });
  await holdWorkspaceStore(page, 'diagnostics');
  let reads = 0;
  page.on('console', (message) => {
    if (message.text().startsWith('Hive ticket.list loaded')) reads += 1;
  });
  try {
    await page.getByRole('button', { name: 'Claim FIN-1', exact: true }).click();
    await link(page, 'Agents').click();
    await link(page, 'Ben').click();
    await expect.poll(() => reads).toBeGreaterThanOrEqual(2);
  } finally {
    await releaseTickets(page);
  }
  await expect(page.getByLabel('Active work slot')).toContainText('1 / 2');
  await expect(page.getByRole('region', { name: 'Now', exact: true })).toContainText('FIN-1');
  await expect(page.getByRole('region', { name: 'Next', exact: true })).not.toContainText('FIN-1');
});

test('a losing claim reports a board-only refresh failure without claiming a save', async ({
  page,
  context,
}) => {
  await startCompany(page);
  await link(page, 'Teams').click();
  await addProfile(page, 'Ben', 'Rowan');
  await page.goto('/owner/tickets/AR-1');
  await page.getByRole('radio', { name: 'Rowan (Root manager)' }).check();
  await page.getByRole('button', { name: 'Claim AR-1', exact: true }).click();
  await page.getByLabel('Work title', { exact: true }).fill('Review invoices');
  await page.getByLabel('Desired outcome', { exact: true }).fill('Check totals');
  await page.getByRole('radio', { name: /Ben.*Invoices/ }).check();
  await page.getByRole('button', { name: 'Delegate ticket' }).click();
  await expect(page.getByTestId('ticket-assignee')).toHaveText('Ben');
  await link(page, 'Back to Rowan’s board').click();
  await page.getByRole('radio', { name: 'Owner', exact: true }).check();
  await page.getByRole('button', { name: 'Talk to Rowan' }).click();
  await page.getByLabel('Message to Rowan').fill('Another ticket');
  await page.getByRole('button', { name: 'Send request' }).click();
  await link(page, 'Open AR-2').waitFor();
  await page.getByRole('button', { name: 'Close chat drawer' }).click();
  await page.getByLabel('Subject-matter expert').selectOption({ label: 'Ben · Atlas Research' });
  const winner = await context.newPage();
  await winner.goto('/owner/tickets/AR-1');
  await winner.getByLabel('Subject-matter expert').selectOption({ label: 'Ben · Atlas Research' });
  await winner.getByRole('button', { name: 'Claim AR-1', exact: true }).click();
  await expect(winner.getByTestId('ticket-state')).toHaveText('In Progress');
  await setTicketMessageCount(winner, 'AR-2', 0);
  await page.getByRole('button', { name: 'Claim AR-1', exact: true }).click();
  const refreshFailure = page.getByRole('alert').filter({ hasText: 'couldn’t refresh' });
  await expect(refreshFailure).toBeVisible();
  await expect(refreshFailure).not.toContainText('Saved.');
  await expect(page.getByRole('alert').filter({ hasText: 'has been refreshed' })).toHaveCount(0);
  await setTicketMessageCount(winner, 'AR-2', 1);
  await page.getByRole('button', { name: 'Retry board refresh', exact: true }).click();
  await expect(refreshFailure).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'In Progress', exact: true })).toContainText(
    'AR-1',
  );
  await link(page, 'AR-1').click();
  await page.getByRole('tab', { name: 'History' }).click();
  await expect(
    page.getByRole('tabpanel').getByRole('listitem').filter({ hasText: 'Ben claimed AR-1' }),
  ).toHaveCount(1);
});

test.describe('locale-independent pickup', () => {
  test.use({ locale: 'da-DK' });

  test('equal ready-time and number ties use the same key order in Danish', async ({ page }) => {
    await financeWork(page, ['Ben', 'Ben', 'Ben']);
    await page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('hive-owner');
        request.onsuccess = () => {
          resolve(request.result);
        };
        request.onerror = () => {
          reject(request.error ?? Error('Cannot open test database'));
        };
      });
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction('tickets', 'readwrite');
          tx.oncomplete = () => {
            resolve();
          };
          tx.onabort = () => {
            reject(tx.error ?? Error('Test transaction aborted'));
          };
          const store = tx.objectStore('tickets');
          for (const [index, key] of ['ZZ-7', 'AA-7', 'BB-2'].entries()) {
            const request = store.index('by-key').get(`FIN-${String(index + 1)}`);
            request.onsuccess = () =>
              store.put({
                ...request.result,
                key,
                number: Number(key.split('-')[1]),
                originalReadyAt: '2026-12-12T00:00:00.000Z',
              });
          }
        });
      } finally {
        db.close();
      }
    });
    await page.reload();
    await page.getByLabel('Subject-matter expert').selectOption({ label: 'Ben · Finance' });
    await expect(
      page.getByRole('region', { name: 'To Do', exact: true }).locator('.ticket-key-link'),
    ).toHaveText(['BB-2', 'AA-7', 'ZZ-7']);
    for (const key of ['BB-2', 'AA-7']) {
      await page.getByRole('button', { name: 'Claim oldest ticket', exact: true }).click();
      await expect(page.getByRole('region', { name: 'In Progress', exact: true })).toContainText(
        key,
      );
    }
    await link(page, 'Agents').click();
    await link(page, 'Ben').click();
    await expect(
      page.getByRole('region', { name: 'Now', exact: true }).getByRole('link'),
    ).toHaveText(['BB-2', 'AA-7']);
    await expect(page.getByRole('region', { name: 'Next', exact: true })).toContainText('ZZ-7');
  });
});
