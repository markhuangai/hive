import { test, expect } from './service';
import { addProfile, link } from '../organization-helpers';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { z } from 'zod';

test('an owner sets up a persistent company in the embedded browser', async ({
  page,
  live,
  browser,
}) => {
  await openBen(page, live);
  await page.getByLabel('Scale', { exact: true }).fill('3');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByRole('status')).toHaveText('Changes saved.');
  const receipt = page.locator('.control-notice');
  await expect(receipt).toHaveText('Changes saved.');
  await page.getByRole('combobox', { name: 'Start mode', exact: true }).selectOption('manual');
  await page.getByRole('button', { name: 'Save start mode only' }).click();
  await expect(receipt).toHaveText('Start mode saved.');
  await expect(page.getByText('Changes saved.')).toHaveCount(0);
  await page.getByLabel('Scale', { exact: true }).fill('2');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(receipt).toHaveText('Changes saved.');
  await page.reload();
  await expect(page.getByLabel('Scale', { exact: true })).toHaveValue('2');
  await page
    .getByRole('button', { name: 'Create agent credential', exact: true })
    .click({ timeout: 3_000 });
  const credential = await page.getByLabel('Agent MCP credential').inputValue();
  const transport = new StreamableHTTPClientTransport(new URL(`${live.url}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${credential}` } },
  });
  const client = new Client({ name: 'hive-browser-acceptance', version: '1' });
  await client.connect(transport);
  const directory = await client.callTool({ name: 'directory' });
  const colleagues = z
    .object({ colleagues: z.array(z.object({ name: z.string(), scale: z.number().optional() })) })
    .parse(directory.structuredContent).colleagues;
  expect(colleagues.some((agent) => agent.name === 'Bea')).toBe(true);
  expect(colleagues.some((agent) => agent.name === 'Ben')).toBe(false);
  expect(JSON.stringify(directory.structuredContent)).not.toContain('Handle Finance requests.');
  await page.getByRole('button', { name: 'Revoke agent credential', exact: true }).click();
  await expect(
    page.getByRole('button', { name: 'Create agent credential', exact: true }),
  ).toBeEnabled();
  await expect(client.callTool({ name: 'directory' })).rejects.toThrow();
  await client.close();

  await page.getByText('Account', { exact: true }).click();
  await page.getByRole('button', { name: 'Create credential', exact: true }).click();
  const ownerCredential = await page.getByLabel('MCP credential', { exact: true }).inputValue();
  const owner = new Client({ name: 'hive-owner-acceptance', version: '1' });
  await owner.connect(
    new StreamableHTTPClientTransport(new URL(`${live.url}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${ownerCredential}` } },
    }),
  );
  const ownerDirectory = await owner.callTool({ name: 'directory' });
  const all = z
    .object({ colleagues: z.array(z.object({ name: z.string(), scale: z.number().optional() })) })
    .parse(ownerDirectory.structuredContent).colleagues;
  expect(all.filter((agent) => agent.name === 'Ben')).toEqual([{ name: 'Ben', scale: 2 }]);
  const edges = z
    .object({
      colleagues: z.array(
        z.object({ name: z.string(), id: z.string(), managerId: z.string().nullable() }),
      ),
    })
    .parse(ownerDirectory.structuredContent).colleagues;
  for (const [agent, manager] of [
    ['Dana', 'Maya'],
    ['Maya', 'Rowan'],
    ['Ben', 'Maya'],
    ['Bea', 'Maya'],
    ['Avery', 'Rowan'],
  ]) {
    const parent = edges.find((item) => item.name === manager);
    expect(parent).toBeDefined();
    expect(edges.find((item) => item.name === agent)?.managerId).toBe(parent?.id);
  }
  await owner.close();
  await live.stop();
  await live.start();
  const fresh = await browser.newPage();
  try {
    await fresh.goto(live.url);
    await fresh.getByLabel('Password').fill('Hive browser acceptance password 42!');
    await fresh.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(fresh.getByRole('heading', { name: 'Rowan’s board' })).toBeVisible();
    await link(fresh, 'Agents').click();
    await link(fresh, 'Ben').click();
    await expect(fresh.getByLabel('Scale', { exact: true })).toHaveValue('2');
  } finally {
    await fresh.close();
  }
});

async function openBen(
  page: import('@playwright/test').Page,
  live: import('./service').LiveService,
) {
  await page.goto(live.url);
  await page.getByLabel('Enrollment code').fill(live.code());
  await page.getByLabel('Password').fill('Hive browser acceptance password 42!');
  await page.getByRole('button', { name: 'Enroll owner' }).click();
  await page.getByLabel('Password').fill('Hive browser acceptance password 42!');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByLabel('Company name').fill('Northstar Studio', { timeout: 3_000 });
  await page.getByLabel('Root manager name').fill('Rowan');
  await page.getByRole('button', { name: 'Create company' }).click();
  await expect(page.getByRole('heading', { name: 'Northstar Studio', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Rowan’s board' })).toBeVisible();
  await expect(page.getByTestId('ticket-prefix')).toHaveText('NS');
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Rowan’s board' })).toBeVisible();
  await link(page, 'Teams').click({ timeout: 3_000 });
  await addProfile(page, 'Avery', 'Rowan', 'Sales');
  await addProfile(page, 'Maya', 'Rowan', 'Finance');
  await addProfile(page, 'Dana', 'Maya', 'Billing');
  await addProfile(page, 'Ben', 'Maya');
  await addProfile(page, 'Bea', 'Maya');
  await link(page, 'Agents').click();
  await link(page, 'Ben').click();
}

test('history between profiles does not carry over unsaved instructions', async ({
  page,
  live,
}) => {
  await openBen(page, live);
  await link(page, 'Agents').click();
  await link(page, 'Bea').click();
  await page.getByLabel('Role instructions').fill('Unsaved Bea edit');
  await page.evaluate(() => {
    history.go(-2);
  });
  await expect(page.getByRole('heading', { name: 'Ben', exact: true })).toBeVisible();
  await expect(page.getByLabel('Role instructions')).toHaveValue('Handle accounting requests.');
});

test('Reconnect refreshes agent access and clears recovered errors', async ({ page, live }) => {
  await openBen(page, live);
  const create = page.getByRole('button', { name: 'Create agent credential' });
  const revoke = page.getByRole('button', { name: 'Revoke agent credential' });
  const panel = page.getByRole('region', { name: 'Agent MCP access' });
  for (const [path, button, next] of [
    ['agent-credential', create, revoke],
    ['agent-credential/revoke', revoke, create],
  ] as const) {
    await page.route(
      '**/api/' + path,
      async (route) => {
        expect((await route.fetch({ maxRetries: 0 })).status()).toBe(200);
        await route.abort('connectionreset');
      },
      { times: 1 },
    );
    await button.click();
    await expect(panel.getByRole('alert')).toBeVisible();
    const reconnect = page.getByRole('button', { name: 'Reconnect' });
    await expect(reconnect).toHaveCount(1);
    await reconnect.click();
    await expect(reconnect).toHaveCount(0);
    await expect(next).toBeEnabled();
    await expect(panel.getByRole('alert')).toHaveCount(0);
  }
});

test('late organization reads cannot undo a saved profile', async ({ page, live }) => {
  await openBen(page, live);
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held!: () => void;
  const ready = new Promise<void>((resolve) => {
    held = resolve;
  });
  await page.route('**/api/organization', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch();
    held();
    await wait;
    await route.fulfill({ response });
  });
  await page.getByText('Account', { exact: true }).click();
  await page
    .getByRole('region', { name: 'Owner access' })
    .getByRole('button', { name: 'Reconnect' })
    .click();
  await page.getByText('Account', { exact: true }).click();
  await ready;
  try {
    await page.getByLabel('Scale', { exact: true }).fill('2');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Changes saved.')).toBeVisible();
  } finally {
    release();
  }
  await page.waitForLoadState('networkidle');
  await link(page, 'Agents').click();
  await link(page, 'Ben').click();
  await expect(page.getByLabel('Scale', { exact: true })).toHaveValue('2');
});

test('a manager cannot report to a descendant and a stale tab cannot overwrite a profile', async ({
  page,
  live,
  context,
}) => {
  await openBen(page, live);
  const other = await context.newPage();
  await other.goto(page.url());
  await other.getByLabel('Scale', { exact: true }).fill('3');
  await page.getByLabel('Scale', { exact: true }).fill('2');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByText('Changes saved.')).toBeVisible();
  await other.getByRole('button', { name: 'Save changes' }).click();
  await expect(other.getByRole('alert')).toContainText('changed in another tab');
  await link(page, 'Agents').click();
  await link(page, 'Maya').click();
  await page.getByLabel('Direct manager').selectOption({ label: 'Dana' });
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByRole('alert')).toContainText('does not report to this manager');
});
