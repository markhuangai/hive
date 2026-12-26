import { expect, inject, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-react';
import {
  readSession,
  readOrganization,
  readAgentCredential,
  request as api,
  mintAgentCredential,
  revokeAgentCredential,
} from './api';
import { Access } from './Access';
import type { Agent } from '../features/agents/agent';
import { z } from 'zod';
import { CatalogSchema } from './providers';
import { readTicket } from './tickets';
import { TicketSchema } from '../features/tickets/ticket';

declare module 'vitest' {
  interface ProvidedContext {
    enrollmentCode: string;
    providerUrl: string;
  }
}

test(
  'React owner access uses real HTTP sessions and credential persistence',
  { timeout: 90_000 },
  async () => {
    const password = '密码密码密码';
    const access = await render(<Access />);
    await expect.element(page.getByRole('heading', { name: 'Enroll owner' })).toBeVisible();
    await page.getByLabelText('Enrollment code').fill(inject('enrollmentCode'));
    await page.getByLabelText('Password', { exact: true }).fill('short');
    await page.getByRole('button', { name: 'Enroll owner', exact: true }).click();
    await expect
      .element(page.getByRole('alert'))
      .toHaveTextContent('Use a password of 12 to 256 UTF-8 bytes.');
    await page.getByLabelText('Password', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Enroll owner', exact: true }).click();
    await expect.element(page.getByRole('heading', { name: 'Sign in to Hive' })).toBeVisible();
    await page.getByLabelText('Password', { exact: true }).fill('Wrong password for test');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect
      .element(page.getByRole('alert'))
      .toHaveTextContent('The password was not accepted.');
    await page.getByLabelText('Password', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByText('Account', { exact: true }).click();
    await expect.element(page.getByRole('heading', { name: 'Your Hive' })).toBeVisible();
    // Sign-in shows the account before the credential read enables Reconnect.
    const reconnect = page.getByRole('button', { name: 'Reconnect' });
    await expect.element(reconnect).toBeEnabled();
    await userEvent.keyboard('{Tab}');
    await expect.element(reconnect).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    await expect.element(page.getByText('Account', { exact: true })).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await page.getByRole('button', { name: 'Create credential' }).click();
    await expect.element(page.getByLabelText('MCP credential', { exact: true })).toBeVisible();
    const token = document.querySelector<HTMLTextAreaElement>('#mcp-credential')?.value;
    expect(token?.length).toBe(43);
    await page.getByRole('button', { name: 'Revoke credential' }).click();
    await expect.element(page.getByRole('button', { name: 'Create credential' })).toBeVisible();
    await page.getByRole('button', { name: 'Reconnect' }).click();
    await expect.element(page.getByRole('status')).toHaveTextContent('State confirmed by Hive.');
    await page.getByText('Account', { exact: true }).click();
    await page.getByRole('button', { name: 'Create company' }).click();
    await expect.element(page.getByLabelText('Company name')).toHaveFocus();
    await page.getByLabelText('Company name').fill('Northstar Studio');
    await page.getByLabelText('Root manager name').fill('Rowan');
    await page.getByRole('button', { name: 'Create company' }).click();
    await expect.element(page.getByRole('heading', { name: 'Rowan’s board' })).toBeVisible();
    await page.getByRole('button', { name: 'Dark theme' }).click();
    await page.getByRole('button', { name: 'Light theme' }).click();
    const talk = page.getByRole('button', { name: 'Talk to Rowan' });
    await talk.click();
    const request = page.getByLabelText('Message to Rowan');
    await request.fill('   ');
    await expect.element(page.getByRole('button', { name: 'Send request' })).toBeDisabled();
    await request.fill('Forecast revenue.');
    await page.getByRole('button', { name: 'Send request' }).click();
    await page.getByRole('link', { name: 'Open NS-1' }).click();
    await expect.element(page.getByRole('tabpanel', { name: 'Overview' })).toBeVisible();
    await expect
      .element(page.getByRole('region', { name: 'Handoff files' }))
      .not.toBeInTheDocument();
    await page.getByRole('tab', { name: 'Conversation' }).click();
    await page.getByLabelText('Reply as Owner').fill('Use last quarter.');
    await page.getByRole('button', { name: 'Send reply' }).click();
    await expect.element(page.getByText('Use last quarter.', { exact: true })).toBeVisible();
    await page.getByRole('tab', { name: 'History', exact: true }).click();
    await expect.element(page.getByText('Owner opened NS-1 in To Do')).toBeVisible();
    await page.getByRole('link', { name: 'Back to Rowan’s board' }).click();
    const preview = page.getByRole('link', { name: /Preview NS-1/ });
    await preview.click();
    await page.getByRole('button', { name: 'Close ticket drawer' }).click();
    await expect.element(preview).toHaveFocus();
    await preview.click();
    await page.getByRole('link', { name: /Full page/ }).click();
    await page.getByRole('link', { name: 'Back to Rowan’s board' }).click();
    await preview.click();
    await page.getByRole('dialog').getByRole('link', { name: 'NS-1', exact: true }).click();
    await page.getByRole('link', { name: 'Back to Rowan’s board' }).click();
    await page.getByRole('link', { name: 'NS-1', exact: true }).click();
    await page.getByRole('link', { name: 'Back to Rowan’s board' }).click();
    await talk.click();
    await page.getByRole('button', { name: 'New request' }).click();
    await page.getByRole('button', { name: /NS-1/ }).click();
    await page.getByRole('button', { name: 'Refresh tickets' }).click();
    await expect.element(page.getByText('Use last quarter.', { exact: true })).toBeVisible();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await expect.element(talk).toHaveFocus();
    const session = await readSession();
    if (session.status !== 'authenticated' || !session.company)
      throw new Error('Expected owner company');
    const first = (await readTicket('NS-1')).messages[0];
    if (!first) throw new Error('Expected opening message');
    const pending = 'hive.pending-ticket:' + session.ownerId + ':' + session.company.id;
    sessionStorage.setItem(
      pending,
      JSON.stringify({
        operationId: first.operationId,
        ticketKey: null,
        body: 'Conflicting retry',
      }),
    );
    await access.unmount();
    await render(<Access />);
    await page.getByRole('button', { name: 'Retry send' }).click();
    await expect.element(page.getByText(/The operation was already used/)).toBeVisible();
    expect(sessionStorage.getItem(pending)).toBeNull();
    expect((await readTicket('NS-1')).messages).toHaveLength(2);
    const settings = page.getByRole('link', { name: 'Settings' });
    await settings.click();
    await exerciseRunnerSettings();
    await page.getByRole('button', { name: 'New connection' }).click();
    await page.getByLabelText('Connection name').fill('Company Claude');
    await page.getByLabelText('Base URL').fill('http://example.org');
    await page.getByRole('button', { name: 'Save connection' }).click();
    await expect.element(page.getByText(/Enter an HTTPS/)).toBeVisible();
    await page.getByLabelText('Base URL').fill(inject('providerUrl') + '/gateway');
    await page.getByRole('combobox', { name: 'Shared key' }).selectOptions('new');
    await page.getByLabelText('Key name').fill('Company key');
    await page.getByLabelText('Provider key value').fill(crypto.randomUUID());
    await page.getByRole('button', { name: 'Save connection' }).click();
    await page.getByRole('button', { name: 'Edit Company Claude' }).click();
    await page.getByLabelText('Connection name').fill('Internal gateway');
    await page.getByRole('button', { name: 'Save connection' }).click();
    await expect.element(page.getByRole('button', { name: 'Edit Internal gateway' })).toBeVisible();
    await page.getByRole('button', { name: 'Approve Internal gateway' }).click();
    await page.getByRole('button', { name: 'Grant Rowan' }).click();
    await expect
      .element(page.getByRole('button', { name: 'Remove grant for Rowan' }))
      .toBeVisible();
    await exerciseModelSettings();
    await page.getByRole('link', { name: 'Agents', exact: true }).click();
    await page.getByRole('link', { name: 'Rowan', exact: true }).click();
    await expect.element(page.getByText('Automation off', { exact: true })).toBeVisible();
    await exerciseToolSettings();
    await page
      .getByRole('combobox', { name: 'Saved connection' })
      .selectOptions('Internal gateway');
    await page
      .getByRole('combobox', { name: 'Agent key' })
      .selectOptions('Company key · Organization');
    await page.getByLabelText('Model ID').fill('model-a');
    await page.getByRole('combobox', { name: 'Thinking level' }).selectOptions('high');
    await page.getByRole('button', { name: 'Save provider settings' }).click();
    await expect.element(page.getByText(/Saved with Company key/)).toBeVisible();
    await page.getByRole('button', { name: 'Add private key' }).click();
    await page.getByLabelText('Key name').fill('Personal');
    await page.getByLabelText('Provider key value').fill(crypto.randomUUID());
    await page.getByRole('button', { name: 'Save key' }).click();
    await page.getByRole('button', { name: 'Approve Internal gateway' }).click();
    await page.getByRole('combobox', { name: 'Agent key' }).selectOptions('Personal · Private');
    await page.getByLabelText('Model ID').fill('model-b');
    await expect.element(page.getByRole('combobox', { name: 'Thinking level' })).toHaveValue('');
    await page.getByRole('button', { name: 'Save provider settings' }).click();
    await expect.element(page.getByText(/Saved with Personal/)).toBeVisible();
    await page.getByRole('button', { name: 'Rotate Personal' }).click();
    await page.getByLabelText('Provider key value').fill(crypto.randomUUID());
    await page.getByRole('button', { name: 'Save key' }).click();
    await expect.element(page.getByText(/Personal · Version 2/)).toBeVisible();
    await page.getByRole('button', { name: 'Revoke Personal' }).click();
    await expect.element(page.getByText(/Personal · Version 2 · Revoked/)).toBeVisible();
    await page.getByLabelText('Responsibilities').fill('Direct the company');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect.element(page.getByText('Changes saved.')).toBeVisible();
    const snapshot = await readOrganization();
    const root = snapshot?.organization.agents.find(
      (agent) => agent.id === snapshot.organization.rootAgentId,
    );
    if (!root) throw new Error('Missing root agent');
    expect(root.responsibilities).toBe('Direct the company');
    const create = page.getByRole('button', { name: 'Create agent credential', exact: true });
    await create.click();
    await expect.element(page.getByLabelText('Agent MCP credential')).toBeVisible();
    const agentToken = document.querySelector<HTMLTextAreaElement>('#agent-mcp-credential')?.value;
    if (!agentToken) throw new Error('Missing agent credential');
    const authorization = 'Bearer ' + agentToken;
    const act = agentActions(authorization);
    const claim = await act('claim', { ticketKey: 'NS-1' });
    await act('NS-1/submit', {
      expectedAttemptId: claim.executionAttemptId,
      result: 'Revenue forecast',
      evidence: [{ kind: 'note', body: 'Revenue from prior quarter' }],
    });
    await page.getByRole('link', { name: 'Reviews' }).click();
    await expect.element(page.getByText('Revenue forecast')).toBeVisible();
    const { ticket: submitted } = await readTicket('NS-1');
    if (submitted.state.status !== 'in-review') throw new Error('Expected a submitted ticket');
    sessionStorage.setItem(
      'hive.review:' + root.companyId + ':NS-1',
      JSON.stringify({
        actor: { kind: 'owner' },
        operationId: crypto.randomUUID(),
        ticketId: submitted.id,
        expectedRevisionId: submitted.state.revisionId,
        expectedRevisionNumber: submitted.state.revisionNumber + 1,
      }),
    );
    await page.getByRole('link', { name: 'NS-1' }).click();
    await page.getByRole('button', { name: 'Start review' }).click();
    await expect.element(page.getByText('Retry the unconfirmed review first.')).toBeVisible();
    await page.getByRole('button', { name: 'Retry unconfirmed review' }).click();
    await expect.element(page.getByText(/Another session changed this review/)).toBeVisible();
    await page.getByRole('button', { name: 'Start review' }).click();
    await page.getByRole('button', { name: 'Approve', exact: true }).click();
    await expect.element(page.getByTestId('ticket-state')).toHaveTextContent('Done');
    const active = await readAgentCredential(root.id);
    if (!active) throw new Error('Missing active agent credential');
    await ownerWorkflow(authorization);
    await page.getByRole('link', { name: 'Teams', exact: true }).click();
    await page.getByRole('link', { name: 'Agents', exact: true }).click();
    sessionStorage.setItem(
      'hive.pending-owner-credential-mint',
      JSON.stringify({ subject: root.id, operationId: active.operationId }),
    );
    window.dispatchEvent(new Event('hive:pending-write'));
    await expect.element(page.getByRole('button', { name: 'Reconnect' })).toBeVisible();
    await page.getByRole('link', { name: 'Rowan', exact: true }).click();
    const revoke = page.getByRole('button', { name: 'Revoke agent credential' });
    await expect.element(revoke).toBeDisabled();
    await page.getByRole('button', { name: 'Reconnect' }).click();
    await expect
      .element(
        page.getByText('Credential creation was confirmed. The secret cannot be shown again.'),
      )
      .toBeVisible();
    await expect.element(revoke).toBeEnabled();
    await expect.element(page.getByLabelText('Agent MCP credential')).not.toBeInTheDocument();
    await exerciseRuntime(root);
    await revoke.click();
    await expect.element(create).toBeEnabled();
    expect(await readAgentCredential(root.id)).toBeNull();
    await page.getByText('Account', { exact: true }).click();
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await expect.element(page.getByRole('heading', { name: 'Sign in to Hive' })).toBeVisible();
  },
);

async function exerciseRunnerSettings() {
  const runners = page.getByRole('region', { name: 'Remote runners' });
  const button = (name: string) => runners.getByRole('button', { name, exact: true });
  await expect.element(runners.getByText('No remote runners yet.')).toBeVisible();
  await runners.getByLabelText('Runner name').fill('Workshop');
  await button('Add runner').click();
  await expect.element(button('Hide credential')).toBeVisible();
  await expect.element(button('Add runner')).toBeDisabled();
  await button('Hide credential').click();
  await expect
    .element(runners.getByRole('textbox', { name: 'Runner credential' }))
    .not.toBeInTheDocument();
  await expect.element(runners.getByText('Waiting for capabilities')).toBeVisible();
  await button('Revoke Workshop').click();
  await expect.element(runners.getByText('Revoked')).toBeVisible();
}

async function exerciseToolSettings() {
  const area = page.getByRole('region', { name: 'Tool permissions' });
  const button = (name: string) => area.getByRole('button', { name, exact: true });
  await expect.element(button('Authorize native runtime')).toBeDisabled();
  await expect.element(area.getByRole('combobox', { name: 'Enrolled runner' })).toBeVisible();
  await expect.element(button('Revoke native runtime')).not.toBeInTheDocument();
}

async function exerciseModelSettings() {
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const id = page.getByLabelText('Model ID or alias');
  await button('Model support for Internal gateway').click();
  await id.fill('model-a');
  await page.getByLabelText('high', { exact: true }).click();
  await button('Save model support').click();
  await expect.element(id).not.toBeInTheDocument();
  await button('Model pricing for Internal gateway').click();
  await id.fill('model-b');
  await page.getByLabelText('Input price', { exact: true }).fill('1');
  await page.getByLabelText('Output price', { exact: true }).fill('2');
  await button('Save custom price').click();
  await expect.element(page.getByText(/model-b · manual/)).toBeVisible();
  await button('New connection').click();
  await page.getByLabelText('Connection name').fill('Pricing');
  await page.getByRole('combobox', { name: 'API protocol' }).selectOptions('responses');
  await page.getByLabelText('Base URL').fill(inject('providerUrl') + '/v1');
  await button('Save connection').click();
  const open = async () => {
    await button('Model pricing for Pricing').click();
    await id.fill('budget-alias');
  };
  await open();
  await page.getByLabelText('Catalog provider ID').fill('vendor');
  await page.getByLabelText('Catalog model ID').fill('actual-model');
  await button('Look up price').click();
  await expect.element(page.getByText(/Preview · vendor/)).toBeVisible();
  await button('Save catalog price').click();
  await expect.element(page.getByText(/budget-alias · models.dev/)).toBeVisible();
  await open();
  await page.getByLabelText('Input price').fill('1.5');
  await page.getByLabelText('Output price').fill('4');
  await page.getByLabelText('Cache read price').fill('0');
  await page.getByLabelText('Cache write price').fill('0.1');
  await page.getByLabelText('Reasoning price').fill('5');
  await button('Save custom price').click();
  await expect.element(page.getByText(/budget-alias · override/)).toBeVisible();
  await open();
  await page.getByLabelText('Catalog model ID').fill('unknown');
  await button('Look up price').click();
  await expect.element(page.getByText(/No catalog price/)).toBeVisible();
  await button('Restore catalog price').click();
  await expect.element(page.getByText(/budget-alias · models.dev/)).toBeVisible();
}

async function exerciseRuntime(root: Agent) {
  const link = (name: string) => page.getByRole('link', { name, exact: true });
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const key = 'hive.operation.' + root.companyId + '/api/providers';
  const { revision: expectedRevision } = await api('/api/providers', CatalogSchema);
  const operationId = crypto.randomUUID();
  await api('/api/providers', z.object({ operationId: z.uuid() }), {
    operationId,
    expectedRevision,
    kind: 'off',
    agentId: root.id,
  });
  sessionStorage.setItem(key, JSON.stringify({ operationId, expectedRevision }));
  await link('Settings').click();
  await button('Check operation').click();
  await expect.element(page.getByText(/Confirmed revision/)).toBeVisible();
  expect(sessionStorage.getItem(key)).toBeNull();
  await link('Agents').click();
  sessionStorage.setItem(
    key,
    JSON.stringify({ operationId: crypto.randomUUID(), expectedRevision: expectedRevision + 1 }),
  );
  await link('Settings').click();
  await button('Check operation').click();
  await expect.element(page.getByText(/Change unconfirmed/)).toBeVisible();
  await button('Cancel if uncommitted').click();
  await expect.element(page.getByText(/Hive cancelled/)).toBeVisible();
  expect(sessionStorage.getItem(key)).toBeNull();
  await link('Board').click();
  await button('Talk to Rowan').click();
  await page.getByLabelText('Message to Rowan').fill('New estimate');
  await button('Send request').click();
  await expect.element(link('Open NS-5')).toBeVisible();
  await link('Open NS-5').click();
  await link('Agents').click();
  await link('Rowan').click();
  await page
    .getByRole('combobox', { name: 'Agent key' })
    .selectOptions('Company key · Organization');
  await button('Look up model support').click();
  await expect.element(page.getByText('Model metadata received.')).toBeVisible();
  await page.getByRole('combobox', { name: 'Thinking level' }).selectOptions('high');
  await page.getByLabelText('Enable automation').click();
  await button('Save provider settings').click();
  await expect.element(page.getByText('Automation enabled')).toBeVisible();
  await page.getByLabelText('Model ID').fill('draft-model');
  await page.getByRole('tab', { name: 'Run history' }).click();
  await button('Refresh runs').click();
  await page.getByRole('tab', { name: 'Overview' }).click();
  const runtime = await api('/api/runtime', z.object({ attempts: z.array(z.unknown()) }));
  expect(runtime.attempts).toHaveLength(0);
  await expect.element(page.getByLabelText('Model ID')).toHaveValue('draft-model');
  await button('Turn automation off').click();
  await expect.element(page.getByText('Automation off', { exact: true })).toBeVisible();
  await expect.element(page.getByText(/Settings changed elsewhere/)).not.toBeInTheDocument();
}

async function ownerWorkflow(authorization: string) {
  const link = (name: string) => page.getByRole('link', { name, exact: true });
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await link('Teams').click();
  await button('New team').click();
  await button('Create team').click();
  await expect.element(page.getByText('Enter a team name.')).toBeVisible();
  await page.getByLabelText('Team name').fill('New studio');
  await page.getByLabelText('Ticket prefix').fill('NS');
  await page.getByLabelText('Agent name').fill('Invalid prefix');
  await button('Create team').click();
  await expect.element(page.getByText(/That ticket prefix is already in use/)).toBeVisible();
  await expect.element(page.getByLabelText('Ticket prefix')).toHaveFocus();
  await button('Cancel').click();
  for (const [name, manager, team] of [
    ['Maya', 'Rowan', 'Finance'],
    ['Ben', 'Maya', ''],
  ] as const) {
    await button(team ? 'New team' : 'Add SME').click();
    if (team) await page.getByLabelText('Team name').fill(team);
    await page.getByLabelText('Agent name').fill(name);
    await page.getByLabelText('Direct manager').selectOptions(manager);
    await page.getByLabelText('Role instructions').fill('Explain the forecast');
    await page.getByLabelText('Responsibilities').fill('Revenue');
    await button(team ? 'Create team' : 'Create SME').click();
    await expect.element(link(name)).toBeVisible();
  }
  await button('Org chart').click();
  const lead = page.getByRole('group', { name: 'Rowan', exact: true });
  await lead.getByRole('button', { name: 'Hide reports (1)' }).click();
  await expect.element(link('Maya')).not.toBeInTheDocument();
  await lead.getByRole('button', { name: 'Show reports (1)' }).click();
  await button('Reporting lines').click();
  await link('Ben').click();
  await page.getByLabelText('Scale', { exact: true }).fill('2');
  await button('Save changes').click();
  await expect.element(page.getByText('Changes saved.')).toBeVisible();
  const snapshot = await readOrganization();
  const maya = snapshot?.organization.agents.find((a) => a.name === 'Maya');
  if (!snapshot || !maya) throw new Error('Missing saved team');
  await link('Board').click();
  await button('Talk to Rowan').click();
  await page.getByLabelText('Message to Rowan').fill('Second forecast');
  await button('Send request').click();
  await expect.element(link('Open NS-2')).toBeVisible();
  const act = agentActions(authorization);
  const ticket = TicketSchema.parse((await act('claim', { ticketKey: 'NS-2' })).ticket);
  if (ticket.state.status !== 'in-progress') throw new Error('Missing claim');
  await act('NS-2/delegate', {
    expectedAttemptId: ticket.state.executionAttemptId,
    expectedRevision: snapshot.organization.orgRevision,
    expectedActivityCount: ticket.activityCount,
    expectedMessageCount: ticket.messageCount,
    recipientId: maya.id,
    title: 'Forecast',
    outcome: 'Revenue',
    context: 'Finance owns revenue',
  });
  await link('Open NS-2').click();
  const tab = (name: string) => page.getByRole('tab', { name, exact: true });
  await tab('Overview').click();
  for (const [key, name] of [
    ['ArrowLeft', 'Run history'],
    ['ArrowRight', 'Overview'],
    ['End', 'Run history'],
    ['Home', 'Overview'],
    ['ArrowRight', 'Conversation'],
    ['ArrowRight', 'History'],
  ] as const) {
    await userEvent.keyboard('{' + key + '}');
    await expect.element(tab(name)).toHaveFocus();
  }
  await expect.element(page.getByText(/Rowan delegated NS-2 to Maya/)).toBeVisible();
  await link('Teams').click();
  await button('Refresh status').click();
  await expect
    .element(
      page
        .getByRole('group', { name: 'Maya', exact: true })
        .getByRole('link', { name: /No active tickets/ }),
    )
    .toBeVisible();

  const issued = await mintAgentCredential(maya.id);
  const mayaAct = agentActions('Bearer ' + issued.token);
  const claim = await mayaAct('claim', { ticketKey: 'NS-2' });
  const { clarificationId } = await mayaAct('NS-2/clarify', {
    expectedAttemptId: claim.executionAttemptId,
    question: 'Use this year?',
    routeKind: 'escalation',
    blocking: true,
  });
  async function direction(action: 'escalate-owner' | 'resolve') {
    const request = await act('NS-2/clarification_claim', { clarificationId });
    await act('NS-2/direction', {
      clarificationId,
      action,
      expectedAttemptId: request.executionAttemptId,
    });
  }
  await direction('escalate-owner');
  await link('Maya').click();
  await link('View work on board').click();
  await link('NS-2').click();
  await link('Owner thread NS-3').click();
  await button('Return to NS-2').click();
  await tab('History').click();
  await link('Owner thread NS-3').click();
  await tab('Conversation').click();
  await page.getByLabelText('Reply as Owner').fill('Use 2026.');
  await button('Send reply').click();
  await expect.element(page.getByText('Use 2026.', { exact: true })).toBeVisible();
  await direction('resolve');
  await tab('Overview').click();
  await button('Return to NS-2').click();
  await tab('History').click();
  await expect.element(page.getByText(/Owner reply via NS-3/)).toBeVisible();
  await tab('Overview').click();
  const resumed = await mayaAct('claim', { ticketKey: 'NS-2' });
  await mayaAct('NS-2/question', {
    expectedAttemptId: resumed.executionAttemptId,
    targetAgentId: snapshot.organization.rootAgentId,
    questionPrompt: 'Which region?',
    blocking: true,
  });
  await button('Refresh tickets').click();
  await link('Blocking Question NS-4').click();
  await link('Parent NS-2').click();
  await link('Question NS-4').click();
  const asked = await act('claim', { ticketKey: 'NS-4' });
  await act('NS-4/submit', {
    expectedAttemptId: asked.executionAttemptId,
    result: 'North region only',
  });
  await button('Refresh tickets').click();
  await button('Start review').click();
  await page.getByLabelText('Alignment feedback').fill('Include the year.');
  await button('Request changes').click();
  await expect.element(page.getByTestId('ticket-state')).toHaveTextContent('To Do');
  const revised = await act('claim', { ticketKey: 'NS-4' });
  await act('NS-4/submit', {
    expectedAttemptId: revised.executionAttemptId,
    result: 'North region in 2026',
  });
  await button('Refresh tickets').click();
  await button('Start review').click();
  await button('Approve').click();
  await expect.element(page.getByTestId('ticket-state')).toHaveTextContent('Done');
  await link('Parent NS-2').click();
  await expect
    .element(
      page.getByRole('region', { name: 'Delivered answers' }).getByText('North region in 2026'),
    )
    .toBeVisible();
  await expect
    .element(page.getByText('North region only', { exact: true }))
    .not.toBeInTheDocument();
  await link('Answer from NS-4').click();
  await expect.element(page.getByTestId('ticket-state')).toHaveTextContent('Done');
  await revokeAgentCredential(maya.id, issued.id);
}

function agentActions(authorization: string) {
  return async function act(path: string, input: Record<string, unknown>) {
    const operationId = crypto.randomUUID();
    const response = await fetch('/api/tickets/' + path, {
      method: 'POST',
      credentials: 'omit',
      headers: {
        authorization,
        'content-type': 'application/json',
        'x-operation-id': operationId,
      },
      body: JSON.stringify({ ...input, operationId }),
    });
    expect(response.status).toBe(200);
    return (await response.json()) as Record<string, unknown>;
  };
}
