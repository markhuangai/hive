import { expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-react';
import { newAgentId } from '../features/agents/agent';
import { newCompanyId } from '../features/organization/company';
import { newBoardId } from '../features/tickets/board';
import { TicketCard } from '../features/tickets/TicketCard';
import { useAgentWork } from './agentWork';

test('show the authoritative next action and diagnose it without duplicate Manual controls', async () => {
  const agentId = newAgentId(),
    companyId = newCompanyId(),
    boardId = newBoardId();
  const at = '2026-12-18T00:00:00.000Z';
  const base = {
    companyId,
    boardId,
    kind: 'work',
    requester: { kind: 'owner' },
    assigneeAgentId: agentId,
    nextActor: { kind: 'agent', agentId },
    state: { status: 'todo' },
    messageCount: 1,
    activityCount: 1,
    originalReadyAt: at,
    createdAt: at,
    updatedAt: at,
    actionKind: 'assignment',
  };
  const older = {
    ...base,
    id: 'ticket-older',
    key: 'NS-1',
    number: 1,
    actionId: 'action-1',
    openingMessageId: 'msg-1',
    openingMessage: 'Older action',
  };
  const readiness = {
    status: 'runner-affinity',
    requiredRunner: 'Claude Code',
    message: 'Waiting for the assigned runner.',
    nextAction: 'connect-assigned-runner',
  };
  const exact = {
    ...base,
    id: 'ticket-exact',
    key: 'NS-2',
    number: 2,
    actionId: 'action-2',
    openingMessageId: 'msg-2',
    openingMessage: 'Selected action',
    readiness,
  };
  const start = {
    occurrence: '3'.repeat(32),
    expectedClaimId: null,
    expectedGeneration: 0,
    expectedModeRevision: 1,
    selected: false,
    selectable: true,
  };
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation((uri, request) =>
    uri === '/api/tickets/work/' + agentId && request?.method === 'GET'
      ? Promise.resolve(
          Response.json({
            target: 2,
            active: 0,
            draining: false,
            startMode: 'manual',
            startModeRevision: 1,
            queue: [older, exact],
            next: exact,
            now: [],
            waiting: [],
            manual: [
              { ...older, start },
              { ...exact, start: { ...start, occurrence: '4'.repeat(32), selected: true } },
            ],
          }),
        )
      : Promise.reject(new Error('Unexpected request')),
  );
  try {
    function BoardCards() {
      const work = useAgentWork(agentId);
      return (
        <>
          {work.tickets.map((ticket) => (
            <TicketCard
              key={ticket.id}
              ticket={ticket}
              agents={[]}
              workspaceKind="owner"
              selected={false}
              onOpenTicket={() => {}}
              onSelectTicket={() => {}}
            >
              {work.actions(ticket)}
            </TicketCard>
          ))}
        </>
      );
    }
    const view = await render(<BoardCards />);
    const next = page.getByRole('article').filter({ hasText: 'NS-2' });
    await expect.element(next.getByText('Next ·')).toBeVisible();
    await expect
      .element(next.getByText(/Connect the runner assigned to this agent/u))
      .toBeVisible();
    await expect.element(next.getByRole('button', { name: /^Start/u })).not.toBeInTheDocument();
    await expect
      .element(page.getByRole('button', { name: 'Start NS-1', exact: true }))
      .toBeEnabled();
    expect(page.getByRole('article').elements()).toHaveLength(2);
    await view.unmount();
  } finally {
    fetch.mockRestore();
  }
});
