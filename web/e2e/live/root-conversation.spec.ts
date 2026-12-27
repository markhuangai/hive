import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { test, expect, type LiveService } from './service';

async function openCompany(page: Page, live: LiveService) {
  const password = randomUUID();
  await page.goto(live.url);
  await page.getByLabel('Enrollment code').fill(live.code());
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Enroll owner' }).click();
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeEnabled();
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByLabel('Company name').fill('Northstar Studio');
  await page.getByLabel('Root manager name').fill('Rowan');
  await page.getByRole('button', { name: 'Create company' }).click();
  await expect(page.getByRole('heading', { name: 'Rowan’s board' })).toBeVisible();
  return password;
}

async function send(page: Page) {
  const open = page.getByRole('button', { name: 'Talk to Rowan' });
  await expect(open).toBeVisible();
  await open.click();
  await page.getByLabel('Message to Rowan').fill('Forecast revenue.');
  await page.getByRole('button', { name: 'Send request' }).click();
}

async function client(live: LiveService, credential: string) {
  const mcp = new Client({ name: 'root-conversation', version: '1' });
  await mcp.connect(
    new StreamableHTTPClientTransport(new URL('/mcp', live.url), {
      requestInit: { headers: { Authorization: 'Bearer ' + credential } },
    }),
  );
  return mcp;
}

const detailSchema = z.object({
  ticket: z.object({
    id: z.string(),
    key: z.string(),
    state: z.object({ status: z.string() }),
    requester: z.object({ kind: z.string() }),
    assigneeAgentId: z.string(),
    nextActor: z.object({ kind: z.string() }),
  }),
  messages: z.array(
    z.object({
      id: z.string(),
      body: z.string(),
      actor: z.object({ kind: z.string(), agentId: z.string().optional() }),
      sequence: z.number(),
      createdAt: z.iso.datetime(),
      operationId: z.uuid(),
    }),
  ),
  activities: z.array(z.object({ id: z.string(), kind: z.string(), at: z.iso.datetime() })),
});
async function read(owner: Client) {
  return detailSchema.parse(
    (await owner.callTool({ name: 'ticket_read', arguments: { ticketKey: 'NS-1' } }))
      .structuredContent,
  );
}

test('the owner and authenticated root share one conversation across restart', async ({
  page,
  live,
  browser,
}) => {
  const password = await openCompany(page, live);
  await page.getByText('Account', { exact: true }).click();
  await page.getByRole('button', { name: 'Create credential', exact: true }).click();
  const ownerCredential = await page.getByLabel('MCP credential', { exact: true }).inputValue();
  const owner = await client(live, ownerCredential);
  await page.getByRole('link', { name: 'Agents', exact: true }).click();
  await page.getByRole('link', { name: 'Rowan', exact: true }).click();
  await page.getByRole('button', { name: 'Create agent credential', exact: true }).click();
  const root = await client(live, await page.getByLabel('Agent MCP credential').inputValue());
  await page.getByRole('link', { name: 'Board', exact: true }).click();
  await send(page);
  await expect(page.getByRole('link', { name: 'Open NS-1' })).toBeVisible();
  await expect(page.getByRole('radio')).toHaveCount(0);
  const initial = await read(owner);
  expect(initial.ticket).toMatchObject({
    key: 'NS-1',
    requester: { kind: 'owner' },
    state: { status: 'todo' },
    nextActor: { kind: 'agent' },
  });
  expect(initial.messages).toHaveLength(1);
  const list = await root.callTool({ name: 'ticket_list', arguments: {} });
  expect(list.structuredContent).toMatchObject({ tickets: [initial.ticket] });
  const create = {
    operationId: z.uuid().parse(initial.messages[0]?.operationId),
    body: 'Forecast revenue.',
  };
  const retried = await owner.callTool({ name: 'ticket_create', arguments: create });
  expect(detailSchema.parse(retried.structuredContent)).toEqual(initial);
  await expect(
    owner.callTool({ name: 'ticket_create', arguments: { ...create, body: 'Changed' } }),
  ).rejects.toThrow(/operation-id-conflict/);
  const question = {
    name: 'ticket_message_append',
    arguments: { operationId: randomUUID(), ticketKey: 'NS-1', body: 'Which year?' },
  };
  await expect(root.callTool(question)).rejects.toThrow(/ticket-not-in-progress/);
  const claim = { name: 'ticket_claim', arguments: { operationId: randomUUID() } };
  await expect(owner.callTool(claim)).rejects.toThrow(/ticket-access-denied/);
  await root.callTool(claim);
  await page.getByRole('button', { name: 'Refresh tickets' }).click();
  await expect(page.getByLabel('Reply as Owner')).toBeDisabled();
  await root.callTool(question);
  await page.getByRole('button', { name: 'Refresh tickets' }).click();
  await expect(page.getByText('Which year?', { exact: true })).toBeVisible();
  await page.getByLabel('Reply as Owner').fill('Next year.');
  await page.getByRole('button', { name: 'Send reply' }).click();
  await expect(page.locator('ol.message-list > li').nth(2)).toContainText('Next year.');
  const saved = await read(owner);
  expect(saved.ticket).toMatchObject({
    id: initial.ticket.id,
    key: 'NS-1',
    state: { status: 'in-progress' },
    nextActor: { kind: 'agent' },
  });
  expect(saved.messages[0]).toEqual(initial.messages[0]);
  expect(saved.messages.map((m) => [m.sequence, m.actor.kind, m.body])).toEqual([
    [1, 'owner', 'Forecast revenue.'],
    [2, 'agent', 'Which year?'],
    [3, 'owner', 'Next year.'],
  ]);
  expect(saved.messages[1]?.actor.agentId).toBe(initial.ticket.assigneeAgentId);
  expect(saved.activities.map((a) => a.kind)).toEqual(['ticket-created', 'ticket-claimed']);
  await page.getByRole('link', { name: 'Open NS-1' }).click();
  await expect(page).toHaveURL(/\/owner\/tickets\/NS-1$/);
  const address = page.url();
  await page.getByRole('link', { name: 'Agents', exact: true }).click();
  await page.getByRole('link', { name: 'Rowan', exact: true }).click();
  expect(await read(root)).toEqual(saved);
  await page.getByRole('button', { name: 'Revoke agent credential' }).click();
  await expect(page.getByRole('button', { name: 'Create agent credential' })).toBeEnabled();
  await expect(root.callTool(question)).rejects.toThrow(/credential-revoked|401/);
  await root.close();
  await owner.close();
  await live.stop();
  await live.start();
  const again = await client(live, ownerCredential);
  expect(await read(again)).toEqual(saved);
  await again.close();
  const fresh = await browser.newPage({ viewport: { width: 390, height: 844 } });
  try {
    await fresh.goto(address + '/');
    await fresh.getByLabel('Password', { exact: true }).fill(password);
    await fresh.getByRole('button', { name: 'Sign in', exact: true }).click();
    await fresh.getByRole('tab', { name: 'Conversation' }).click();
    const items = fresh.locator('ol.message-list > li');
    await expect(items).toHaveCount(3);
    for (const [i, m] of saved.messages.entries()) {
      await expect(items.nth(i)).toContainText(m.actor.kind === 'owner' ? 'Owner' : 'Rowan');
      await expect(items.nth(i)).toContainText(m.body);
      await expect(items.nth(i).locator('time')).toHaveAttribute('datetime', m.createdAt);
    }
    await fresh.getByRole('tab', { name: 'History', exact: true }).click();
    await expect(fresh.getByRole('tabpanel', { name: 'History', exact: true })).toContainText(
      'Rowan claimed NS-1',
    );
    expect(await fresh.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await fresh.getByRole('link', { name: 'Back to Rowan’s board' }).click();
    const card = fresh.getByRole('link', { name: /Preview NS-1/ });
    await expect(card).toBeFocused();
    await card.press('Enter');
    await expect(fresh.getByText('Next year.', { exact: true })).toBeVisible();
    await fresh.keyboard.press('Escape');
    await fresh.getByRole('button', { name: 'Talk to Rowan' }).click();
    await fresh.getByRole('button', { name: /NS-1/ }).click();
    await expect(fresh.getByText('Which year?', { exact: true })).toBeVisible();
  } finally {
    await fresh.close();
  }
});

test('uncertain sends replay once after reload and intentional duplicates have separate threads', async ({
  page,
  live,
}) => {
  await openCompany(page, live);
  const ids: string[] = [];
  const clientEvents: string[] = [];
  page.on('console', (msg) => {
    if (msg.text().startsWith('Hive access')) clientEvents.push(msg.text());
  });
  await page.route('**/api/tickets', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    ids.push(z.uuid().parse(route.request().headers()['x-operation-id']));
    if (ids.length === 1) {
      expect((await route.fetch({ maxRetries: 0 })).status()).toBe(200);
      return route.abort('connectionreset');
    }
    await route.continue();
  });
  await send(page);
  const retry = page.getByRole('button', { name: 'Retry send' });
  await expect(retry).toBeVisible();
  await page.reload();
  await page.getByText('Account', { exact: true }).click();
  await page
    .getByRole('region', { name: 'Owner access' })
    .getByRole('button', { name: 'Reconnect' })
    .click();
  await page.getByText('Account', { exact: true }).click();
  await expect(
    page.getByRole('status').filter({ hasText: 'State confirmed by Hive.' }),
  ).toBeVisible();
  await retry.click();
  await expect(retry).toHaveCount(0);
  expect(ids).toHaveLength(2);
  expect(ids[1]).toBe(ids[0]);
  expect(
    clientEvents.some(
      (line) => line.includes(z.uuid().parse(ids[0])) && line.includes('unconfirmed'),
    ),
  ).toBe(true);
  expect(clientEvents.some((line) => line.includes('Forecast revenue.'))).toBe(false);
  await page.getByRole('button', { name: 'Talk to Rowan' }).click();
  await expect(
    page.getByRole('list', { name: 'Threads with Rowan' }).getByRole('link'),
  ).toHaveCount(1);
  await page.getByRole('button', { name: /NS-1/ }).click();
  await expect(page.locator('ol.message-list > li')).toHaveCount(1);
  await page.getByRole('button', { name: 'New request' }).click();
  await page.getByLabel('Message to Rowan').fill('Forecast revenue.');
  await page.getByRole('button', { name: 'Send request' }).click();
  await expect(page.getByRole('link', { name: 'Open NS-2' })).toBeVisible();
  expect(ids).toHaveLength(3);
  expect(ids[2]).not.toBe(ids[0]);
  await page.getByLabel('Reply as Owner').fill('Second thread');
  await page.route(
    '**/api/tickets/NS-2/messages',
    async (route) => {
      expect((await route.fetch({ maxRetries: 0 })).status()).toBe(200);
      await route.abort('connectionreset');
    },
    { times: 1 },
  );
  await page.getByRole('button', { name: 'Send reply' }).click();
  await expect(retry).toBeVisible();
  await page.getByRole('button', { name: /NS-1/ }).click();
  await expect(page.locator('ol.message-list > li')).toHaveCount(1);
  await page.route('**/api/tickets/NS-1', (route) => route.abort('connectionreset'), { times: 1 });
  await retry.click();
  await expect(page.getByText(/Previously loaded data may be stale/).first()).toBeVisible();
  await expect(page.locator('ol.message-list > li')).toHaveCount(1);
  await page.getByRole('button', { name: /NS-2/ }).click();
  await expect(page.locator('ol.message-list > li')).toHaveCount(2);
  await page.getByRole('button', { name: /NS-1/ }).click();
  await expect(page.locator('ol.message-list > li')).toHaveCount(1);
  await expect(page.getByText('Second thread', { exact: true })).toHaveCount(0);
});

test('a late send preserves newer text and a failed refresh cannot undo a confirmed ticket', async ({
  page,
  live,
}) => {
  await openCompany(page, live);
  let held!: () => void;
  const submitted = new Promise<void>((resolve) => {
    held = resolve;
  });
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  let writes = 0;
  let fail = false;
  await page.route('**/api/tickets', async (route) => {
    if (route.request().method() === 'POST') {
      writes++;
      const result = await route.fetch({ maxRetries: 0 });
      expect(result.status()).toBe(200);
      held();
      await ready;
      await route.fulfill({ response: result });
    } else if (fail) await route.abort('connectionreset');
    else await route.continue();
  });
  await send(page);
  await submitted;
  await page.getByLabel('Message to Rowan').fill('Keep this new draft.');
  await page.getByRole('button', { name: 'Close chat drawer' }).click();
  fail = true;
  release();
  await expect(page.getByText(/Previously loaded data may be stale/)).toBeVisible();
  await expect(page.getByRole('link', { name: /Preview NS-1/ })).toBeVisible();
  fail = false;
  await page.getByRole('button', { name: 'Refresh tickets' }).click();
  await expect(page.getByText(/Previously loaded data may be stale/)).toHaveCount(0);
  await page.getByRole('button', { name: 'Talk to Rowan' }).click();
  await expect(page.getByLabel('Message to Rowan')).toHaveValue('Keep this new draft.');
  expect(writes).toBe(1);
});

test('switching threads ignores a late read and keeps a new edit in the right composer', async ({
  page,
  live,
}) => {
  await openCompany(page, live);
  await send(page);
  await expect(page.getByRole('link', { name: 'Open NS-1' })).toBeVisible();
  await page.getByRole('button', { name: 'New request' }).click();
  await page.getByLabel('Message to Rowan').fill('Second request');
  await page.getByRole('button', { name: 'Send request' }).click();
  await expect(page.getByRole('link', { name: 'Open NS-2' })).toBeVisible();
  let held!: () => void;
  const waiting = new Promise<void>((resolve) => {
    held = resolve;
  });
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    '**/api/tickets/NS-1',
    async (route) => {
      const response = await route.fetch();
      held();
      await ready;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  await page.getByRole('button', { name: /NS-1/ }).click();
  await waiting;
  const processed = (path: string) =>
    page.waitForEvent(
      'console',
      (msg) =>
        msg.text().startsWith('Hive access') &&
        msg.text().includes('"routeFamily":"' + path + '"') &&
        msg.text().includes('"outcome":"completed"'),
    );
  const current = Promise.all([processed('/api/tickets/NS-2'), processed('/api/tickets')]);
  await page.getByRole('button', { name: /NS-2/ }).click();
  await current;
  await page.getByLabel('Reply as Owner').fill('For the second thread.');
  const delivered = processed('/api/tickets/NS-1');
  release();
  await delivered;
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            resolve();
          });
        }),
      ),
  );
  await expect(page.locator('.message-list')).toContainText('Second request');
  await expect(page.getByLabel('Reply as Owner')).toHaveValue('For the second thread.');
  await page.getByRole('link', { name: 'Open NS-2' }).click();
  await page.getByRole('tab', { name: 'Conversation' }).click();
  await expect(page.getByLabel('Reply as Owner')).toHaveValue('For the second thread.');
  await page.getByRole('button', { name: 'Send reply' }).click();
  await expect(page.locator('.message-list')).toContainText('For the second thread.');
  await page.goBack();
  await expect(page.getByRole('link', { name: /Preview NS-2/ })).toBeVisible();
  await page.goto(live.url + '/owner/tickets/NS-999');
  await expect(page.getByText('This ticket is unavailable.')).toBeVisible();
  await page.getByRole('button', { name: 'Back to Rowan’s board' }).click();
  await expect(page.getByRole('link', { name: /Preview NS-1/ })).toBeVisible();
});

test('a send settles across workspace navigation and keeps the drawer modal', async ({
  page,
  live,
}) => {
  await openCompany(page, live);
  let held!: () => void;
  const submitted = new Promise<void>((resolve) => {
    held = resolve;
  });
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/tickets', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const response = await route.fetch();
    held();
    await ready;
    await route.fulfill({ response });
  });
  await send(page);
  await submitted;
  await page.keyboard.press('Escape');
  for (const name of ['Agents', 'Board'])
    await page.getByRole('link', { name, exact: true }).click();
  await expect(page.getByRole('link', { name: /Preview NS-1/ })).toBeVisible();
  release();
  await expect(page.getByRole('button', { name: 'Retry send' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Talk to Rowan' }).click();
  await page.getByRole('button', { name: 'Refresh tickets' }).focus();
  await page.keyboard.press('Shift+Tab');
  expect(
    await page.evaluate(
      () => document.activeElement === document.body || !!document.activeElement?.closest('dialog'),
    ),
  ).toBe(true);
  await page.getByLabel('Message to Rowan').fill('\u0085Hi');
  await page.getByRole('button', { name: 'Send request' }).click();
  await expect(page.getByRole('link', { name: 'Open NS-2' })).toBeVisible();
});

test('session expiry on retry preserves the original operation through sign-in', async ({
  page,
  live,
}) => {
  const password = await openCompany(page, live);
  const ids: string[] = [];
  await page.route('**/api/tickets', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    ids.push(z.uuid().parse(route.request().headers()['x-operation-id']));
    if (ids.length === 1) {
      expect((await route.fetch()).status()).toBe(200);
      return route.abort('connectionreset');
    }
    return route.continue();
  });
  await send(page);
  const retry = page.getByRole('button', { name: 'Retry send' });
  await expect(retry).toBeVisible();
  // An in-flight board read can renew a cleared cookie. End the session
  // on the server while leaving the tab and its unconfirmed operation intact.
  const ended = await page.evaluate(
    async () => (await fetch('/api/sign-out', { method: 'POST' })).ok,
  );
  expect(ended).toBe(true);
  await retry.click();
  await expect(page.getByText(/Sign in again to retry/)).toBeVisible();
  await page.reload();
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await retry.click();
  await expect(retry).toHaveCount(0);
  await expect(page.getByRole('link', { name: /Preview NS-/ })).toHaveCount(1);
  expect(ids).toHaveLength(3);
  expect(new Set(ids).size).toBe(1);
});
