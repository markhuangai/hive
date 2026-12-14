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
  for (const [index, result] of ['Private draft', 'Total 17'].entries()) {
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
      for (const name of ['Overview', 'Conversation', 'History']) {
        await page.getByRole('tab', { name }).click();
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
  await expect(page.getByText('Total 17', { exact: true })).toHaveCount(1);
  await expect(page.locator('body')).not.toContainText('Private worksheet');
  await expect(page.getByTestId('ticket-state')).toHaveText('To Do');
});
