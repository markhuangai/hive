import { readFile } from 'node:fs/promises';
import type { DiagnosticExport } from '../src/workspace/diagnostics';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';

import {
  addProfile,
  holdTickets,
  link,
  releaseTickets,
  startCompany,
} from './organization-helpers';

test('Teams lays out a connected top-down tree with a contained narrow-screen canvas', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await startCompany(page);
  await link(page, 'Teams').click();
  await addProfile(page, 'Maya', 'Rowan', 'Finance');
  await addProfile(page, 'Dana', 'Maya', 'Billing');
  await addProfile(page, 'Ben', 'Maya');
  await addProfile(page, 'Bea', 'Maya');
  await addProfile(page, 'Owen', 'Rowan', 'Operations');
  await addProfile(page, 'Avery', 'Rowan', 'Sales');
  await addProfile(page, 'Alexandria Montgomery-Worthington', 'Owen');
  const chart = page.getByRole('region', { name: 'Organization chart' });
  async function bounds(name: string) {
    const box = await chart.getByRole('link', { name, exact: true }).locator('..').boundingBox();
    if (!box) throw new Error(`Missing chart node: ${name}`);
    return box;
  }
  const root = await bounds('Rowan');
  const siblings = await Promise.all(['Avery', 'Maya', 'Owen'].map(bounds));
  const maya = siblings[1];
  if (!maya) throw new Error('Missing Finance manager');
  for (const sibling of siblings) {
    expect(sibling.y).toBeCloseTo(maya.y, 0);
    expect(sibling.y).toBeGreaterThan(root.y + root.height);
  }
  const reports = await Promise.all(['Bea', 'Ben', 'Dana'].map(bounds));
  for (const report of reports) {
    expect(report.y).toBeCloseTo(reports[0]?.y ?? -1, 0);
    expect(report.y).toBeGreaterThan(maya.y + maya.height);
  }
  expect((await bounds('Alexandria Montgomery-Worthington')).y).toBeCloseTo(reports[0]?.y ?? -1, 0);
  const children = chart.locator(':scope > ul > li > ul');
  const branch = await children.boundingBox();
  if (!branch) throw new Error('Missing root branch');
  expect(root.x + root.width / 2).toBeCloseTo(branch.x + branch.width / 2, 0);
  expect(
    await children.evaluate((element) => getComputedStyle(element, '::before').borderLeftStyle),
  ).toBe('solid');
  await page.screenshot({ path: testInfo.outputPath('teams-tree-light.png'), fullPage: true });
  await page.getByRole('button', { name: 'Dark mode', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.screenshot({ path: testInfo.outputPath('teams-tree-dark.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(
    chart.getByRole('link', { name: 'Rowan', exact: true }).locator('..'),
  ).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  expect(await chart.evaluate((element) => element.scrollWidth)).toBeGreaterThan(
    await chart.evaluate((element) => element.clientWidth),
  );
  await chart.focus();
  const scroll = await chart.evaluate((element) => element.scrollLeft);
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => chart.evaluate((element) => element.scrollLeft)).toBeGreaterThan(scroll);
  await page.screenshot({ path: testInfo.outputPath('teams-tree-phone.png'), fullPage: true });
  await page.getByRole('button', { name: 'Reporting lines', exact: true }).click();
  await expect(
    page.getByRole('list', { name: 'Reporting lines' }).getByRole('listitem'),
  ).toHaveCount(8);
  await expect(page.getByRole('listitem').filter({ has: link(page, 'Dana') })).toContainText(
    'Reports to Maya',
  );
});

test('manual theme stays selected during idle time, appearance changes and navigation', async ({
  page,
}) => {
  test.setTimeout(45_000);
  await page.goto('/sample/teams');
  await expect(page.getByRole('heading', { name: 'Teams', exact: true })).toBeVisible();
  for (const theme of ['dark', 'light'] as const) {
    await page
      .getByRole('button', { name: theme === 'dark' ? 'Dark mode' : 'Light mode', exact: true })
      .click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await page.emulateMedia({ colorScheme: theme === 'dark' ? 'light' : 'dark' });
    const history = await page.evaluate(async () => {
      const observed: string[] = [];
      const observer = new MutationObserver(() => {
        observed.push(document.documentElement.dataset.theme ?? 'unset');
      });
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-theme'],
      });
      await new Promise((resolve) => setTimeout(resolve, 7000));
      observer.disconnect();
      return {
        observed,
        saved: localStorage.getItem('hive:theme'),
        actual: document.documentElement.dataset.theme,
        background: getComputedStyle(document.querySelector('.sheet') ?? document.body)
          .backgroundColor,
      };
    });
    expect(history.observed).toEqual([]);
    expect(history.saved).toBe(theme);
    expect(history.actual).toBe(theme);
    expect(history.background).toBe(theme === 'dark' ? 'rgb(18, 18, 21)' : 'rgb(255, 255, 255)');
    await expect(
      page.getByRole('button', {
        name: theme === 'dark' ? 'Light mode' : 'Dark mode',
        exact: true,
      }),
    ).toHaveAttribute('aria-pressed', String(theme === 'dark'));
    await link(page, 'Agents').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await link(page, 'Teams').click();
  }
});

test('theme switching preserves the full left navigation and sidebar width', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto('/sample/teams');
  const sidebar = page.getByRole('complementary', { name: 'Workspace navigation' });
  await expect(page.getByRole('heading', { name: 'Teams', exact: true })).toBeVisible();
  const light = await sidebar.boundingBox();
  if (!light) throw new Error('Missing workspace navigation');
  await page.getByRole('button', { name: 'Dark mode', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const dark = await sidebar.boundingBox();
  if (!dark) throw new Error('Missing dark workspace navigation');
  expect(dark.width).toBeCloseTo(light.width, 0);
  for (const name of ['Board', 'Root chat', 'Reviews', 'Teams', 'Agents']) {
    const label = sidebar.getByText(name, { exact: true });
    await expect(label).toBeVisible();
    const box = await label.boundingBox();
    expect(box?.width).toBeGreaterThan(20);
  }
  await expect(sidebar.getByLabel('Active work slot')).toBeVisible();
  await page.getByRole('button', { name: 'Light mode', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  expect((await sidebar.boundingBox())?.width).toBeCloseTo(light.width, 0);
});

test('an owner builds nested teams with named managers, boards and overlapping expertise', async ({
  page,
}) => {
  await startCompany(page);
  await expect(link(page, 'Teams')).toBeVisible();
  await link(page, 'Teams').click();
  await addProfile(page, 'Maya', 'Rowan', 'Finance');
  await addProfile(page, 'Dana', 'Maya', 'Billing');
  await addProfile(page, 'Ben', 'Maya');
  await addProfile(page, 'Bea', 'Maya');
  const chart = page.getByRole('region', { name: 'Organization chart' });
  const finance = chart
    .getByRole('listitem')
    .filter({ has: link(page, 'Maya') })
    .last();
  await expect(finance.getByRole('link', { name: 'Dana' })).toBeVisible();
  await expect(finance.getByText(/Invoices,/)).toHaveCount(2);
  await expect(chart.getByRole('link', { name: /board/ })).toHaveCount(3);
  await page.getByRole('button', { name: 'Reporting lines' }).click();
  for (const [agent, manager] of [
    ['Dana', 'Maya'],
    ['Maya', 'Rowan'],
    ['Rowan', 'Owner'],
    ['Ben', 'Maya'],
    ['Bea', 'Maya'],
  ] as const) {
    await expect(page.getByRole('listitem').filter({ has: link(page, agent) })).toContainText(
      `Reports to ${manager}`,
    );
  }
  for (const [team, manager, prefix] of [
    ['Finance', 'Maya', 'FIN'],
    ['Billing', 'Dana', 'BIL'],
  ] as const) {
    if (team === 'Billing') await page.getByRole('button', { name: /Show reports/ }).click();
    await page.getByRole('link', { name: new RegExp(`${team} board`) }).click();
    await expect(page.getByRole('heading', { name: `${manager}’s board` })).toBeVisible();
    await expect(page.getByTestId('ticket-prefix')).toHaveText(prefix);
    for (const lane of ['To Do', 'In Progress', 'Waiting', 'In Review', 'Done']) {
      await expect(page.getByRole('region', { name: lane, exact: true })).toBeVisible();
    }
    await expect(page.getByText('No tickets yet.')).toBeVisible();
    await expect(page.getByRole('button', { name: /Talk to/ })).toHaveCount(0);
    await link(page, 'Teams').click();
  }
});

async function save(page: Page) {
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByRole('status')).toHaveText('Changes saved.');
}

test('Scale changes capacity, not identity; valid profile changes persist across both themes', async ({
  page,
}) => {
  await page.goto('/sample/agents');
  const ben = link(page, 'Ben');
  await expect(ben).toHaveCount(1);
  const profile = await ben.getAttribute('href');
  if (!profile) throw new Error('Ben has no profile link');
  await ben.click();
  const scale = page.getByLabel('Scale', { exact: true });
  await expect(scale).toHaveValue('2');
  await scale.fill('1.5');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(scale).toBeFocused();
  await expect(scale).toHaveAccessibleDescription(/positive whole number/);
  await scale.fill('2');
  await page.getByLabel('Role instructions').fill('Verify supplier invoices.');
  await page.getByLabel('Responsibilities').fill('Invoices, suppliers');
  await page.getByLabel('Direct manager').selectOption({ label: 'Dana' });
  await save(page);
  await page.getByRole('button', { name: 'Dark mode' }).click();
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(scale).toHaveValue('2');
  await expect(page.getByLabel('Role instructions')).toHaveValue('Verify supplier invoices.');
  await expect(page.getByLabel('Responsibilities')).toHaveValue('Invoices, suppliers');
  await expect(page.getByLabel('Direct manager').locator('option:checked')).toHaveText('Dana');
  for (const target of ['Teams', 'Agents']) {
    await link(page, target).click();
    if (target === 'Teams') {
      for (const name of ['Maya', 'Dana'])
        await page
          .getByRole('group', { name, exact: true })
          .getByRole('button', { name: /Show reports/ })
          .click();
    }
    await expect(ben).toHaveCount(1);
    await expect(ben).toHaveAttribute('href', profile);
  }
  await link(page, 'Bea').click();
  await expect(scale).toHaveValue('1');
  await link(page, 'Agents').click();
  await ben.click();
  await scale.fill('1');
  await save(page);
  await page.reload();
  await expect(scale).toHaveValue('1');
  await page.getByRole('radio', { name: 'Mira Chen (Root manager)' }).check();
  await expect(page.getByRole('button', { name: 'Save changes' })).toHaveCount(0);
  await link(page, 'Teams').click();
  await expect(page.getByRole('button', { name: 'New team' })).toHaveCount(0);
});

for (const theme of ['light', 'dark']) {
  test(`profile Save keeps its primary fill while saving and after saving in ${theme} mode`, async ({
    page,
  }) => {
    await startCompany(page);
    await link(page, 'Teams').click();
    await addProfile(page, 'Ben', 'Rowan');
    if (theme === 'dark')
      await page.getByRole('button', { name: 'Dark mode', exact: true }).click();
    await link(page, 'Ben').click();
    await page.getByLabel('Scale', { exact: true }).fill('2');
    const submit = page.locator('.agent-form button[type="submit"]');
    const primaryFill = await submit.evaluate((button) => getComputedStyle(button).backgroundColor);
    await holdTickets(page);
    try {
      await submit.click();
      await expect(submit).toBeDisabled();
      await expect(submit).toHaveText('Saving…');
      await submit.hover();
      await expect(submit).toHaveCSS('background-color', primaryFill);
    } finally {
      await releaseTickets(page);
    }
    await expect(page.getByRole('status')).toHaveText('Changes saved.');
    await expect(submit).toBeEnabled();
    await expect(submit).toHaveText('Save changes');
    await submit.hover();
    await expect(submit).toHaveCSS('background-color', primaryFill);
  });
}

test('a cycle and a stale tab cannot replace the root, the winning tree or an existing conversation', async ({
  page,
  context,
}) => {
  await startCompany(page);
  const before = await ticketRecords(page);
  await link(page, 'Teams').click();
  await addProfile(page, 'Maya', 'Rowan', 'Finance');
  await addProfile(page, 'Dana', 'Maya', 'Billing');
  await link(page, 'Maya').click();
  await page.getByLabel('Direct manager').selectOption({ label: 'Dana' });
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByRole('alert')).toContainText('reporting cycle');
  await expect(page.getByLabel('Direct manager')).toBeFocused();
  await page.reload();
  await expect(page.getByLabel('Direct manager').locator('option:checked')).toHaveText('Rowan');
  const stale = await context.newPage();
  await stale.goto(page.url());
  await stale.getByLabel('Responsibilities').fill('Older edit');
  await link(page, 'Agents').click();
  await link(page, 'Dana').click();
  await page.getByLabel('Direct manager').selectOption({ label: 'Rowan' });
  await save(page);
  await stale.getByRole('button', { name: 'Save changes' }).click();
  await expect(stale.getByRole('alert')).toContainText('another tab');
  await stale.getByRole('button', { name: 'Reload organization' }).click();
  await expect(stale.getByLabel('Responsibilities')).toHaveValue('Finance');
  await link(stale, 'Teams').click();
  await stale.getByRole('button', { name: 'Reporting lines' }).click();
  await expect(stale.getByText('Reports to Owner', { exact: true })).toHaveCount(1);
  await expect(stale.getByText('Reports to Rowan', { exact: true })).toHaveCount(2);
  await stale.goto('/owner/tickets/AR-1');
  await stale.getByRole('tab', { name: 'Conversation' }).click();
  await expect(stale.getByText('Prepare the annual report.', { exact: true }).last()).toBeVisible();
  expect(await ticketRecords(stale)).toEqual(before);
});

async function ticketRecords(page: Page) {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('hive-owner');
      request.onsuccess = () => {
        resolve(request.result);
      };
      request.onerror = () => {
        reject(request.error ?? new Error('Cannot read workspace'));
      };
    });
    const names = ['tickets', 'ticketMessages', 'ticketActivities', 'operations', 'ticketCounters'];
    const tx = db.transaction(names, 'readonly');
    const rows = await Promise.all(
      names.map(
        (name) =>
          new Promise<unknown[]>((resolve, reject) => {
            const request = tx.objectStore(name).getAll();
            request.onsuccess = () => {
              resolve(request.result);
            };
            request.onerror = () => {
              reject(request.error ?? new Error(`Cannot read ${name}`));
            };
          }),
      ),
    );
    db.close();
    return rows;
  });
}

test('a child ticket opens in the shared drawer and returns to its own board without root actions', async ({
  page,
}) => {
  await startCompany(page);
  await link(page, 'Teams').click();
  await addProfile(page, 'Maya', 'Rowan', 'Finance');
  await page.getByRole('link', { name: /Finance board/ }).click();
  await expect(page.getByTestId('ticket-prefix')).toHaveText('FIN');
  const boardUrl = page.url();
  await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open('hive-owner');
      open.onsuccess = () => {
        resolve(open.result);
      };
      open.onerror = () => {
        reject(open.error ?? new Error('Cannot open workspace'));
      };
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(
        ['boards', 'tickets', 'ticketMessages', 'ticketActivities', 'ticketCounters', 'operations'],
        'readwrite',
      );
      tx.oncomplete = () => {
        resolve();
      };
      tx.onabort = () => {
        reject(tx.error ?? new Error('Fixture aborted'));
      };
      const lookup = tx
        .objectStore('boards')
        .get(decodeURIComponent(location.pathname.split('/').at(-1) ?? ''));
      lookup.onsuccess = () => {
        const board = lookup.result as { id: string; companyId: string; ownerAgentId: string };
        const ticketId = 'ticket-finance',
          messageId = 'msg-finance',
          activityId = 'activity-finance',
          operationId = 'op-finance';
        const at = new Date().toISOString(),
          actor = { kind: 'owner' },
          body = 'Review outstanding invoices.';
        tx.objectStore('tickets').add({
          id: ticketId,
          key: 'FIN-1',
          number: 1,
          companyId: board.companyId,
          boardId: board.id,
          assigneeAgentId: board.ownerAgentId,
          kind: 'work',
          state: { status: 'todo' },
          requester: actor,
          nextActor: { kind: 'agent', agentId: board.ownerAgentId },
          openingMessageId: messageId,
          openingMessage: body,
          originalReadyAt: at,
          createdAt: at,
          updatedAt: at,
          activityCount: 1,
          messageCount: 1,
        });
        tx.objectStore('ticketMessages').add({
          id: messageId,
          ticketId,
          sequence: 1,
          actor,
          body,
          createdAt: at,
          operationId,
        });
        tx.objectStore('ticketActivities').add({
          id: activityId,
          ticketId,
          sequence: 1,
          at,
          actor,
          operationId,
          kind: 'ticket-created',
          toStatus: 'todo',
        });
        tx.objectStore('ticketCounters').add({ boardId: board.id, lastNumber: 1 });
        tx.objectStore('operations').add({
          kind: 'ticket.create',
          ticketId,
          messageId,
          activityId,
          operationId,
          recordedAt: at,
        });
      };
    });
    db.close();
  });
  await page.reload();
  await page.getByRole('radio', { name: 'Rowan (Root manager)' }).check();
  const card = page.getByRole('link', { name: /Preview FIN-1/ });
  await expect(card).toBeVisible();
  await expect(page.getByRole('button', { name: /Claim/ })).toHaveCount(0);
  await expect(page.getByRole('link', { name: /Preview AR-1/ })).toHaveCount(0);
  await card.press('Enter');
  await expect(page.getByTestId('ticket-assignee')).toHaveText('Maya');
  await expect(page.getByRole('button', { name: 'Send reply' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(card).toBeFocused();
  await card.click();
  await page.getByRole('button', { name: 'Close ticket drawer' }).click();
  await expect(card).toBeFocused();
  await card.click();
  await page.getByRole('link', { name: /Full page/ }).click();
  await expect(page).toHaveURL(/\/owner\/tickets\/FIN-1$/);
  await expect(page.getByTestId('ticket-board')).toHaveText('Maya’s board');
  await expect(page.getByRole('button', { name: /Claim/ })).toHaveCount(0);
  await link(page, 'Back to Maya’s board').click();
  await expect(page).toHaveURL(boardUrl);
  await expect(card).toBeFocused();
  await link(page, 'FIN-1').click();
  await expect(page.getByTestId('ticket-id')).toHaveText('FIN-1');
  await page.goBack();
  await expect(card).toBeFocused();
  await page.getByRole('button', { name: 'Board', exact: true }).click();
  await expect(page.getByRole('link', { name: /Preview AR-1/ })).toBeVisible();
});

test('upgrading a v2 profile keeps the original ticket records and next number', async ({
  page,
  context,
  browser,
}) => {
  await startCompany(page);
  await page.getByRole('link', { name: /Preview AR-1/ }).click();
  await page.getByLabel('Reply as Owner').fill('Include the prior year.');
  const pending = (await context.storageState()).origins[0]?.localStorage.find((item) =>
    item.name.startsWith('hive-draft:owner:'),
  );
  if (!pending) throw new Error('No pending reply to replay');
  await page.getByRole('button', { name: 'Send reply' }).click();
  await expect(
    page.getByRole('list').getByText('Include the prior year.', { exact: true }),
  ).toBeVisible();
  const before = await ticketRecords(page);
  const { state } = await legacyProfile(context);
  state.origins[0]?.localStorage.push(pending);
  const upgraded = await browser.newContext({
    storageState: state,
    baseURL: new URL(page.url()).origin,
  });
  try {
    const tab = await upgraded.newPage();
    await tab.goto('/owner/teams');
    await addProfile(tab, 'Maya', 'Rowan', 'Finance');
    await tab.goto('/owner/tickets/AR-1');
    await tab.getByRole('tab', { name: 'Conversation' }).click();
    await expect(tab.getByText('Include the prior year.', { exact: true }).first()).toBeVisible();
    const replay = tab.getByLabel('Reply as Owner');
    await expect(replay).toHaveValue('Include the prior year.');
    await tab.getByRole('button', { name: 'Send reply' }).click();
    await expect(replay).toHaveValue('');
    expect(await ticketRecords(tab)).toEqual(before);
    await tab.getByRole('button', { name: 'Root chat' }).click();
    await tab.getByLabel('Message to Rowan').fill('Start the next report.');
    await tab.getByRole('button', { name: 'Send request' }).click();
    await expect(link(tab, 'Open AR-2')).toBeVisible();
  } finally {
    await upgraded.close();
  }
});

test('team creation focuses the first invalid field and allows a corrected, distinct prefix on mobile', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await startCompany(page);
  await link(page, 'Teams').click();
  await page.getByRole('button', { name: 'New team' }).click();
  const create = page.getByRole('button', { name: 'Create team' });
  await create.click();
  await expect(page.getByLabel('Team name')).toBeFocused();
  await page.getByLabel('Team name').fill('Accounts Receivable');
  await page.getByLabel('Agent name').fill('Maya');
  const prefix = page.getByLabel('Ticket prefix');
  await expect(prefix).toHaveValue('AR');
  await create.click();
  await expect(prefix).toHaveAccessibleDescription(/already in use/);
  await expect(prefix).toBeFocused();
  await prefix.fill('AR-2');
  await create.click();
  await expect(prefix).toHaveAccessibleDescription(/uppercase letters or digits/);
  await prefix.fill('ar2');
  await create.click();
  await expect(page.getByRole('link', { name: /Accounts Receivable board/ })).toContainText('AR2');
  await expect(link(page, 'Maya')).toHaveCount(1);
  await addProfile(page, 'Ben', 'Maya');
  await link(page, 'Agents').click();
  await expect(link(page, 'Maya')).toBeVisible();
  const directory = page.getByRole('table', { name: 'Agent directory' });
  await expect(directory.getByRole('columnheader')).toHaveCount(5);
  const ben = directory.getByRole('row').filter({ has: link(page, 'Ben') });
  await expect(ben.getByRole('cell', { name: '1', exact: true })).toBeInViewport({ ratio: 1 });
  await expect(ben.getByRole('cell', { name: 'Maya' })).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

async function legacyProfile(context: BrowserContext) {
  const state = await context.storageState({ indexedDB: true });
  // Playwright's public storage-state type omits its IndexedDB snapshot fields.
  const origin = state.origins[0] as {
    indexedDB?: {
      name: string;
      version: number;
      stores: { name: string; records: { value: Record<string, unknown> }[] }[];
    }[];
  };
  const db = origin.indexedDB?.find((item) => item.name === 'hive-owner');
  if (!db) throw new Error('Missing owner database');
  db.version = 2;
  for (const store of db.stores) {
    for (const { value } of store.records) {
      if (store.name === 'agents') {
        delete value.kind;
        delete value.role;
        delete value.responsibilities;
      }
      if (store.name === 'boards') delete value.teamName;
      if (store.name === 'workspace') delete value.orgRevision;
      if (store.name === 'diagnostics') value.schemaVersion = 2;
    }
  }
  return { state, db };
}

test('an inconsistent v2 workspace aborts the upgrade and leaves the original records in place', async ({
  browser,
  page,
  context,
}) => {
  await startCompany(page);
  const before = await ticketRecords(page);
  const { state, db } = await legacyProfile(context);
  const board = db.stores.find((store) => store.name === 'boards')?.records[0]?.value;
  if (!board) throw new Error('Legacy board missing');
  board.ownerAgentId = 'agent-unknown';
  const broken = await browser.newContext({
    storageState: state,
    baseURL: new URL(page.url()).origin,
  });
  try {
    const tab = await broken.newPage();
    await tab.goto('/');
    await expect(tab.getByRole('alert')).toContainText('InvalidStoredData');
    expect(
      await tab.evaluate(
        async () =>
          (await indexedDB.databases()).find((entry) => entry.name === 'hive-owner')?.version,
      ),
    ).toBe(2);
    expect(await ticketRecords(tab)).toEqual(before);
  } finally {
    await broken.close();
  }
});

test('export and console identify a cycle, a Scale edit, a stale save and a storage failure without profile text', async ({
  page,
  context,
}, testInfo) => {
  const messages: { level: string; text: string }[] = [];
  context.on('console', (message) => {
    messages.push({ level: message.type(), text: message.text() });
  });
  await startCompany(page);
  await link(page, 'Teams').click();
  await addProfile(page, 'Maya', 'Rowan', 'Finance');
  await addProfile(page, 'Dana', 'Maya', 'Billing');
  await addProfile(page, 'Ben', 'Maya');
  await link(page, 'Maya').click();
  await page.getByLabel('Direct manager').selectOption({ label: 'Dana' });
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByRole('alert')).toContainText('reporting cycle');

  await link(page, 'Agents').click();
  await link(page, 'Ben').click();
  const stale = await context.newPage();
  await stale.goto(page.url());
  await stale.getByLabel('Responsibilities').fill('PRIVATE-STALE');
  await page.getByLabel('Scale', { exact: true }).fill('2');
  await save(page);
  await stale.getByRole('button', { name: 'Save changes' }).click();
  await expect(stale.getByRole('alert')).toContainText('another tab');

  // Trigger a real storage failure without reading any business records for diagnosis.
  await page.evaluate(async () => {
    await new Promise<void>((resolve, reject) => {
      const open = indexedDB.open('hive-owner');
      open.onerror = () => {
        reject(open.error ?? new Error('Cannot open workspace'));
      };
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction('agents', 'readwrite');
        tx.oncomplete = () => {
          resolve();
        };
        tx.onabort = () => {
          reject(tx.error ?? new Error('Cannot inject malformed record'));
        };
        tx.objectStore('agents').add({ id: 'agent-malformed' });
        db.close();
      };
    });
  });
  await page.getByLabel('Role instructions').fill('PRIVATE-ROLE');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByRole('alert')).toContainText('InvalidStoredData');

  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export diagnostics' }).click();
  const file = testInfo.outputPath('organization-diagnostics.json');
  await (await download).saveAs(file);
  const text = await readFile(file, 'utf8');
  const log = JSON.parse(text) as DiagnosticExport;
  expect(log).toMatchObject({
    workspaceKind: 'owner',
    schemaVersion: 6,
    capacity: 500,
    firstRetainedSequence: 1,
    droppedCount: 0,
    retainedCount: log.events.length,
  });
  const setup = log.events.find(
    (event) => event.event === 'workspace.setup' && event.outcome === 'created',
  );
  const edits = log.events.filter((event) => event.event === 'organization.edit');
  const results = edits.filter((event) => event.outcome !== 'started');
  expect(results.map((event) => event.outcome)).toEqual([
    'saved',
    'saved',
    'saved',
    'rejected',
    'saved',
    'rejected',
    'failed',
  ]);
  for (const result of results) {
    const pair = edits.filter((event) => event.operationId === result.operationId);
    expect(pair).toHaveLength(2);
    expect(pair[0]).toMatchObject({
      level: 'info',
      outcome: 'started',
      agentId: result.agentId,
      attemptedManagerId: result.attemptedManagerId,
      expectedRevision: result.expectedRevision,
    });
    expect(result).toMatchObject({
      actor: { kind: 'owner' },
      attempt: 1,
      workspaceKind: 'owner',
      schemaVersion: 6,
      companyId: setup?.companyId,
      elapsedMs: expect.any(Number),
    });
    for (const event of pair) {
      expect(
        messages.some(
          (message) =>
            message.level === (event.level === 'warn' ? 'warning' : event.level) &&
            message.text.includes(`Hive organization.edit ${event.outcome}`) &&
            message.text.includes(event.operationId),
        ),
      ).toBe(true);
    }
  }
  const [finance, billing, sme, cycle, scale, conflict, failure] = results;
  expect(finance).toMatchObject({
    level: 'info',
    prefix: 'FIN',
    agentId: expect.stringMatching(/^agent-/),
    boardId: expect.stringMatching(/^board-/),
    resultingManagerId: setup?.rootAgentId,
  });
  expect(billing).toMatchObject({
    level: 'info',
    prefix: 'BIL',
    agentId: expect.stringMatching(/^agent-/),
    resultingManagerId: finance?.agentId,
  });
  expect(cycle).toMatchObject({
    level: 'warn',
    reason: 'reporting-cycle',
    agentId: finance?.agentId,
    previousManagerId: setup?.rootAgentId,
    attemptedManagerId: billing?.agentId,
    path: [finance?.agentId, billing?.agentId, finance?.agentId],
    resultingManagerId: setup?.rootAgentId,
    observedRevision: 3,
    resultingRevision: 3,
  });
  expect(sme).toMatchObject({
    level: 'info',
    agentId: expect.stringMatching(/^agent-/),
    resultingScale: 1,
  });
  expect(scale).toMatchObject({
    level: 'info',
    agentId: sme?.agentId,
    boardId: finance?.boardId,
    previousScale: 1,
    attemptedScale: 2,
    resultingScale: 2,
    changedFields: ['scale'],
    resultingRevision: 4,
  });
  expect(conflict).toMatchObject({
    level: 'warn',
    reason: 'stale-revision',
    agentId: sme?.agentId,
    expectedRevision: 3,
    observedRevision: 4,
    resultingRevision: 4,
    attemptedScale: 1,
    resultingScale: 2,
  });
  expect(failure).toMatchObject({
    level: 'error',
    agentId: sme?.agentId,
    attemptedOperation: 'org-save',
    errorType: 'InvalidStoredData',
  });
  for (const value of [
    'Atlas Research',
    'Rowan',
    'Maya',
    'Dana',
    'Ben',
    'Finance',
    'Billing',
    'Handle accounting requests.',
    'Invoices, tax',
    'Prepare the annual report.',
    'PRIVATE-ROLE',
    'PRIVATE-STALE',
  ]) {
    expect(text).not.toContain(value);
    expect(JSON.stringify(messages)).not.toContain(value);
  }
});

test('#41 restores chart centering and resize after an actor change hides the form', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await startCompany(page);
  await link(page, 'Teams').click();
  for (const name of ['Ana', 'Ben', 'Cal', 'Dana']) await addProfile(page, name, 'Rowan');
  await page.getByRole('button', { name: 'Add SME', exact: true }).click();
  await page.getByRole('radio', { name: 'Rowan (Root manager)' }).check();
  const chart = page.getByRole('region', { name: 'Organization chart' });
  const offset = () =>
    chart.evaluate((element) =>
      Math.abs(element.scrollLeft - (element.scrollWidth - element.clientWidth) / 2),
    );
  await expect.poll(offset).toBeLessThanOrEqual(1);
  const scrolled = chart.evaluate(
    (element) =>
      new Promise<void>((resolve) => {
        element.addEventListener(
          'scrollend',
          () => {
            resolve();
          },
          { once: true },
        );
      }),
  );
  await chart.focus();
  await page.keyboard.press('ArrowRight');
  await scrolled;
  await expect.poll(offset).toBeGreaterThan(1);
  await page.getByRole('button', { name: 'Dark mode', exact: true }).click();
  await expect.poll(offset).toBeGreaterThan(1);
  await page.setViewportSize({ width: 430, height: 844 });
  await expect.poll(offset).toBeLessThanOrEqual(1);
  await page.getByRole('button', { name: 'Reporting lines', exact: true }).click();
  await expect(page.getByRole('list', { name: 'Reporting lines' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add SME', exact: true })).toHaveCount(0);
});

test('whole non-BMP initials survive directory reload in either position', async ({ page }) => {
  await startCompany(page);
  await link(page, 'Teams').click();
  for (const name of ['𐐀na Chen', 'Ana 𐐀hen']) await addProfile(page, name, 'Rowan');
  await link(page, 'Agents').click();
  await page.reload();
  for (const [name, initials] of [
    ['𐐀na Chen', '𐐀C'],
    ['Ana 𐐀hen', 'A𐐀'],
  ] as const) {
    const row = page.getByRole('row').filter({ has: link(page, name) });
    await expect(row.locator('.avatar')).toHaveText(initials);
    await expect(link(page, name)).toHaveAccessibleName(name);
  }
});
