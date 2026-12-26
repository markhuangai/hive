import { test, expect } from './service';
import { company } from './workflow';
test('one Finance Question keeps drafts private until manager approval', async ({ page, live }) => {
  const c = await company(page, live);
  await c.handoff('Rowan', 'Avery');
  await c.handoff('Avery', 'Ada');
  const a = await c.act('Ada', 'claim', 'NS-1');
  const q = await c.act('Ada', 'question', 'NS-1', {
    expectedAttemptId: a.executionAttemptId,
    targetAgentId: c.ids.Ben,
    blocking: true,
    questionPrompt: 'Cost?',
  });
  await c.act('Avery', 'dispatch', 'NS-1', { assistanceRequestId: q.assistanceRequestId });
  await c.handoff('Maya', 'Ben', 'FIN-1');
  const answer = '**Total 17**';
  for (const [index, result] of ['Private draft', answer].entries()) {
    const b = await c.act('Ben', 'claim', 'FIN-1');
    const r = await c.act('Ben', 'submit', 'FIN-1', {
      expectedAttemptId: b.executionAttemptId,
      result,
      evidence: [{ kind: 'note', body: 'Private worksheet' }],
    });
    const target = { expectedRevisionId: r.revisionId, expectedRevisionNumber: r.revisionNumber };
    for (const key of ['FIN-1', 'NS-1']) {
      await page.goto(live.url + '/owner/tickets/' + key);
      if (key === 'FIN-1') {
        await expect(page.getByTestId('draft-isolated-note')).toBeVisible();
        await expect(page.getByTestId('review-summary')).toContainText(
          'Queued for review · #1 in queue · Reviewer Maya · Revision ' + String(index + 1),
        );
      }
      for (const name of ['Overview', 'Conversation', 'History', 'Run history']) {
        await page.getByRole('tab', { name, exact: true }).click();
        await expect(page.locator('body')).not.toContainText(
          /Total 17|Private worksheet|Private draft|Private guidance/,
        );
      }
    }
    const s = await c.act('Maya', 'review_start', 'FIN-1', target);
    await c.act('Maya', 'review_decide', 'FIN-1', {
      ...target,
      expectedReviewAttemptId: s.executionAttemptId,
      ...(index === 0
        ? { decision: 'request-changes', feedback: 'Private guidance' }
        : { decision: 'approve' }),
    });
  }
  await page.goto(live.url + '/owner/tickets/NS-1');
  await page.reload();
  const delivered = page.getByRole('region', { name: 'Delivered answers' });
  await expect(delivered.locator('strong')).toHaveText(['Total 17']);
  await expect(page.getByText('Total 17', { exact: true })).toHaveCount(1);
  await expect(page.locator('body')).not.toContainText('Private worksheet');
  await expect(page.getByTestId('ticket-state')).toHaveText('To Do');
  await page.getByRole('tab', { name: 'Conversation' }).click();
  await expect(page.getByText(answer, { exact: true })).toBeVisible();
});

test('two independent waits release in order and only the approved answer resumes the oldest assignment', async ({
  page,
  live,
}) => {
  const c = await company(page, live);
  await c.handoff('Rowan', 'Avery');
  await c.handoff('Avery', 'Ada');
  const a = await c.act('Ada', 'claim', 'NS-1');
  const ask = await c.act('Ada', 'clarify', 'NS-1', {
    expectedAttemptId: a.executionAttemptId,
    question: 'When?',
    routeKind: 'brief',
    blocking: true,
  });
  const q = await c.act('Ada', 'question', 'NS-1', {
    targetAgentId: c.ids.Ben,
    questionPrompt: 'How much?',
    blocking: true,
  });
  await page.goto(live.url + '/owner/teams');
  await page.getByRole('button', { name: 'Reporting lines' }).click();
  const ada = page.getByRole('group', { name: 'Ada', exact: true });
  const badge = ada.getByRole('link', { name: /No active tickets/ });
  await expect(badge).toHaveText('zzz');
  await badge.click();
  await page.getByRole('link', { name: 'NS-1', exact: true }).click();
  await expect(
    page.getByRole('region', { name: 'Waiting on blockers' }).getByRole('listitem'),
  ).toHaveCount(2);
  const claim = await c.act('Avery', 'clarification_claim', 'NS-1', {
    clarificationId: ask.clarificationId,
  });
  await expect(
    c.act('Avery', 'dispatch', 'NS-1', { assistanceRequestId: q.assistanceRequestId }),
  ).rejects.toThrow(/active-slot-occupied/);
  await c.act('Avery', 'direction', 'NS-1', {
    clarificationId: ask.clarificationId,
    expectedAttemptId: claim.executionAttemptId,
    action: 'resolve',
    decision: 'Today',
  });
  await c.act('Avery', 'dispatch', 'NS-1', { assistanceRequestId: q.assistanceRequestId });
  await page.getByRole('button', { name: 'Refresh tickets' }).click();
  const waits = page.getByRole('region', { name: 'Waiting on blockers' });
  await expect(waits.getByRole('listitem')).toHaveCount(1);
  await expect(waits.getByRole('link', { name: 'Blocking Question FIN-1' })).toBeVisible();
  await expect(waits).toContainText('Receiving manager: Maya');
  await c.post('tickets', { body: 'Later request' });
  await c.handoff('Rowan', 'Avery', 'NS-2');
  await c.handoff('Avery', 'Ada', 'NS-2');
  await c.handoff('Maya', 'Ben', 'FIN-1');
  const b = await c.act('Ben', 'claim', 'FIN-1');
  const r = await c.act('Ben', 'submit', 'FIN-1', {
    expectedAttemptId: b.executionAttemptId,
    result: 'Total 19',
  });
  const target = { expectedRevisionId: r.revisionId, expectedRevisionNumber: r.revisionNumber };
  const review = await c.act('Maya', 'review_start', 'FIN-1', target);
  const approval = {
    ...target,
    operationId: crypto.randomUUID(),
    expectedReviewAttemptId: review.executionAttemptId,
    decision: 'approve',
  };
  await c.act('Maya', 'review_decide', 'FIN-1', approval);
  await c.act('Maya', 'review_decide', 'FIN-1', approval);
  await page.goto(live.url + '/owner/tickets/NS-1');
  await expect(page.getByText('Total 19', { exact: true })).toHaveCount(1);
  expect(
    (await c.tool('Ada', 'ticket_claim', { operationId: crypto.randomUUID() })).ticket,
  ).toMatchObject({ key: 'NS-1' });
});

test('a paused review routes to the current manager and requires a new claim', async ({
  page,
  live,
}) => {
  const c = await company(page, live);
  await c.handoff('Rowan', 'Maya');
  await c.handoff('Maya', 'Ben');
  const a = await c.act('Ben', 'claim', 'NS-1');
  const r = await c.act('Ben', 'submit', 'NS-1', {
    expectedAttemptId: a.executionAttemptId,
    result: 'Work',
    evidence: [{ kind: 'note', body: 'Estimate' }],
  });
  const target = { expectedRevisionId: r.revisionId, expectedRevisionNumber: r.revisionNumber };
  const review = await c.act('Maya', 'review_start', 'NS-1', target);
  const q = await c.act('Maya', 'question', 'NS-1', {
    expectedAttemptId: review.executionAttemptId,
    targetAgentId: c.ids.Rowan,
    blocking: true,
    questionPrompt: 'Policy?',
  });
  expect(q.ticket).toMatchObject({ state: { resumeTo: 'in-review' } });
  const root = await c.act('Rowan', 'claim', 'NS-2');
  await c.act('Rowan', 'submit', 'NS-2', {
    expectedAttemptId: root.executionAttemptId,
    result: 'Use plan A',
  });
  await c.post('organization', {
    expectedRevision: 4,
    change: {
      kind: 'profile',
      agentId: c.ids.Ben,
      managerId: c.ids.Avery,
      role: '',
      responsibilities: 'Forecast',
      scale: 2,
    },
  });
  await page.goto(live.url + '/owner/tickets/NS-2');
  await expect(page.getByRole('region', { name: 'Submissions and review' })).toContainText(
    'Use plan A',
  );
  await expect(page.getByTestId('ticket-header')).not.toContainText('Use plan A');
  await expect(page.getByRole('complementary', { name: 'Ticket inspector' })).not.toContainText(
    'Use plan A',
  );
  await page.getByRole('button', { name: 'Start review' }).click();
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByTestId('ticket-state')).toHaveText('Done');
  const stale = {
    ...target,
    decision: 'approve',
    expectedReviewAttemptId: review.executionAttemptId,
  };
  await expect(c.act('Maya', 'review_decide', 'NS-1', stale)).rejects.toThrow(/wrong-reviewer/);
  await expect(c.act('Avery', 'review_decide', 'NS-1', stale)).rejects.toThrow(
    /review-claim-required/,
  );
  const fresh = await c.act('Avery', 'review_start', 'NS-1', target);
  await c.act('Avery', 'review_decide', 'NS-1', {
    ...stale,
    expectedReviewAttemptId: fresh.executionAttemptId,
  });
  await page.goto(live.url + '/owner/tickets/NS-1');
  await expect(page.getByTestId('ticket-state')).toHaveText('Done');
});

test('a nonblocking question leaves the requester active and a new reviewer alone sees the draft', async ({
  page,
  live,
}) => {
  const c = await company(page, live);
  await c.handoff('Rowan', 'Avery');
  const a = await c.act('Avery', 'claim', 'NS-1');
  await c.act('Avery', 'question', 'NS-1', {
    expectedAttemptId: a.executionAttemptId,
    targetAgentId: c.ids.Ben,
    blocking: false,
    questionPrompt: 'Advice?',
  });
  expect(await c.tool('Avery', 'ticket_work', { agentId: c.ids.Avery })).toMatchObject({
    active: 1,
  });
  await c.handoff('Maya', 'Ben', 'FIN-1');
  const b = await c.act('Ben', 'claim', 'FIN-1');
  const r = await c.act('Ben', 'submit', 'FIN-1', {
    expectedAttemptId: b.executionAttemptId,
    result: 'Private advice',
  });
  const target = {
    expectedRevisionId: r.revisionId,
    expectedRevisionNumber: r.revisionNumber,
    operationId: crypto.randomUUID(),
  };
  await c.act('Maya', 'review_start', 'FIN-1', target);
  await c.post('organization', {
    expectedRevision: 4,
    change: {
      kind: 'profile',
      agentId: c.ids.Ben,
      managerId: c.ids.Rowan,
      role: '',
      responsibilities: 'Forecast',
      scale: 2,
    },
  });
  expect(JSON.stringify(await c.act('Maya', 'review_start', 'FIN-1', target))).not.toContain(
    'Private advice',
  );
  expect(JSON.stringify(await c.tool('Rowan', 'ticket_work', { agentId: c.ids.Rowan }))).toContain(
    'Private advice',
  );
  await page.goto(live.url + '/owner/tickets/FIN-1');
  await expect(page.getByTestId('review-summary')).toContainText('Reviewer Rowan');
  await expect(page.locator('body')).not.toContainText('Private advice');
});
