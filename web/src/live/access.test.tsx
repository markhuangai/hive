import { expect, inject, test } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-react';
import { readOrganization, readAgentCredential } from './api';
import { Access } from './Access';

declare module 'vitest' {
  interface ProvidedContext {
    enrollmentCode: string;
  }
}

test('React owner access uses real HTTP sessions and credential persistence', async () => {
  const password = '密码密码密码';
  await render(<Access />);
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
  await expect.element(page.getByRole('alert')).toHaveTextContent('The password was not accepted.');
  await page.getByLabelText('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect.element(page.getByRole('heading', { name: 'Your Hive' })).toBeVisible();
  await page.getByRole('button', { name: 'Create credential' }).click();
  await expect.element(page.getByLabelText('MCP credential', { exact: true })).toBeVisible();
  const token = document.querySelector<HTMLTextAreaElement>('#mcp-credential')?.value;
  expect(token?.length).toBe(43);
  await page.getByRole('button', { name: 'Revoke credential' }).click();
  await expect.element(page.getByRole('button', { name: 'Create credential' })).toBeVisible();
  await page.getByRole('button', { name: 'Reconnect' }).click();
  await expect.element(page.getByRole('status')).toHaveTextContent('State confirmed by Hive.');
  await page.getByLabelText('Company name').fill('Northstar Studio');
  await page.getByLabelText('Root manager name').fill('Rowan');
  await page.getByRole('button', { name: 'Create company' }).click();
  await expect.element(page.getByRole('heading', { name: 'Rowan’s board' })).toBeVisible();
  const talk = page.getByRole('button', { name: 'Talk to Rowan' });
  await talk.click();
  const request = page.getByLabelText('Message to Rowan');
  await request.fill('   ');
  await expect.element(page.getByRole('button', { name: 'Send request' })).toBeDisabled();
  await request.fill('Forecast revenue.');
  await page.getByRole('button', { name: 'Send request' }).click();
  await page.getByRole('link', { name: 'Open NS-1' }).click();
  await page.getByRole('tab', { name: 'Conversation' }).click();
  await page.getByLabelText('Reply as Owner').fill('Use last quarter.');
  await page.getByRole('button', { name: 'Send reply' }).click();
  await expect.element(page.getByText('Use last quarter.', { exact: true })).toBeVisible();
  await page.getByRole('tab', { name: 'History' }).click();
  await expect.element(page.getByText('Owner opened NS-1 in To Do')).toBeVisible();
  await page.getByRole('link', { name: 'Back to Rowan’s board' }).click();
  const preview = page.getByRole('link', { name: /Preview NS-1/ });
  await preview.click();
  await page.getByRole('button', { name: 'Close ticket drawer' }).click();
  await expect.element(preview).toHaveFocus();
  await talk.click();
  await page.getByRole('button', { name: /NS-1/ }).click();
  await page.getByRole('button', { name: 'Refresh tickets' }).click();
  await expect.element(page.getByText('Use last quarter.', { exact: true })).toBeVisible();
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await expect.element(talk).toHaveFocus();
  await page.getByRole('link', { name: 'Agents', exact: true }).click();
  await page.getByRole('link', { name: 'Rowan', exact: true }).click();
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
  async function act(path: string, input: Record<string, unknown>) {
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
  }
  const claim = await act('claim', { ticketKey: 'NS-1' });
  await act('NS-1/submit', {
    expectedAttemptId: claim.executionAttemptId,
    result: 'Revenue forecast',
    evidence: [{ kind: 'note', body: 'Revenue from prior quarter' }],
  });
  await page.getByRole('link', { name: 'Reviews' }).click();
  await expect.element(page.getByText('Revenue forecast')).toBeVisible();
  await page.getByRole('link', { name: 'NS-1' }).click();
  await page.getByRole('button', { name: 'Start review' }).click();
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect.element(page.getByTestId('ticket-state')).toHaveTextContent('Done');
  const active = await readAgentCredential(root.id);
  if (!active) throw new Error('Missing active agent credential');
  await page.getByRole('link', { name: 'Teams', exact: true }).click();
  await page.getByRole('link', { name: 'Agents', exact: true }).click();
  sessionStorage.setItem(
    'hive.pending-owner-credential-mint',
    JSON.stringify({ subject: root.id, operationId: active.operationId }),
  );
  await page.getByRole('link', { name: 'Rowan', exact: true }).click();
  const revoke = page.getByRole('button', { name: 'Revoke agent credential' });
  await expect.element(revoke).toBeDisabled();
  await page.getByRole('button', { name: 'Reconnect' }).click();
  await expect
    .element(page.getByText('Credential creation was confirmed. The secret cannot be shown again.'))
    .toBeVisible();
  await expect.element(revoke).toBeEnabled();
  await expect.element(page.getByLabelText('Agent MCP credential')).not.toBeInTheDocument();
  await revoke.click();
  await expect.element(create).toBeEnabled();
  expect(await readAgentCredential(root.id)).toBeNull();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect.element(page.getByRole('heading', { name: 'Sign in to Hive' })).toBeVisible();
});
