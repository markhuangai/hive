import { test, expect } from './service';
import { company, ticketResult } from './workflow';

test('Teams counts only tickets being handled and clears the badge on owner review', async ({
  page,
  live,
}) => {
  const c = await company(page, live);
  await page.goto(live.url + '/owner/teams');
  const root = page.getByRole('group', { name: 'Rowan', exact: true });
  const badge = root.getByRole('link', { name: /Open Rowan’s board/ });
  await expect(badge).toHaveText('zzz');
  const claim = await c.act('Rowan', 'claim', 'NS-1');
  await expect(badge).toHaveText('1', { timeout: 10_000 });
  await expect(badge).toHaveAccessibleName(/1 active ticket$/);
  const card = await root.boundingBox();
  const dot = await badge.boundingBox();
  if (!card || !dot) throw new Error('Missing agent card or badge');
  expect(dot.y - card.y).toBeLessThan(16);
  expect(card.x + card.width - dot.x - dot.width).toBeLessThan(16);
  await c.act('Rowan', 'submit', 'NS-1', {
    expectedAttemptId: claim.executionAttemptId,
    result: 'Estimate ready',
    evidence: [{ kind: 'note', body: 'Estimate checked' }],
  });
  await expect(badge).toHaveText('zzz', { timeout: 10_000 });
  await expect(root).not.toContainText(/NS-1|Owner next|Submitted for review/);
  await expect(root.locator('.org-work')).toHaveCount(0);
});

test('Teams and the agent board agree on active work across clients', async ({ page, live }) => {
  const c = await company(page, live);
  await page.goto(live.url + '/owner/teams');
  const rowan = page.getByRole('group', { name: 'Rowan', exact: true });
  await expect(rowan.getByRole('link', { name: /No active tickets/ })).toHaveText('zzz');
  await expect(page.getByRole('group', { name: 'Maya', exact: true })).toContainText('zzz');
  await c.handoff('Rowan', 'Maya');
  await c.handoff('Maya', 'Ben');
  await c.act('Ben', 'claim', 'NS-1');
  await page.setViewportSize({ width: 1280, height: 320 });
  await page.getByRole('button', { name: 'Reporting lines' }).click();
  const ben = page.getByRole('group', { name: 'Ben', exact: true });
  await expect(ben.getByRole('link', { name: /1 active ticket$/ })).toHaveText('1', {
    timeout: 10_000,
  });
  await expect(ben).not.toContainText('NS-1');
  const link = ben.getByRole('link', { name: 'Ben', exact: true });
  await link.press('Enter');
  await page.getByRole('link', { name: 'View work on board' }).click();
  await expect(page.getByText(/Scale 2 · 1 occupied slot/)).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('heading', { name: 'Profile', exact: true })).toBeVisible();
  await page.goBack();
  await expect(link).toBeFocused();
  await expect(link).toBeInViewport();
  const last = page.locator('.org-list .agent-name').last();
  await last.press('Enter');
  await expect(page.getByRole('heading', { name: 'Profile', exact: true })).toBeVisible();
  await page.goBack();
  await expect(last).toBeFocused();
  await expect(last).toBeInViewport();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(ben).toBeVisible();
  await expect(page.getByRole('combobox', { name: /acting as/i })).toHaveCount(0);
});

test('Teams links to Manual actions without counting pending selections as active', async ({
  page,
  live,
}) => {
  const c = await company(page, live);
  await c.post('agents/' + c.ids.Rowan + '/start-mode', { mode: 'manual', expectedRevision: 0 });
  await c.post('tickets', { body: 'A second Manual action' });
  await page.goto(live.url + '/owner/teams');
  const root = page.getByRole('group', { name: 'Rowan', exact: true });
  const badge = root.getByRole('link', { name: /Open Rowan’s board/ });
  await expect(badge).toHaveText('zzz');
  await expect(root).not.toContainText(/NS-1|NS-2|Waiting for Start/);
  await badge.click();
  await expect(page.getByRole('button', { name: 'Start NS-1', exact: true })).toBeVisible();
  const [selected] = await Promise.all([
    page.waitForResponse(
      (r) => r.url().endsWith('/api/tickets/NS-2/start') && r.request().method() === 'POST',
    ),
    page.getByRole('button', { name: 'Start NS-2', exact: true }).click(),
  ]);
  expect(selected.status()).toBe(200);
  await page.goto(live.url + '/owner/teams');
  await expect(badge).toHaveText('zzz');
  await badge.click();
  await expect(page.getByRole('button', { name: 'Start NS-1', exact: true })).toBeVisible();
  await expect(page.getByRole('article').filter({ hasText: 'NS-2' })).toContainText(
    'Selected · queued',
  );
});

for (const kind of ['clarification', 'dispatch'] as const) {
  test('Manual Start distinguishes each ' + kind + ' on one ticket', async ({ page, live }) => {
    const c = await company(page, live);
    await c.handoff('Rowan', 'Maya');
    await c.handoff('Maya', 'Ben');
    await c.post('agents/' + c.ids.Maya + '/start-mode', { mode: 'manual', expectedRevision: 0 });
    const { executionAttemptId } = await c.act('Ben', 'claim', 'NS-1');
    const ask = async (prompt: string, blocking: boolean) => {
      const options = { expectedAttemptId: executionAttemptId, blocking };
      if (kind === 'clarification') {
        const result = await c.act('Ben', 'clarify', 'NS-1', {
          ...options,
          routeKind: 'brief',
          question: prompt,
        });
        return result.clarificationId;
      }
      const result = await c.act('Ben', 'question', 'NS-1', {
        ...options,
        targetAgentId: c.ids.Ada,
        questionPrompt: prompt,
      });
      return result.assistanceRequestId;
    };
    await ask('Which period?', false);
    const second = await ask('Which currency?', true);
    await page.goto(live.url + '/?agentId=' + c.ids.Maya);
    const start = (n: number) =>
      page.getByRole('button', {
        name: 'Start NS-1 ' + kind + ' #' + String(n),
        exact: true,
      });
    await expect(page.getByRole('button', { name: /Start NS-1/ })).toHaveCount(2);
    await expect(start(1)).toBeEnabled();
    await expect(start(2)).toBeEnabled();
    await expect(page.getByRole('article')).not.toContainText(/Which currency|Which period/);
    await page.getByRole('link', { name: 'NS-1', exact: true }).click();
    const overview = page.getByRole('tabpanel', { name: 'Overview' });
    for (const [question, n] of [
      ['Which period?', 1],
      ['Which currency?', 2],
    ] as const) {
      await expect(overview.getByRole('listitem').filter({ hasText: question })).toContainText(
        kind + ' #' + String(n),
      );
    }
    await page.goBack();
    const selected = page.waitForResponse('**/api/tickets/NS-1/start');
    await start(2).click();
    expect(await (await selected).json()).toMatchObject({ actionId: second, selected: true });
    await page.reload();
    await expect(start(1)).toBeEnabled();
    await expect(page.getByText(/Selected · queued/)).toHaveCount(1);
    await expect(start(2)).toHaveCount(0);
  });
}

test('a crowded agent board keeps later actions reachable and clears them on filter change', async ({
  page,
  live,
}) => {
  const c = await company(page, live);
  await c.post('agents/' + c.ids.Rowan + '/start-mode', { mode: 'manual', expectedRevision: 0 });
  for (let i = 2; i <= 21; i++) await c.post('tickets', { body: 'Request ' + String(i) });
  await c.post('tool-policy', {
    kind: 'setTicketBlock',
    expectedRevision: 0,
    ticketKey: 'NS-2',
    blocked: true,
  });
  await page.goto(live.url);
  const filter = page.getByLabel('Filter by agent');
  await filter.selectOption(c.ids.Rowan);
  const lane = page.getByRole('region', { name: 'To Do' });
  await expect(lane.getByRole('article')).toHaveCount(20);
  await expect(page.getByText(/No provider is configured/)).toHaveCount(1);
  const restricted = lane
    .getByRole('article')
    .filter({ has: page.getByRole('link', { name: 'NS-2', exact: true }) });
  await expect(restricted).toContainText('Native execution is restricted');
  await expect(restricted.getByRole('button', { name: 'Start NS-2', exact: true })).toBeDisabled();
  await expect(lane.locator('.col-count')).toHaveText('21');
  await lane.getByRole('button', { name: 'Show more To Do tickets' }).click();
  await expect(lane.getByRole('article')).toHaveCount(21);
  const preview = lane.getByRole('link', { name: /Preview NS-21 / });
  await page.route('**/api/tickets/NS-21', (route) => route.abort());
  await preview.click();
  const dialog = page.getByRole('dialog', { name: 'Ticket preview' });
  await expect(dialog.getByRole('alert')).toContainText('Could not refresh');
  await page.unroute('**/api/tickets/NS-21');
  await dialog.getByRole('button', { name: 'Refresh tickets' }).click();
  await expect(dialog.getByTestId('ticket-header')).toBeVisible();
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(preview).toBeFocused();
  await lane.getByRole('button', { name: 'Start NS-21' }).click();
  await expect(lane.getByText(/Selected · queued/)).toHaveCount(1);
  await expect(lane.getByRole('article')).toHaveCount(21);
  await filter.selectOption(c.ids.Ben);
  await expect(page.getByText('No open work for Ben.')).toBeVisible();
  await expect(lane.getByRole('article')).toHaveCount(0);
  await filter.selectOption('');
  await expect(page.getByRole('button', { name: 'Talk to Rowan' })).toBeVisible();
  await lane.getByRole('button', { name: 'Show more To Do tickets' }).click();
  const last = lane.getByRole('article').nth(20);
  const key = await last.locator('.ticket-key-link').innerText();
  await last.locator('.ticket-key-link').press('Enter');
  await page.getByRole('link', { name: 'Back to Rowan’s board' }).click();
  await expect(lane.locator(`[data-ticket-card-id="${key}"]`)).toBeFocused();
});

test('the board distinguishes agents who share a name before selecting work', async ({
  page,
  live,
}) => {
  const c = await company(page, live);
  const other = 'agent-' + crypto.randomUUID();
  await c.post('organization', {
    expectedRevision: 4,
    change: {
      kind: 'sme',
      agentId: other,
      name: 'Ben',
      managerId: c.ids.Avery,
      role: '',
      responsibilities: '',
    },
  });
  await c.handoff('Rowan', 'Maya');
  await c.handoff('Maya', 'Ben');
  await page.goto(live.url);
  const filter = page.getByLabel('Filter by agent');
  await filter.selectOption({ label: 'Ben · ' + c.ids.Ben });
  await expect(page.getByRole('link', { name: 'NS-1', exact: true })).toBeVisible();
  await filter.selectOption({ label: 'Ben · ' + other });
  await expect(page.getByText('No open work for Ben.')).toBeVisible();
});

test('theme persists on the embedded board', async ({ page, live }) => {
  await company(page, live);
  await page.goto(live.url);
  await expect(page.getByRole('button', { name: 'Dark theme' })).toBeVisible();
  await page.getByRole('button', { name: 'Dark theme' }).click();
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.getByRole('button', { name: 'Light theme' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
});

test('Teams refreshes after a browser write and reports failures without inventing idle agents', async ({
  page,
  live,
  context,
}) => {
  const c = await company(page, live);
  const url = '**/api/teams/status';
  const refresh = page.getByRole('button', { name: 'Refresh status' });
  const warning = page.getByRole('alert').filter({ hasText: 'Status unavailable' });
  await page.route(url, (route) => route.abort());
  await page.goto(live.url + '/owner/teams');
  const root = page.getByRole('group', { name: 'Rowan', exact: true });
  const badge = root.getByRole('link', { name: /Open Rowan’s board/ });
  await expect(warning).toBeVisible();
  await expect(page.locator('.org-activity')).toHaveCount(0);
  await page.unroute(url);
  await refresh.click();
  await expect(badge).toHaveText('zzz');
  const other = await context.newPage();
  await other.goto(live.url);
  await other.getByRole('button', { name: 'Talk to Rowan' }).click();
  await other.getByLabel('Message to Rowan').fill('Second request');
  const update = page.waitForResponse('**/api/teams/status');
  await other.getByRole('button', { name: 'Send request' }).click();
  await page.bringToFront();
  expect((await update).ok()).toBe(true);
  await expect(badge).toHaveText('zzz');
  await c.act('Rowan', 'claim', 'NS-1');
  await refresh.click();
  await expect(badge).toHaveText('1');
  await page.route(url, (route) => route.abort());
  await refresh.click();
  await expect(warning).toContainText('Showing the last confirmed counts.');
  await expect(badge).toHaveText('1');
  const maya = page.getByRole('group', { name: 'Maya', exact: true });
  await expect(maya.getByRole('link', { name: /Open Maya’s board/ })).toHaveText('zzz');
  await page.unroute(url);
  await refresh.click();
  await expect(warning).toHaveCount(0);
  await expect(badge).toHaveText('1');
});

test('Scale drains racing claims and preserves ready order', async ({ page, live }) => {
  const c = await company(page, live);
  for (const key of ['NS-1', 'NS-2', 'NS-3']) {
    if (key !== 'NS-1') await c.post('tickets', { body: 'Quote' });
    await c.handoff('Rowan', 'Maya', key);
    await c.handoff('Maya', 'Ben', key);
  }
  const claims = await Promise.all(
    [1, 2].map(() => c.tool('Ben', 'ticket_claim', { operationId: crypto.randomUUID() })),
  );
  expect(claims.map((r) => ticketResult.parse(r).ticket.key).sort()).toEqual(['NS-1', 'NS-2']);
  await c.post('organization', {
    expectedRevision: 4,
    change: {
      kind: 'profile',
      agentId: c.ids.Ben,
      managerId: c.ids.Maya,
      role: '',
      responsibilities: 'Forecast',
      scale: 1,
    },
  });
  await expect(c.act('Ben', 'claim', 'NS-3')).rejects.toThrow(/active-slot-occupied/);
  await page.goto(live.url + '/owner/teams');
  await page.getByRole('button', { name: 'Reporting lines' }).click();
  const badge = page.getByRole('link', { name: 'Open Ben’s board · 2 active tickets' });
  await expect(badge).toHaveText('2');
  await badge.click();
  await expect(page.getByText(/Scale 1 · 2 occupied slots · draining/)).toBeVisible();
  await expect(page.getByRole('article').filter({ hasText: 'NS-3' })).toContainText('Next ·');
  await page.goBack();
  await expect(page.getByRole('button', { name: 'Reporting lines' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(badge).toBeVisible();
});

test('phone and keyboard can reach all five columns, preview, full ticket and return to chat', async ({
  page,
  live,
}) => {
  await company(page, live);
  await page.goto(live.url);
  for (const name of ['To Do', 'In Progress', 'Waiting', 'In Review', 'Done'])
    await expect(page.getByRole('region', { name })).toBeVisible();
  const card = page.locator('[data-ticket-card-id="NS-1"]');
  await card.press('Enter');
  const preview = page.getByRole('dialog', { name: 'Ticket preview' });
  await expect(preview.getByTestId('ticket-header')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(card).toBeFocused();
  await card.press('Enter');
  await preview.getByTestId('ticket-header').getByRole('link', { name: 'NS-1' }).click();
  await expect(page).toHaveURL(/owner\/tickets\/NS-1$/);
  await page.goBack();
  await page.setViewportSize({ width: 390, height: 844 });
  const trigger = page.getByRole('button', { name: 'Talk to Rowan' });
  await trigger.click();
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
});

test('live routes keep their heading, current destination and viewport', async ({ page, live }) => {
  const { ids } = await company(page, live);
  await page.goto(live.url + '/owner/teams');
  const team = await page
    .getByRole('link', { name: /Finance board/ })
    .first()
    .getAttribute('href');
  if (!team) throw new Error('Missing team board');
  for (const [path, destination] of [
    ['/', 'Board'],
    ['/?agentId=' + ids.Rowan, 'Board'],
    [team, 'Board'],
    ['/owner/tickets/NS-1', 'Board'],
    ['/owner/teams', 'Teams'],
    ['/owner/agents', 'Agents'],
    ['/owner/agents/' + ids.Ben, 'Agents'],
    ['/owner/reviews', 'Reviews'],
    ['/owner/settings', 'Settings'],
  ] as const) {
    await page.goto(live.url + path);
    const main = page.getByRole('main');
    await expect(main).toHaveCount(1);
    await expect(main.getByRole('heading', { level: 1 })).toHaveCount(1);
    if (path.includes('tickets')) await expect(page.getByTestId('ticket-id')).toBeVisible();
    const current = page.getByRole('navigation', { name: 'Workspace' }).locator('[aria-current]');
    await expect(current).toHaveText(destination);
    for (const width of [1440, 768, 390]) {
      await page.setViewportSize({
        width,
        height: width === 768 ? 1024 : width === 390 ? 844 : 900,
      });
      await page.evaluate(() => document.fonts.ready);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
        path,
      ).toBeLessThanOrEqual(width);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
  }
});

test('ticket permissions stay unique when the theme changes', async ({ page, live }) => {
  await company(page, live);
  await page.goto(live.url + '/owner/tickets/NS-1');
  const permissions = page.getByRole('region', { name: 'Ticket permissions' });
  await expect(permissions.first()).toBeVisible();
  for (const name of ['Dark theme', 'Light theme']) {
    await page.getByRole('button', { name }).click();
    await expect(permissions).toHaveCount(1);
  }
});
