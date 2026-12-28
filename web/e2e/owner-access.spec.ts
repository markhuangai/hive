import { chromium } from '@playwright/test';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { test, expect } from './live/service';
import type { Page } from '@playwright/test';
import { z } from 'zod';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { LiveService } from './live/service';

const password = 'Hive browser acceptance password 42!';

async function openAccount(page: Page) {
  await page.getByText('Account', { exact: true }).click();
}

async function submitSignIn(page: Page, live: LiveService) {
  await page.goto(live.url);
  await page.getByLabel('Enrollment code').fill(live.code());
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Enroll owner', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeEnabled();
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

async function enrollAndSignIn(page: Page, live: LiveService) {
  await submitSignIn(page, live);
  await openAccount(page);
  await expect(page.getByRole('button', { name: 'Create credential' })).toBeEnabled();
}

test('company creation survives a delayed sign-in credential read', async ({ page, live }) => {
  const held = page.waitForRequest('**/api/credential');
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    '**/api/credential',
    async (route) => {
      const response = await route.fetch();
      await released;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  await submitSignIn(page, live);
  const board = page.getByRole('button', { name: 'Talk to Rowan' });
  try {
    await held;
    await page.getByLabel('Company name').fill('Garden Studio');
    await page.getByLabel('Root manager name').fill('Rowan');
    await page.getByRole('button', { name: 'Create company' }).click();
    await expect(board).toBeVisible();
  } finally {
    release();
  }
  await openAccount(page);
  await expect(page.getByRole('button', { name: 'Create credential' })).toBeEnabled();
  await expect(board).toBeVisible();
  await page.reload();
  await expect(board).toBeVisible();
});

for (const interrupted of [false, true]) {
  test(`an earlier read cannot replace ${interrupted ? 'an unconfirmed' : 'a confirmed'} credential write`, async ({
    page,
    live,
  }) => {
    await enrollAndSignIn(page, live);
    let markHeld!: () => void;
    const held = new Promise<void>((resolve) => {
      markHeld = resolve;
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let firstRead = true;
    const delivery = randomUUID();
    await page.route('**/api/credential', async (route) => {
      if (route.request().method() === 'GET' && firstRead) {
        firstRead = false;
        const response = await route.fetch();
        markHeld();
        await released;
        await route.fulfill({
          response,
          headers: { ...response.headers(), 'x-review-delivery': delivery },
        });
      } else if (route.request().method() === 'POST' && interrupted) {
        const response = await route.fetch({ maxRetries: 0 });
        expect(response.status()).toBe(200);
        await route.abort('connectionreset');
      } else await route.continue();
    });
    await page.reload();
    await held;
    await page.getByRole('button', { name: 'Reconnect' }).click();
    await openAccount(page);
    await expect(page.getByRole('button', { name: 'Create credential' })).toBeEnabled();
    await page.getByRole('button', { name: 'Create credential' }).click();
    if (interrupted) {
      await expect(page.getByRole('alert')).toContainText('Write unconfirmed');
      await expect(page.getByRole('button', { name: 'Create credential' })).toBeDisabled();
    } else await expect(page.getByLabel('MCP credential', { exact: true })).toBeVisible();
    const delivered = page.waitForResponse(
      (response) => response.headers()['x-review-delivery'] === delivery,
    );
    release();
    await (await delivered).finished();
    await page.getByRole('heading', { level: 1 }).evaluate(async () => {
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            resolve();
          });
        });
      });
    });
    if (interrupted) {
      await expect(page.getByRole('button', { name: 'Create credential' })).toBeDisabled();
      await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeDisabled();
      await expect(page.getByRole('alert')).toContainText('Write unconfirmed');
    } else {
      await expect(page.getByLabel('MCP credential', { exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Create credential' })).toHaveCount(0);
    }
    await page.getByRole('button', { name: 'Reconnect' }).click();
    await expect(page.getByRole('button', { name: 'Revoke credential' })).toBeEnabled();
  });
}

test('confirmed writes update controls when the following read disconnects', async ({
  page,
  live,
}) => {
  await enrollAndSignIn(page, live);
  await page.route('**/api/session', (route) => route.abort('connectionreset'));
  await page.getByRole('button', { name: 'Create credential' }).click();
  await expect(page.getByRole('alert')).toContainText('Cannot connect');
  await expect(page.getByLabel('MCP credential', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Create credential' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Revoke credential' }).click();
  await expect(page.getByRole('status')).toHaveText('Credential revoked.');
  await expect(page.getByRole('button', { name: 'Create credential' })).toBeEnabled();
  await expect(page.getByLabel('MCP credential', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('Signed out.');
  await expect(page.getByRole('heading', { name: 'Sign in to Hive' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Revoke credential' })).toHaveCount(0);
  await expect(page.getByText('You are signed in.', { exact: false })).toHaveCount(0);
});

test('a confirmed sign-in does not offer minting before credential state is known', async ({
  page,
  live,
}) => {
  await enrollAndSignIn(page, live);
  await page.getByRole('button', { name: 'Create credential' }).click();
  await expect(page.getByRole('button', { name: 'Revoke credential' })).toBeEnabled();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeEnabled();
  await page.route('**/api/session', (route) => route.abort('connectionreset'));
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await openAccount(page);
  await expect(page.getByRole('alert')).toContainText('Cannot connect');
  await expect(page.getByRole('heading', { name: 'Your Hive' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Create credential' })).toHaveCount(0);
  await page.unroute('**/api/session');
  await page.getByRole('button', { name: 'Reconnect' }).click();
  await expect(page.getByRole('button', { name: 'Revoke credential' })).toBeEnabled();
});

test('a confirmed enrollment remains visible when its state refresh disconnects', async ({
  page,
  live,
}) => {
  await page.goto(live.url);
  await expect(page.getByLabel('Enrollment code')).toBeVisible();
  await page.route('**/api/session', async (route) => {
    await route.abort('connectionreset');
  });
  await page.getByLabel('Enrollment code').fill(live.code());
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Enroll owner', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('Owner enrolled. Sign in to continue.');
  await expect(page.getByRole('alert')).toContainText('Cannot connect');
  await page.unroute('**/api/session');
  await page.getByRole('button', { name: 'Reconnect' }).click();
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
});

test('fixture stop reports an already signal-terminated service without waiting again', async ({
  live,
}) => {
  const child = live.child;
  if (!child) throw new Error('Missing running service');
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
  await expect(live.stop()).rejects.toThrow(
    'Hive or diagnostic collector did not complete successfully',
  );
});

const EventSchema = z.object({
  operationId: z.uuid(),
  parentOperationId: z.union([z.uuid(), z.literal('')]).optional(),
  outcome: z.string(),
});
function accessEvents(page: Page) {
  const events: Array<z.infer<typeof EventSchema> & { level: string }> = [];
  page.on('console', (message) => {
    if (message.text().startsWith('Hive access ')) {
      const data: unknown = JSON.parse(message.text().slice('Hive access '.length));
      events.push({ ...EventSchema.parse(data), level: message.type() });
    }
  });
  return events;
}

test('the embedded service ignores and preserves existing browser records', async ({
  browser,
  live,
}) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(live.url);
  await page.evaluate(async () => {
    for (const name of ['hive-owner', 'hive-sample']) {
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.open(name, 6);
        request.onupgradeneeded = () => {
          request.result.createObjectStore('workspace').put({ companyId: 'legacy' }, 'current');
          request.result
            .createObjectStore('companies')
            .put({ name: 'Browser Prototype' }, 'legacy');
        };
        request.onsuccess = () => {
          request.result.close();
          resolve();
        };
        request.onerror = () => {
          reject(request.error ?? new Error('Cannot seed browser storage'));
        };
      });
    }
  });
  const saved = await context.storageState({ indexedDB: true });
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Enroll owner' })).toBeVisible();
  await expect(page.getByText('Browser Prototype')).toHaveCount(0);
  expect((await context.storageState({ indexedDB: true })).origins).toEqual(saved.origins);
  await context.close();
});

test('a fresh embedded service offers owner enrollment', async ({ page, live }) => {
  await page.goto(live.url);
  await expect(page.getByRole('heading', { name: 'Enroll owner' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Enroll owner' })).toBeVisible();
});

test('enroll, sign in, restart, revoke and reconcile a committed write after losing its response', async ({
  page,
  browser,
  live,
}) => {
  const events = accessEvents(page);
  const code = live.code();
  await page.goto(`${live.url}/sign-in`);
  await page.getByLabel('Enrollment code').fill(code);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Enroll owner', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Sign in to Hive' })).toBeVisible();
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await openAccount(page);
  await expect(page.getByRole('heading', { name: 'Your Hive' })).toBeVisible();
  const owner = await page.getByTestId('owner-id').textContent();
  await page.getByRole('button', { name: 'Create credential' }).click();
  const secret = await page.getByLabel('MCP credential', { exact: true }).inputValue();
  expect(secret.length).toBe(43);
  await page.route('**/api/credential/revoke', async (route) => {
    const response = await route.fetch({ maxRetries: 0 });
    expect(response.status()).toBe(200);
    await route.abort('connectionreset');
  });
  await page.getByRole('button', { name: 'Revoke credential' }).click();
  await expect(page.getByRole('alert')).toContainText('Write unconfirmed');
  await page.unroute('**/api/credential/revoke');
  await page.getByRole('button', { name: 'Reconnect' }).click();
  await expect(page.getByRole('button', { name: 'Create credential' })).toBeVisible();
  const clean = await browser.newContext();
  const other = await clean.newPage();
  await other.goto(live.url);
  await other.getByLabel('Password', { exact: true }).fill(password);
  await other.getByRole('button', { name: 'Sign in', exact: true }).click();
  await openAccount(other);
  await expect(other.getByTestId('owner-id')).toHaveText(owner ?? '');
  await expect(other.getByRole('button', { name: 'Create credential' })).toBeVisible();
  await clean.close();
  await live.stop();
  await page.getByRole('button', { name: 'Create credential' }).click();
  await expect(page.getByRole('alert')).toContainText('Write unconfirmed');
  await live.start();
  await page.getByRole('button', { name: 'Reconnect' }).click();
  await expect(page.getByTestId('owner-id')).toHaveText(owner ?? '');
  await expect(page.getByRole('button', { name: 'Create credential' })).toBeVisible();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Sign in to Hive' })).toBeVisible();
  await live.stop();
  const logs = await live.logs();
  expect(logs.includes(code) || logs.includes(password) || logs.includes(secret)).toBe(false);
  const serverEvents = logs
    .trim()
    .split('\n')
    .map((line) => EventSchema.partial().parse(JSON.parse(line) as unknown));
  const uncertain = events.filter(
    (event) => event.outcome === 'unconfirmed' && event.level === 'warning',
  );
  expect(uncertain.length).toBe(2);
  for (const event of uncertain) {
    expect(
      events.some(
        (next) => next.outcome === 'completed' && next.parentOperationId === event.operationId,
      ),
    ).toBe(true);
    expect(
      serverEvents.some(
        (next) => next.outcome === 'completed' && next.parentOperationId === event.operationId,
      ),
    ).toBe(true);
  }
});

test('a lost committed mint is reconciled without replaying its secret before explicit replacement', async ({
  page,
  live,
}) => {
  const code = live.code();
  await page.goto(live.url);
  await page.getByLabel('Enrollment code').fill(code);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Enroll owner', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Sign in to Hive' })).toBeVisible();
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await openAccount(page);
  await expect(page.getByRole('heading', { name: 'Your Hive' })).toBeVisible();
  await page.route('**/api/credential', async (route) => {
    if (route.request().method() !== 'POST') {
      await route.continue();
      return;
    }
    const response = await route.fetch({ maxRetries: 0 });
    expect(response.status()).toBe(200);
    await route.abort('connectionreset');
  });
  await page.getByRole('button', { name: 'Create credential' }).click();
  await expect(page.getByRole('alert')).toContainText('Write unconfirmed');
  await expect(page.getByRole('button', { name: 'Create credential' })).toBeDisabled();
  await page.unroute('**/api/credential');
  await page.getByRole('button', { name: 'Reconnect' }).click();
  await expect(
    page.getByText(
      'The secret is shown only when created. Revoke this credential if you did not receive it.',
    ),
  ).toBeVisible();
  await expect(page.getByLabel('MCP credential', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Create credential' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Revoke credential' }).click();
  await page.getByRole('button', { name: 'Create credential' }).click();
  await expect(page.getByLabel('MCP credential', { exact: true })).toBeVisible();
});

test('Reconnect settles an interrupted mint before permitting a delayed original', async ({
  page,
  live,
}) => {
  await enrollAndSignIn(page, live);
  let operation = '';
  await page.route('**/api/credential', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    operation = route.request().headers()['x-operation-id'] ?? '';
    await route.abort('connectionreset');
  });
  await page.getByRole('button', { name: 'Create credential' }).click();
  await expect(page.getByRole('alert')).toContainText('Write unconfirmed');
  expect(operation).not.toBe('');
  await page.unroute('**/api/credential');
  await page.getByRole('button', { name: 'Reconnect' }).click();
  await expect(page.getByRole('button', { name: 'Create credential' })).toBeEnabled();
  await expect(page.getByText('Credential creation was cancelled.')).toBeVisible();
  await live.stop();
  await live.start();
  const delayed = await page.request.post(`${live.url}/api/credential`, {
    headers: { Origin: live.url, 'x-operation-id': operation },
    data: { operationId: operation },
  });
  expect(delayed.status()).toBe(409);
  expect(((await delayed.json()) as { code: string }).code).toBe('mint-cancelled');
});

test('expired and second-browser reused codes cannot replace the owner', async ({
  page,
  browser,
  live,
}) => {
  const expired = live.code(1);
  await page.goto(live.url);
  await page.waitForTimeout(2000);
  await page.getByLabel('Enrollment code').fill(expired);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Enroll owner', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('expired');
  const code = live.code();
  const second = await browser.newContext();
  const stale = await second.newPage();
  await stale.goto(live.url);
  await expect(stale.getByRole('heading', { name: 'Enroll owner' })).toBeVisible();
  await page.getByLabel('Enrollment code').fill(code);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Enroll owner', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Sign in to Hive' })).toBeVisible();
  await stale.getByLabel('Enrollment code').fill(code);
  await stale.getByLabel('Password', { exact: true }).fill('A different owner password 42!');
  await stale.getByRole('button', { name: 'Enroll owner', exact: true }).click();
  await expect(stale.getByRole('alert')).toContainText('already been used');
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await openAccount(page);
  const owner = await page.getByTestId('owner-id').textContent();
  await stale.getByRole('button', { name: 'Reconnect' }).click();
  await stale.getByLabel('Password', { exact: true }).fill(password);
  await stale.getByRole('button', { name: 'Sign in', exact: true }).click();
  await openAccount(stale);
  await expect(stale.getByTestId('owner-id')).toHaveText(owner ?? '');
  await second.close();
});

test('UTF-8 byte-valid passwords enroll and sign in through the real form', async ({
  page,
  live,
}) => {
  const unicodePassword = '密码密码密码';
  await page.goto(live.url);
  await page.getByLabel('Enrollment code').fill(live.code());
  await page.getByLabel('Password', { exact: true }).fill(unicodePassword);
  await page.getByRole('button', { name: 'Enroll owner', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Sign in to Hive' })).toBeVisible();
  await page.getByLabel('Password', { exact: true }).fill(unicodePassword);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await openAccount(page);
  await expect(page.getByRole('heading', { name: 'Your Hive' })).toBeVisible();
});

test('stale tabs cannot display or revoke another tab’s replacement credential', async ({
  page,
  browser,
  live,
}) => {
  await page.goto(live.url);
  await page.getByLabel('Enrollment code').fill(live.code());
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Enroll owner', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Sign in to Hive' })).toBeVisible();
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await openAccount(page);
  await page.getByRole('button', { name: 'Create credential' }).click();
  await expect(page.getByLabel('MCP credential', { exact: true })).toBeVisible();
  const stale = await page.context().newPage();
  await stale.goto(live.url);
  await openAccount(stale);
  await expect(stale.getByRole('button', { name: 'Revoke credential' })).toBeVisible();
  const peer = await browser.newContext();
  try {
    const other = await peer.newPage();
    await other.goto(live.url);
    await other.getByLabel('Password', { exact: true }).fill(password);
    await other.getByRole('button', { name: 'Sign in', exact: true }).click();
    await openAccount(other);
    await other.getByRole('button', { name: 'Revoke credential' }).click();
    await other.getByRole('button', { name: 'Create credential' }).click();
    await expect(other.getByLabel('MCP credential', { exact: true })).toBeVisible();
    const before = await peer.request.get(`${live.url}/api/credential`);
    const replacement = z
      .object({ credential: z.object({ id: z.uuid() }) })
      .parse(await before.json());
    await page.getByRole('button', { name: 'Reconnect' }).click();
    await expect(page.getByLabel('MCP credential', { exact: true })).toHaveCount(0);
    await stale.getByRole('button', { name: 'Revoke credential' }).click();
    await expect(stale.getByRole('alert')).toContainText('credential changed');
    const after = await peer.request.get(`${live.url}/api/credential`);
    expect(
      z.object({ credential: z.object({ id: z.uuid() }) }).parse(await after.json()).credential.id,
    ).toBe(replacement.credential.id);
    await stale.getByRole('button', { name: 'Reconnect' }).click();
    await expect(stale.getByRole('alert')).toHaveCount(0);
  } finally {
    await peer.close();
  }
});

test('company setup reuses its operation across a lost request and reload', async ({
  page,
  live,
}) => {
  await enrollAndSignIn(page, live);
  const attempts: string[] = [];
  await page.route('**/api/company', async (route) => {
    const { operationId } = z
      .object({ operationId: z.uuid() })
      .parse(route.request().postDataJSON());
    expect(route.request().headers()['x-operation-id']).toBe(operationId);
    attempts.push(operationId);
    if (attempts.length === 1) await route.abort('connectionreset');
    else await route.continue();
  });
  for (const retry of [false, true]) {
    if (retry) await page.reload();
    await page.getByLabel('Company name').fill('Northstar Studio');
    await page.getByLabel('Root manager name').fill('Rowan');
    await page.getByRole('button', { name: 'Create company' }).click();
    if (!retry) await expect(page.getByRole('alert')).toContainText('could not confirm');
  }
  await expect(page.getByRole('heading', { name: 'Rowan’s board' })).toBeVisible();
  expect(attempts).toHaveLength(2);
  expect(attempts[1]).toBe(attempts[0]);
});

test('damaged recovery storage keeps the owner informed and blocks minting', async ({
  page,
  live,
}) => {
  await enrollAndSignIn(page, live);
  await page.evaluate(() => {
    sessionStorage.setItem('hive.pending-owner-credential-mint', '{');
  });
  await page.reload();
  await openAccount(page);
  await expect(page.getByRole('alert')).toContainText('recovery information');
  await expect(page.getByRole('button', { name: 'Create credential' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeEnabled();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('heading', { name: 'Sign in to Hive' })).toBeVisible();
  expect((await page.request.get(live.url + '/api/identity')).status()).toBe(401);
});

test('a persistent browser survives restart until sign-out or expiry', async ({ live }) => {
  const launch = () => chromium.launchPersistentContext(join(live.directory, 'private-profile'));
  for (const phase of ['enroll', 'reopen', 'sign-in', 'expired']) {
    const context = await launch();
    try {
      const page = await context.newPage();
      if (phase === 'enroll') {
        await enrollAndSignIn(page, live);
        const cookie = (await context.cookies(live.url)).find((item) => item.httpOnly);
        expect(cookie?.sameSite).toBe('Strict');
        expect(Math.abs((cookie?.expires ?? 0) - Date.now() / 1000 - 604800)).toBeLessThan(10);
      } else {
        await page.goto(live.url);
        if (phase === 'reopen') {
          await openAccount(page);
          await page.getByRole('button', { name: 'Sign out' }).click();
          await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeEnabled();
        } else {
          const login = page.getByRole('button', { name: 'Sign in', exact: true });
          await expect(login).toBeEnabled();
          if (phase === 'sign-in') {
            await page.getByLabel('Password').fill(password);
            await login.click();
            await openAccount(page);
            await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
          }
        }
      }
    } finally {
      await context.close();
    }
    if (phase === 'expired') break;
    await live.stop();
    if (phase === 'sign-in') {
      const db = new DatabaseSync(join(live.directory, 'hive.sqlite3'));
      try {
        expect(
          db
            .prepare('UPDATE tower_sessions SET expiry_date=?')
            .run(new Date(Date.now() - 10000).toISOString()).changes,
        ).toBe(1);
      } finally {
        db.close();
      }
    }
    await live.start();
  }
});

test('a pending mint survives reload, an empty read, offline recovery and lost settlement', async ({
  page,
  live,
}) => {
  await enrollAndSignIn(page, live);
  const create = page.getByRole('button', { name: 'Create credential' });
  const reconnect = page.getByRole('button', { name: 'Reconnect' });
  const db = new DatabaseSync(join(live.directory, 'hive.sqlite3'));
  let forwarded: Promise<number> | undefined;
  let operation = '';
  await page.route('**/api/credential', async (route) => {
    const request = route.request();
    if (request.method() !== 'POST') return route.continue();
    operation = request.headers()['x-operation-id'] ?? '';
    forwarded = page.request
      .post(request.url(), {
        headers: { Origin: live.url, 'x-operation-id': operation },
        data: { operationId: operation },
      })
      .then((response) => response.status());
    await expect.poll(async () => (await live.logs()).includes(operation)).toBe(true);
    await route.abort('connectionreset');
  });
  db.exec('BEGIN IMMEDIATE');
  try {
    await create.click();
    await expect(page.getByRole('alert')).toContainText('Write unconfirmed');
    expect(operation).not.toBe('');
    await page.reload();
    await expect(page.getByText(/Reconnect confirms a completed/)).toBeVisible();
    await openAccount(page);
    await expect(create).toBeDisabled();
    expect(db.prepare('SELECT COUNT(*) AS count FROM credentials').get()?.count).toBe(0);
  } finally {
    db.exec('ROLLBACK');
    db.close();
  }
  expect(await forwarded).toBe(200);
  await page.context().setOffline(true);
  await reconnect.click();
  await expect(page.getByRole('alert')).toContainText('Cannot connect');
  await page.context().setOffline(false);
  await page.context().clearCookies();
  await page.reload();
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await openAccount(page);
  const revoke = page.getByRole('button', { name: 'Revoke credential' });
  await expect(revoke).toBeDisabled();
  await page.route(
    '**/api/credential/settle',
    async (route) => {
      const result = await route.fetch({ maxRetries: 0 });
      expect(result.status()).toBe(200);
      await route.abort('connectionreset');
    },
    { times: 1 },
  );
  await reconnect.click();
  await expect(page.getByRole('alert')).toContainText('Write unconfirmed');
  await expect(revoke).toBeDisabled();
  await reconnect.click();
  await expect(revoke).toBeEnabled();
  await expect(
    page.getByText('Credential creation was confirmed. The secret cannot be shown again.'),
  ).toBeVisible();
  await expect(page.getByLabel('MCP credential', { exact: true })).toHaveCount(0);
});

test('Reconnect reports an interrupted creation revoked by another tab', async ({ page, live }) => {
  await enrollAndSignIn(page, live);
  const other = await page.context().newPage();
  await page.route('**/api/credential', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    expect((await route.fetch()).status()).toBe(200);
    await route.abort('connectionreset');
  });
  await page.getByRole('button', { name: 'Create credential' }).click();
  await expect(page.getByRole('alert')).toContainText('Write unconfirmed');
  await other.goto(live.url);
  await openAccount(other);
  await other.getByRole('button', { name: 'Revoke credential' }).click();
  await expect(other.getByRole('button', { name: 'Create credential' })).toBeEnabled();
  await page.getByRole('button', { name: 'Reconnect' }).click();
  await expect(page.getByText('The requested credential was already revoked.')).toBeVisible();
});

test('empty setup fields and competing owner tabs preserve exactly one company and root', async ({
  page,
  live,
  context,
}) => {
  await enrollAndSignIn(page, live);
  await page.getByRole('button', { name: 'Create company' }).click();
  await expect(page.getByLabel('Company name')).toBeFocused();
  await page.getByLabel('Company name').fill('Acme');
  await page.getByRole('button', { name: 'Create company' }).click();
  await expect(page.getByLabel('Root manager name')).toBeFocused();
  const other = await context.newPage();
  await other.goto(live.url);
  await other.getByLabel('Company name').fill('Other');
  await Promise.all(
    [page, other].map(async (tab) => {
      await tab.getByLabel('Root manager name').fill('Root');
      const done = tab.waitForResponse((r) => r.url() === live.url + '/api/company');
      await tab.getByRole('button', { name: 'Create company' }).click();
      await done;
    }),
  );
  const ids = await Promise.all(
    [page, other].map(async (tab) => {
      await tab.reload();
      await expect(tab.getByRole('heading', { name: 'Root’s board' })).toBeVisible();
      const response = await tab.request.get(live.url + '/api/organization');
      return z
        .object({
          snapshot: z.object({
            organization: z.object({
              companyId: z.string(),
              rootAgentId: z.string(),
              agents: z.array(z.unknown()).length(1),
              boards: z.array(z.unknown()).length(1),
            }),
          }),
        })
        .parse(await response.json()).snapshot.organization;
    }),
  );
  expect(ids[0]).toEqual(ids[1]);
});

for (const width of [1440, 768, 390]) {
  test('first run layout at ' + String(width), async ({ page, live }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.addInitScript(() => {
      localStorage.setItem('hive:theme', 'dark');
    });
    await page.goto(live.url);
    const field = page.getByLabel('Password', { exact: true });
    await expect(field).toBeVisible();
    const minimum = width === 390 ? 44 : 40;
    for (const control of [
      field,
      page.getByRole('button', { name: 'Enroll owner', exact: true }),
    ]) {
      expect(
        await control.evaluate((el) => el.getBoundingClientRect().height),
      ).toBeGreaterThanOrEqual(minimum);
    }
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(page.getByRole('button', { name: 'Reconnect' })).toHaveCount(0);
    await page.getByLabel('Enrollment code').fill(live.code());
    await field.fill(password);
    await field.press('Enter');
    await expect(page.getByRole('heading', { name: 'Sign in to Hive' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Reconnect' })).toHaveCount(0);
    await field.fill(password);
    await field.press('Enter');
    await page.getByLabel('Company name').fill('Garden Studio');
    await page.getByLabel('Root manager name').fill('Rowan');
    await page.getByRole('button', { name: 'Create company' }).click();
    await expect(page.getByRole('button', { name: 'Talk to Rowan' })).toBeInViewport();
    await expect(page.getByTestId('owner-id')).not.toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    expect(
      await page.evaluate(() =>
        Array.from(document.fonts).some(
          (face) => face.family.includes('IBM Plex Sans') && face.status === 'loaded',
        ),
      ),
    ).toBe(true);
    const menu = page.getByRole('button', { name: 'Menu', exact: true });
    if (width < 900) {
      await menu.click();
      await page.keyboard.press('Escape');
      await expect(menu).toBeFocused();
      await menu.click();
    } else {
      for (const lane of ['To Do', 'In Progress', 'Waiting', 'In Review', 'Done'])
        await expect(page.getByText(lane, { exact: true }).first()).toBeInViewport();
    }
    const nav = page.getByRole('navigation', { name: 'Workspace' });
    await expect(nav.getByRole('link')).toHaveCount(5);
    await expect(nav.locator('[aria-current="page"]')).toHaveText('Board');
    await nav.getByRole('link', { name: 'Teams', exact: true }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Teams' })).toBeVisible();
    await expect(page.getByRole('main')).toHaveCount(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
  });
}

test('Hive #79 system theme follows the OS from the first theme assignment until a saved choice', async ({
  page,
  live,
}) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.addInitScript(() => {
    const root = document;
    const observer = new MutationObserver((records) => {
      const changes = records.filter((item) => item.target === root.documentElement);
      if (!changes.length) return;
      const first = changes.at(1)?.oldValue ?? root.documentElement.dataset.theme;
      if (!first) return;
      root.documentElement.dataset.testFirstTheme = first;
      observer.disconnect();
    });
    observer.observe(root, {
      subtree: true,
      attributes: true,
      attributeFilter: ['data-theme'],
      attributeOldValue: true,
    });
  });
  await page.goto(live.url);
  const html = page.locator('html');
  await expect(html).toHaveAttribute('data-test-first-theme', 'dark');
  await expect(page.getByRole('button', { name: 'Light theme', exact: true })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('hive:theme'))).toBeNull();

  await page.emulateMedia({ colorScheme: 'light' });
  await expect(html).toHaveAttribute('data-theme', 'light');
  expect(await page.evaluate(() => localStorage.getItem('hive:theme'))).toBeNull();
  await page.getByRole('button', { name: 'Dark theme', exact: true }).click();
  await expect(html).toHaveAttribute('data-theme', 'dark');
  expect(await page.evaluate(() => localStorage.getItem('hive:theme'))).toBe('dark');

  await page.emulateMedia({ colorScheme: 'dark' });
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await expect(page.getByRole('button', { name: 'Light theme', exact: true })).toBeVisible();
  await page.reload();
  await expect(html).toHaveAttribute('data-test-first-theme', 'dark');
  await expect(page.getByRole('button', { name: 'Light theme', exact: true })).toBeVisible();
});

test('Hive #79 keeps a manual theme for the session when storage writes fail', async ({
  page,
  live,
}) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.addInitScript(() => {
    const write: unknown = Object.getOwnPropertyDescriptor(Storage.prototype, 'setItem')?.value;
    if (typeof write !== 'function') throw new Error('Storage.setItem is unavailable');
    Storage.prototype.setItem = function (this: Storage, key, value) {
      if (key === 'hive:theme') throw new DOMException('Blocked for test', 'SecurityError');
      Reflect.apply(write, this, [key, value]);
    };
  });
  await page.goto(live.url);
  const html = page.locator('html');
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await page.getByRole('button', { name: 'Light theme', exact: true }).click();
  await page.emulateMedia({ colorScheme: 'light' });
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(html).toHaveAttribute('data-theme', 'light');
  await expect(page.getByRole('button', { name: 'Dark theme', exact: true })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('hive:theme'))).toBeNull();
  await page.reload();
  await expect(html).toHaveAttribute('data-theme', 'dark');
});

test('setup and sign-in each reveal the workspace once', async ({ page, live }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.addInitScript(() => {
    const seen = new Set<Animation>();
    new MutationObserver(() => {
      for (const animation of document.getAnimations()) {
        if (animation.id !== 'workspace-scene' || seen.has(animation)) continue;
        seen.add(animation);
        document.body.dataset.entry =
          (document.body.dataset.entry ?? '') +
          String(animation.effect?.getTiming().duration) +
          ' ';
      }
    }).observe(document, { childList: true, subtree: true });
  });
  await submitSignIn(page, live);
  await page.getByLabel('Company name').fill('Garden Studio');
  await page.getByLabel('Root manager name').fill('Rowan');
  await page.getByRole('button', { name: 'Create company' }).click();
  await expect(page.locator('body')).toHaveAttribute('data-entry', '180 ');
  await openAccount(page);
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.locator('body')).toHaveAttribute('data-entry', '180 180 ');
});
