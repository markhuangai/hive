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
  options: {
    finalReply?: Promise<void>;
    clarification?: { hold: Promise<void>; failFirst: boolean };
    stalledRejection?: { apiKey: string };
  } = {},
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
      if (options.clarification && content.includes('event Clarification')) {
        if (
          options.clarification.failFirst &&
          seen.filter((body) => body.includes('event Clarification')).length === 1
        ) {
          res.end(JSON.stringify({ status: 'incomplete' }));
          return;
        }
        void options.clarification.hold.then(() =>
          res.end(
            JSON.stringify({
              status: 'completed',
              output: [
                {
                  role: 'assistant',
                  type: 'message',
                  content: [{ type: 'output_text', text: 'Which quarter should Sales use?' }],
                },
              ],
            }),
          ),
        );
        return;
      }
      if (options.stalledRejection) {
        // The turn deadline interrupts a rejection before the full key arrives.
        res.writeHead(401);
        res.write('Invalid key ' + options.stalledRejection.apiKey.slice(0, 18));
        return;
      }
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
      const finish = () => {
        res.end(JSON.stringify({ status: 'completed', output }));
      };
      if (options.finalReply && content.includes('function_call_output'))
        void options.finalReply.then(finish);
      else finish();
    });
  });
  let primary: Error | undefined;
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
            api_key: options.stalledRejection?.apiKey ?? randomUUID(),
            allowed_models: ['fixture'],
          },
        ],
      }),
      { mode: 0o600 },
    );
    await live.start({}, { debug: !!options.stalledRejection });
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
        seconds: options.stalledRejection ? 1 : 60,
        maxTurns: 5,
        enabled: true,
        operationId: randomUUID(),
        expectedRevision: catalog.revision,
      },
    });
    expect(save.ok()).toBe(true);
    await exercise({ live, teams, chat, secret, east, seen });
  } catch (error) {
    primary = error instanceof Error ? error : new Error('Root fixture failed', { cause: error });
  }
  const failures: unknown[] = [];
  for (const cleanup of [() => provider.close(), () => live.stop(), () => home.remove()]) {
    try {
      await cleanup();
    } catch (error) {
      failures.push(error);
    }
  }
  if (primary) {
    for (const failure of failures) console.error('Root fixture cleanup failed:', failure);
    throw primary;
  }
  if (failures.length) throw new AggregateError(failures, 'Root fixture cleanup failed');
}

test('hosted Teams links to Tickets and Root’s filtered work', async ({ page }) => {
  await withRoot(page, async ({ live, teams }) => {
    const teamLink = page.getByRole('link', { name: 'Teams', exact: true });
    await teamLink.click();
    const root = page.getByRole('group', { name: 'Rowan', exact: true });
    await expect(root.getByRole('link', { name: /active tickets/ })).toBeVisible();
    await expect(root).toContainText('Tickets');
    await root.getByRole('link', { name: /Open Rowan’s tickets/ }).click();
    await expect(page.getByLabel('Filter by agent')).toHaveValue(teams.ids.Rowan);
    await teamLink.click();
    await root.getByRole('link', { name: /Tickets/ }).click();
    await expect(page.getByLabel('Filter by agent')).toHaveValue('');
    await page.goto(live.url + '/?agentId=unknown');
    await page.getByRole('link', { name: 'Show tickets' }).click();
    await expect(page.getByRole('heading', { name: 'Tickets', exact: true })).toBeVisible();
  });
});

test('hosted Tickets shows team work and leaves the conversation in Root chat', async ({
  page,
}) => {
  await withRoot(page, async ({ live, teams, chat }) => {
    const tickets = page.getByRole('link', { name: 'Tickets', exact: true });
    const rootChat = page.getByRole('link', { name: 'Root chat' });
    const filter = page.getByLabel('Filter by agent');
    await tickets.click();
    await expect(page.getByRole('heading', { name: 'Tickets', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /Talk to/ })).toHaveCount(0);
    await expect.soft(filter.locator('option:checked')).toHaveText('All agents');
    await expect
      .soft(page.getByRole('main'))
      .toContainText('Ask Root in chat to assign work to a team.');
    await filter.selectOption(teams.ids.Ben);
    await expect(page.getByText('No open work for Ben.')).toBeVisible();
    await filter.selectOption('');

    await rootChat.click();
    const request = 'Ask Sales for a forecast.';
    await chat.fill(request);
    await chat.press('Enter');
    const ticket = page.getByRole('link', { name: 'SAL-1', exact: true });
    await expect(ticket).toBeVisible();
    await tickets.click();
    await expect(page.getByRole('link', { name: /Preview SAL-1 / })).toBeVisible();
    await ticket.click();
    await page.getByRole('link', { name: 'Back to Avery’s board' }).click();
    await expect(filter.locator('option:checked')).toHaveText('Team board');

    await page.goto(live.url + '/owner/tickets/NS-999');
    await expect(page.getByText('This ticket is unavailable.')).toBeVisible();
    await page.getByRole('button', { name: 'Back to Tickets' }).click();
    await expect(ticket).toBeVisible();
    await rootChat.click();
    await expect(page.getByText(request, { exact: true })).toBeVisible();
    await expect(ticket).toBeVisible();
  });
});

test('a reporting change does not turn the new manager into the handoff reviewer', async ({
  page,
}) => {
  await withRoot(page, async ({ live, teams, chat }) => {
    await chat.fill('Ask Sales for a forecast.');
    await chat.press('Enter');
    await expect(page.getByRole('link', { name: 'SAL-1', exact: true })).toBeVisible();
    await teams.handoff('Avery', 'Ada', 'SAL-1');
    await teams.post('organization', {
      expectedRevision: 4,
      change: {
        kind: 'profile',
        agentId: teams.ids.Ada,
        managerId: teams.ids.Maya,
        role: '',
        responsibilities: 'Forecast',
        scale: 1,
      },
    });
    await page.goto(live.url + '/owner/tickets/SAL-1');
    const inspector = page.getByRole('complementary', { name: 'Ticket inspector' });
    await expect(inspector.getByText('Direct manager', { exact: true }).locator('+ dd')).toHaveText(
      'Maya',
    );
    const claim = await teams.act('Ada', 'claim', 'SAL-1');
    await teams.act('Ada', 'submit', 'SAL-1', {
      expectedAttemptId: claim.executionAttemptId,
      result: 'Sales forecast attached.',
      evidence: [{ kind: 'note', body: 'Orders verified' }],
    });
    await page.reload();
    await expect(
      inspector.getByText('Current reviewer', { exact: true }).locator('+ dd'),
    ).toHaveText('Avery');
  });
});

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
    await chat.fill('Check traffic');
    await chat.press('Shift+Enter');
    await expect(chat).toHaveValue('Check traffic\n');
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
    const brief = editor.getByLabel('Task instructions');
    await brief.fill('   ');
    await expect(editor.getByRole('button', { name: 'Save changes' })).toBeDisabled();
    await brief.fill('Check traffic and flag a drop.');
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
    await expect(card.getByText('Schedule saved.')).toBeVisible();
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
    await page.getByRole('button', { name: 'Operations', exact: true }).click();
    await page.getByRole('link', { name: 'Scheduled tasks', exact: true }).click();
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

test('a timed-out Root rejection masks the partial key in private diagnostics', async ({
  page,
}) => {
  const apiKey = randomUUID();
  await withRoot(
    page,
    async ({ chat, live }) => {
      await chat.fill('Check the provider.');
      await chat.press('Enter');
      const failure = page.getByRole('alert').filter({ hasText: 'provider-timeout' });
      await expect(failure).toContainText('HTTP 401');
      live.assertRawLogsExclude([apiKey.slice(0, 18)]);
      const events = (await live.logs())
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as unknown);
      expect(events).toContainEqual(
        expect.objectContaining({
          event: 'root.provider',
          status: 401,
          reason: 'provider-timeout',
          truncated: true,
        }),
      );
    },
    { stalledRejection: { apiKey } },
  );
});

test('cancelling a preview leaves no scheduled task after reload', async ({ page }) => {
  await withRoot(page, async ({ chat, live }) => {
    await chat.fill('Every Monday, check traffic. Use 09:00.');
    await chat.press('Enter');
    const card = page.getByRole('region', { name: 'Traffic report' });
    await card.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(card).toHaveCount(0);
    await page.reload();
    await expect(chat).toBeVisible();
    await expect(card).toHaveCount(0);
    await page.getByRole('link', { name: 'Schedules' }).click();
    await expect(page.getByText(/Ask Root in chat to schedule a task/)).toBeVisible();
    const db = new DatabaseSync(join(live.directory, 'hive.sqlite3'), { readOnly: true });
    try {
      expect(db.prepare('SELECT state, due FROM root_schedules').all()).toEqual([
        { state: 'cancelled', due: null },
      ]);
    } finally {
      db.close();
    }
  });
});

test('a late Root reply preserves the approval choice and schedule draft', async ({ page }) => {
  let release!: () => void;
  const finalReply = new Promise<void>((resolve) => {
    release = resolve;
  });
  await withRoot(
    page,
    async ({ chat }) => {
      const card = page.getByRole('region', { name: 'Traffic report' });
      const approval = card.getByRole('button', { name: 'Approval request' });
      const editor = page.getByRole('dialog', { name: 'Edit schedule' });
      const title = editor.getByLabel('Name', { exact: true });
      try {
        await chat.fill('Every Monday, check traffic. Use 09:00.');
        await chat.press('Enter');
        await approval.click();
        await card.getByRole('button', { name: 'Edit' }).click();
        await title.fill('Weekly traffic');
      } finally {
        release();
      }
      await expect(page.getByText('Please confirm this task.')).toBeVisible();
      await expect.soft(title).toHaveValue('Weekly traffic');
      await editor.getByRole('button', { name: 'Cancel' }).click();
      await expect(approval).toHaveAttribute('aria-pressed', 'true');
      await card.getByRole('button', { name: 'Confirm schedule' }).click();
      await expect(card).toContainText('Active');
      await expect(card).toContainText('Approval request');
    },
    { finalReply },
  );
});

function fillHistory(live: LiveService, overlaps = false) {
  const db = new DatabaseSync(join(live.directory, 'hive.sqlite3'), { timeout: 5000 });
  try {
    db.exec(`WITH RECURSIVE turns(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM turns WHERE n<64)
      INSERT INTO root_turns(kind,body,zone,created,reply,finished)
      SELECT 'chat','Question '||n,'UTC',unixepoch(),'Answer '||n,1 FROM turns`);
    if (overlaps) {
      db.exec(`UPDATE root_runs SET due=due-100 WHERE outcome='approval';
        WITH RECURSIVE times(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM times WHERE n<64)
        INSERT INTO root_runs(schedule,due,outcome,reason)
        SELECT schedule,due+n,'skipped','Overlap' FROM root_runs,times WHERE outcome='approval'`);
    }
  } finally {
    db.close();
  }
}

for (const failFirst of [false, true]) {
  test(
    failFirst
      ? 'an older nonblocking clarification still delivers its question after a slow retry'
      : 'a delayed first question appears in loaded history after 64 newer requests',
    async ({ page }) => {
      let release!: () => void;
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      await withRoot(
        page,
        async ({ chat, teams, live, seen }) => {
          try {
            await chat.fill('Ask Sales for a forecast.');
            await chat.press('Enter');
            await expect(page.getByRole('link', { name: 'SAL-1' })).toBeVisible();
            const claim = await teams.act('Avery', 'claim', 'SAL-1');
            const request = await teams.act('Avery', 'clarify', 'SAL-1', {
              expectedAttemptId: claim.executionAttemptId,
              question: 'Which quarter?',
              routeKind: 'brief',
              blocking: !failFirst,
            });
            expect(request.ticket).toMatchObject({
              state: { status: failFirst ? 'in-progress' : 'waiting' },
            });
            const retry = page.getByRole('button', { name: 'Retry clarification for SAL-1' });
            if (failFirst) {
              await expect(retry).toBeVisible();
              fillHistory(live);
            } else {
              await expect
                .poll(() => seen.some((body) => body.includes('event Clarification')))
                .toBe(true);
              const { installationId } = z
                .object({ installationId: z.string() })
                .parse(await (await page.request.get(live.url + '/api/root')).json());
              for (let i = 1; i <= 64; i++)
                await teams.post('root', {
                  installationId,
                  kind: 'message',
                  zone: 'UTC',
                  body: 'Question ' + String(i),
                });
            }
            await expect(page.getByText('Question 64', { exact: true })).toBeVisible();
            await page.getByRole('button', { name: 'Load earlier messages' }).click();
            await expect(
              page.getByText('Ask Sales for a forecast.', { exact: true }),
            ).toBeVisible();
            if (failFirst) {
              await retry.click();
              await expect(retry).toHaveCount(0);
              await expect(page.getByText('Working…', { exact: true })).toBeVisible();
            }
            // Let the live page refresh while the older turn still has no answer.
            for (let i = 0; i < 2; i++)
              await page.waitForResponse((response) => response.url() === live.url + '/api/root');
          } finally {
            release();
          }
          await expect(page.getByText('Which quarter should Sales use?')).toBeVisible();
          await expect(page.getByText('Question 64', { exact: true })).toBeVisible();
        },
        { clarification: { hold, failFirst } },
      );
    },
  );
}

for (const changes of [true, false]) {
  test(
    changes
      ? 'an older approval preserves unsent feedback when its original message loads'
      : 'an approval older than both live pages keeps its completed ticket and run',
    async ({ page }) => {
      await withRoot(page, async ({ chat, teams, live }) => {
        await chat.fill('Every Monday, check traffic. Use 09:00.');
        await chat.press('Enter');
        const card = page.getByRole('region', { name: 'Traffic report' });
        await card.getByRole('button', { name: 'Approval request' }).click();
        await card.getByRole('button', { name: 'Confirm schedule' }).click();
        await expect(card).toContainText('Active');
        const db = new DatabaseSync(join(live.directory, 'hive.sqlite3'), { timeout: 5000 });
        try {
          db.exec("UPDATE root_schedules SET due=unixepoch() WHERE state='active'");
        } finally {
          db.close();
        }
        const ticket = page.getByRole('link', { name: 'FIN-1', exact: true });
        await expect(ticket).toBeVisible();
        const claim = await teams.act('Maya', 'claim', 'FIN-1');
        await teams.act('Maya', 'submit', 'FIN-1', {
          expectedAttemptId: claim.executionAttemptId,
          result: 'Visits down 12%',
          evidence: [{ kind: 'note', body: 'Analytics verified' }],
        });
        const delivery = page.getByText('FIN-1 needs your approval. Visits fell by 12%.');
        await expect(delivery).toBeVisible();
        fillHistory(live, true);
        await expect(page.getByText('Answer 64', { exact: true })).toBeVisible();
        await expect(delivery).toHaveCount(0);
        const start = page.getByRole('button', { name: 'Start review' });
        const feedback = page.getByLabel('Alignment feedback');
        const guidance = 'Separate paid visits from organic visits.';
        if (changes) {
          await start.click();
          await feedback.fill(guidance);
        }
        await page.getByRole('button', { name: 'Load earlier messages' }).click();
        await expect(delivery).toBeVisible();
        if (changes) {
          await expect(feedback).toHaveValue(guidance);
          await page.getByRole('button', { name: 'Request changes' }).click();
          await expect(feedback).toHaveCount(0);
          await expect
            .poll(
              async () =>
                (await page.request.get(live.url + '/api/root')).json() as Promise<unknown>,
            )
            .toMatchObject({
              tickets: [{ key: 'FIN-1', status: 'todo', reason: guidance }],
            });
          return;
        }
        await card.getByText('Run history (65)').click();
        await card.getByRole('button', { name: 'Load earlier runs' }).click();
        await expect(card).toContainText('approval');
        await start.click();
        await page.getByRole('button', { name: 'Approve', exact: true }).click();
        await expect(card).toContainText('approved');
        const reply = page.getByRole('article').filter({ has: delivery });
        await expect(reply.getByText('Done', { exact: true })).toBeVisible();
        await expect(reply.getByRole('link', { name: 'FIN-1' })).toBeVisible();
      });
    },
  );
}

test('moving a task across the chat history boundary keeps its draft and approval choice', async ({
  page,
}) => {
  await withRoot(page, async ({ chat, live }) => {
    await chat.fill('Every Monday, check traffic. Use 09:00.');
    await chat.press('Enter');
    const reply = page.getByText('Please confirm this task.');
    await expect(reply).toBeVisible();
    const card = page.getByRole('region', { name: 'Traffic report' });
    const approval = card.getByRole('button', { name: 'Approval request' });
    await approval.click();
    await card.getByRole('button', { name: 'Edit' }).click();
    const editor = page.getByRole('dialog', { name: 'Edit schedule' });
    const title = editor.getByLabel('Name', { exact: true });
    await title.fill('Weekly traffic');

    // Fill the live page while the owner edits the first turn's proposal.
    fillHistory(live);
    await expect(page.getByText('Answer 64', { exact: true })).toHaveCount(1);
    await expect(reply).toHaveCount(0);
    await expect.soft(title).toHaveValue('Weekly traffic');
    await editor.getByRole('button', { name: 'Cancel' }).click();
    await expect.soft(approval).toHaveAttribute('aria-pressed', 'true');

    await approval.click();
    await page.getByRole('button', { name: 'Load earlier messages' }).click();
    await expect(reply).toBeVisible();
    await expect.soft(approval).toHaveAttribute('aria-pressed', 'true');
    await card.getByRole('button', { name: 'Confirm schedule' }).click();
    await expect(card).toContainText('Active');
    await expect(card).toContainText('Approval request');
  });
});

test('a delayed confirmation locks delivery and Retry restores the original choice after reload', async ({
  page,
}) => {
  await withRoot(page, async ({ chat }) => {
    await chat.fill('Every Monday, check traffic. Use 09:00.');
    await chat.press('Enter');
    const card = page.getByRole('region', { name: 'Traffic report' });
    const approval = card.getByRole('button', { name: 'Approval request' });
    const summary = card.getByRole('button', { name: 'Summary' });
    await approval.click();
    const attempts: unknown[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route('**/api/root', async (route) => {
      if (route.request().method() === 'POST') {
        attempts.push(route.request().postDataJSON());
        if (attempts.length === 1) {
          await held;
          await route.abort();
          return;
        }
      }
      await route.continue();
    });
    try {
      await card.getByRole('button', { name: 'Confirm schedule' }).click();
      await expect.soft(summary).toBeDisabled({ timeout: 1000 });
    } finally {
      release();
    }
    const retry = page.getByRole('button', { name: 'Retry', exact: true });
    await expect(retry).toBeVisible();
    await expect.soft(summary).toBeDisabled({ timeout: 1000 });
    await page.reload();
    await expect(card).toContainText('Preview');
    await expect.soft(approval).toHaveAttribute('aria-pressed', 'true');
    await expect.soft(summary).toBeDisabled({ timeout: 1000 });
    await retry.click();
    await expect(card).toContainText('Active');
    await expect(card).toContainText('Approval request');
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toEqual(attempts[0]);
  });
});

test('a lost Root receipt warns when Retry only survives in this tab', async ({ page }) => {
  await withRoot(page, async ({ chat }) => {
    await page.evaluate(() => {
      const save: unknown = Object.getOwnPropertyDescriptor(Storage.prototype, 'setItem')?.value;
      if (typeof save !== 'function') throw new Error('Storage.setItem is unavailable');
      Storage.prototype.setItem = function (this: Storage, key, value) {
        if (this === sessionStorage && key.startsWith('hive.pending-root:'))
          throw new DOMException('Storage full', 'QuotaExceededError');
        Reflect.apply(save, this, [key, value]);
      };
    });
    const operations: string[] = [];
    await page.route('**/api/root', async (route) => {
      if (route.request().method() === 'POST') {
        operations.push(
          z.object({ operationId: z.uuid() }).parse(route.request().postDataJSON()).operationId,
        );
        if (operations.length === 1) {
          expect((await route.fetch()).ok()).toBe(true);
          await route.abort();
          return;
        }
      }
      await route.continue();
    });
    await chat.fill('Check traffic regularly.');
    await chat.press('Enter');
    const retry = page.getByRole('button', { name: 'Retry', exact: true });
    const warning = page.getByText(/Keep this tab open/);
    await expect(retry).toBeVisible();
    await expect(warning).toBeVisible();
    await page.getByRole('link', { name: 'Teams', exact: true }).click();
    await page.getByRole('link', { name: 'Schedules' }).click();
    await expect(warning).toBeVisible();
    await retry.click();
    await expect(retry).toHaveCount(0);
    await expect(warning).toHaveCount(0);
    expect(operations).toEqual([operations[0], operations[0]]);
    await page.getByRole('link', { name: 'Root chat' }).click();
    await expect(page.getByText('Check traffic regularly.', { exact: true })).toHaveCount(1);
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
    // Retry a failed read, then let a ticket poll arrive while the retry is still pending.
    let reads = 0;
    await page.route('**/api/organization', async (route) => {
      if (++reads === 1) return route.abort();
      const response = await route.fetch();
      await new Promise((resolve) => setTimeout(resolve, 4900));
      await route.fulfill({ response });
    });
    await page.getByRole('link', { name: 'FNE-1', exact: true }).click();
    await expect(page.getByTestId('ticket-board')).toHaveText('Eli’s board', { timeout: 12000 });
    expect(reads).toBe(2);
    await page.unroute('**/api/organization');
    await secondTab.close();
    await page.getByRole('link', { name: 'Root chat' }).click();
    await page.reload();
    await expect(expenses).toContainText('Assign to the Finance (FNE) manager');
  });
});
