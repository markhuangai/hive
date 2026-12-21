import { test, expect } from './service';
import { company } from './workflow';
import { z } from 'zod';
test('an authority decision follows the reporting line and the stored owner reply', async ({
  page,
  live,
}) => {
  const c = await company(page, live);
  await c.handoff('Rowan', 'Maya');
  await c.handoff('Maya', 'Ben');
  const key = 'NS-1';
  const attempt = await c.act('Ben', 'claim', key);
  const { clarificationId } = await c.act('Ben', 'clarify', key, {
    expectedAttemptId: attempt.executionAttemptId,
    routeKind: 'escalation',
    blocking: true,
    question: 'Approve the discount?',
  });
  const direction = async (who: 'Maya' | 'Rowan', action: string) => {
    const a = await c.act(who, 'clarification_claim', key, { clarificationId });
    return c.act(who, 'direction', key, {
      clarificationId,
      expectedAttemptId: a.executionAttemptId,
      action,
    });
  };
  const maya = await c.act('Maya', 'clarification_claim', key, { clarificationId });
  const advance = (action: string) =>
    c.act('Maya', 'direction', key, {
      clarificationId,
      expectedAttemptId: maya.executionAttemptId,
      action,
    });
  await expect(advance('escalate-owner')).rejects.toThrow(/root-required/);
  await advance('escalate-manager');
  await direction('Rowan', 'escalate-owner');
  await page.goto(live.url + '/owner/tickets/NS-1');
  const overview = page.getByRole('tabpanel', { name: 'Overview' });
  await expect(overview.getByRole('link', { name: 'Owner thread NS-2' })).toBeVisible();
  await expect(overview.getByText('Approve the discount?', { exact: true })).toHaveCount(1);
  await expect(overview).toContainText('Awaiting Owner');
  await page.goto(live.url);
  await page.getByRole('button', { name: 'Talk to Rowan' }).click();
  await page.getByRole('button', { name: /NS-2/ }).click();
  await page.getByLabel('Reply as Owner').fill('Approved up to 20%.');
  await page.getByRole('button', { name: 'Send reply' }).click();
  await expect(page.locator('ol.message-list > li').last()).toContainText('Approved up to 20%.');
  await direction('Rowan', 'resolve');
  await page.goto(live.url + '/owner/tickets/NS-1');
  await page.reload();
  await expect(page.getByTestId('ticket-state')).toHaveText('To Do');
  await expect(overview).not.toContainText('Approve the discount?');
  await expect(overview).not.toContainText('Approved up to 20%.');
  await page.getByRole('tab', { name: 'History', exact: true }).click();
  const history = page.getByRole('tabpanel', { name: 'History', exact: true });
  await expect(history.getByText('Approve the discount?', { exact: true })).toBeVisible();
  await expect(history.getByText('Approved up to 20%.', { exact: true })).toBeVisible();
  await expect(history).toContainText('Owner reply via NS-2');
  await expect(history.getByRole('link', { name: 'Owner thread NS-2' })).toBeVisible();
  await expect(history).not.toContainText(/\d{4}-\d{2}-\d{2}T\d{2}:/);
  const read = await c.tool('Ben', 'ticket_read', { ticketKey: key });
  expect(
    z
      .array(z.object({ id: z.string(), resolution: z.object({ sourceDecision: z.string() }) }))
      .parse(read.clarifications)[0],
  ).toMatchObject({ id: clarificationId, resolution: { sourceDecision: 'Owner reply via NS-2' } });
});

test('History connects answers to clarifications resolved out of order', async ({ page, live }) => {
  const c = await company(page, live);
  await c.handoff('Rowan', 'Maya');
  await c.handoff('Maya', 'Ben');
  const key = 'NS-1';
  const { executionAttemptId } = await c.act('Ben', 'claim', key);
  const ask = (routeKind: string, question: string) =>
    c.act('Ben', 'clarify', key, {
      expectedAttemptId: executionAttemptId,
      routeKind,
      blocking: false,
      question,
    });
  const discount = await ask('escalation', 'Allow discount?');
  const prepay = await ask('brief', 'Require prepayment?');
  const direct = async (who: 'Rowan' | 'Maya', clarificationId: unknown, decision?: string) => {
    const claim = await c.act(who, 'clarification_claim', key, { clarificationId });
    await c.act(who, 'direction', key, {
      clarificationId,
      expectedAttemptId: claim.executionAttemptId,
      ...(decision ? { action: 'resolve', decision } : { action: 'escalate-manager' }),
    });
  };
  await direct('Maya', discount.clarificationId);
  await direct('Maya', prepay.clarificationId, 'No');
  await direct('Rowan', discount.clarificationId, 'Yes');
  await page.goto(live.url + '/owner/tickets/NS-1');
  await page.getByRole('tab', { name: 'History', exact: true }).click();
  const events = page.locator('.history-item');
  for (const text of ['Allow discount?', 'Yes']) {
    await expect(events.filter({ has: page.getByText(text, { exact: true }) })).toContainText(
      'Clarification #1',
    );
  }
  await expect(events.filter({ hasText: 'escalated' })).toContainText('Clarification #1');
  for (const text of ['Require prepayment?', 'No']) {
    await expect(events.filter({ has: page.getByText(text, { exact: true }) })).toContainText(
      'Clarification #2',
    );
  }
});
