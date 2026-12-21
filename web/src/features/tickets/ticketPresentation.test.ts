import { AgentSchema } from '../agents/agent';
import { expect, test } from 'vitest';
import {
  TicketActivitySchema,
  TicketBlockerSchema,
  TicketSchema,
  type TicketDetail,
} from './ticket';
import {
  buildRelaySteps,
  deriveTicketHeadline,
  shouldCollapseOpeningRequest,
  formatElapsedDuration,
  formatByteCount,
  shortenDigest,
} from './ticketPresentation';

const at = '2026-12-14T09:00:00.000Z';
const owner = { kind: 'owner' };
const agent = { kind: 'agent', agentId: 'agent-a' };
const secondAgent = { kind: 'agent', agentId: 'agent-b' };
const agents = [
  { id: agent.agentId, name: 'Maya' },
  { id: secondAgent.agentId, name: 'Rowan' },
].map((profile) =>
  AgentSchema.parse({
    ...profile,
    companyId: 'company-1',
    kind: 'manager',
    managerId: null,
    role: '',
    responsibilities: '',
    createdAt: at,
  }),
);
const ticket = TicketSchema.parse({
  id: 'ticket-1',
  key: 'NS-1',
  number: 1,
  boardId: 'board-1',
  companyId: 'company-1',
  kind: 'work',
  state: { status: 'todo' },
  requester: owner,
  assigneeAgentId: agent.agentId,
  nextActor: agent,
  openingMessageId: 'msg-1',
  openingMessage: 'Send the report',
  messageCount: 1,
  activityCount: 1,
  originalReadyAt: at,
  createdAt: at,
  updatedAt: at,
});
const review = {
  status: 'in-review',
  revisionId: 'rev-2',
  revisionNumber: 2,
  submittedAt: at,
  reviewPhase: 'queued',
  reviewer: owner,
};
const waiting = { status: 'waiting', waitingSince: at, resumeTo: 'todo' };
function steps(
  state: unknown,
  events: object[] = [],
  waits: string[] = [],
  extra: Partial<TicketDetail> = {},
) {
  return buildRelaySteps(
    {
      ticket: TicketSchema.parse({ ...ticket, state }),
      messages: [],
      activities: events.map((event, i) =>
        TicketActivitySchema.parse({
          id: 'activity-' + String(i),
          ticketId: ticket.id,
          sequence: i + 1,
          operationId: 'op',
          at,
          actor: agent,
          ...event,
        }),
      ),
      blockers: waits.map((key) =>
        TicketBlockerSchema.parse({
          id: 'blocker-' + key,
          ticketId: ticket.id,
          companyId: ticket.companyId,
          kind: 'child',
          childTicketKey: key,
          createdAt: at,
          status: 'open',
        }),
      ),
      ...extra,
    },
    agents,
  );
}
test('headlines and disclosure respect source lines, length and other content', () => {
  expect(deriveTicketHeadline(ticket)).toBe('Send the report');
  expect(deriveTicketHeadline({ ...ticket, openingMessage: ' \n  Review this  \nBody' })).toBe(
    'Review this',
  );
  expect(deriveTicketHeadline({ ...ticket, brief: { title: 'Brief', outcome: 'Outcome' } })).toBe(
    'Brief',
  );
  for (const text of ['x'.repeat(280), 'a\nb\nc\nd'])
    expect(shouldCollapseOpeningRequest(text, true)).toBe(false);
  for (const text of ['x'.repeat(281), 'a\nb\nc\nd\ne']) {
    expect(shouldCollapseOpeningRequest(text, true)).toBe(true);
    expect(shouldCollapseOpeningRequest(text, false)).toBe(false);
  }
});
test('relay keeps the latest claim and distinguishes independent work from simultaneous blockers', () => {
  expect(steps(ticket.state).map((s) => s.label)).toEqual(['Opened', 'To Do']);
  const claim = { kind: 'ticket-claimed', fromStatus: 'todo', toStatus: 'in-progress' };
  const active = {
    status: 'in-progress',
    claimedAt: at,
    claimedByAgentId: agent.agentId,
    executionAttemptId: 'activity-1',
  };
  expect(steps(active, [claim, claim]).map((s) => s.label)).toEqual(['Opened', 'Claimed']);
  expect(steps(active).at(-1)).toEqual(steps(active, [claim]).at(-1));
  expect(steps(waiting, [claim], ['NS-2', 'NS-3']).at(-1)?.detail).toBe('2 open blockers');
  const approved = {
    kind: 'ticket-child-approved',
    childTicketKey: 'NS-2',
    revisionNumber: 2,
    toStatus: 'waiting',
  };
  expect(steps(waiting, [claim, approved], ['NS-3']).at(-1)?.detail).toBe('1 open blocker');
  const released = { ...approved, toStatus: 'todo' };
  expect(steps(ticket.state).map((s) => s.detail)).toEqual(['Owner', 'Maya']);
  const reclaim = { ...claim, actor: secondAgent };
  const resumed = { ...active, claimedByAgentId: secondAgent.agentId };
  expect(steps(resumed, [claim, reclaim]).map((s) => s.detail)).toEqual(['Owner', 'Rowan']);
  expect(steps(review, [claim, released, reclaim]).map((s) => s.detail)).toEqual([
    'Owner',
    'Done · Revision 2',
    'Rowan',
    'Revision 2 · Queued',
  ]);
  expect(steps(active, [claim, released, claim]).map((s) => s.label)).toEqual([
    'Opened',
    'Child NS-2',
    'Claimed',
  ]);
  expect(steps(review, [claim, released, claim]).map((s) => s.label)).toEqual([
    'Opened',
    'Claimed',
    'Child NS-2',
    'Owner review',
  ]);
  expect(steps(ticket.state, [approved]).at(-1)?.label).toBe('To Do');
  expect(
    steps(active, [claim], [], {
      children: [
        {
          ticket,
          origin: {
            parentId: ticket.id,
            receivingBoardId: ticket.boardId,
            firstManagerId: ticket.assigneeAgentId,
          },
        },
      ],
    }).map((s) => s.label),
  ).toEqual(['Opened', 'Claimed']);
});
test('changes, rerouting, requeue and completion use the current review only', () => {
  const change = {
    kind: 'ticket-changes-requested',
    actor: owner,
    revisionId: 'rev-1',
    revisionNumber: 1,
    toBoardId: ticket.boardId,
    toStatus: 'todo',
  };
  expect(steps(ticket.state, [change]).at(-1)?.label).toBe('Changes requested');
  const submit = {
    kind: 'ticket-submitted',
    reviewer: agent,
    revisionId: 'rev-2',
    revisionNumber: 2,
    evidenceCount: 0,
    fromStatus: 'in-progress',
    toStatus: 'in-review',
  };
  const reroute = {
    kind: 'ticket-review-rerouted',
    revisionNumber: 2,
    revisionId: 'rev-2',
    previousReviewer: agent,
    newReviewer: owner,
    paused: false,
  };
  const events = [change, submit, reroute];
  const queued = steps(review, events, [], {
    publicReview: {
      reviewStatus: 'queued',
      revisionNumber: 2,
      submittedAt: at,
      reviewer: { kind: 'owner' },
      queuePosition: 3,
    },
  });
  expect(queued.map((s) => s.label)).toEqual(['Opened', 'Submitted', 'Owner review']);
  expect(queued[1]?.detail).toBe('Revision 2 · Maya');
  expect(queued.at(-1)?.detail).toBe('Revision 2 · Queued #3');
  expect(
    steps(
      {
        ...review,
        reviewPhase: 'active',
        reviewClaimedAt: at,
        reviewClaimedBy: owner,
        reviewAttemptId: 'activity-3',
      },
      events,
    ).at(-1)?.detail,
  ).toBe('Revision 2 · Active');
  expect(
    steps(
      { ...waiting, resumeTo: 'in-review', pausedRevisionId: 'rev-2', pausedRevisionNumber: 2 },
      events,
      ['NS-2'],
    ).at(-1)?.label,
  ).toBe('Waiting');
  expect(steps(review, events).at(-1)?.detail).toBe('Revision 2 · Queued');
  expect(
    steps(
      { status: 'done', completedAt: at, approvedBy: owner, approvedRevisionNumber: 2 },
      events,
    ).at(-1),
  ).toMatchObject({ label: 'Approved', detail: 'Owner' });
});
test('public timestamps and receipts use stable compact units', () => {
  expect(formatElapsedDuration('invalid', at)).toBe('—');
  expect(formatElapsedDuration(at, at)).toBe('< 1m');
  expect(formatElapsedDuration(at, '2026-12-14T09:00:59.000Z')).toBe('< 1m');
  expect(formatElapsedDuration(at, '2026-12-14T09:05:13.000Z')).toBe('5m 13s');
  expect(formatElapsedDuration(at, '2026-12-14T11:14:00.000Z')).toBe('2h 14m');
  expect(formatByteCount(0)).toBe('0 bytes');
  expect(formatByteCount(1)).toBe('1 byte');
  expect(formatByteCount(1723)).toBe('1,723 bytes');
  expect(shortenDigest('1234567890abcdef'.repeat(4))).toBe('12345678…90abcdef');
});
