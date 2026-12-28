import { test, expect } from './service';
import { company, ticketResult } from './workflow';

test('Overview renders submitted Markdown in the drawer and full page without loading images', async ({
  page,
  live,
}) => {
  const c = await company(page, live);
  const claim = await c.act('Rowan', 'claim', 'NS-1');
  const url = 'https://example.org/reports/quarterly';
  const longLine = 'estimate_'.repeat(40);
  await c.act('Rowan', 'submit', 'NS-1', {
    expectedAttemptId: claim.executionAttemptId,
    result: [
      '**Keep the forecast.** See the [quarterly report](' + url + ').',
      '# Assumptions',
      '- **Orders** grew.\n- Costs held steady.',
      '> Reconcile the `net` figures.',
      '```text\n' + longLine + '\n```',
      '![Chart](/report-image.png)',
    ].join('\n\n'),
    evidence: [{ kind: 'note', body: '**Original note**' }],
  });
  const images: string[] = [];
  page.on('request', (request) => {
    if (request.url().endsWith('/report-image.png')) images.push(request.url());
  });
  await page.setViewportSize({ width: 390, height: 844 });
  const review = page.getByRole('region', { name: 'Submissions and review' });
  const citation = review.getByRole('link', { name: 'quarterly report' });
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: 'no-preference' });
    await page.goto(live.url);
    const main = page.locator('main.sheet');
    await main.evaluate((node) => {
      const animate = node.animate.bind(node);
      node.animate = (frames, options) => {
        const animation = animate(frames, options);
        if (animation.id === 'workspace-scene')
          node.dataset.scenes =
            (node.dataset.scenes ?? '') + String(animation.effect?.getTiming().duration) + ' ';
        return animation;
      };
    });
    await page.getByRole('link', { name: /Preview NS-1/ }).click();
    await page.getByRole('tab', { name: 'Overview' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme);
    await expect(citation).toHaveAttribute('href', url);
    await expect(review.locator('strong', { hasText: 'Keep the forecast.' })).toBeVisible();
    await expect(review.getByText('**Original note**')).toBeVisible();
    await expect(review.locator('pre code')).toHaveText(longLine);
    const drawer = page.locator('.drawer-scroll');
    expect(await drawer.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);

    expect(await page.locator('main').getAttribute('data-scenes')).toBeNull();
    await page.getByRole('link', { name: /Full page/ }).click();
    await expect(main).toHaveAttribute('data-scenes', '180 ');
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
    await expect(review.getByRole('heading', { name: 'Assumptions', level: 3 })).toBeVisible();
    await expect(citation).toHaveAttribute('href', url);
    await expect(citation).toHaveCSS('text-decoration-line', 'underline');
    await expect(review.getByRole('listitem').filter({ hasText: /^Orders grew\.$/ })).toBeVisible();
    await expect(review.locator('blockquote code')).toHaveText('net');
    await expect(review.locator('img')).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );
    await page.goBack();
    await expect(main).toHaveAttribute('data-scenes', '180 180 ');
  }
  expect(images).toEqual([]);
});

test('review updates in place without a recovery warning or waiting for a ticket refresh', async ({
  page,
  live,
}) => {
  const c = await company(page, live);
  const claim = await c.act('Rowan', 'claim', 'NS-1');
  await c.act('Rowan', 'submit', 'NS-1', {
    expectedAttemptId: claim.executionAttemptId,
    result: 'Forecast completed',
    evidence: [{ kind: 'note', body: '17' }],
  });
  await page.goto(live.url + '/owner/tickets/NS-1');
  const header = await page.getByTestId('ticket-header').evaluateHandle((element) => element);
  const headerTop = () =>
    header.evaluate((element) =>
      element instanceof HTMLElement && element.isConnected ? element.offsetTop : null,
    );
  const top = await headerTop();
  let refresh!: () => void;
  const waiting = new Promise<void>((resolve) => {
    refresh = resolve;
  });
  await page.route('**/api/tickets/NS-1', async (route) => {
    await waiting;
    await route.continue();
  });
  try {
    for (const [name, path] of [
      ['Start review', 'review_start'],
      ['Approve', 'review_decide'],
    ] as const) {
      const button = page.getByRole('button', { name, exact: true });
      await expect(button).toBeEnabled();
      const url = '**/api/tickets/NS-1/' + path;
      let release!: () => void;
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route(url, async (route) => {
        await hold;
        await route.continue();
      });
      try {
        await Promise.all([page.waitForRequest(url), button.click()]);
        await expect(button).toBeDisabled();
        expect.soft(await page.getByText(/Unconfirmed review decision/).count()).toBe(0);
        expect.soft(await headerTop()).toBe(top);
        await page.getByRole('tab', { name: 'History', exact: true }).click();
        await page.getByRole('tab', { name: 'Overview' }).click();
        await expect(button).toBeDisabled();
      } finally {
        release();
      }
    }
    await expect(page.getByTestId('ticket-state')).toHaveText('Done');
    expect(await headerTop()).toBe(top);
    await expect(page.getByRole('tab', { name: 'Overview' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
  } finally {
    refresh();
  }
});

test('owner reviews a persisted root submission', async ({ page, live }) => {
  const c = await company(page, live);
  const a = await c.act('Rowan', 'claim', 'NS-1');
  await c.act('Rowan', 'submit', 'NS-1', {
    expectedAttemptId: a.executionAttemptId,
    result: 'Forecast completed',
    evidence: [{ kind: 'note', body: '**17**' }],
  });
  await page.goto(live.url + '/owner/reviews');
  await expect(page.getByText('Forecast completed')).toBeVisible();
  await page.getByRole('link', { name: 'NS-1' }).click();
  await expect(page.getByText('**17**')).toBeVisible();
  await page.getByRole('button', { name: 'Start review' }).click();
  const decisions: string[] = [];
  page.on('request', (request) => {
    if (request.url().endsWith('/review_decide')) decisions.push(request.postData() ?? '');
  });
  await page.route(
    '**/api/tickets/NS-1/review_decide',
    async (route) => {
      await route.fetch();
      await route.abort();
    },
    { times: 1 },
  );
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'connection-failed' })).toBeVisible();
  await page.getByRole('button', { name: 'Retry unconfirmed review' }).click();
  await expect(page.getByRole('button', { name: 'Retry unconfirmed review' })).toHaveCount(0);
  expect(decisions).toHaveLength(2);
  expect(decisions[1]).toEqual(decisions[0]);
  await expect(page.getByText('connection-failed')).toHaveCount(0);
  await expect(page.getByTestId('ticket-state')).toHaveText('Done');
  await page.reload();
  await expect(page.getByTestId('ticket-state')).toHaveText('Done');
});

test('a rejected retry reports the conflict and reloads the decision', async ({ page, live }) => {
  const c = await company(page, live);
  const a = await c.act('Rowan', 'claim', 'NS-1');
  await c.act('Rowan', 'submit', 'NS-1', {
    expectedAttemptId: a.executionAttemptId,
    result: 'Forecast',
    evidence: [{ kind: 'note', body: '17' }],
  });
  const url = live.url + '/owner/tickets/NS-1';
  await page.goto(url);
  await page.getByRole('button', { name: 'Start review' }).click();
  await page.route('**/api/tickets/NS-1/review_decide', (route) => route.abort(), { times: 1 });
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  const retry = page.getByRole('button', { name: 'Retry unconfirmed review' });
  await expect(retry).toBeVisible();
  await page.reload();
  await expect(retry).toBeVisible();
  const other = await page.context().newPage();
  await other.goto(url);
  await other.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(other.getByTestId('ticket-state')).toHaveText('Done');
  await other.close();
  await retry.click();
  await expect(page.getByRole('alert').filter({ hasText: 'stale-revision' })).toBeVisible();
  await expect(retry).toHaveCount(0);
  await expect(page.getByTestId('ticket-state')).toHaveText('Done');
});

test('a blocking child links to Work and approval returns its parent to the board', async ({
  page,
  live,
}) => {
  const c = await company(page, live);
  const a = await c.act('Rowan', 'claim', 'NS-1');
  const { ticket } = ticketResult.parse(a);
  await c.act('Rowan', 'child', 'NS-1', {
    expectedRevision: 4,
    expectedAttemptId: a.executionAttemptId,
    expectedActivityCount: ticket.activityCount,
    expectedMessageCount: ticket.messageCount,
    recipientId: c.ids.Maya,
    title: 'Forecast',
    outcome: 'Calculate the estimate',
    blocking: true,
  });
  await page.goto(live.url + '/owner/tickets/NS-1');
  await expect(page.getByTestId('ticket-state')).toHaveText('Waiting');
  await page.getByRole('link', { name: 'Approval of FIN-1' }).click();
  await expect(page.getByTestId('ticket-assignee')).toHaveText('Maya');
  await c.handoff('Maya', 'Ben', 'FIN-1');
  const claim = await c.act('Ben', 'claim', 'FIN-1');
  const rev = await c.act('Ben', 'submit', 'FIN-1', {
    expectedAttemptId: claim.executionAttemptId,
    result: 'Estimate 17',
    evidence: [{ kind: 'note', body: 'Verified' }],
  });
  const target = { expectedRevisionId: rev.revisionId, expectedRevisionNumber: rev.revisionNumber };
  const review = await c.act('Maya', 'review_start', 'FIN-1', target);
  await c.act('Maya', 'review_decide', 'FIN-1', {
    ...target,
    expectedReviewAttemptId: review.executionAttemptId,
    decision: 'approve',
  });
  await page.goto(live.url + '/owner/tickets/NS-1');
  await expect(page.getByTestId('ticket-state')).toHaveText('To Do');
  await page.getByRole('tab', { name: 'History', exact: true }).click();
  await expect(page.getByText(/Maya approved FIN-1 revision 1/)).toBeVisible();
});

for (const retry of [false, true]) {
  test(
    'starting review from Conversation keeps the decision visible ' +
      (retry ? 'after a retry' : 'on success'),
    async ({ page, live }) => {
      const c = await company(page, live);
      const claim = await c.act('Rowan', 'claim', 'NS-1');
      await c.act('Rowan', 'submit', 'NS-1', {
        expectedAttemptId: claim.executionAttemptId,
        result: 'Forecast completed',
        evidence: [{ kind: 'note', body: 'Checked totals' }],
      });
      await page.goto(live.url + '/owner/tickets/NS-1');
      const tab = (name: string) => page.getByRole('tab', { name, exact: true });
      await tab('Conversation').click();
      const draft = page.getByLabel('Reply as Owner');
      await draft.fill('Check the subtotal');
      const start = page.getByRole('button', { name: 'Start review', exact: true });
      await expect(start).toHaveCount(1);
      await expect(
        page.getByTestId('ticket-header').getByRole('button', { name: 'Start review' }),
      ).toBeVisible();
      if (retry)
        await page.route('**/api/tickets/NS-1/review_start', (route) => route.abort(), {
          times: 1,
        });
      await start.click();
      if (retry) {
        await expect(tab('Conversation')).toHaveAttribute('aria-selected', 'true');
        await expect(draft).toHaveValue('Check the subtotal');
        await page.getByRole('button', { name: 'Retry unconfirmed review' }).click();
      }
      await expect(tab('Overview')).toHaveAttribute('aria-selected', 'true');
      await expect(page.getByLabel('Alignment feedback')).toBeFocused();
      await expect(start).toHaveCount(0);
      if (retry) {
        await tab('Conversation').click();
        await expect(draft).toHaveValue('Check the subtotal');
        await tab('Overview').click();
      }
      await page.getByRole('button', { name: 'Approve', exact: true }).click();
      await expect(page.getByTestId('ticket-state')).toHaveText('Done');
      await expect(tab('Overview')).toHaveAttribute('aria-selected', 'true');
    },
  );
}

test('run history is lazy and the inspector stacks without page overflow', async ({
  page,
  live,
}) => {
  await company(page, live);
  const reads: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname === '/api/runtime') reads.push(url.search);
  });
  await page.goto(live.url + '/owner/tickets/NS-1');
  const rail = page.getByRole('complementary', { name: 'Ticket inspector' });
  const tabs = page.getByRole('tablist', { name: 'Ticket views' });
  const details = rail.getByRole('region', { name: 'Ticket details' });
  const permissions = rail.getByRole('region', { name: 'Ticket permissions' });
  await expect(permissions).toContainText('No ticket restriction');
  await page.clock.install();
  await page.clock.fastForward(4500);
  for (const width of [1440, 1041, 1040, 821, 820, 768, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const box = await rail.boundingBox();
    const row = await tabs.boundingBox();
    const facts = await details.boundingBox();
    const policy = await permissions.boundingBox();
    if (!row || !box || !facts || !policy) throw new Error('Ticket layout missing');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );
    if (width > 1040) {
      expect(box.width).toBe(312);
      expect(box.y).toBeCloseTo(row.y, 0);
      expect(box.x - row.x - row.width).toBeCloseTo(20, 0);
    } else {
      expect(box.y).toBeGreaterThan(row.y + row.height);
      expect(policy.y === facts.y).toBe(width > 820);
    }
  }
  expect(reads).toEqual([]);
  const historyAction = rail.getByRole('button', { name: 'View run history' });
  await page.setViewportSize({ width: 1440, height: 390 });
  await historyAction.focus();
  await expect(historyAction).toBeInViewport();
  await page.setViewportSize({ width: 390, height: 844 });
  await historyAction.click();
  const runs = page.getByRole('tab', { name: 'Run history', exact: true });
  await expect(runs).toBeFocused();
  await expect(runs).toHaveAttribute('aria-selected', 'true');
  await expect.poll(() => reads.length).toBe(1);
  await page.getByRole('tab', { name: 'History', exact: true }).click();
  await page.clock.fastForward(5000);
  expect(reads).toEqual(['?ticketKey=NS-1']);
});

test('replaying a lost start does not focus a later active revision', async ({ page, live }) => {
  const c = await company(page, live);
  async function submit(result: string) {
    const claim = await c.act('Rowan', 'claim', 'NS-1');
    const revision = await c.act('Rowan', 'submit', 'NS-1', {
      expectedAttemptId: claim.executionAttemptId,
      result,
      evidence: [{ kind: 'note', body: 'Checked totals' }],
    });
    return {
      expectedRevisionId: revision.revisionId,
      expectedRevisionNumber: revision.revisionNumber,
    };
  }
  const first = await submit('First forecast');
  await page.goto(live.url + '/owner/tickets/NS-1');
  const conversation = page.getByRole('tab', { name: 'Conversation', exact: true });
  await conversation.click();
  const starts: string[] = [];
  page.on('request', (request) => {
    if (request.url().endsWith('/review_start')) starts.push(request.postData() ?? '');
  });
  let attempt: string | undefined;
  await page.route(
    '**/api/tickets/NS-1/review_start',
    async (route) => {
      const response = await route.fetch();
      attempt = ticketResult.parse(await response.json()).ticket.state.reviewAttemptId;
      await route.abort();
    },
    { times: 1 },
  );
  await page.getByRole('button', { name: 'Start review' }).click();
  const retry = page.getByRole('button', { name: 'Retry unconfirmed review' });
  await expect(retry).toBeVisible();
  await c.post('tickets/NS-1/review_decide', {
    ...first,
    expectedReviewAttemptId: attempt,
    decision: 'request-changes',
    feedback: 'Check the total',
  });
  await c.post('tickets/NS-1/review_start', await submit('Updated forecast'));
  await retry.click();
  await expect(retry).toHaveCount(0);
  await expect(page.locator('.ticket-relay')).toContainText('Revision 2 · Active');
  expect(starts).toHaveLength(2);
  expect(starts[1]).toBe(starts[0]);
  await expect(conversation).toHaveAttribute('aria-selected', 'true');
});

test('required approvals survive reload and reset for the next stage', async ({ page, live }) => {
  const c = await company(page, live);
  const claim = async () => {
    const { ticket } = ticketResult.parse(await c.act('Rowan', 'claim', 'NS-1'));
    return {
      expectedRevision: 4,
      expectedAttemptId: ticket.state.executionAttemptId,
      expectedActivityCount: ticket.activityCount,
      expectedMessageCount: ticket.messageCount,
    };
  };
  const finance = {
    recipientId: c.ids.Maya,
    title: 'Cost',
    outcome: 'Estimate costs',
    criteria: 'Cite invoices',
  };
  const sales = {
    recipientId: c.ids.Avery,
    title: 'Volume',
    outcome: 'Forecast sales',
    criteria: 'Cite orders',
  };
  await c.act('Rowan', 'children', 'NS-1', { ...(await claim()), children: [finance, sales] });
  const submit = async (agent: 'Maya' | 'Avery', key: string) => {
    const a = await c.act(agent, 'claim', key);
    const revision = await c.act(agent, 'submit', key, {
      expectedAttemptId: a.executionAttemptId,
      result: 'Forecast 17',
      evidence: [{ kind: 'note', body: 'Verified' }],
    });
    return {
      expectedRevisionId: revision.revisionId,
      expectedRevisionNumber: revision.revisionNumber,
    };
  };
  const decide = async (
    key: string,
    target: Awaited<ReturnType<typeof submit>>,
    changes = false,
  ) => {
    const review = await c.act('Rowan', 'review_start', key, target);
    await c.act('Rowan', 'review_decide', key, {
      ...target,
      expectedReviewAttemptId: review.executionAttemptId,
      ...(changes
        ? { decision: 'request-changes', feedback: 'Include sources' }
        : { decision: 'approve' }),
    });
  };
  await decide('FIN-1', await submit('Maya', 'FIN-1'));
  const first = await submit('Avery', 'SAL-1');
  await page.goto(live.url + '/owner/tickets/NS-1');
  const group = page.getByRole('region', { name: 'Required work' });
  await expect(group).toContainText('1 of 2 approved');
  await expect(group).toContainText('In Review');
  await decide('SAL-1', first, true);
  await page.reload();
  await expect(group).toContainText('Changes requested');
  await expect(group).toContainText('1 of 2 approved');
  await expect(
    page.getByRole('region', { name: 'Waiting on blockers' }).getByRole('link'),
  ).toHaveText('Approval of SAL-1');
  await group.getByRole('link', { name: 'Child deliverable SAL-1' }).click();
  await expect(page.getByTestId('ticket-assignee')).toHaveText('Avery');
  await decide('SAL-1', await submit('Avery', 'SAL-1'));
  await page.goto(live.url + '/owner/tickets/NS-1');
  await expect(group).toContainText('2 of 2 approved');
  await expect(group).toContainText('Approved · Revision 2');
  await expect(page.getByTestId('ticket-state')).toHaveText('To Do');
  const resumed = await claim();
  await c.act('Rowan', 'child', 'NS-1', { ...resumed, ...sales });
  await c.act('Rowan', 'children', 'NS-1', { ...resumed, children: [finance, sales] });
  await page.reload();
  await expect(group).toContainText('0 of 2 approved');
  await expect(group.getByRole('link')).toHaveText([
    'Child deliverable FIN-2',
    'Child deliverable SAL-3',
  ]);
  await expect(page.getByRole('link', { name: 'Child deliverable SAL-2' })).toBeVisible();
});
