import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Page } from '@playwright/test';
import { expect, type LiveService } from './service';

const record = z.record(z.string(), z.unknown());
export const ticketResult = z.object({
  ticket: z.object({
    key: z.string(),
    activityCount: z.number(),
    messageCount: z.number(),
    state: z.object({
      executionAttemptId: z.string().optional(),
      revisionId: z.string().optional(),
      revisionNumber: z.number().optional(),
      reviewAttemptId: z.string().optional(),
    }),
  }),
});
export async function company(page: Page, live: LiveService, portalPassword?: string) {
  const teams = await companyWithTeams(page, live, portalPassword);
  await teams.post('tickets', { body: 'Quote request' });
  return teams;
}
export async function companyWithTeams(page: Page, live: LiveService, portalPassword?: string) {
  const password = portalPassword ?? randomUUID();
  await page.goto(live.url);
  if (!portalPassword) {
    await page.getByLabel('Enrollment code').fill(live.code());
    await page.getByLabel('Password', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Enroll owner' }).click();
  }
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeEnabled();
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  async function post(path: string, input: Record<string, unknown>) {
    const operationId = randomUUID();
    const response = await page.request.post(live.url + '/api/' + path, {
      headers: { Origin: live.url, 'x-operation-id': operationId },
      data: path === 'organization' ? input : { ...input, operationId },
    });
    expect(response.status(), path).toBe(200);
    return record.parse(await response.json());
  }
  await expect(page.getByLabel('Company name')).toBeVisible();
  const setup = await post('company', {
    companyName: 'Northstar Studio',
    rootManagerName: 'Rowan',
  });
  const root = z.object({ rootAgentId: z.string() }).parse(setup.organization);
  const ids = {
    Rowan: root.rootAgentId,
    Maya: 'agent-' + randomUUID(),
    Ben: 'agent-' + randomUUID(),
    Avery: 'agent-' + randomUUID(),
    Ada: 'agent-' + randomUUID(),
  };
  let revision = 0;
  for (const [name, manager, team, prefix] of [
    ['Maya', 'Rowan', 'Finance', 'FIN'],
    ['Avery', 'Rowan', 'Sales', 'SAL'],
    ['Ben', 'Maya', '', ''],
    ['Ada', 'Avery', '', ''],
  ] as const) {
    await post('organization', {
      expectedRevision: revision++,
      change: {
        name,
        agentId: ids[name],
        managerId: ids[manager],
        role: '',
        responsibilities: 'Forecast',
        ...(team
          ? { kind: 'team', teamName: team, prefix }
          : { kind: 'sme', scale: name === 'Ben' ? 2 : 1 }),
      },
    });
  }
  type Name = keyof typeof ids;
  const tokens = new Map<Name, string>();
  for (const name of Object.keys(ids) as Name[])
    tokens.set(
      name,
      z.string().parse((await post('agent-credential', { agentId: ids[name] })).token),
    );
  async function tool(name: Name, action: string, input: Record<string, unknown> = {}) {
    const client = new Client({ name: 'handoffs', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL('/mcp', live.url), {
        requestInit: { headers: { Authorization: 'Bearer ' + String(tokens.get(name)) } },
      }),
    );
    try {
      return record.parse(
        (await client.callTool({ name: action, arguments: input })).structuredContent,
      );
    } finally {
      await client.close();
    }
  }
  const act = (name: Name, action: string, key: string, args: Record<string, unknown> = {}) =>
    tool(name, 'ticket_' + action, { ticketKey: key, operationId: randomUUID(), ...args });
  async function handoff(name: Name, to: Name, key = 'NS-1') {
    const { ticket } = ticketResult.parse(await act(name, 'claim', key));
    const directory = await tool(name, 'directory');
    const reports = z
      .array(
        z.object({
          id: z.string(),
          managerId: z.string().nullable(),
          responsibilities: z.string(),
        }),
      )
      .parse(directory.colleagues);
    expect(reports.find((r) => r.id === ids[to])).toMatchObject({
      managerId: ids[name],
      responsibilities: 'Forecast',
    });
    return act(name, 'delegate', key, {
      expectedRevision: z.number().parse(directory.orgRevision),
      expectedActivityCount: ticket.activityCount,
      expectedMessageCount: ticket.messageCount,
      expectedAttemptId: ticket.state.executionAttemptId,
      recipientId: ids[to],
      title: 'Quote',
      outcome: 'Calculate cost',
      context: 'Forecast experience',
    });
  }
  return { post, tool, act, handoff, ids, tokens };
}
