import { expect, test, type Locator, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempDisposable, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { z } from 'zod';
import { LiveService } from './service';
import { DatabaseSync } from 'node:sqlite';
import { companyWithTeams } from './workflow';

async function withRoot(
  page: Page,
  exercise: (fixture: {
    live: LiveService;
    teams: Awaited<ReturnType<typeof companyWithTeams>>;
    chat: Locator;
    secret: string;
    east: string;
    seen: string[];
  }) => Promise<void>,
) {
  const home = await mkdtempDisposable(join(tmpdir(), 'hive-root-e2e-'));
  const config = join(home.path, 'config.yaml');
  const live = new LiveService(home.path, config);
  const secret = randomUUID();
  const east = 'agent-' + randomUUID();
  const seen: string[] = [];
  const provider = createServer((req, res) => {
    let content = '';
    req.setEncoding('utf8');
    req.on('data', (s: string) => {
      content += s;
    });
    req.on('end', () => {
      seen.push(content);
      const call = (name: string, args: Record<string, unknown>) => [
        { type: 'function_call', name, arguments: JSON.stringify(args), call_id: name },
      ];
      function responseItems() {
        if (content.includes('event Review'))
          return call('review_result', { decision: 'deliver', reason: 'Visits fell by 12%.' });
        if (content.includes('event Dispatch'))
          return call('ticket_assign', {
            team: 'Finance',
            title: 'Compare visits',
            instructions: 'Check weekly visits.',
          });
        if (!content.includes('function_call_output')) {
          if (content.includes('Ask FNE for a receipt now'))
            return call('ticket_assign', {
              title: 'Receipt',
              instructions: 'Find the receipt.',
              team: 'Finance',
              managerId: east,
            });
          if (content.includes('Have FNE check expenses'))
            return call('schedule_create', {
              title: 'Expenses',
              instructions: 'Check expenses.',
              team: 'Finance',
              managerId: east,
              repeat: 'Daily',
              date: '2099-01-05',
              time: '09:00',
            });
          if (content.includes('Ask Sales for a forecast'))
            return call('ticket_assign', {
              team: 'Sales',
              title: 'Forecast',
              instructions: 'Forecast revenue.',
            });
          if (content.includes('Every Monday'))
            return call('schedule_create', {
              title: 'Traffic report',
              instructions: 'Check traffic and flag a drop.',
              repeat: 'Weekly',
              weekday: 'Monday',
              time: content.includes('Use 09:00') ? '09:00' : 'T0900',
            });
        }
        const text = content.includes(String.raw`{\"error\":\"invalid-timing\"}`)
          ? 'Please confirm the time.'
          : content.includes('Every Monday')
            ? 'Please confirm this task.'
            : 'Which day should I use?';
        return [{ role: 'assistant', type: 'message', content: [{ type: 'output_text', text }] }];
      }
      const output = responseItems();
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ status: 'completed', output }));
    });
  });
  try {
    await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
    const socket = provider.address();
    if (!socket || typeof socket === 'string') throw new Error('Missing fixture address');
    await writeFile(
      config,
      JSON.stringify({
        portal: { secret },
        providers: [
          {
            name: 'Fixture',
            protocol: 'responses',
            base_url: 'http://127.0.0.1:' + String(socket.port) + '/v1',
            api_key: randomUUID(),
            allowed_models: ['fixture'],
          },
        ],
      }),
      { mode: 0o600 },
    );
    await live.start();
    const teams = await companyWithTeams(page, live, secret);
    await page.reload();
    const chat = page.getByLabel('Message Root', { exact: true });
    await expect(chat).toBeVisible();
    await expect(page.getByRole('button', { name: /schedule|new request/i })).toHaveCount(0);
    const catalog = z
      .object({ revision: z.number(), configured: z.array(z.object({ id: z.string() })) })
      .parse(await (await page.request.get(live.url + '/api/providers')).json());
    const save = await page.request.post(live.url + '/api/providers', {
      headers: { Origin: live.url },
      data: {
        kind: 'direct',
        agentId: teams.ids.Rowan,
        connectionId: catalog.configured[0]?.id,
        model: 'fixture',
        seconds: 60,
        maxTurns: 5,
        enabled: true,
        operationId: randomUUID(),
        expectedRevision: catalog.revision,
      },
    });
    expect(save.ok()).toBe(true);
    await exercise({ live, teams, chat, secret, east, seen });
  } finally {
    provider.close();
    await live.stop();
    await home.remove();
  }
}

test('one Root chat keeps context, proposes tasks inline and remembers confirmation across restart', async ({
  page,
}) => {
  await withRoot(page, async ({ live, teams, chat, secret, seen }) => {
    let releaseSave!: () => void;
    const holdSave = () =>
      new Promise<void>((resolve) => {
        releaseSave = resolve;
      });
    let saved = holdSave();
    const saving = page.waitForRequest(
      (req) => req.method() === 'POST' && req.url().endsWith('/api/root'),
    );
    let loseReply = true;
    await page.route('**/api/root', async (route) => {
      if (route.request().method() === 'POST') {
        await saved;
        if (loseReply) {
          loseReply = false;
          const committed = await route.fetch();
          expect(committed.ok()).toBe(true);
          await route.abort();
          return;
        }
      }
      await route.continue();
    });
    await chat.fill('Check traffic regularly.');
    await chat.press('Enter');
    await saving;
    await chat.fill('Every Monday at nine.');
    await chat.press('Enter');
    try {
      await expect(chat).toHaveValue('Every Monday at nine.', { timeout: 1000 });
    } finally {
      releaseSave();
    }
    const retry = page.getByRole('button', { name: 'Retry', exact: true });
    await expect(retry).toBeVisible();
    await page.reload();
    await retry.click();
    await expect(retry).toHaveCount(0);
    await expect(page.getByText('Which day should I use?')).toBeVisible();
    await expect(page.getByText('Check traffic regularly.', { exact: true })).toHaveCount(1);
    await page.reload();
    await chat.fill('Every Monday at nine.');
    await chat.press('Enter');
    await expect(page.getByText('Please confirm the time.')).toBeVisible();
    await page.reload();
    const card = page.getByRole('region', { name: 'Traffic report' });
    await expect(page.getByText('Please confirm the time.')).toBeVisible();
    await expect(card).toHaveCount(0);
    await chat.fill('Use 09:00.');
    await chat.press('Enter');
    await expect(card).toContainText('Preview');
    expect(seen.at(-1)).toContain('Check traffic regularly.');
    await card.getByRole('button', { name: 'Approval request' }).click();
    await card.getByRole('button', { name: 'Confirm schedule' }).click();
    await expect(card).toContainText('Active');
    await live.stop();
    await live.start();
    await page.reload();
    await expect(card).toContainText('Approval request');
    await expect(page.getByText('Every Monday at nine.')).toHaveCount(1);
    await page.getByRole('link', { name: 'Schedules' }).click();
    await card.getByRole('button', { name: 'Pause' }).click();
    await expect(card).toContainText('Paused');
    await card.getByRole('button', { name: 'Edit' }).click();
    const editor = page.getByRole('dialog');
    await editor.getByLabel('Time', { exact: true }).fill('10:00');
    await editor.getByLabel('Repeat').selectOption('Every other week');
    await expect(editor.getByLabel('Start date')).toBeVisible();
    await editor.getByLabel('Start date').fill('2099-01-05');
    await expect(editor).toContainText('Jan 5, 2099');
    await expect(editor).toContainText('Jan 19, 2099');
    await editor.getByLabel('Start date').fill('2099-01-12');
    await expect(editor).toContainText('Jan 12, 2099');
    await expect(editor).toContainText('Jan 26, 2099');
    // Lose a committed edit response, then retry the original operation.
    saved = holdSave();
    loseReply = true;
    const savingEdit = page.waitForRequest(
      (req) => req.method() === 'POST' && req.url().endsWith('/api/root'),
    );
    const saveEdit = editor.getByRole('button', { name: 'Save changes' });
    await saveEdit.click();
    await savingEdit;
    try {
      await expect.soft(editor.getByLabel('Start date')).toBeDisabled({ timeout: 1000 });
    } finally {
      releaseSave();
    }
    const retryEdit = editor.getByRole('button', { name: 'Retry', exact: true });
    await expect(retryEdit).toBeVisible();
    await expect.soft(saveEdit).toBeDisabled({ timeout: 1000 });
    await retryEdit.click();
    await expect(editor).toHaveCount(0);
    await expect(card).toContainText('10:00 AM');
    await card.getByRole('button', { name: 'Edit' }).click();
    await editor.getByLabel('Time', { exact: true }).fill('11:00');
    await saveEdit.click();
    await expect(card).toContainText('11:00 AM');
    await card.getByRole('button', { name: 'Resume' }).click();
    await expect(card).toContainText('Active');
    await page.reload();
    await expect(card).toContainText('Jan 12, 2099');
    await card.getByRole('button', { name: 'Edit' }).click();
    await expect(editor.getByLabel('Start date')).toHaveValue('2099-01-12');
    await editor.getByRole('button', { name: 'Cancel' }).click();
    await page.getByRole('link', { name: 'Settings' }).click();
    const preference = page.getByRole('checkbox', { name: /automatically activate/i });
    await preference.check();
    await expect(preference).toBeEnabled();
    await page.reload();
    await expect(page.getByRole('checkbox', { name: /automatically activate/i })).toBeChecked();
    await page.getByRole('link', { name: 'Tickets', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Talk to Rowan' })).toHaveCount(0);
    await page.getByRole('link', { name: 'Root chat' }).click();
    await page.setViewportSize({ width: 360, height: 734 });
    await expect(chat).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      360,
    );
    expect(await (await page.request.get(live.url + '/api/tickets')).json()).toMatchObject({
      tickets: [],
    });
    await chat.fill('Ask Sales for a forecast.');
    await chat.press('Enter');
    await expect(page.getByRole('link', { name: 'SAL-1', exact: true })).toBeVisible();
    const db = new DatabaseSync(join(live.directory, 'hive.sqlite3'), { timeout: 5000 });
    try {
      db.exec("UPDATE root_schedules SET due=unixepoch() WHERE state='active'");
    } finally {
      db.close();
    }
    await expect(page.getByRole('link', { name: 'FIN-1', exact: true })).toBeVisible();
    const board = await page.context().newPage();
    await board.goto(live.url + '/owner/tickets');
    const previews = board.getByRole('link', { name: /Preview (SAL|FIN)-1 / });
    await expect(previews).toHaveCount(2);
    expect
      .soft(
        await previews.evaluateAll((links) =>
          links.map((link) => link.getAttribute('data-ticket-card-id')),
        ),
      )
      .toEqual(['SAL-1', 'FIN-1']);
    await board.getByRole('link', { name: /Preview FIN-1 / }).click();
    const drawer = board.getByRole('dialog', { name: 'Ticket preview' });
    await expect.soft(drawer.getByTestId('ticket-board')).toHaveText('Maya’s board');
    await expect(board.getByTestId('ticket-prefix')).toHaveText('NS');
    await board.close();
    let unavailable = true;
    await page.route('**/api/tickets/FIN-1', async (route) => {
      if (unavailable) return route.abort();
      await route.continue();
    });
    const claim = await teams.act('Maya', 'claim', 'FIN-1');
    await teams.act('Maya', 'submit', 'FIN-1', {
      expectedAttemptId: claim.executionAttemptId,
      result: 'Visits down 12%',
      evidence: [{ kind: 'note', body: 'Analytics verified' }],
    });
    await expect(page.getByText('FIN-1 needs your approval. Visits fell by 12%.')).toBeVisible();
    await expect(page.getByText('Open the ticket to review this result.')).toBeVisible();
    unavailable = false;
    await page.evaluate(() => window.dispatchEvent(new Event('hive:reconnected')));
    await expect(page.getByText('Analytics verified')).toBeVisible();
    const secondTab = await page.context().newPage();
    await secondTab.goto(page.url());
    await expect(secondTab.getByRole('button', { name: 'Start review' })).toBeVisible();
    await secondTab.getByText('Account', { exact: true }).click();
    await secondTab.getByRole('button', { name: 'Sign out', exact: true }).click();
    await expect(secondTab.getByLabel('Password', { exact: true })).toBeVisible();
    await page.bringToFront();
    await expect(page.getByText('Analytics verified')).toHaveCount(0);
    await expect(card).toHaveCount(0);
    await expect(chat).toHaveCount(0);
    await page.getByLabel('Password', { exact: true }).fill(secret);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.getByText('Analytics verified')).toBeVisible();
    await secondTab.reload();
    await expect(secondTab.getByRole('button', { name: 'Start review' })).toBeVisible();
    await page.getByRole('button', { name: 'Start review' }).click();
    await expect(page.getByRole('button', { name: 'Approve', exact: true })).toBeVisible();
    await secondTab.getByRole('button', { name: 'Approve', exact: true }).click({ timeout: 10000 });
    await expect(page.getByText('Done', { exact: true })).toBeVisible();
    await card.getByText('Run history (1)').click();
    await expect(card).toContainText('approved');
    expect(await (await page.request.get(live.url + '/api/tickets')).json()).toMatchObject({
      tickets: [{ key: 'FIN-1' }, { key: 'SAL-1' }],
    });
  });
});

test('an older Root tab keeps the right Finance manager and opens the new team ticket', async ({
  page,
}) => {
  await withRoot(page, async ({ teams, east }) => {
    // Leave the first tab open with only FIN in its workspace directory.
    const secondTab = await page.context().newPage();
    await secondTab.goto(page.url());
    await teams.post('organization', {
      expectedRevision: 4,
      change: {
        kind: 'team',
        managerId: teams.ids.Rowan,
        name: 'Eli',
        agentId: east,
        role: '',
        responsibilities: 'Expenses',
        teamName: 'Finance',
        prefix: 'FNE',
      },
    });
    const otherChat = secondTab.getByLabel('Message Root', { exact: true });
    await otherChat.fill('Have FNE check expenses daily at nine starting January 5, 2099.');
    await otherChat.press('Enter');
    const expenses = page.getByRole('region', { name: 'Expenses' });
    await expect(expenses).toContainText('Assign to the Finance (FNE) manager');
    await expenses.getByRole('button', { name: 'Edit' }).click();
    const editor = page.getByRole('dialog');
    await expect(editor.getByRole('combobox', { name: 'Team' })).toHaveValue(east);
    await editor.getByLabel('Time', { exact: true }).fill('10:00');
    await editor.getByRole('button', { name: 'Save changes' }).click();
    await expect(expenses).toContainText('10:00 AM');
    await otherChat.fill('Ask FNE for a receipt now.');
    await otherChat.press('Enter');
    await page.getByRole('link', { name: 'FNE-1', exact: true }).click();
    await expect(page.getByTestId('ticket-board')).toHaveText('Eli’s board');
    await secondTab.close();
    await page.getByRole('link', { name: 'Root chat' }).click();
    await page.reload();
    await expect(expenses).toContainText('Assign to the Finance (FNE) manager');
  });
});
