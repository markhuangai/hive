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
  await page.goto(live.url);
  await page.getByRole('button', { name: 'Talk to Rowan' }).click();
  await page.getByRole('button', { name: /NS-2/ }).click();
  await page.getByLabel('Reply as Owner').fill('Approved up to 20%.');
  await page.getByRole('button', { name: 'Send reply' }).click();
  await expect(page.locator('ol.message-list > li').last()).toContainText('Approved up to 20%.');
  await direction('Rowan', 'resolve');
  await page.goto(live.url + '/owner/tickets/NS-1');
  await page.reload();
  await expect(page.getByText('Approved up to 20%.', { exact: true })).toBeVisible();
  await expect(page.getByTestId('ticket-state')).toHaveText('To Do');
  const read = await c.tool('Ben', 'ticket_read', { ticketKey: key });
  expect(
    z
      .array(z.object({ id: z.string(), resolution: z.object({ sourceDecision: z.string() }) }))
      .parse(read.clarifications)[0],
  ).toMatchObject({ id: clarificationId, resolution: { sourceDecision: 'Owner reply via NS-2' } });
});
