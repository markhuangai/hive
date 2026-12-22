import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { test, expect, type LiveService } from './service';
import { company, ticketResult } from './workflow';
import { link } from '../organization-helpers';
import {
  approveNative,
  createShared,
  enrollNative,
  grant,
  profile,
  runtimeTest,
} from './providers';

const record = z.record(z.string(), z.unknown());

async function mcpCall(
  live: LiveService,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
) {
  const client = new Client({ name: 'ui-mcp-handoffs', version: '1' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL('/mcp', live.url), {
      requestInit: { headers: { Authorization: 'Bearer ' + token } },
    }),
  );
  try {
    const result = await client.callTool({ name, arguments: args });
    expect(result.isError, `${name} failed`).not.toBe(true);
    return record.parse(result.structuredContent);
  } finally {
    await client.close();
  }
}

async function enrollAndMintOwner(page: import('@playwright/test').Page, live: LiveService) {
  const password = randomUUID();
  await page.goto(live.url);
  await page.getByLabel('Enrollment code').fill(live.code());
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Enroll owner' }).click();
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeEnabled();
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByLabel('Company name')).toBeVisible();
  const operationId = randomUUID();
  const response = await page.request.post(live.url + '/api/credential', {
    headers: { Origin: live.url, 'x-operation-id': operationId },
    data: { operationId },
  });
  expect(response.status()).toBe(200);
  return z.object({ token: z.string() }).parse(await response.json()).token;
}

test('MCP builds an organization that renders accurately in Teams and Agents after reload', async ({
  page,
  live,
}) => {
  const ownerToken = await enrollAndMintOwner(page, live);

  const setup = await mcpCall(live, ownerToken, 'company_setup', {
    operationId: randomUUID(),
    companyName: 'Meridian Press',
    rootManagerName: 'Rowan',
  });
  const rootId = z.object({ organization: z.object({ rootAgentId: z.string() }) }).parse(setup)
    .organization.rootAgentId;

  const deskId = 'agent-' + randomUUID();
  const researchId = 'agent-' + randomUUID();
  const writerId = 'agent-' + randomUUID();
  const checkerId = 'agent-' + randomUUID();

  let revision = 0;
  for (const change of [
    {
      kind: 'team',
      agentId: deskId,
      managerId: rootId,
      name: 'Maya',
      teamName: 'Desk',
      prefix: 'DSK',
      role: 'Desk Editor',
      responsibilities: 'Assign and review stories.',
    },
    {
      kind: 'team',
      agentId: researchId,
      managerId: rootId,
      name: 'Avery',
      teamName: 'Research',
      prefix: 'RES',
      role: 'Research Lead',
      responsibilities: 'Verify facts and sources.',
    },
    {
      kind: 'sme',
      agentId: writerId,
      managerId: deskId,
      name: 'Ada',
      scale: 2,
      role: 'Reporter',
      responsibilities: 'Draft concise reports.',
    },
    {
      kind: 'sme',
      agentId: checkerId,
      managerId: researchId,
      name: 'Ben',
      scale: 1,
      role: 'Fact Checker',
      responsibilities: 'Verify dates and figures.',
    },
  ]) {
    await mcpCall(live, ownerToken, 'organization_edit', {
      expectedRevision: revision++,
      change,
    });
  }

  await mcpCall(live, ownerToken, 'organization_edit', {
    expectedRevision: revision,
    change: {
      kind: 'profile',
      agentId: writerId,
      managerId: deskId,
      role: 'Senior Reporter',
      responsibilities: 'Draft verified synthetic stories.',
      scale: 3,
    },
  });

  await page.reload();
  await expect(page.getByRole('heading', { name: 'Meridian Press', exact: true })).toBeVisible();
  await link(page, 'Teams').click();
  await expect(page.getByRole('group', { name: 'Rowan', exact: true })).toBeVisible();
  await expect(page.getByRole('group', { name: 'Maya', exact: true })).toBeVisible();
  await expect(page.getByRole('group', { name: 'Avery', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Reporting lines' }).click();
  const reports = [
    ['Rowan', 'Owner'],
    ['Maya', 'Rowan'],
    ['Avery', 'Rowan'],
    ['Ada', 'Maya'],
    ['Ben', 'Avery'],
  ] as const;
  for (const [name, manager] of reports) {
    const person = page.getByRole('group', { name, exact: true });
    await expect(person.getByText('Reports to ' + manager, { exact: true })).toBeVisible();
  }

  await link(page, 'Agents').click();
  const directory = page.getByRole('table', { name: 'Agent directory' });
  for (const [name, manager] of reports) {
    const row = directory.getByRole('row').filter({ has: link(page, name) });
    await expect(row.getByRole('cell', { name: manager, exact: true })).toBeVisible();
  }
  await link(page, 'Ada').click();
  await expect(page.getByLabel('Direct manager')).toHaveValue(deskId);
  await expect(page.getByLabel('Scale', { exact: true })).toHaveValue('3');
  await expect(page.getByLabel('Role instructions', { exact: true })).toHaveValue(
    'Senior Reporter',
  );
});

test('owner changes a reporting line in Agents and MCP sees the saved assignment', async ({
  page,
  live,
}) => {
  const c = await company(page, live);
  const ownerToken = z.object({ token: z.string() }).parse(await c.post('credential', {})).token;
  await page.goto(live.url + '/owner/agents');
  await link(page, 'Ada').click();
  const manager = page.getByLabel('Direct manager');
  await expect(manager).toHaveValue(c.ids.Avery);
  await manager.selectOption({ label: 'Maya' });
  await page.getByLabel('Role instructions').fill('Verify the forecast.');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByRole('status')).toHaveText('Changes saved.');
  await page.reload();
  await expect(manager).toHaveValue(c.ids.Maya);
  await expect(page.getByLabel('Role instructions')).toHaveValue('Verify the forecast.');
  await link(page, 'Teams').click();
  await page.getByRole('button', { name: 'Reporting lines' }).click();
  await expect(page.getByRole('group', { name: 'Ada', exact: true })).toContainText(
    'Reports to Maya',
  );
  const directory = await mcpCall(live, ownerToken, 'directory');
  const colleagues = z
    .array(z.object({ id: z.string(), managerId: z.string().nullable() }))
    .parse(directory.colleagues);
  expect(colleagues.find(({ id }) => id === c.ids.Ada)?.managerId).toBe(c.ids.Maya);
});

test('owner requests changes in the UI, agent resubmits via MCP, and owner approves', async ({
  page,
  live,
}) => {
  const c = await company(page, live);
  const firstClaim = await c.act('Rowan', 'claim', 'NS-1');
  await c.act('Rowan', 'submit', 'NS-1', {
    expectedAttemptId: firstClaim.executionAttemptId,
    result: 'Initial draft summary',
    evidence: [{ kind: 'note', body: 'First check' }],
  });

  await page.goto(live.url + '/owner/tickets/NS-1');
  await page.getByRole('button', { name: 'Start review', exact: true }).click();
  await page.getByLabel('Alignment feedback').fill('Include the verified total.');
  await page.getByRole('button', { name: 'Request changes', exact: true }).click();
  await expect(page.getByTestId('ticket-state')).toHaveText('To Do');

  // Verify the agent receives the requested-changes feedback over MCP before resubmitting.
  const feedbackRead = await c.tool('Rowan', 'ticket_read', { ticketKey: 'NS-1' });
  expect(JSON.stringify(feedbackRead)).toContain('Include the verified total.');

  // Agent receives the requested changes and submits a second revision via MCP.
  const secondClaim = await c.act('Rowan', 'claim', 'NS-1');
  await c.act('Rowan', 'submit', 'NS-1', {
    expectedAttemptId: secondClaim.executionAttemptId,
    result: 'Revised summary with verified total 42',
    evidence: [{ kind: 'note', body: 'Total 42 verified' }],
  });

  await page.reload();
  await expect(page.getByText('Revised summary with verified total 42')).toBeVisible();
  await expect(page.getByText('Include the verified total.')).toBeVisible();
  await page.getByRole('button', { name: 'Start review', exact: true }).click();
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByTestId('ticket-state')).toHaveText('Done');
  await page.reload();
  await expect(page.getByTestId('ticket-state')).toHaveText('Done');
  await expect(page.getByText('Include the verified total.')).toBeVisible();
  await page.getByRole('tab', { name: 'History', exact: true }).click();
  await expect(page.getByRole('tabpanel', { name: 'History', exact: true })).toContainText(
    'Owner requested changes on revision 1',
  );
});

test('MCP Manual scheduling selects only the second waiting ticket', async ({ page, live }) => {
  const c = await company(page, live);
  const ownerToken = z.object({ token: z.string() }).parse(await c.post('credential', {})).token;

  const updated = await mcpCall(live, ownerToken, 'agent_start_mode_write', {
    agentId: c.ids.Rowan,
    operationId: randomUUID(),
    expectedRevision: 0,
    mode: 'manual',
  });
  expect(updated.mode).toBe('manual');

  await c.post('tickets', { body: 'Second waiting manual request' });
  const work = await mcpCall(live, ownerToken, 'ticket_work', { agentId: c.ids.Rowan });
  const manual = z
    .array(
      z.object({
        key: z.string(),
        actionId: z.string(),
        actionKind: z.string(),
        start: z.object({
          occurrence: z.string(),
          expectedModeRevision: z.number(),
          expectedClaimId: z.string().nullable(),
          expectedGeneration: z.number(),
        }),
      }),
    )
    .parse(work.manual);
  expect(manual).toHaveLength(2);
  const second = manual[1];
  if (!second) throw new Error('Expected second waiting manual ticket');
  expect(second.key).toBe('NS-2');

  const startResult = await mcpCall(live, ownerToken, 'ticket_start', {
    operationId: randomUUID(),
    ticketKey: second.key,
    agentId: c.ids.Rowan,
    actionId: second.actionId,
    actionKind: second.actionKind,
    occurrence: second.start.occurrence,
    expectedModeRevision: second.start.expectedModeRevision,
    expectedClaimId: second.start.expectedClaimId,
    expectedGeneration: second.start.expectedGeneration,
  });
  expect(startResult.outcome).toBe('committed');

  await page.goto(live.url + '/owner/teams');
  await page
    .getByRole('group', { name: 'Rowan', exact: true })
    .getByRole('link', { name: /Open Rowan’s board/ })
    .click();
  await expect(page.getByText('NS-2')).toBeVisible();

  // Only the selected second ticket is eligible to claim; NS-1 must remain held.
  const heldClient = new Client({ name: 'manual-hold-check', version: '1' });
  const rowanToken = c.tokens.get('Rowan');
  if (!rowanToken) throw new Error('Missing Rowan credential');
  await heldClient.connect(
    new StreamableHTTPClientTransport(new URL('/mcp', live.url), {
      requestInit: { headers: { Authorization: 'Bearer ' + rowanToken } },
    }),
  );
  try {
    await expect(
      heldClient.callTool({
        name: 'ticket_claim',
        arguments: { operationId: randomUUID(), ticketKey: 'NS-1' },
      }),
    ).rejects.toThrow(/not-oldest-eligible-ticket/);
  } finally {
    await heldClient.close();
  }

  const claimed = ticketResult.parse(await c.act('Rowan', 'claim', 'NS-2'));
  expect(claimed.ticket.key).toBe('NS-2');
});

runtimeTest(
  'newsroom-style cross-team journey uses controlled provider and approved Question',
  async ({ page, live, runner }) => {
    const c = await company(page, live);

    // Rowan opens a blocking child ticket for Sales lead Avery, keeping NS-1 owned by Rowan for owner review.
    const rowanClaimRaw = await c.act('Rowan', 'claim', 'NS-1');
    const rowanClaim = ticketResult.parse(rowanClaimRaw);
    const directory = await c.tool('Rowan', 'directory');
    const child = await c.act('Rowan', 'child', 'NS-1', {
      expectedRevision: z.number().parse(directory.orgRevision),
      expectedActivityCount: rowanClaim.ticket.activityCount,
      expectedMessageCount: rowanClaim.ticket.messageCount,
      expectedAttemptId: rowanClaim.ticket.state.executionAttemptId,
      recipientId: c.ids.Avery,
      title: 'Draft synthetic story',
      outcome: 'Verified Q4 synthetic summary',
      blocking: true,
    });
    const childKey = ticketResult.parse(child).ticket.key;

    await c.handoff('Avery', 'Ada', childKey);

    // Reporter asks Finance specialist a blocking cross-team Question.
    const adaClaim = await c.act('Ada', 'claim', childKey);
    const q = await c.act('Ada', 'question', childKey, {
      expectedAttemptId: adaClaim.executionAttemptId,
      targetAgentId: c.ids.Ben,
      blocking: true,
      questionPrompt: 'Confirm the synthetic Q4 figure for the story.',
    });
    await c.act('Avery', 'dispatch', childKey, { assistanceRequestId: q.assistanceRequestId });
    await c.handoff('Maya', 'Ben', 'FIN-1');

    // Ben submits the answer, Maya reviews and approves it.
    const benClaim = await c.act('Ben', 'claim', 'FIN-1');
    const benSub = await c.act('Ben', 'submit', 'FIN-1', {
      expectedAttemptId: benClaim.executionAttemptId,
      result: 'Synthetic Q4 figure is 128 units.',
      evidence: [{ kind: 'note', body: 'Synthetic ledger' }],
    });
    const benTarget = {
      expectedRevisionId: benSub.revisionId,
      expectedRevisionNumber: benSub.revisionNumber,
    };
    const mayaReview = await c.act('Maya', 'review_start', 'FIN-1', benTarget);
    await c.act('Maya', 'review_decide', 'FIN-1', {
      ...benTarget,
      expectedReviewAttemptId: mayaReview.executionAttemptId,
      decision: 'approve',
    });

    // Approved answer arrives on the child ticket once; Ada submits and Avery approves.
    await page.goto(live.url + '/owner/tickets/' + childKey);
    await expect(page.getByText('Synthetic Q4 figure is 128 units.', { exact: true })).toHaveCount(
      1,
    );

    const adaResume = await c.act('Ada', 'claim', childKey);
    const adaSub = await c.act('Ada', 'submit', childKey, {
      expectedAttemptId: adaResume.executionAttemptId,
      result: 'Published draft citing 128 synthetic Q4 units.',
      evidence: [{ kind: 'note', body: 'Approved Finance figure 128' }],
    });
    const adaTarget = {
      expectedRevisionId: adaSub.revisionId,
      expectedRevisionNumber: adaSub.revisionNumber,
    };
    const averyReview = await c.act('Avery', 'review_start', childKey, adaTarget);
    await c.act('Avery', 'review_decide', childKey, {
      ...adaTarget,
      expectedReviewAttemptId: averyReview.executionAttemptId,
      decision: 'approve',
    });

    // Configure a controlled synthetic provider (no paid API calls) for Rowan to submit NS-1.
    await page.goto(live.url);
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await createShared(page, runner);
    await grant(page, 'Rowan');
    await button('New connection').click();
    await page.getByLabel('Connection name').fill('Newsroom Gateway');
    await page.getByLabel('API protocol').selectOption('responses');
    await page.getByLabel('Base URL').fill(runner.url + '/routing/v1');
    await button('Save connection').click();
    await button('Approve Newsroom Gateway').click();
    await expect(page.getByText('Approved', { exact: true })).toBeVisible();
    await button('Model pricing for Newsroom Gateway').click();
    await page.getByLabel('Model ID or alias').fill('synthetic-editor');
    await page.getByLabel('Input price', { exact: true }).fill('1');
    await page.getByLabel('Output price', { exact: true }).fill('2');
    await button('Save custom price').click();
    await expect(page.getByText(/synthetic-editor · manual/)).toBeVisible();
    await runner.script([
      {
        tool: 'ticket_submit',
        input: {
          ticketKey: '$ticketKey',
          operationId: '$operationId',
          expectedAttemptId: '$claimId',
          result: 'Story ready: 128 Q4 units confirmed.',
          evidence: [{ kind: 'note', body: 'Approved child ticket ' + childKey }],
        },
      },
      {
        tool: 'ticket_submit',
        input: {
          ticketKey: '$ticketKey',
          operationId: '$operationId',
          expectedAttemptId: '$claimId',
          result: 'Final story: synthetic Q4 figure confirmed at 128 units.',
          evidence: [{ kind: 'note', body: 'Labeled synthetic' }],
        },
      },
    ]);
    const runnerId = await enrollNative(page, live, runner, 'codex');
    await profile(page, 'Rowan');
    await page.getByLabel('CLI harness').selectOption('codex');
    await approveNative(page, live, runnerId, c.ids.Rowan, 'codex');
    await page.getByLabel('Saved connection').selectOption({ label: 'Newsroom Gateway' });
    await page.getByLabel('Agent key').selectOption({ label: 'Company key · Organization' });
    await page.getByLabel('Model ID').fill('synthetic-editor');
    await page.getByLabel('Enable automation').check();
    await button('Save provider settings').click();
    await expect(page.getByText('Automation enabled', { exact: true })).toBeVisible();
    await expect.poll(async () => (await runner.calls()).length, { timeout: 15000 }).toBe(1);
    const firstCalls = await runner.calls();
    expect(
      firstCalls.every(
        (call) =>
          call.path === '/routing/v1/responses' &&
          call.model === 'synthetic-editor' &&
          call.tools.includes('mcp__hive') &&
          call.keyMatched,
      ),
    ).toBe(true);

    // Owner requests changes in the UI; verify MCP receives feedback; controlled provider resubmits and owner approves.
    await page.goto(live.url + '/owner/tickets/NS-1');
    await expect(page.getByRole('button', { name: 'Start review', exact: true })).toBeEnabled();
    await page.getByRole('button', { name: 'Start review', exact: true }).click();
    await page.getByLabel('Alignment feedback').fill('Clarify that the figure is synthetic.');
    await page.getByRole('button', { name: 'Request changes', exact: true }).click();
    await expect.poll(async () => (await runner.calls()).length, { timeout: 15000 }).toBe(2);
    const allCalls = await runner.calls();
    expect(
      allCalls.every(
        (call) =>
          call.path === '/routing/v1/responses' &&
          call.model === 'synthetic-editor' &&
          call.tools.includes('mcp__hive') &&
          call.keyMatched,
      ),
    ).toBe(true);

    const feedback = await c.tool('Rowan', 'ticket_read', { ticketKey: 'NS-1' });
    expect(JSON.stringify(feedback)).toContain('Clarify that the figure is synthetic.');

    await expect
      .poll(
        async () => JSON.stringify(await c.tool('Rowan', 'ticket_read', { ticketKey: 'NS-1' })),
        { timeout: 15000 },
      )
      .toContain('Final story: synthetic Q4 figure confirmed at 128 units.');

    await page.reload();
    await expect(
      page.getByText('Final story: synthetic Q4 figure confirmed at 128 units.'),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Start review', exact: true }).click();
    await page.getByRole('button', { name: 'Approve', exact: true }).click();
    await expect(page.getByTestId('ticket-state')).toHaveText('Done');
  },
);
