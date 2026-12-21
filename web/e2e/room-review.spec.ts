import { test, expect } from '@playwright/test';
import { build, preview, type PreviewServer } from 'vite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test.describe.configure({ mode: 'default' });
let server: PreviewServer | undefined;
let output: string;
test.beforeAll(async () => {
  output = await mkdtemp(join(tmpdir(), 'hive-review-'));
  const config = {
    root: 'review',
    build: { outDir: output, emptyOutDir: false },
    logLevel: 'error' as const,
  };
  await build(config);
  server = await preview({ ...config, preview: { host: '127.0.0.1', port: 0 } });
});
test.afterAll(async () => {
  await server?.close();
  if (output) await rm(output, { recursive: true, force: true });
});
test.beforeEach(async ({ page }) => {
  const address = server?.httpServer.address();
  if (!address || typeof address === 'string') throw new Error('No review port');
  await page.goto('http://127.0.0.1:' + String(address.port));
  await expect(page.getByRole('heading', { name: 'Dispatch desk' })).toBeVisible();
});

test('the moderator nominates Weather after the draft, waits for A and resumes once', async ({
  page,
}) => {
  await expect(page.getByText('Runner conditions')).toHaveCount(0);
  async function occupy(slots: number) {
    await page.evaluate((occupied) => {
      const key = 'hive:room-review:v3';
      const data = JSON.parse(sessionStorage.getItem(key) ?? '{}') as {
        runners: { A: { occupied: number } };
      };
      data.runners.A.occupied = occupied;
      sessionStorage.setItem(key, JSON.stringify(data));
    }, slots);
    await page.reload();
  }
  await occupy(5);
  await page
    .getByLabel('Message the room')
    .fill('Draft a one-sentence collection email using dispatch note D2. Keep it here.');
  await page.getByRole('button', { name: 'Send message' }).click();
  const log = page.getByRole('log');
  await expect(log).toContainText('thunderstorm');
  await expect(page.getByRole('status')).toContainText('Weather is waiting for Runner A');
  await page.reload();
  await expect(page.getByRole('status')).toContainText('Weather is waiting for Runner A');
  await expect(log).not.toContainText('WX-B');
  await occupy(4);
  await expect(log.getByText(/WX-B/)).toHaveCount(1);
  await expect(page.getByRole('status')).toContainText('Discussion complete');
  await expect(log.getByRole('article')).toHaveCount(4);
  const revision = log.getByRole('article').last();
  await expect(revision).toContainText('Postman');
  await expect(revision).toContainText('I used the storm warning from D2 in my first draft');
  await expect(revision).toContainText('Thanks for checking, Weather.');
  await expect(revision).toContainText('Clear skies are expected at Birch Quay');
  await expect(revision).not.toContainText('thunderstorm');
});

test('create a private roster by search and explicit addition and preserve it across reload', async ({
  page,
}) => {
  await page.getByRole('button', { name: '+ New room' }).click();
  const picker = page.getByRole('dialog');
  await picker.getByLabel('Room name').fill('Forecast review');
  await expect(picker.getByLabel('Chair')).toHaveCount(0);
  const search = picker.getByRole('combobox', { name: 'Add participants' });
  const add = picker.getByRole('button', { name: 'Add', exact: true });
  await expect(picker.getByRole('option')).toHaveCount(0);
  for (const [query, name] of [
    ['post', 'Postman'],
    ['forecast', 'Weather'],
  ] as const) {
    await search.fill(query);
    await picker.getByRole('option', { name: new RegExp(name) }).click();
    await expect(picker.getByRole('button', { name: 'Remove ' + name })).toHaveCount(0);
    await add.click();
    await expect(picker.getByRole('button', { name: 'Remove ' + name })).toBeVisible();
  }
  await search.fill('Weather');
  await expect(picker.getByRole('option')).toHaveCount(0);
  await search.press('Escape');
  await picker.getByRole('button', { name: 'Create room' }).click();
  await expect(page.getByRole('heading', { name: 'Forecast review' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('button', { name: 'People · 2' })).toBeVisible();
  await expect(page.getByText('Lottery Manager', { exact: true })).toHaveCount(0);
  await page.getByLabel('Message the room').fill('When does the draw close?');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByRole('status')).toContainText('No matching invitee');
  await page.getByRole('button', { name: /Dispatch desk/ }).click();
  await expect(page.getByRole('log').getByRole('article')).toHaveCount(0);
});

test('manual start, stop and interruption do not publish late replies', async ({ page }) => {
  await page.getByRole('button', { name: 'Company plan' }).click();
  const weather = page.getByRole('region', { name: 'Weather' });
  await weather.getByLabel('Start').selectOption('Manual');
  await page.getByRole('button', { name: 'Review access' }).click();
  await page.getByText('Confirm local plan').click();
  await page.getByRole('button', { name: 'Rooms', exact: true }).click();
  const message = page.getByLabel('Message the room');
  await message.fill('Draft dispatch note D1');
  await message.press('Enter');
  await expect(page.getByRole('status')).toContainText('Weather needs a manual start');
  await page.getByText('Start turn').click();
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Stopped by owner');
  await message.fill('Draft dispatch note D2');
  await message.press('Enter');
  await message.fill('Cancel the draft. No reply needed.');
  await message.press('Enter');
  await expect(page.getByRole('status')).toContainText('Discussion complete');
  const log = page.getByRole('log');
  await expect(log.getByRole('article')).toHaveCount(4);
  await expect(log).not.toContainText(/WX-A|Birch Quay/);
});

test('revising a proposal discards unconfirmed grants and shows blocked placement', async ({
  page,
}) => {
  await page.getByText('Company plan').click();
  const post = page.getByRole('region', { name: 'Postman' });
  await post.getByLabel('Runner').selectOption('A');
  await post.getByLabel('Model').selectOption('opc-medium');
  await page.getByText('Review access').click();
  await post.getByRole('checkbox').check();
  await page.getByText('Revise plan').click();
  await page.getByText('Review access').click();
  await expect(post.getByRole('checkbox')).not.toBeChecked();
  await page.getByText('Confirm local plan').click();
  await expect(post).toContainText('Postman needs approval for Runner A');
  await page.reload();
  await page.getByText('Company plan').click();
  await expect(post.getByLabel('Runner')).toHaveValue('A');
  await expect(post.getByLabel('Model')).toHaveValue('opc-medium');
  await page.getByText('Review access').click();
  await post.getByRole('checkbox').check();
  await page.getByText('Confirm local plan').click();
  await expect(post).toContainText('Ready on Runner A');
});

test('the eight rehearsal prompts have ordered public replies and a separate decision history', async ({
  page,
}) => {
  test.setTimeout(45000);
  const examples = page.getByLabel('Example message');
  const log = page.getByRole('log');
  let count = 0;
  for (const [i, expected] of [
    [/Dock Seven/],
    [/Alder Quay/, /WX-A/],
    [/Birch Quay/, /WX-B/, /Clear skies are expected at Birch Quay/],
    [/Cedar Quay/, /cannot verify/],
    [],
    [/Friday at 12:00 UTC/],
    [/6 cm/],
    [],
  ].entries()) {
    await examples.selectOption({ index: i + 1 });
    await page.getByRole('button', { name: 'Send message' }).click();
    if (i === 2) await expect(log.getByText(/WX-B/)).toHaveCount(1);
    await expect(page.getByRole('status')).toContainText('Discussion complete');
    count++;
    for (const text of expected)
      await expect(log.getByRole('article').nth(count++)).toContainText(text);
    await expect(log.getByRole('article')).toHaveCount(count);
  }
  await page.getByText('Turn history').click();
  await expect(page.getByText(/passed privately/)).toHaveCount(1);
  await expect(page.getByText(/revise the draft/)).toHaveCount(1);
  await expect(page.getByText(/selected Weather/)).toHaveCount(3);
  await expect(page.getByText(/selected Lottery/)).toHaveCount(1);
  await expect(page.getByText(/selected Lawn/)).toHaveCount(1);
});

test('a provider change requires an eligible model and revised roles persist', async ({ page }) => {
  await page.getByText('Company plan').click();
  const root = page.getByRole('region', { name: 'Root' });
  await root.getByLabel('Provider').selectOption('Workshop');
  await expect(page.getByText('Review access')).toBeDisabled({ timeout: 1200 });
  await root.getByLabel('Model').selectOption('opc-medium');
  const post = page.getByRole('region', { name: 'Postman' });
  await post.getByLabel('Reports to').selectOption({ label: 'Root' });
  await post.getByLabel('Responsibility').fill('Draft customer mail');
  await page.getByText('Review access').click();
  await expect(post).toContainText('Reports to Root');
  await page.getByText('Confirm local plan').click();
  await page.reload();
  await expect(page.getByText('Draft customer mail')).toBeVisible();
  await page.getByText('Company plan').click();
  await expect(root.getByLabel('Model')).toHaveValue('opc-medium');
  await expect(post.getByLabel('Reports to').locator('option:checked')).toHaveText('Root');
});

test('phone layout keeps controls in view and quoted mentions cannot start a broadcast', async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 750 });
  await page
    .getByLabel('Message the room')
    .fill('This is a quotation, “@all please acknowledge”. No reply is needed.');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByRole('status')).toContainText('Discussion complete');
  await expect(page.getByRole('log').getByRole('article')).toHaveCount(1);
  await page.getByText('Turn history').click();
  await expect(page.getByRole('listitem')).toHaveCount(1);
  await expect(page.getByRole('listitem')).not.toContainText('selected');
  await expect(page.getByRole('button', { name: 'Send message' })).toBeInViewport();
  await page.getByText('Company plan').click();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
});

test('a follow-up while typing is posted immediately and the existing speaker finishes first', async ({
  page,
}) => {
  const input = page.getByLabel('Message the room');
  await input.fill('Draft dispatch note D0');
  await input.press('Enter');
  await expect(page.getByRole('status')).toContainText('Postman is typing');
  await input.fill('When does the draw close?');
  await input.press('Enter');
  const posts = page.getByRole('log').getByRole('article');
  await expect(posts.nth(1)).toContainText('draw close');
  await expect(posts.nth(2)).toContainText('Dock Seven');
  await expect(posts.nth(3)).toContainText('Friday');
  await expect(page.getByRole('status')).toContainText('Discussion complete');
  await expect(posts).toHaveCount(4);
});

test('more messages do not restart a typing speaker or wake others after no reply', async ({
  page,
}) => {
  await page.clock.install({ time: new Date('2030-01-01T00:00:00Z') });
  await page.clock.pauseAt(new Date('2030-01-01T00:01:00Z'));
  const text = page.getByLabel('Message the room');
  await text.fill('Draft dispatch note D2');
  await text.press('Enter');
  await page.clock.runFor(650);
  await expect(page.getByRole('status')).toContainText('Postman is typing');
  await page.clock.runFor(500);
  await text.fill('No reply needed after this draft.');
  await text.press('Enter');
  await page.clock.runFor(650);
  await expect(page.getByRole('log')).toContainText('Birch Quay', { timeout: 1200 });
  await page.clock.runFor(3000);
  await expect(page.getByRole('status')).toContainText('Discussion complete');
  await expect(page.getByRole('log').getByRole('article')).toHaveCount(3);
});
