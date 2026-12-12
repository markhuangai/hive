import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import {
  addProfile,
  link,
  startCompany,
  setTicketMessageCount,
  holdTickets,
  releaseTickets,
  holdWorkspaceStore,
  fillLocalStorage,
} from './organization-helpers';
import type { RecordedOperation, Ticket } from '../src/features/tickets/ticket';
import type { DiagnosticExport } from '../src/workspace/diagnostics';

async function salesPlan(page: Page) {
  await startCompany(page, 'Prepare the customer plan.');
  await link(page, 'Teams').click();
  await addProfile(page, 'Avery', 'Rowan', 'Sales');
  await addProfile(page, 'Maya', 'Rowan', 'Finance');
  await addProfile(page, 'Dana', 'Maya', 'Billing');
  await addProfile(page, 'Ben', 'Maya');
  await page.getByRole('button', { name: 'Board', exact: true }).click();
  await page.getByRole('radio', { name: 'Rowan (Root manager)' }).check();
  await link(page, 'AR-1').click();
  await page.getByRole('button', { name: 'Claim AR-1', exact: true }).click();
  await page.getByLabel('Work title', { exact: true }).fill('Customer plan');
  await page
    .getByLabel('Desired outcome', { exact: true })
    .fill('Prepare the annual customer plan');
  await page.getByRole('radio', { name: /Avery.*Sales/ }).check();
  await page.getByRole('button', { name: 'Delegate ticket' }).click();
  await page.getByLabel('Team manager').selectOption({ label: 'Avery · Sales' });
  await page.getByRole('button', { name: 'Claim AR-1', exact: true }).click();
}

async function restoreChildRequest(page: Page) {
  return page.evaluate(async () => {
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
      const request = db.transaction('operations').objectStore('operations').getAll();
      const operations = await new Promise<RecordedOperation[]>((resolve, reject) => {
        request.onsuccess = () => {
          resolve(request.result as RecordedOperation[]);
        };
        request.onerror = () => {
          reject(request.error ?? new Error('IndexedDB request failed'));
        };
      });
      const operation = operations.find((item) => item.kind === 'ticket.child.create');
      if (operation?.kind !== 'ticket.child.create' || operation.request.actor.kind !== 'agent')
        throw Error('Missing child receipt');
      const childRequest = db.transaction('tickets').objectStore('tickets').get(operation.ticketId);
      const child = await new Promise<Ticket>((resolve, reject) => {
        childRequest.onsuccess = () => {
          resolve(childRequest.result as Ticket);
        };
        childRequest.onerror = () => {
          reject(childRequest.error ?? new Error('Ticket read failed'));
        };
      });
      const input = operation.request;
      const key = `hive-draft:owner:${child.companyId}:${input.ticketId}:child:${operation.request.actor.agentId}`;
      localStorage.setItem(
        key,
        JSON.stringify({
          operationId: operation.operationId,
          body: JSON.stringify({
            title: input.title,
            outcome: input.outcome,
            criteria: input.criteria,
            receivingBoardId: input.receivingBoardId,
            submission: input,
          }),
        }),
      );
      return child.key;
    } finally {
      db.close();
    }
  });
}

async function setFinanceCounter(page: Page, lastNumber: number) {
  await page.evaluate(async (lastNumber) => {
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
        const tx = db.transaction(['boards', 'ticketCounters'], 'readwrite');
        const request = tx.objectStore('boards').getAll();
        request.onsuccess = () => {
          const board = (request.result as { id: string; prefix: string }[]).find(
            (item) => item.prefix === 'FIN',
          );
          if (!board) {
            tx.abort();
            return;
          }
          tx.objectStore('ticketCounters').put({ boardId: board.id, lastNumber });
        };
        tx.oncomplete = () => {
          resolve();
        };
        tx.onabort = () => {
          reject(tx.error ?? Error('No Finance board'));
        };
      });
    } finally {
      db.close();
    }
  }, lastNumber);
}

async function forecast(page: Page) {
  const form = page.getByRole('form', { name: 'Child deliverable' });
  await expect(form).toBeVisible();
  await expect(form.getByRole('option')).toHaveText([
    'Choose a sibling team',
    'Finance · FIN · Maya',
  ]);
  await form.getByLabel('Receiving team').selectOption({ label: 'Finance · FIN · Maya' });
  await form.getByLabel('Child title').fill('Annual forecast');
  await form.getByLabel('Child desired outcome').fill('Forecast the customer revenue');
  await form.getByRole('button', { name: 'Create child deliverable' }).click();
  await expect(link(page, 'Child deliverable FIN-1')).toBeVisible();
}

for (const action of ['retry', 'new'] as const) {
  test(`failed child requests make the ${action} payload explicit`, async ({ page }) => {
    await salesPlan(page);
    await forecast(page);
    await setFinanceCounter(page, 0);
    const form = page.getByRole('form', { name: 'Child deliverable' });
    await form.getByLabel('Receiving team').selectOption({ label: 'Finance · FIN · Maya' });
    await form.getByLabel('Child title').fill('Original forecast');
    await form.getByLabel('Child desired outcome').fill('Original outcome');
    await form.getByRole('button', { name: 'Create child deliverable' }).click();
    await expect(form.getByRole('alert')).toContainText('ConstraintError');
    await expect(form.getByLabel('Child title')).toHaveJSProperty('readOnly', true);
    await expect(form.getByLabel('Child title')).toHaveValue('Original forecast');
    await setFinanceCounter(page, 1);
    if (action === 'new') {
      await form.getByRole('button', { name: 'Start a new request' }).click();
      await expect(form.getByLabel('Child title')).toHaveJSProperty('readOnly', false);
      await form.getByLabel('Child title').fill('New budget');
      await form.getByLabel('Child desired outcome').fill('New budget outcome');
    }
    await form
      .getByRole('button', {
        name: action === 'retry' ? 'Retry original request' : 'Create child deliverable',
      })
      .click();
    await link(page, 'Child deliverable FIN-2').click();
    await expect(page.getByRole('tabpanel')).toContainText(
      action === 'retry' ? 'Original forecast' : 'New budget',
    );
    await expect(page.getByRole('tabpanel')).toContainText(
      action === 'retry' ? 'Original outcome' : 'New budget outcome',
    );
  });
}

for (const fullStorage of [false, true]) {
  test(`a completed child request preserves newer edits from a remounted form with ${fullStorage ? 'full' : 'available'} storage`, async ({
    page,
  }) => {
    await salesPlan(page);
    const form = page.getByRole('form', { name: 'Child deliverable' });
    await form.getByLabel('Receiving team').selectOption({ label: 'Finance · FIN · Maya' });
    await form.getByLabel('Child title').fill('Original forecast');
    await form.getByLabel('Child desired outcome').fill('Original outcome');
    if (fullStorage) await fillLocalStorage(page);
    await holdTickets(page);
    await form.getByRole('button', { name: 'Create child deliverable' }).click();
    await form.getByLabel('Child title').fill('First pending edit');
    await page.getByRole('tab', { name: 'Conversation' }).click();
    await page.getByRole('tab', { name: 'Overview' }).click();
    await form.getByRole('button', { name: 'Start a new request' }).click();
    await form.getByLabel('Child title').fill('Newest draft edit survives the pending submission');
    await releaseTickets(page);
    await expect(link(page, 'Child deliverable FIN-1')).toBeVisible();
    await page.getByRole('tab', { name: 'Conversation' }).click();
    await page.getByRole('tab', { name: 'Overview' }).click();
    await expect(form.getByLabel('Child title')).toHaveValue(
      'Newest draft edit survives the pending submission',
    );
  });
}

test('a child committed from the drawer refreshes the active parent page', async ({ page }) => {
  await salesPlan(page);
  await link(page, 'Back to Avery’s board').click();
  await page.getByRole('link', { name: /Preview AR-1/ }).click();
  await page.getByRole('tab', { name: 'Overview' }).click();
  const form = page.getByRole('form', { name: 'Child deliverable' });
  await form.getByLabel('Receiving team').selectOption({ label: 'Finance · FIN · Maya' });
  await form.getByLabel('Child title').fill('Forecast');
  await form.getByLabel('Child desired outcome').fill('Annual revenue');
  await holdWorkspaceStore(page, 'diagnostics');
  await form.getByRole('button', { name: 'Create child deliverable' }).click();
  await page.getByRole('link', { name: 'Full page ↗' }).click();
  await expect(page.getByTestId('ticket-id')).toHaveText('AR-1');
  await expect(link(page, 'Child deliverable FIN-1')).toHaveCount(0);
  await releaseTickets(page);
  await expect(link(page, 'Child deliverable FIN-1')).toBeVisible();
});

test('Sales requests one Finance child from the full page and Maya delegates it to Ben', async ({
  page,
}) => {
  await salesPlan(page);
  await forecast(page);
  await expect(page.getByTestId('ticket-requester')).toHaveText('Owner');
  await expect(page.getByTestId('ticket-assignee')).toHaveText('Avery');
  await expect(page.getByTestId('ticket-state')).toHaveText('In Progress');
  await expect(page.getByLabel('Active work slot')).toContainText('1 / 1');
  await expect(page.getByLabel('Active work slot')).toContainText('Working on AR-1');
  await link(page, 'Child deliverable FIN-1').click();
  await expect(page.getByTestId('ticket-id')).toHaveText('FIN-1');
  await expect(page.getByTestId('ticket-assignee')).toHaveText('Maya');
  await expect(page.getByTestId('ticket-requester')).toHaveText('Avery');
  await expect(page.getByTestId('ticket-state')).toHaveText('To Do');
  await expect(link(page, 'Parent AR-1')).toBeVisible();
  await expect(page.getByTestId('ticket-board')).toHaveText('Maya’s board');
  await page.getByRole('tab', { name: 'History' }).click();
  await expect(page.getByRole('tabpanel').getByRole('listitem')).toHaveCount(1);
  await expect(page.getByRole('tabpanel')).toContainText('Avery opened FIN-1 in To Do');
  await expect(page.getByRole('tabpanel')).not.toContainText('Rowan');
  await link(page, 'Back to Maya’s board').click();
  await expect(page.getByRole('region', { name: 'To Do', exact: true })).toContainText('FIN-1');
  await expect(page.getByRole('region', { name: 'To Do', exact: true })).toContainText('Maya');
  await link(page, 'FIN-1').click();
  await page.getByLabel('Team manager').selectOption({ label: 'Maya · Finance' });
  await page.getByRole('button', { name: 'Claim FIN-1', exact: true }).click();
  await page.getByRole('radio', { name: /Ben.*Invoices, tax/ }).check();
  await page.getByRole('button', { name: 'Delegate ticket' }).click();
  await expect(page.getByTestId('ticket-assignee')).toHaveText('Ben');
  await page.reload();
  await expect(page.getByTestId('ticket-assignee')).toHaveText('Ben');
  await expect(page.getByRole('tabpanel')).toContainText('Forecast the customer revenue');
  await expect(page.getByRole('tabpanel')).toContainText(/First recipient.*Maya.*Finance/);
  await page.getByRole('tab', { name: 'History' }).click();
  const history = page.getByRole('tabpanel');
  await expect(history.getByRole('listitem')).toHaveCount(3);
  await expect(history).toContainText('Avery opened FIN-1 in To Do');
  await expect(history).toContainText('Maya claimed FIN-1 into In Progress');
  await expect(history).toContainText('Maya delegated FIN-1 to Ben');
  await page.getByRole('tab', { name: 'Overview' }).click();
  await link(page, 'Parent AR-1').click();
  await expect(link(page, 'Child deliverable FIN-1')).toHaveCount(1);
  await page.getByLabel('Team manager').selectOption({ label: 'Avery · Sales' });
  const form = page.getByRole('form', { name: 'Child deliverable' });
  await form.getByLabel('Receiving team').selectOption({ label: 'Finance · FIN · Maya' });
  await form.getByLabel('Child title').fill('Annual forecast');
  await form.getByLabel('Child desired outcome').fill('Forecast the customer revenue');
  await form.getByRole('button', { name: 'Create child deliverable' }).click();
  await expect(link(page, 'Child deliverable FIN-2')).toBeVisible();
});

test('drawer creation and a second-tab replay preserve FIN-1 after Maya delegates to Billing', async ({
  page,
  context,
}) => {
  await salesPlan(page);
  await link(page, 'Back to Avery’s board').click();
  const source = page.getByRole('link', { name: /Preview AR-1/ });
  await expect(source).toBeFocused();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.getByRole('button', { name: 'Dark mode', exact: true }).click();
  await source.press('Enter');
  await page.getByRole('tab', { name: 'Overview' }).press('Enter');
  await forecast(page);
  await link(page, 'Child deliverable FIN-1').press('Enter');
  await page.goBack();
  await expect(source).toBeFocused();
  await page.goForward();
  await page.getByLabel('Team manager').selectOption({ label: 'Maya · Finance' });
  await page.getByRole('button', { name: 'Claim FIN-1', exact: true }).click();
  await page.getByRole('radio', { name: /Dana.*Billing/ }).check();
  await page.getByRole('button', { name: 'Delegate ticket' }).click();
  await expect(page.getByTestId('ticket-board')).toHaveText('Dana’s board');
  await page.reload();
  await expect(page.getByTestId('ticket-id')).toHaveText('FIN-1');
  await expect(page.getByTestId('ticket-assignee')).toHaveText('Dana');
  await expect(page.getByTestId('ticket-requester')).toHaveText('Avery');
  await expect(page.getByRole('tabpanel')).toContainText(/First recipient.*Maya.*Finance/);
  await expect(page.getByRole('tabpanel')).toContainText('Annual forecast');
  await expect(page.getByRole('tabpanel')).toContainText('Forecast the customer revenue');
  const replay = await restoreChildRequest(page);
  expect(replay).toBe('FIN-1');
  const other = await context.newPage();
  await other.goto('/owner/tickets/AR-1');
  await other.getByLabel('Team manager').selectOption({ label: 'Avery · Sales' });
  await other.getByRole('button', { name: 'Retry original request' }).click();
  await expect(link(other, 'Child deliverable FIN-1')).toHaveCount(1);
  await expect(link(other, 'Child deliverable FIN-2')).toHaveCount(0);
  await link(other, 'Child deliverable FIN-1').click();
  await expect(other.getByTestId('ticket-assignee')).toHaveText('Dana');
  await expect(other.getByRole('tabpanel')).toContainText('Annual forecast');
  await expect(other.getByRole('tabpanel')).toContainText('Forecast the customer revenue');
  await expect(other.getByRole('tabpanel')).toContainText(/First recipient.*Maya.*Finance/);
  await other.getByRole('tab', { name: 'History' }).click();
  await expect(other.getByRole('tabpanel')).toContainText('Maya delegated FIN-1 to Dana');
  await link(page, 'Back to Dana’s board').click();
  await expect(page.getByRole('link', { name: /Preview FIN-1/ })).toHaveCount(1);
  await expect(page.getByRole('link', { name: /Preview / })).toHaveCount(1);
  await expect(page.getByRole('link', { name: /BIL-1/ })).toHaveCount(0);
  await expect(page.getByTestId('ticket-prefix')).toHaveText('BIL');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await link(page, 'Teams').click();
  await page.getByRole('link', { name: /Finance board/ }).click();
  await expect(page.getByRole('link', { name: /FIN-1/ })).toHaveCount(0);
  await other.close();
});

test('diagnostics trace creation, replay, handoff, rollback and read-only recovery without ticket prose', async ({
  page,
}, testInfo) => {
  const messages: { level: string; text: string }[] = [];
  page.on('console', (message) => messages.push({ level: message.type(), text: message.text() }));
  await salesPlan(page);
  await forecast(page);
  await restoreChildRequest(page);
  await page.reload();
  await page.getByLabel('Team manager').selectOption({ label: 'Avery · Sales' });
  await page.getByRole('button', { name: 'Retry original request' }).click();
  await expect(link(page, 'Child deliverable FIN-1')).toHaveCount(1);
  await expect(page.getByLabel('Child title')).toHaveValue('');
  await setFinanceCounter(page, 0);
  const form = page.getByRole('form', { name: 'Child deliverable' });
  await form.getByLabel('Receiving team').selectOption({ label: 'Finance · FIN · Maya' });
  await form.getByLabel('Child title').fill('Private duplicate-key attempt');
  await form.getByLabel('Child desired outcome').fill('Private outcome');
  await form.getByRole('button', { name: 'Create child deliverable' }).click();
  await expect(form.getByRole('alert')).toContainText('ConstraintError');
  await expect(link(page, 'Child deliverable FIN-1')).toHaveCount(1);
  await expect(link(page, 'Child deliverable FIN-2')).toHaveCount(0);
  await link(page, 'Child deliverable FIN-1').click();
  await page.getByLabel('Team manager').selectOption({ label: 'Maya · Finance' });
  await page.getByRole('button', { name: 'Claim FIN-1', exact: true }).click();
  await page.getByRole('radio', { name: /Dana.*Billing/ }).check();
  await page.getByRole('button', { name: 'Delegate ticket' }).click();
  await expect(page.getByTestId('ticket-board')).toHaveText('Dana’s board');
  await page.getByRole('button', { name: 'Board', exact: true }).click();
  await page.getByRole('radio', { name: 'Owner', exact: true }).check();
  await page.getByRole('button', { name: 'Talk to Rowan' }).click();
  for (const body of ['Private independent request', 'Private invalid read trigger']) {
    await page.getByRole('button', { name: 'New request', exact: true }).click();
    await page.getByLabel('Message to Rowan').fill(body);
    await page.getByRole('button', { name: 'Send request' }).click();
    await expect(
      link(page, body.includes('independent') ? 'Open AR-2' : 'Open AR-3'),
    ).toBeVisible();
  }
  await page.getByRole('button', { name: /AR-2 To Do/ }).click();
  await setTicketMessageCount(page, 'AR-3', 0);
  await page.getByLabel('Reply as Owner').fill('Private saved reply');
  await page.getByRole('button', { name: 'Send reply' }).click();
  const recovery = page.getByRole('alert').filter({ hasText: 'couldn’t refresh' });
  await expect(recovery).toBeVisible();
  await setTicketMessageCount(page, 'AR-3', 1);
  await page.getByRole('button', { name: 'Retry board refresh' }).click();
  await expect(recovery).toHaveCount(0);
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export diagnostics' }).click();
  const file = await download;
  const path = testInfo.outputPath('diagnostics.json');
  await file.saveAs(path);
  const text = await readFile(path, 'utf8');
  const exported = JSON.parse(text) as DiagnosticExport;
  const events = exported.events;
  const creation = events.find(
    (event) => event.event === 'ticket.create' && event.parentId && event.outcome === 'created',
  );
  if (!creation?.ticketId) throw Error('Missing child creation');
  const operation = events.filter((event) => event.operationId === creation.operationId);
  expect(operation.filter((event) => event.outcome === 'created')).toHaveLength(1);
  expect(operation).toContainEqual(
    expect.objectContaining({ level: 'warn', outcome: 'replayed', ticketId: creation.ticketId }),
  );
  expect(events).toContainEqual(
    expect.objectContaining({
      event: 'ticket.delegate',
      outcome: 'delegated',
      ticketId: creation.ticketId,
      parentId: creation.parentId,
      firstManagerId: creation.firstManagerId,
    }),
  );
  expect(events).toContainEqual(
    expect.objectContaining({
      level: 'error',
      event: 'ticket.create',
      errorType: 'ConstraintError',
      outcome: 'failed',
    }),
  );
  for (const prefix of ['FIN', 'BIL'])
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'ticket.list',
        prefix,
        rootPrefix: 'AR',
        outcome: 'loaded',
      }),
    );
  const failure = events.find(
    (event) =>
      event.event === 'ticket.list' && event.failureScope === 'board' && event.outcome === 'failed',
  );
  expect(failure).toBeDefined();
  expect(events).toContainEqual(
    expect.objectContaining({
      operationId: failure?.operationId,
      event: 'ticket.list',
      outcome: 'loaded',
      attempt: 2,
    }),
  );
  expect(new Set(events.map((event) => event.level))).toEqual(new Set(['info', 'warn', 'error']));
  expect(exported.droppedCount).toBe(0);
  for (const value of [
    'Avery',
    'Maya',
    'Annual forecast',
    'Forecast the customer revenue',
    'Private outcome',
    'Private duplicate-key attempt',
    'Private independent request',
    'Private invalid read trigger',
    'Private saved reply',
  ]) {
    expect(text).not.toContain(value);
    expect(JSON.stringify(messages)).not.toContain(value);
  }
  await testInfo.attach('diagnostics', { path, contentType: 'application/json' });
  await testInfo.attach('browser-console', {
    body: JSON.stringify(messages),
    contentType: 'application/json',
  });
});
