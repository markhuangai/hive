import { afterEach, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-react';
import { readTicket } from '../../live/tickets';
import { newAgentId } from '../agents/agent';
import { newCompanyId } from '../organization/company';
import { newBoardId, deriveTicketPrefix } from './board';
import { TicketDetail } from './TicketDetail';
import type { Actor } from './ticket';
import '../../styles.css';

const at = '2026-12-18T12:00:00.000Z';
const owner = { kind: 'owner' } as const;
const company = { id: newCompanyId(), name: 'North Star', createdAt: at };
const rootAgent = {
  id: newAgentId(),
  companyId: company.id,
  kind: 'manager' as const,
  managerId: null,
  name: 'Rowan',
  role: '',
  responsibilities: '',
  createdAt: at,
};
const board = {
  id: newBoardId(),
  companyId: company.id,
  ownerAgentId: rootAgent.id,
  teamName: company.name,
  prefix: deriveTicketPrefix(company.name),
  createdAt: at,
};
const agent = { kind: 'agent', agentId: rootAgent.id } as const;
const title = 'Review the change to the operating forecast';
const prompt = title + '\n\n' + 'Compare both estimates. '.repeat(18) + 'Include the assumptions.';
const ticket = {
  id: 'ticket-root',
  key: 'NS-1',
  number: 1,
  boardId: board.id,
  companyId: company.id,
  kind: 'work',
  state: {
    status: 'in-review',
    reviewer: owner,
    revisionId: 'rev-one',
    revisionNumber: 1,
    submittedAt: at,
    reviewPhase: 'queued',
  },
  requester: owner,
  assigneeAgentId: rootAgent.id,
  nextActor: owner,
  openingMessageId: 'msg-one',
  openingMessage: prompt,
  messageCount: 1,
  activityCount: 1,
  originalReadyAt: at,
  createdAt: at,
  updatedAt: at,
};
const file = {
  id: crypto.randomUUID(),
  name: 'news-post.md',
  size: 1723,
  digest: 'abc12345'.repeat(8),
};
const child = {
  ticket: {
    ...ticket,
    id: 'ticket-child',
    key: 'NS-2',
    number: 2,
    state: {
      status: 'done',
      approvedBy: owner,
      completedAt: at,
      approvedRevisionNumber: 2,
      approvedRevisionId: 'rev-two',
    },
  },
  origin: { parentId: ticket.id, receivingBoardId: board.id, firstManagerId: rootAgent.id },
};
const revision = {
  id: 'rev-one',
  ticketId: ticket.id,
  revision: 1,
  kind: 'work',
  submittedByAgentId: rootAgent.id,
  submittedAt: at,
  executionAttemptId: 'activity-claim',
  result: 'Quarterly forecast',
  evidence: [{ kind: 'note', id: 'ev-note', body: 'Private worksheet' }],
  reviewer: owner,
  reviewStatus: 'queued',
  operationId: 'submit',
};
const source = {
  ticket,
  publicReview: {
    revisionNumber: 1,
    reviewStatus: 'queued',
    reviewer: owner,
    submittedAt: at,
    queuePosition: 1,
  },
  messages: [
    {
      id: 'msg-one',
      ticketId: ticket.id,
      sequence: 1,
      actor: owner,
      body: prompt,
      createdAt: at,
      operationId: 'open',
    },
  ],
  activities: [
    {
      id: 'activity-open',
      ticketId: ticket.id,
      sequence: 1,
      at,
      operationId: 'open',
      kind: 'ticket-created',
      actor: owner,
      toStatus: 'todo',
    },
  ],
  assistanceRequests: [],
  deliveries: [],
  revisions: [revision],
  blockers: [],
  clarifications: [],
  children: [{ ...child, approvedWork: { result: 'Finished', attachments: [file] } }],
};
function http(data: unknown) {
  const paths: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation((uri) => {
    paths.push(uri instanceof Request ? uri.url : uri.toString());
    switch (uri) {
      case '/api/tickets/NS-1':
        return Promise.resolve(Response.json(data));
      case '/api/tool-policy':
        return Promise.resolve(
          Response.json({ revision: 1, authorizations: [], blockedTickets: [] }),
        );
      case '/api/tickets/NS-1/attachments':
        return Promise.resolve(Response.json({ attachments: [] }));
      case '/api/runtime?ticketKey=NS-1':
        return Promise.resolve(
          Response.json({ paused: false, runnerAvailable: false, toolCalls: [], attempts: [] }),
        );
      default:
        return Promise.reject(new Error('Unexpected request'));
    }
  });
  return paths;
}
afterEach(() => {
  vi.restoreAllMocks();
});
async function view(activeActor: Actor = owner, { drawer = false, hostedRoot = false } = {}) {
  const props = {
    hostedRoot,
    workspace: { company, board, rootAgent },
    workspaceKind: 'owner' as const,
    selection: { board, manager: rootAgent },
    organization: {
      companyId: company.id,
      rootAgentId: rootAgent.id,
      boardId: board.id,
      orgRevision: 1,
      agents: [rootAgent],
      boards: [board],
      prefixes: [{ boardId: board.id, prefix: board.prefix, issuedAt: at }],
    },
    detail: await readTicket('NS-1'),
    activeActor,
    actionError: null,
    reviewBusy: false,
    onOpenLinkedTicket: vi.fn(),
    onStartReview: vi.fn(),
    onDecideReview: vi.fn(),
    composer: <span>Reply</span>,
  };
  return render(
    drawer ? (
      <TicketDetail {...props} variant="drawer" onCloseDrawer={vi.fn()} onOpenFullPage={vi.fn()} />
    ) : (
      <TicketDetail {...props} variant="page" onBackToBoard={vi.fn()} />
    ),
  );
}
const button = (name: string) => page.getByRole('button', { name, exact: true });
const tab = (name: string) => page.getByRole('tab', { name, exact: true });
test('a retained company ticket leads back to Tickets in the hosted workspace', async () => {
  http(source);
  await view(owner, { hostedRoot: true });
  await expect.element(page.getByTestId('ticket-board')).toHaveTextContent('Tickets');
  await expect
    .element(page.getByRole('link', { name: 'Back to Tickets' }))
    .toHaveAttribute('href', '/owner/tickets');
});

test('only the opening bold phrase is accented, and untrusted Markdown stays inert', async () => {
  const result = [
    '**Opening.** A **second** phrase.',
    'Earlier text **later emphasis**.',
    '**Another paragraph.** See [the report][source].',
    '[unsafe](javascript:alert(1)) [relative](/admin) [credentials](https://user@example.org)',
    '![Remote chart](https://example.org/chart.png)',
    '<img src="/tracking.png" onerror="alert(1)">',
    '[source]: https://example.org/report',
  ].join('\n\n');
  http({ ...source, revisions: [{ ...revision, result }] });
  await view();
  const review = page.getByRole('region', { name: 'Submissions and review' });
  const link = review.getByRole('link', { name: 'the report' });
  await expect.element(link).toHaveAttribute('href', 'https://example.org/report');
  await expect.element(link).toHaveAttribute('rel', 'noopener noreferrer');
  await expect.element(link).toHaveAttribute('target', '_blank');
  expect(review.element().querySelectorAll('a')).toHaveLength(1);
  expect(review.element().querySelector('img')).toBeNull();
  await expect.element(review).toMatchTextContent('unsafe relative credentials');
  await expect.element(review).toMatchTextContent('Remote chart');
  await expect.element(review).toMatchTextContent('<img src="/tracking.png" onerror="alert(1)">');
  const color = (label: string) =>
    getComputedStyle(review.getByText(label, { exact: true }).element()).color;
  expect(color('Opening.')).toBe(color('the report'));
  for (const label of ['second', 'later emphasis', 'Another paragraph.']) {
    expect(color(label)).toBe(getComputedStyle(review.element()).color);
  }
});

test('Overview prioritizes the decision, displays the approved receipt and loads runs only on demand', async () => {
  const paths = http(source);
  await view();
  await expect.element(page.getByRole('heading', { level: 1 })).toHaveTextContent(title);
  await expect.element(page.getByText('No ticket restriction')).toBeVisible();
  expect(
    document.querySelector('[aria-label="Submissions and review"]')?.getBoundingClientRect().top,
  ).toBeLessThan(button('Show full request').element().getBoundingClientRect().top);
  await expect.element(button('Show full request')).toHaveAttribute('aria-expanded', 'false');
  await button('Show full request').click();
  await expect.element(page.getByText(/Include the assumptions/)).toBeVisible();
  await button('Hide full request').click();
  const related = page.getByRole('region', { name: 'Related tickets' });
  for (const text of [
    'Child deliverable NS-2',
    'Done',
    'Revision 2',
    'news-post.md',
    '1,723 bytes',
    'abc12345',
  ])
    await expect.element(related).toMatchTextContent(text);
  expect(paths.some((p) => p.includes('/NS-2/'))).toBe(false);
  expect(paths.filter((p) => p.startsWith('/api/runtime'))).toHaveLength(0);
  await button('View run history').click();
  await expect.element(tab('Run history')).toHaveFocus();
  expect(paths.filter((p) => p.startsWith('/api/runtime'))).toEqual([
    '/api/runtime?ticketKey=NS-1',
  ]);
  await tab('Overview').click();
  await expect.element(button('Show full request')).toBeVisible();
});
test('the drawer opens on Conversation and keeps one inline review action in Overview', async () => {
  http(source);
  await view(owner, { drawer: true });
  await expect.element(tab('Conversation')).toHaveAttribute('aria-selected', 'true');
  await expect.element(page.getByTestId('ticket-id')).toHaveFocus();
  await expect.element(page.getByRole('heading', { name: title })).toBeVisible();
  await tab('Overview').click();
  await expect
    .element(
      page
        .getByRole('region', { name: 'Submissions and review' })
        .getByRole('button', { name: 'Start review' }),
    )
    .toBeEnabled();
  await expect.element(button('Show full request')).toBeVisible();
  await expect.element(page.getByText('news-post.md')).toBeVisible();
  await expect.element(button('View run history')).not.toBeInTheDocument();
});
test.each([
  { openingMessage: 'Short request' },
  { openingMessage: prompt },
  { openingMessage: prompt, brief: { title: 'Review forecast', outcome: 'Explain the estimates' } },
])('a standalone request stays readable without a toggle', async ({ openingMessage, brief }) => {
  http({
    ...source,
    ticket: { ...ticket, openingMessage, brief, state: { status: 'todo' } },
    children: [],
    revisions: [],
    publicReview: undefined,
  });
  await view();
  await expect
    .element(page.getByRole('tabpanel'))
    .toMatchTextContent(openingMessage.split('\n')[0] ?? '');
  await expect.element(button('Show full request')).not.toBeInTheDocument();
});
test.each(['active', 'unauthorized', 'completed'] as const)(
  'drawer review controls for %s work',
  async (phase) => {
    const active = phase === 'active';
    const done = phase === 'completed';
    const state = done
      ? { ...child.ticket.state, approvedRevisionId: revision.id, approvedRevisionNumber: 1 }
      : active
        ? {
            ...ticket.state,
            reviewPhase: 'active',
            reviewAttemptId: 'activity-start',
            reviewClaimedAt: at,
            reviewClaimedBy: owner,
          }
        : ticket.state;
    const reviewStatus = done ? 'approved' : active ? 'active' : 'queued';
    http({
      ...source,
      ticket: { ...ticket, state },
      publicReview: {
        ...source.publicReview,
        reviewStatus,
        queuePosition: phase === 'unauthorized' ? 1 : undefined,
      },
      revisions: [{ ...revision, reviewStatus }],
    });
    await view(phase === 'unauthorized' ? agent : owner, { drawer: true });
    await tab('Overview').click();
    const region = page.getByRole('region', { name: 'Submissions and review' });
    await expect.element(region).toBeVisible();
    await expect.element(button('Start review')).not.toBeInTheDocument();
    if (active) {
      await expect.element(region.getByLabelText('Alignment feedback')).toBeEnabled();
      for (const name of ['Approve', 'Request changes'])
        await expect.element(region.getByRole('button', { name, exact: true })).toBeEnabled();
    } else {
      await expect.element(page.getByLabelText('Alignment feedback')).not.toBeInTheDocument();
      for (const name of ['Approve', 'Request changes'])
        await expect.element(button(name)).not.toBeInTheDocument();
    }
    if (done) {
      await expect.element(page.getByTestId('ticket-state')).toHaveTextContent('Done');
      await expect.element(page.getByTestId('ticket-next-actor')).toHaveTextContent('Complete');
    }
  },
);
test.each([owner, agent])(
  'projected Question content stays inside review for the $kind',
  async (actor) => {
    http({
      ...source,
      ticket: { ...ticket, kind: 'question', state: { ...ticket.state, revisionNumber: 2 } },
      publicReview: { ...source.publicReview, revisionNumber: 2 },
      revisions: [
        {
          ...revision,
          id: 'rev-previous',
          kind: 'question',
          reviewStatus: 'changes-requested',
          decision: {
            outcome: 'changes-requested',
            decidedAt: at,
            decidedBy: owner,
            feedback: 'Private corrections',
          },
        },
        { ...revision, revision: 2, kind: 'question', result: 'Private draft' },
      ],
    });
    await view(actor);
    const review = page.getByRole('region', { name: 'Submissions and review' });
    await expect.element(review).toMatchTextContent('Private draft');
    await expect.element(review).toMatchTextContent('Private worksheet');
    await expect.element(review).toMatchTextContent('Private corrections');
    expect(button('Start review').query() !== null).toBe(actor.kind === 'owner');
    for (const selector of ['header', 'aside', '[aria-label="Related tickets"]'])
      expect(document.querySelector(selector)?.textContent).not.toMatch(/Private/);
  },
);
test('a private Question without visible revisions has no start action for another viewer', async () => {
  const reviewer = { kind: 'agent', agentId: newAgentId() };
  http({
    ...source,
    ticket: { ...ticket, kind: 'question', state: { ...ticket.state, reviewer } },
    publicReview: { ...source.publicReview, reviewer },
    revisions: [],
  });
  await view();
  await expect.element(page.getByTestId('draft-isolated-note')).toBeVisible();
  await expect.element(button('Start review')).not.toBeInTheDocument();
});
test('required work counts only the latest stage and keeps returned work visible', async () => {
  http({
    ...source,
    requiredChildKeys: ['NS-2', 'NS-3'],
    children: [
      ...source.children,
      {
        ...child,
        ticket: {
          ...child.ticket,
          id: 'ticket-3',
          key: 'NS-3',
          number: 3,
          state: { status: 'todo' },
        },
        changesRequested: true,
      },
      { ...child, ticket: { ...child.ticket, id: 'ticket-4', key: 'NS-4', number: 4 } },
    ],
  });
  await view();
  const group = page.getByRole('region', { name: 'Required work' });
  await expect.element(group).toMatchTextContent('1 of 2 approved');
  await expect.element(group).toMatchTextContent('Approved · Revision 2');
  await expect.element(group).toMatchTextContent('Changes requested');
  await expect.element(group).not.toMatchTextContent('NS-4');
  await expect.element(page.getByRole('link', { name: 'Child deliverable NS-4' })).toBeVisible();
});
test('multiple receipts wrap inside a narrow drawer without hiding the file names', async () => {
  const name = 'approved'.repeat(27) + '.txt';
  http({
    ...source,
    children: [
      {
        ...child,
        approvedWork: {
          result: 'Done',
          attachments: [file, { ...file, id: crypto.randomUUID(), name }],
        },
      },
    ],
  });
  await view(owner, { drawer: true });
  await tab('Overview').click();
  const related = page.getByRole('region', { name: 'Related tickets' });
  await expect.element(related).toMatchTextContent(name);
  await expect.element(related).toMatchTextContent(file.name);
  const box = related.element();
  expect(box.scrollWidth).toBeLessThanOrEqual(box.clientWidth);
});
test('receipt parsing rejects invalid attachment metadata and preserves missing and multiple receipts', async () => {
  const response = (attachments: unknown[]) => ({
    ...source,
    children: [
      { ...child, ticket: { ...child.ticket, id: 'ticket-3', key: 'NS-3', number: 3 } },
      { ...child, approvedWork: { result: 'Done', evidence: revision.evidence, attachments } },
    ],
  });
  const valid = response([file, { ...file, id: crypto.randomUUID(), name: 'summary.txt' }]);
  http(valid);
  const parsed = await readTicket('NS-1');
  expect(parsed.children).toEqual(valid.children);
  for (const override of [
    { size: -1 },
    { size: 1.5 },
    { id: 'no' },
    { digest: 'A'.repeat(64) },
    { digest: 'abcd' },
    { name: 42 },
  ]) {
    vi.restoreAllMocks();
    http(response([{ ...file, ...override }]));
    await expect(readTicket('NS-1')).rejects.toMatchObject({ code: 'invalid-response' });
  }
  vi.restoreAllMocks();
  http(response([]));
  await view();
  await expect.element(page.getByText(/SHA-256/)).not.toBeInTheDocument();
});
