import {
  holdTickets,
  releaseTickets,
  setTicketMessageCount,
  startCompany,
  link,
  addProfile,
  holdWorkspaceStore,
  fillLocalStorage,
} from './organization-helpers';
import { readFile } from 'node:fs/promises';
import { expect, test, type Locator, type Page } from '@playwright/test';

test('an aborted newer team read permits the completed root refresh to update owner threads', async ({
  page,
  context,
}) => {
  await startCompany(page);
  await link(page, 'Teams').click();
  await addProfile(page, 'Maya', 'Rowan', 'Finance');
  await page.getByRole('button', { name: 'Board', exact: true }).click();
  const other = await context.newPage();
  await other.goto('/');
  await other.getByRole('button', { name: 'Talk to Rowan' }).click();
  await other.getByLabel('Message to Rowan').fill('Unseen second request');
  await other.getByRole('button', { name: 'Send request' }).click();
  await expect(link(other, 'Open AR-2')).toBeVisible();
  await setTicketMessageCount(other, 'AR-2', 0);
  await page.getByRole('button', { name: 'Talk to Rowan' }).click();
  await page.getByRole('button', { name: 'New request', exact: true }).click();
  await page.getByLabel('Message to Rowan').fill('Trigger a root refresh');
  await page.getByRole('button', { name: 'Send request' }).click();
  await expect(link(page, 'Open AR-3')).toBeVisible();
  await page.getByRole('button', { name: 'Close chat drawer' }).click();
  await expect(page.getByRole('button', { name: 'Retry board refresh' })).toBeEnabled();
  await setTicketMessageCount(other, 'AR-2', 1);
  await holdWorkspaceStore(other, 'diagnostics');
  const listed = page.waitForEvent('console', {
    predicate: (message) => message.text().startsWith('Hive ticket.list loaded'),
  });
  await page.getByRole('button', { name: 'Retry board refresh' }).click();
  await listed;
  await link(page, 'Teams').click();
  await page.getByRole('link', { name: /Finance board/ }).click();
  await expect(page.getByText('Opening team board…')).toBeVisible();
  await page.getByRole('button', { name: 'Board', exact: true }).click();
  await releaseTickets(other);
  await expect(page.getByRole('link', { name: /Preview AR-2/ })).toBeVisible();
  await page.getByRole('button', { name: 'Talk to Rowan' }).click();
  await expect(link(page, 'Open AR-2')).toBeVisible();
  await other.close();
});

test('#33 keeps a committed root claim after navigating away during its write', async ({
  page,
}) => {
  await startCompany(page);
  await page.getByRole('radio', { name: 'Rowan (Root manager)' }).check();
  await page.getByRole('link', { name: /Preview AR-1/ }).click();
  await holdTickets(page);
  await page.getByTestId('ticket-header').getByRole('button', { name: 'Claim AR-1' }).click();
  await expect(
    page.getByTestId('ticket-header').getByRole('button', { name: 'Claim AR-1' }),
  ).toBeDisabled();
  await link(page, 'Agents').click();
  await releaseTickets(page);
  await page.getByRole('button', { name: 'Board', exact: true }).click();
  await expect(page.getByRole('region', { name: 'In Progress', exact: true })).toContainText(
    'AR-1',
  );
  await expect(page.getByLabel('Active work slot')).toContainText('Working on AR-1');
});

for (const operation of ['create', 'reply'] as const) {
  test(`#33 keeps a root ${operation} committed while another route is open`, async ({ page }) => {
    await startCompany(page);
    await page.getByRole('button', { name: 'Talk to Rowan' }).click();
    if (operation === 'create')
      await page.getByRole('button', { name: 'New request', exact: true }).click();
    if (operation === 'reply') await page.getByRole('button', { name: /AR-1 To Do/ }).click();
    await page
      .getByLabel(operation === 'create' ? 'Message to Rowan' : 'Reply as Owner')
      .fill('Saved across navigation');
    await holdTickets(page);
    await page
      .getByRole('button', { name: operation === 'create' ? 'Send request' : 'Send reply' })
      .click();
    await link(page, 'Agents').click();
    await releaseTickets(page);
    await page.getByRole('button', { name: 'Board', exact: true }).click();
    if (operation === 'create') {
      await expect(page.getByRole('link', { name: /Preview AR-2/ })).toBeVisible();
      await page.getByRole('button', { name: 'Talk to Rowan' }).click();
      await expect(link(page, 'Open AR-2')).toBeVisible();
      await expect(page.getByRole('list', { name: 'Threads with Rowan' })).toContainText(
        'Saved across navigation',
      );
    } else {
      await page.getByRole('link', { name: /Preview AR-1/ }).click();
      await expect(page.getByRole('tabpanel')).toContainText('Saved across navigation');
    }
  });
}

for (const repaired of [true, false]) {
  test(`#35 retains root failure after Finance success and #36 settles a ${repaired ? 'repaired' : 'failing'} Retry across navigation`, async ({
    page,
  }) => {
    await startCompany(page);
    await link(page, 'Teams').click();
    await addProfile(page, 'Maya', 'Rowan', 'Finance');
    await page.getByRole('button', { name: 'Board', exact: true }).click();
    await page.getByRole('radio', { name: 'Rowan (Root manager)' }).check();
    await link(page, 'AR-1').click();
    await page.getByRole('button', { name: 'Claim AR-1', exact: true }).click();
    await page.getByLabel('Work title').fill('Forecast');
    await page.getByLabel('Desired outcome').fill('Prepare a forecast');
    await page.getByRole('radio', { name: /Maya.*Finance/ }).check();
    await page.getByRole('button', { name: 'Delegate ticket' }).click();
    await expect(page.getByTestId('ticket-assignee')).toHaveText('Maya');
    await page.getByRole('button', { name: 'Board', exact: true }).click();
    await page.getByRole('radio', { name: 'Owner', exact: true }).check();
    await page.getByRole('button', { name: 'Talk to Rowan' }).click();
    await page.getByLabel('Message to Rowan').fill('Other request');
    await page.getByRole('button', { name: 'Send request' }).click();
    await page.getByRole('button', { name: 'New request', exact: true }).click();
    await page.getByLabel('Message to Rowan').fill('Unrelated owner request');
    await page.getByRole('button', { name: 'Send request' }).click();
    await page.getByRole('button', { name: /AR-2 To Do/ }).click();
    await setTicketMessageCount(page, 'AR-3', 0);
    await page.getByLabel('Reply as Owner').fill('Saved despite refresh failure');
    await page.getByRole('button', { name: 'Send reply' }).click();
    const banner = page.getByRole('alert').filter({ hasText: 'couldn’t refresh' });
    await expect(banner).toBeVisible();
    await setTicketMessageCount(page, 'AR-3', 1);
    await link(page, 'Teams').click();
    await page.getByRole('link', { name: /Finance board/ }).click();
    await expect(page.getByRole('heading', { name: 'Maya’s board' })).toBeVisible();
    await page.getByLabel('Team manager').selectOption({ label: 'Maya · Finance' });
    await page.getByRole('link', { name: /Preview AR-1/ }).click();
    await page.getByTestId('ticket-header').getByRole('button', { name: 'Claim AR-1' }).click();
    await expect(page.getByTestId('ticket-state')).toHaveText('In Progress');
    await page.getByRole('button', { name: 'Board', exact: true }).click();
    await expect(banner).toBeVisible();
    if (!repaired) await setTicketMessageCount(page, 'AR-3', 0);
    await holdTickets(page);
    await page.getByRole('button', { name: 'Retry board refresh' }).click();
    await expect(page.getByRole('button', { name: 'Retry board refresh' })).toBeDisabled();
    await link(page, 'Agents').click();
    await releaseTickets(page);
    await page.getByRole('button', { name: 'Board', exact: true }).click();
    if (!repaired) {
      await expect(banner).toBeVisible();
      await expect(page.getByRole('button', { name: 'Retry board refresh' })).toBeEnabled();
      await setTicketMessageCount(page, 'AR-3', 1);
      await page.getByRole('button', { name: 'Retry board refresh' }).click();
    }
    await expect(banner).toHaveCount(0);
  });
}

test('#33 isolates a held owner write from sample boards, threads and recovery errors', async ({
  page,
}) => {
  await startCompany(page);
  await page.getByRole('radio', { name: 'Rowan (Root manager)' }).check();
  await page.getByRole('link', { name: /Preview AR-1/ }).click();
  await holdTickets(page);
  await page.getByTestId('ticket-header').getByRole('button', { name: 'Claim AR-1' }).click();
  await expect(
    page.getByTestId('ticket-header').getByRole('button', { name: 'Claim AR-1' }),
  ).toBeDisabled();
  await page.getByRole('button', { name: 'Explore the Northstar Studio sample' }).click();
  await expect(page.getByRole('link', { name: /Preview NS-1/ })).toBeVisible();
  await releaseTickets(page);
  await expect(page.getByRole('link', { name: /AR-1/ })).toHaveCount(0);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByLabel('Active work slot')).toContainText('Working on NS-1');
  await page.getByRole('button', { name: 'Talk to Mira Chen' }).click();
  await expect(link(page, 'Open NS-1')).toBeVisible();
  await expect(link(page, 'Open NS-2')).toBeVisible();
  await expect(link(page, 'Open AR-1')).toHaveCount(0);
  await page.getByRole('button', { name: 'Leave sample' }).click();
  await expect(page.getByRole('region', { name: 'In Progress', exact: true })).toContainText(
    'AR-1',
  );
  await expect(page.getByRole('link', { name: /NS-/ })).toHaveCount(0);
  await expect(page.getByLabel('Active work slot')).toContainText('Working on AR-1');
  await expect(page.getByRole('alert')).toHaveCount(0);
  await page.getByRole('button', { name: 'Talk to Rowan' }).click();
  await expect(link(page, 'Open AR-1')).toBeVisible();
  await expect(link(page, 'Open NS-1')).toHaveCount(0);
});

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

async function openRootChat(page: Page, rootManager: string): Promise<Locator> {
  const chat = page.getByRole('region', { name: `Talk to ${rootManager}` });
  if (!(await chat.isVisible())) {
    await page.getByRole('button', { name: `Talk to ${rootManager}` }).click();
  }
  await expect(chat).toBeVisible();
  return chat;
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

test('drafts belong to the company and ticket that created them', async ({
  page,
  context,
  browser,
}) => {
  await setUpCompany(page, 'Acme Robotics', 'Rowan');
  const chat = await openRootChat(page, 'Rowan');
  await chat.getByLabel('Message to Rowan').fill('First company request');
  await chat.getByRole('button', { name: 'Send request' }).click();
  await chat.getByLabel('Reply as Owner').fill('First company reply draft');
  await chat.getByRole('button', { name: 'New request' }).click();
  await chat.getByLabel('Message to Rowan').fill('First company new draft');

  await page.reload();
  await openRootChat(page, 'Rowan');
  await expect(chat.getByLabel('Message to Rowan')).toHaveValue('First company new draft');
  await chat.getByRole('link', { name: 'Open AR-1' }).click();
  await page.getByRole('tab', { name: 'Conversation' }).click();
  await expect(page.getByLabel('Reply as Owner')).toHaveValue('First company reply draft');

  // Restore localStorage without IndexedDB, as when only the workspace database is cleared.
  const fresh = await browser.newContext({
    baseURL: new URL(page.url()).origin,
    storageState: await context.storageState({ indexedDB: false }),
  });
  try {
    const second = await fresh.newPage();
    await setUpCompany(second, 'Atlas Research', 'Dana');
    const secondChat = await openRootChat(second, 'Dana');
    await expect.soft(secondChat.getByLabel('Message to Dana')).toHaveValue('');
    await secondChat.getByLabel('Message to Dana').fill('Second company request');
    await secondChat.getByRole('button', { name: 'Send request' }).click();
    await expect(secondChat.getByLabel('Reply as Owner')).toHaveValue('');
    await secondChat.getByRole('link', { name: 'Open AR-1' }).click();
    await second.getByRole('tab', { name: 'Conversation' }).click();
    await expect(second.getByLabel('Reply as Owner')).toHaveValue('');
  } finally {
    await fresh.close();
  }
});

test('switching threads preserves unsent drafts when local storage is full', async ({ page }) => {
  await page.goto('/sample');
  const chat = await openRootChat(page, 'Mira Chen');
  const first = chat.getByRole('button', { name: /NS-1 In Progress/ });
  const second = chat.getByRole('button', { name: /NS-2 To Do/ });
  const reply = chat.getByLabel('Reply as Owner');
  await first.click();
  await reply.fill('Old');
  await fillLocalStorage(page);

  await reply.fill('First unsent reply');
  await second.click();
  await reply.fill('Second unsent reply');
  await first.click();
  await expect(reply).toHaveValue('First unsent reply');
  await chat.getByRole('button', { name: 'Send reply' }).click();
  await expect(
    chat.getByRole('listitem').getByText('First unsent reply', { exact: true }),
  ).toBeVisible();
  await second.click();
  await expect(reply).toHaveValue('Second unsent reply');
  await first.click();
  await expect(reply).toHaveValue('');
});

test('sending a memory-only draft preserves a different edit saved by another tab', async ({
  page,
  context,
}) => {
  await page.goto('/sample');
  const chat = await openRootChat(page, 'Mira Chen');
  await chat.getByRole('button', { name: /NS-1 In Progress/ }).click();
  const reply = chat.getByLabel('Reply as Owner');
  await reply.fill('Old');

  const other = await context.newPage();
  await other.goto('/sample/tickets/NS-1');
  await other.getByRole('tab', { name: 'Conversation' }).click();
  await expect(other.getByLabel('Reply as Owner')).toHaveValue('Old');
  await other.getByLabel('Reply as Owner').fill('New');
  await fillLocalStorage(page);
  await reply.fill('An edit that exceeds the remaining quota');
  await chat.getByRole('button', { name: 'Send reply' }).click();
  await expect(
    chat
      .getByRole('listitem')
      .getByText('An edit that exceeds the remaining quota', { exact: true }),
  ).toBeVisible();

  await other.reload();
  await other.getByRole('tab', { name: 'Conversation' }).click();
  await expect(other.getByLabel('Reply as Owner')).toHaveValue('New');
});

test('a rejected claim is announced only in the thread that attempted it', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/sample');
  await page.getByRole('radio', { name: 'Mira Chen (Root manager)' }).check();
  const chat = await openRootChat(page, 'Mira Chen');
  await chat.getByRole('button', { name: /NS-2 To Do/ }).click();
  await chat.getByRole('button', { name: 'Claim NS-2' }).click();
  await expect(chat.getByRole('alert')).toContainText('already working on NS-1');
  await expect(page.getByRole('alert')).toHaveCount(1);
  await chat.getByRole('button', { name: /NS-1 In Progress/ }).click();
  await expect(chat.getByRole('alert')).toHaveCount(0);
  await chat.getByRole('button', { name: /NS-2 To Do/ }).click();
  await expect(chat.getByRole('alert')).toHaveCount(0);
  await chat.getByRole('button', { name: 'Claim NS-2' }).click();
  await expect(chat.getByRole('alert')).toBeVisible();
  await chat.getByRole('button', { name: 'Close chat drawer' }).click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await page.locator('[data-ticket-card-id="NS-1"]').click();
  await expect(page.getByTestId('ticket-header')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('opening a chat thread reflects a claim and follow-up made in another tab', async ({
  page,
  context,
}) => {
  await setUpCompany(page, 'Acme Robotics', 'Rowan');
  const chat = await openRootChat(page, 'Rowan');
  await chat.getByLabel('Message to Rowan').fill('Prepare a checklist');
  await chat.getByRole('button', { name: 'Send request' }).click();
  await expect(chat.getByRole('link', { name: 'Open AR-1' })).toBeVisible();
  await chat.getByRole('button', { name: 'Close chat drawer' }).click();

  const other = await context.newPage();
  await other.goto('/owner/tickets/AR-1');
  await other.getByRole('radio', { name: 'Rowan (Root manager)' }).check();
  await other.getByRole('button', { name: 'Claim AR-1' }).click();
  await expect(other.getByTestId('ticket-state')).toHaveText('In Progress');
  await other.getByRole('tab', { name: 'Conversation' }).click();
  await other.getByLabel('Follow-up as Rowan').fill('Which release?');
  await other.getByRole('button', { name: 'Send reply' }).click();
  await expect(other.getByRole('list').getByText('Which release?')).toBeVisible();

  await page.getByRole('radio', { name: 'Rowan (Root manager)' }).check();
  await openRootChat(page, 'Rowan');
  await expect(chat.getByRole('list').getByText('Which release?')).toBeVisible();
  await expect(chat.locator('.thread-active-bar')).toContainText('In Progress');
  await expect(chat.getByRole('button', { name: /AR-1 In Progress/ })).toBeVisible();
  await expect(chat.getByRole('button', { name: 'Claim AR-1' })).toHaveCount(0);
});

test('the board ticket number opens its full page directly', async ({ page }) => {
  await page.goto('/sample');
  const board = page.getByRole('region', { name: 'To Do' });
  await board.getByText('NS-2', { exact: true }).click();
  await expect(page).toHaveURL(/\/sample\/tickets\/NS-2$/);
  await expect(page.getByRole('heading', { name: 'NS-2', exact: true })).toBeVisible();
  await page.goBack();
  await expect(board.locator('[data-ticket-card-id="NS-2"]')).toBeFocused();
  const key = board.getByRole('link', { name: 'NS-2', exact: true });
  await expect(key).toHaveAttribute('href', '/sample/tickets/NS-2');
  await key.press('Enter');
  await expect(page).toHaveURL(/\/sample\/tickets\/NS-2$/);
});

test('a board card lifts on hover after its entrance animation finishes', async ({ page }) => {
  await page.goto('/sample');
  const card = page.getByRole('region', { name: 'To Do' }).getByRole('article');
  await card.evaluate(async (element) => {
    await Promise.all(element.getAnimations().map((animation) => animation.finished));
  });
  await card.hover();
  await expect
    .poll(() =>
      card.evaluate((element) => new DOMMatrixReadOnly(getComputedStyle(element).transform).m42),
    )
    .toBe(-2);
});

test('a 5-column board opens a compact right drawer, expands to full-page detail by ticket key or chat link, and persists theme preference', async ({
  page,
}) => {
  await setUpCompany(page, 'Acme Robotics', 'Rowan');

  for (const column of ['To Do', 'In Progress', 'Waiting', 'In Review', 'Done']) {
    await expect(page.getByRole('region', { name: column })).toBeVisible();
  }

  const chat = await openRootChat(page, 'Rowan');
  await chat.getByLabel('Message to Rowan').fill('Draft the Q3 product roadmap.');
  await chat.getByRole('button', { name: 'Send request' }).click();
  await expect(page.locator('[data-ticket-card-id="AR-1"]')).toBeVisible();
  await chat.getByRole('button', { name: 'Close chat drawer' }).click();
  await expect(chat).not.toBeVisible();

  const expectedHeader = {
    key: 'AR-1',
    kind: 'Work',
    state: 'To Do',
    requester: 'Owner',
    assignee: 'Rowan',
    board: 'Rowan’s board',
    nextActor: 'Rowan',
  };

  // Keyboard-activating the board card opens the compact Jira-style right drawer first.
  const boardCard = page.locator('[data-ticket-card-id="AR-1"]');
  await boardCard.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/$/);
  await expectDetailHeader(page, expectedHeader);

  // Escape closes the compact drawer and restores focus to the originating card.
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('ticket-header')).toHaveCount(0);
  await expect(boardCard).toBeFocused();

  // Re-opening the compact drawer focuses the clickable ticket key link; pressing Enter opens full page.
  await page.keyboard.press('Enter');
  const drawerKeyLink = page.getByTestId('ticket-header').getByRole('link', { name: 'AR-1' });
  await expect(drawerKeyLink).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/owner\/tickets\/AR-1$/);
  await expectDetailHeader(page, expectedHeader);

  await page.getByRole('link', { name: 'Back to Rowan’s board' }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(boardCard).toBeFocused();

  // Full page link inside the compact drawer navigates to the same full-page ticket route.
  await boardCard.click();
  await page.getByRole('link', { name: /Full page/ }).click();
  await expect(page).toHaveURL(/\/owner\/tickets\/AR-1$/);
  await expectDetailHeader(page, expectedHeader);

  await page.goBack();
  await expect(page).toHaveURL(/\/$/);
  await expect(boardCard).toBeFocused();

  // Opening the ticket from Talk to Rowan opens the exact same full-page ticket detail.
  const reopenedChat = await openRootChat(page, 'Rowan');
  const chatTicketLink = reopenedChat.getByRole('link', { name: 'Open AR-1' });
  await expect(chatTicketLink).toBeVisible();
  await chatTicketLink.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/owner\/tickets\/AR-1$/);
  await expectDetailHeader(page, expectedHeader);

  await page.goBack();
  await expect(page).toHaveURL(/\/$/);
  await expect(boardCard).toBeFocused();

  // Switching to Dark mode updates the theme and persists across reload.
  await page.getByRole('button', { name: 'Dark mode' }).click();
  await expect(page.locator('.app')).toHaveAttribute('data-theme', 'dark');
  await page.reload();
  await expect(page.locator('.app')).toHaveAttribute('data-theme', 'dark');
  await expect(page.getByRole('button', { name: 'Light mode' })).toBeVisible();
});

test('Rowan claims, asks a follow-up, owner replies, reload preserves tabs, and phone return restores focus', async ({
  page,
}) => {
  await setUpCompany(page, 'Acme Robotics', 'Rowan');

  const chat = await openRootChat(page, 'Rowan');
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
  const detailOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth,
  );
  expect(detailOverflow).toBe(false);

  await page.getByRole('link', { name: 'Back to Rowan’s board' }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.locator('[data-ticket-card-id="AR-1"]')).toBeFocused();

  const boardOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth,
  );
  expect(boardOverflow).toBe(false);
});

test('occupied claim is rejected, identical sends stay distinct, multiple threads coexist, and duplicate send replay is correlated in diagnostics', async ({
  page,
  context,
}) => {
  await setUpCompany(page, 'Acme Robotics', 'Rowan');
  const chat = await openRootChat(page, 'Rowan');

  await chat.getByLabel('Message to Rowan').fill('Review security headers.');
  await chat.getByRole('button', { name: 'Send request' }).click();

  await chat.getByRole('button', { name: 'New request' }).click();
  await chat.getByLabel('Message to Rowan').fill('Review security headers.');
  await chat.getByRole('button', { name: 'Send request' }).click();

  const threads = chat.getByRole('list', { name: 'Threads with Rowan' }).locator('> li');
  await expect(threads).toHaveCount(2);
  await expect(threads.nth(0)).toContainText('AR-1');
  await expect(threads.nth(1)).toContainText('AR-2');
  await chat.getByRole('button', { name: 'Close chat drawer' }).click();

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

  // Two intentional replies with identical words remain distinct messages via compact drawer -> full page.
  await page.getByRole('radio', { name: 'Owner' }).check();
  await page.locator('[data-ticket-card-id="AR-1"]').click();
  await page.getByTestId('ticket-header').getByRole('link', { name: 'AR-1' }).click();
  await expect(page).toHaveURL(/\/owner\/tickets\/AR-1$/);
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
  const operationEvents = diagnostics.events.filter(
    (event) => event.operationId === replayed?.operationId,
  );
  expect(operationEvents.map((event) => [event.event, event.outcome])).toEqual([
    ['ticket.message.append', 'appended'],
    ['ticket.list', 'loaded'],
    ['ticket.message.append', 'replayed'],
    ['ticket.list', 'loaded'],
  ]);
  const duplicateEvents = operationEvents.filter(
    (event) => event.event === 'ticket.message.append',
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
    (event) =>
      event.event === 'ticket.claim' &&
      event.reason === 'active-slot-occupied' &&
      event.outcome === 'rejected',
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

  const chat = await openRootChat(page, 'Rowan');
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

test('a committed send survives a failed board refresh and Retry only reads', async ({ page }) => {
  await setUpCompany(page, 'Acme Robotics', 'Rowan');
  const chat = await openRootChat(page, 'Rowan');
  for (const body of ['First request', 'Unrelated request']) {
    await chat.getByRole('button', { name: 'New request' }).click();
    await chat.getByLabel('Message to Rowan').fill(body);
    await chat.getByRole('button', { name: 'Send request' }).click();
    await expect(chat.getByLabel('Reply as Owner')).toBeVisible();
  }
  await chat.getByRole('button', { name: /AR-1 To Do/ }).click();
  await setTicketMessageCount(page, 'AR-2', 0);
  await chat.getByLabel('Reply as Owner').fill('Persist this message once');
  await chat.getByRole('button', { name: 'Send reply' }).click();
  await expect(chat.getByLabel('Reply as Owner')).toHaveValue('');
  await expect(chat.getByText('Persist this message once', { exact: true })).toBeVisible();
  const banner = page.getByRole('alert').filter({ hasText: 'couldn’t refresh' });
  await expect(banner).toBeVisible();
  const retry = banner.getByRole('button', { name: 'Retry board refresh' });
  await expect(retry).toBeEnabled();
  await page.getByRole('link', { name: 'Teams', exact: true }).click();
  await expect(banner).toHaveCount(0);
  await page.getByRole('button', { name: 'Board', exact: true }).click();
  await openRootChat(page, 'Rowan');
  await chat.getByRole('button', { name: /AR-1 To Do/ }).click();
  await expect(banner).toBeVisible();
  await setTicketMessageCount(page, 'AR-2', 1);
  await retry.click();
  await expect(banner).toHaveCount(0);
  await chat.getByRole('button', { name: 'Close chat drawer' }).click();
  await expect(page.getByRole('link', { name: /Preview AR-1/ })).toContainText('2 msgs');
  await page.reload();
  await page.getByRole('link', { name: /Preview AR-1/ }).click();
  await expect(
    page.getByRole('listitem').getByText('Persist this message once', { exact: true }),
  ).toHaveCount(1);
});

test('overlapping read-only retry and a new send keep the latest board and thread', async ({
  page,
}) => {
  await setUpCompany(page, 'Acme Robotics', 'Rowan');
  const chat = await openRootChat(page, 'Rowan');
  for (const body of ['First request', 'Other request']) {
    await chat.getByRole('button', { name: 'New request' }).click();
    await chat.getByLabel('Message to Rowan').fill(body);
    await chat.getByRole('button', { name: 'Send request' }).click();
    await expect(chat.getByLabel('Reply as Owner')).toBeVisible();
  }
  await chat.getByRole('button', { name: /AR-1 To Do/ }).click();
  await setTicketMessageCount(page, 'AR-2', 0);
  await chat.getByLabel('Reply as Owner').fill('Earlier send');
  await chat.getByRole('button', { name: 'Send reply' }).click();
  await expect(page.getByRole('button', { name: 'Retry board refresh' })).toBeVisible();
  await expect(chat.getByLabel('Reply as Owner')).toHaveValue('');
  await setTicketMessageCount(page, 'AR-2', 1);
  await chat.getByLabel('Reply as Owner').fill('Latest send');
  await page.evaluate(() => {
    const buttons = Array.from(document.querySelectorAll('button'));
    buttons.find((button) => button.textContent === 'Retry board refresh')?.click();
    buttons.find((button) => button.textContent === 'Send reply')?.click();
  });
  await expect(chat.getByLabel('Reply as Owner')).toHaveValue('');
  await expect(chat.getByText('Latest send', { exact: true })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await chat.getByRole('button', { name: 'Close chat drawer' }).click();
  await expect(page.getByRole('link', { name: /Preview AR-1/ })).toContainText('3 msgs');
  await page.reload();
  await page.getByRole('link', { name: /Preview AR-1/ }).click();
  await expect(page.getByRole('listitem').getByText('Latest send', { exact: true })).toHaveCount(1);
});
