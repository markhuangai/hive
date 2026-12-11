import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';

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
  ticketId?: string;
  ticketKey?: string;
  activeTicketId?: string;
  messageId?: string;
  messageSequence?: number;
  state?: string;
  reason?: string;
}

interface DiagnosticExport {
  workspaceKind: string;
  events: DiagnosticEvent[];
}

async function setUpCompany(page: Page, company: string, rootManager: string): Promise<void> {
  await page.goto('/');
  await expect(page).toHaveTitle('Hive');
  await page.getByLabel('Company name').fill(company);
  await page.getByLabel('Root manager name').fill(rootManager);
  await page.getByRole('button', { name: 'Create company' }).click();
  await expect(page.getByRole('heading', { level: 1, name: company })).toBeVisible();
}

async function expectDetailHeader(
  page: Page,
  expected: {
    key: string;
    kind: string;
    state: string;
    requester: string;
    assignee: string;
    board: string;
    nextActor: string;
  },
): Promise<void> {
  const header = page.getByTestId('ticket-header');
  await expect(header.getByTestId('ticket-id')).toHaveText(expected.key);
  await expect(header.getByTestId('ticket-kind')).toHaveText(expected.kind);
  await expect(header.getByTestId('ticket-state')).toHaveText(expected.state);
  await expect(header.getByTestId('ticket-requester')).toHaveText(expected.requester);
  await expect(header.getByTestId('ticket-assignee')).toHaveText(expected.assignee);
  await expect(header.getByTestId('ticket-board')).toHaveText(expected.board);
  await expect(header.getByTestId('ticket-next-actor')).toHaveText(expected.nextActor);
}

async function exportDiagnostics(page: Page): Promise<DiagnosticExport> {
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export diagnostics' }).click();
  const download = await downloadPromise;
  return JSON.parse(await readFile(await download.path(), 'utf8')) as DiagnosticExport;
}

test('a root request opens the same ticket detail by keyboard from the board card and owner chat', async ({
  page,
}) => {
  await setUpCompany(page, 'Acme Robotics', 'Rowan');

  const chat = page.getByRole('region', { name: 'Talk to Rowan' });
  await expect(chat).toBeVisible();
  await chat.getByLabel('Message to Rowan').fill('Draft the Q3 product roadmap.');
  await chat.getByRole('button', { name: 'Send request' }).click();

  const expectedHeader = {
    key: 'AR-1',
    kind: 'Work',
    state: 'To Do',
    requester: 'Owner',
    assignee: 'Rowan',
    board: 'Rowan’s board',
    nextActor: 'Rowan',
  };

  const boardCard = page.locator('[data-ticket-card-id="AR-1"]');
  await expect(boardCard).toBeVisible();
  await boardCard.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/owner\/tickets\/AR-1$/);
  await expectDetailHeader(page, expectedHeader);

  await page.getByRole('link', { name: 'Back to Rowan’s board' }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(boardCard).toBeFocused();

  const chatTicketLink = chat.getByRole('link', { name: 'Open AR-1' });
  await expect(chatTicketLink).toBeVisible();
  await chatTicketLink.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/owner\/tickets\/AR-1$/);
  await expectDetailHeader(page, expectedHeader);

  await page.goBack();
  await expect(page).toHaveURL(/\/$/);
  await expect(boardCard).toBeFocused();
});

test('Rowan claims, asks a follow-up, owner replies, reload preserves tabs, and phone return restores focus', async ({
  page,
}) => {
  await setUpCompany(page, 'Acme Robotics', 'Rowan');

  const chat = page.getByRole('region', { name: 'Talk to Rowan' });
  await chat.getByLabel('Message to Rowan').fill('Audit the deployment checklist.');
  await chat.getByRole('button', { name: 'Send request' }).click();

  await page.getByRole('radio', { name: 'Rowan (Root manager)' }).check();

  // Root manager cannot post a follow-up before claiming the ticket into In Progress.
  await chat.getByLabel('Follow-up as Rowan').fill('Should staging be included?');
  await chat.getByRole('button', { name: 'Send reply' }).click();
  await expect(chat.getByRole('alert')).toContainText('claim this ticket into In Progress');

  await chat.getByRole('button', { name: 'Claim AR-1' }).click();
  await expect(page.getByRole('region', { name: 'In Progress' })).toContainText('AR-1');

  await chat.getByRole('button', { name: 'Send reply' }).click();
  await expect(chat).toContainText('Should staging be included?');

  await page.getByRole('radio', { name: 'Owner' }).check();
  await chat.getByLabel('Reply as Owner').fill('Yes, cover staging and production.');
  await chat.getByRole('button', { name: 'Send reply' }).click();
  await expect(chat).toContainText('Yes, cover staging and production.');

  await chat.getByRole('link', { name: 'Open AR-1' }).click();
  await expect(page).toHaveURL(/\/owner\/tickets\/AR-1$/);

  await page.reload();
  await expectDetailHeader(page, {
    key: 'AR-1',
    kind: 'Work',
    state: 'In Progress',
    requester: 'Owner',
    assignee: 'Rowan',
    board: 'Rowan’s board',
    nextActor: 'Rowan',
  });

  await page.getByRole('tab', { name: 'Conversation' }).click();
  const conversation = page.getByRole('tabpanel', { name: 'Conversation' });
  const items = conversation.locator('ol.message-list > li');
  await expect(items).toHaveCount(3);
  await expect(items.nth(0)).toContainText('Owner');
  await expect(items.nth(0)).toContainText('Audit the deployment checklist.');
  await expect(items.nth(0).locator('time')).toHaveAttribute('datetime', /.+/);
  await expect(items.nth(1)).toContainText('Rowan');
  await expect(items.nth(1)).toContainText('Should staging be included?');
  await expect(items.nth(1).locator('time')).toHaveAttribute('datetime', /.+/);
  await expect(items.nth(2)).toContainText('Owner');
  await expect(items.nth(2)).toContainText('Yes, cover staging and production.');
  await expect(items.nth(2).locator('time')).toHaveAttribute('datetime', /.+/);

  await page.getByRole('tab', { name: 'History' }).click();
  const history = page.getByRole('tabpanel', { name: 'History' });
  await expect(history).toContainText('Owner opened AR-1 in To Do');
  await expect(history).toContainText('Rowan claimed AR-1 into In Progress');

  await page.setViewportSize({ width: 390, height: 844 });
  const hasHorizontalOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth,
  );
  expect(hasHorizontalOverflow).toBe(false);

  await page.getByRole('link', { name: 'Back to Rowan’s board' }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.locator('[data-ticket-card-id="AR-1"]')).toBeFocused();
});

test('occupied claim is rejected, identical sends stay distinct, multiple threads coexist, and duplicate send replay is correlated in diagnostics', async ({
  page,
  context,
}) => {
  await setUpCompany(page, 'Acme Robotics', 'Rowan');
  const chat = page.getByRole('region', { name: 'Talk to Rowan' });

  await chat.getByLabel('Message to Rowan').fill('Review security headers.');
  await chat.getByRole('button', { name: 'Send request' }).click();

  await chat.getByRole('button', { name: 'New request' }).click();
  await chat.getByLabel('Message to Rowan').fill('Review security headers.');
  await chat.getByRole('button', { name: 'Send request' }).click();

  const threads = chat.getByRole('list', { name: 'Threads with Rowan' }).locator('> li');
  await expect(threads).toHaveCount(2);
  await expect(threads.nth(0)).toContainText('AR-1');
  await expect(threads.nth(1)).toContainText('AR-2');

  await page.getByRole('radio', { name: 'Rowan (Root manager)' }).check();
  await page.getByRole('button', { name: 'Claim oldest ticket' }).click();
  await expect(page.getByRole('region', { name: 'In Progress' })).toContainText('AR-1');
  await expect(page.getByRole('region', { name: 'To Do' })).toContainText('AR-2');

  // Attempting to claim AR-2 while Rowan is occupied rejects and preserves the single active slot.
  await page
    .getByRole('region', { name: 'To Do' })
    .getByRole('button', { name: 'Claim AR-2' })
    .click();
  await expect(page.getByRole('alert')).toContainText('already working on AR-1');
  await expect(
    page.getByRole('region', { name: 'In Progress' }).locator('[data-ticket-card-id]'),
  ).toHaveCount(1);
  await expect(
    page.getByRole('region', { name: 'To Do' }).locator('[data-ticket-card-id]'),
  ).toHaveCount(1);

  // Two intentional replies with identical words remain distinct messages.
  await page.getByRole('radio', { name: 'Owner' }).check();
  await page.locator('[data-ticket-card-id="AR-1"]').click();
  await page.getByRole('tab', { name: 'Conversation' }).click();

  await page.getByLabel('Reply as Owner').fill('Confirmed.');
  await page.getByRole('button', { name: 'Send reply' }).click();
  await expect(page.locator('ol.message-list > li')).toHaveCount(2);
  await page.getByLabel('Reply as Owner').fill('Confirmed.');
  await page.getByRole('button', { name: 'Send reply' }).click();
  await expect(page.locator('ol.message-list > li')).toHaveCount(3);

  // Stale-tab post-commit replay: Tab 1 drafts a reply, Tab 2 hydrates the same operationId,
  // Tab 1 commits, then stale Tab 2 replays the exact same send after the first write commits.
  const secretWords = 'Ship after Friday freeze.';
  await page.getByLabel('Reply as Owner').fill(secretWords);

  const staleTab = await context.newPage();
  await staleTab.goto('/owner/tickets/AR-1');
  await staleTab.getByRole('tab', { name: 'Conversation' }).click();
  await expect(staleTab.getByLabel('Reply as Owner')).toHaveValue(secretWords);

  await page.getByRole('button', { name: 'Send reply' }).click();
  await expect(page.locator('ol.message-list > li')).toHaveCount(4);

  await staleTab.getByRole('button', { name: 'Send reply' }).click();
  await expect(staleTab.locator('ol.message-list > li')).toHaveCount(4);
  await expect(staleTab.locator('ol.message-list > li').nth(3)).toContainText(secretWords);

  // If a second tab edits a shared draft after the first tab commits it, conflict preserves the
  // edited text and rotates the operation ID so retrying saves the edited message.
  const sharedDraft = 'Original note before edit.';
  const editedDraft = 'Updated note after first tab committed.';
  await page.getByLabel('Reply as Owner').fill(sharedDraft);
  const editingTab = await context.newPage();
  await editingTab.goto('/owner/tickets/AR-1');
  await editingTab.getByRole('tab', { name: 'Conversation' }).click();
  await expect(editingTab.getByLabel('Reply as Owner')).toHaveValue(sharedDraft);

  await page.getByRole('button', { name: 'Send reply' }).click();
  await expect(page.locator('ol.message-list > li')).toHaveCount(5);

  await editingTab.getByLabel('Reply as Owner').fill(editedDraft);
  await editingTab.getByRole('button', { name: 'Send reply' }).click();
  await expect(editingTab.getByRole('alert')).toContainText('conflicted with a previous operation');
  await expect(editingTab.getByLabel('Reply as Owner')).toHaveValue(editedDraft);

  await editingTab.getByRole('button', { name: 'Send reply' }).click();
  await expect(editingTab.locator('ol.message-list > li')).toHaveCount(6);
  await expect(editingTab.locator('ol.message-list > li').nth(5)).toContainText(editedDraft);

  const diagnostics = await exportDiagnostics(page);
  const replayed = diagnostics.events.find(
    (event) => event.event === 'ticket.message.append' && event.outcome === 'replayed',
  );
  expect(replayed).toBeDefined();
  const duplicateEvents = diagnostics.events.filter(
    (event) => event.operationId === replayed?.operationId,
  );
  expect(duplicateEvents).toHaveLength(2);
  expect(duplicateEvents[0]).toMatchObject({
    level: 'info',
    event: 'ticket.message.append',
    outcome: 'appended',
    ticketKey: 'AR-1',
    messageSequence: 4,
    state: 'in-progress',
  });
  expect(duplicateEvents[1]).toMatchObject({
    level: 'warn',
    event: 'ticket.message.append',
    outcome: 'replayed',
    reason: 'duplicate-operation',
    ticketId: duplicateEvents[0]?.ticketId,
    messageId: duplicateEvents[0]?.messageId,
    messageSequence: 4,
    state: 'in-progress',
  });

  const occupiedWarning = diagnostics.events.find(
    (event) => event.event === 'ticket.claim' && event.reason === 'active-slot-occupied',
  );
  expect(occupiedWarning).toMatchObject({
    level: 'warn',
    outcome: 'rejected',
    activeTicketId: duplicateEvents[0]?.ticketId,
  });
  expect(JSON.stringify(diagnostics)).not.toContain(secretWords);
  expect(JSON.stringify(diagnostics)).not.toContain('Review security headers.');
});

test('direct sample ticket URLs load seeded records and unknown keys show a recovery route', async ({
  page,
}) => {
  await page.goto('/sample/tickets/NS-1');
  await expectDetailHeader(page, {
    key: 'NS-1',
    kind: 'Work',
    state: 'In Progress',
    requester: 'Owner',
    assignee: 'Mira Chen',
    board: 'Mira Chen’s board',
    nextActor: 'Mira Chen',
  });

  await page.getByRole('tab', { name: 'Conversation' }).click();
  await expect(page.locator('ol.message-list > li')).toHaveCount(3);
  await page.getByRole('tab', { name: 'History' }).click();
  await expect(page.getByRole('tabpanel', { name: 'History' })).toContainText(
    'Mira Chen claimed NS-1 into In Progress',
  );

  await page.goto('/sample/tickets/not-a-key');
  await expect(page.getByRole('heading', { name: 'Ticket not found' })).toBeVisible();
  await page.getByRole('link', { name: 'Back to Mira Chen’s board' }).click();
  await expect(page).toHaveURL(/\/sample$/);
  await expect(page.locator('[data-ticket-card-id="NS-1"]')).toBeVisible();
});

test('upgrading a v1 browser profile preserves the company and root board while enabling tickets', async ({
  page,
}) => {
  const companyId = 'company-11111111-1111-4111-8111-111111111111';
  const rootAgentId = 'agent-22222222-2222-4222-8222-222222222222';
  const boardId = 'board-33333333-3333-4333-8333-333333333333';

  // Serve a blank shell once on the app origin so IndexedDB starts at schema v1 before v2 boots.
  await page.route('/', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<!doctype html><body></body>',
    });
  });
  await page.goto('/');
  await page.evaluate(
    async ({ companyId: cId, rootAgentId: aId, boardId: bId }) => {
      const createdAt = '2026-12-10T12:00:00.000Z';
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.open('hive-owner', 1);
        request.onupgradeneeded = () => {
          const db = request.result;
          db.createObjectStore('workspace');
          db.createObjectStore('companies', { keyPath: 'id' });
          db.createObjectStore('agents', { keyPath: 'id' });
          db.createObjectStore('boards', { keyPath: 'id' });
          db.createObjectStore('prefixes', { keyPath: 'prefix' });
          db.createObjectStore('diagnostics', { keyPath: 'sequence', autoIncrement: true });
          db.createObjectStore('diagnosticCounters');
        };
        request.onsuccess = () => {
          const db = request.result;
          const tx = db.transaction(
            ['workspace', 'companies', 'agents', 'boards', 'prefixes', 'diagnostics'],
            'readwrite',
          );
          tx.objectStore('workspace').add(
            {
              companyId: cId,
              rootAgentId: aId,
              boardId: bId,
              setupOperationId: 'op-v1-setup',
              createdAt,
            },
            'current',
          );
          tx.objectStore('companies').add({ id: cId, name: 'Legacy Corp', createdAt });
          tx.objectStore('agents').add({
            id: aId,
            companyId: cId,
            name: 'Rowan',
            managerId: null,
            createdAt,
          });
          tx.objectStore('boards').add({
            id: bId,
            companyId: cId,
            ownerAgentId: aId,
            prefix: 'LC',
            createdAt,
          });
          tx.objectStore('prefixes').add({ prefix: 'LC', boardId: bId, issuedAt: createdAt });
          tx.objectStore('diagnostics').add({
            at: createdAt,
            level: 'info',
            event: 'workspace.setup',
            operationId: 'op-v1-setup',
            workspaceKind: 'owner',
            schemaVersion: 1,
            outcome: 'created',
            companyId: cId,
            rootAgentId: aId,
            boardId: bId,
            prefix: 'LC',
          });
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => {
            reject(tx.error ?? new Error('v1 seed failed'));
          };
        };
        request.onerror = () => {
          reject(request.error ?? new Error('v1 open failed'));
        };
      });
    },
    { companyId, rootAgentId, boardId },
  );

  await page.unroute('/');
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1, name: 'Legacy Corp' })).toBeVisible();
  await expect(page.getByTestId('ticket-prefix')).toHaveText('LC');

  const chat = page.getByRole('region', { name: 'Talk to Rowan' });
  await chat.getByLabel('Message to Rowan').fill('Confirm post-upgrade ticket creation.');
  await chat.getByRole('button', { name: 'Send request' }).click();
  await expect(page.locator('[data-ticket-card-id="LC-1"]')).toBeVisible();

  const diagnostics = await exportDiagnostics(page);
  expect(diagnostics.events.find((event) => event.operationId === 'op-v1-setup')).toMatchObject({
    companyId,
    rootAgentId,
    boardId,
  });
  expect(diagnostics.events.find((event) => event.event === 'ticket.create')).toMatchObject({
    level: 'info',
    ticketKey: 'LC-1',
    outcome: 'created',
  });
});
