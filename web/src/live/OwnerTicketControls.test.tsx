import { useState } from 'react';
import { expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-react';
import { z } from 'zod';
import { newAgentId } from '../features/agents/agent';
import { newCompanyId } from '../features/organization/company';
import type { Organization } from '../features/organization/reporting';
import { deriveTicketPrefix, newBoardId } from '../features/tickets/board';
import { RunHistory } from '../features/tickets/RunHistory';
import { TicketKeySchema } from '../features/tickets/ticket';
import type { AttemptTarget, Route } from '../routing';
import { RootTickets } from './RootTickets';
import { useTicketDelivery } from './tickets';

const at = '2026-12-18T00:00:00.000Z';
const ticketKey = TicketKeySchema.parse('NS-1');
const runtimePath = '/api/runtime';
const scopedRuntime = runtimePath + '?ticketKey=' + ticketKey;

function office() {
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
  const organization: Organization = {
    companyId: company.id,
    rootAgentId: rootAgent.id,
    boardId: board.id,
    orgRevision: 1,
    agents: [rootAgent],
    boards: [board],
    prefixes: [{ boardId: board.id, prefix: board.prefix, issuedAt: at }],
  };
  return { workspace: { company, board, rootAgent }, organization };
}

// No HTTP request leaves the test page. The real hooks still perform schema
// checks, correlate operation receipts and update the actual forms and storage.
function fixtureHTTP(
  read: (path: string) => Response | undefined,
  write: (path: string, operationId: string, n: number) => Response | undefined,
) {
  const writes: { path: string; operationId: string; body: unknown }[] = [];
  const unexpected: string[] = [];
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation((uri, init) => {
    if (typeof uri === 'string') {
      let result: Response | undefined;
      if (init?.method === 'GET') result = read(uri);
      if (init?.method === 'POST' && typeof init.body === 'string') {
        const operationId = z.uuid().parse(new Headers(init.headers).get('x-operation-id'));
        writes.push({ path: uri, operationId, body: JSON.parse(init.body) as unknown });
        result = write(uri, operationId, writes.length);
      }
      if (result) return Promise.resolve(result);
    }
    unexpected.push(typeof uri === 'string' ? uri : 'non-string route');
    return Promise.reject(new Error('Unexpected ticket request'));
  });
  return {
    writes,
    unexpected,
    restore() {
      fetch.mockRestore();
    },
  };
}

function run(organization: Organization) {
  return {
    id: crypto.randomUUID(),
    generation: 3,
    agentId: organization.rootAgentId,
    ticketKey,
    actionKind: 'clarification',
    status: 'uncertain',
    canRetry: false,
    retryBlockedReason: null,
    reason: 'usage-unconfirmed',
    model: 'fixture',
    provider: 'openai',
    connectionId: crypto.randomUUID(),
    runnerId: crypto.randomUUID(),
    slot: 0,
    startedAt: 0,
    inputTokens: 12,
    outputTokens: 4,
    costUsd: 0.25,
    price: { source: 'manual', revision: 2 },
    effort: null,
    tool: null,
  };
}

function history(organization: Organization, target: AttemptTarget) {
  return <RunHistory organization={organization} ticketKey={ticketKey} attempt={target} />;
}

test('a linked run scopes tool history, reconciliation and recovery to its exact attempt and generation', async () => {
  const { organization } = office();
  const source = run(organization),
    target = { id: source.id, generation: source.generation };
  const sibling = {
    ...source,
    id: crypto.randomUUID(),
    generation: 4,
    status: 'running',
    reason: '',
  };
  const call = {
    callId: crypto.randomUUID(),
    attemptId: source.id,
    tool: 'file_read',
    target: 'brief.txt',
    mode: 'read_only',
    decision: 'allow',
    outcome: 'completed',
    reason: 'allowed',
    durationMs: 2,
    exitStatus: null,
  };
  const toolCalls = [
    call,
    { ...call, callId: crypto.randomUUID(), target: 'notes.txt' },
    { ...call, callId: crypto.randomUUID(), attemptId: sibling.id, target: 'sibling.txt' },
  ];
  let original: string | undefined;
  let settled = false;
  const http = fixtureHTTP(
    (path) => {
      if (path === scopedRuntime)
        return Response.json({
          portable: true,
          paused: false,
          runnerAvailable: true,
          toolCalls,
          attempts: [
            settled
              ? {
                  ...source,
                  status: 'resolved',
                  reason: 'owner-decision',
                  retryBlockedReason: 'ticket-restricted',
                }
              : source,
            sibling,
          ],
        });
      if (original && path === '/api/providers/operations/' + original) {
        settled = true;
        return Response.json({ operationId: original, revision: 2 });
      }
    },
    (path, id, n) => {
      if (path !== runtimePath || n !== 1) return;
      original = id;
      return Response.json({ code: 'pending-write' }, { status: 503 });
    },
  );
  const view = await render(history(organization, target));
  try {
    const region = page.getByRole('region', { name: 'Run history' });
    const article = region.getByRole('article');
    const check = region.getByRole('button', { name: 'Check operation' });
    await expect.element(article).toMatchTextContent(`Attempt ${source.id} · Generation 3 ·`);
    await expect.element(article).toMatchTextContent('Total spend unknown.');
    await expect
      .element(article)
      .toMatchTextContent('Confirmed spend only · $0.25 · manual · revision 2');
    await expect.element(article).toMatchTextContent('12 input tokens · 4 output tokens');
    await article.getByText('Tool activity (2)', { exact: true }).click();
    await expect.element(article.getByText('file read · brief.txt', { exact: true })).toBeVisible();
    await expect.element(article.getByText('file read · notes.txt', { exact: true })).toBeVisible();
    await expect.element(article.getByText(/sibling\.txt/u)).not.toBeInTheDocument();
    const note = article.getByRole('textbox', { name: 'Reconciliation note' });
    const resolve = article.getByRole('button', { name: 'Record resolution' });
    await note.fill('   ');
    await resolve.click();
    expect(http.writes).toHaveLength(0);
    await note.fill('  Checked both fixture records.  ');
    await resolve.click();
    await expect.element(check).toBeVisible();
    expect(http.writes).toEqual([
      {
        path: runtimePath,
        operationId: original,
        body: {
          attemptId: source.id,
          expectedGeneration: 3,
          action: 'resolve',
          note: 'Checked both fixture records.',
          operationId: original,
        },
      },
    ]);

    await view.rerender(history(organization, sibling));
    await expect.element(article).toMatchTextContent(`Attempt ${sibling.id} · Generation 4 ·`);
    await expect.element(article.getByRole('button', { name: 'Cancel attempt' })).toBeDisabled();
    await expect.element(check).not.toBeInTheDocument();
    await view.rerender(history(organization, { ...target, generation: 4 }));
    await expect
      .element(region.getByRole('status'))
      .toMatchTextContent('This exact run is no longer available');
    await expect.element(article).not.toBeInTheDocument();
    await expect.element(check).not.toBeInTheDocument();
    await view.rerender(history(organization, target));
    await check.click();
    await expect.element(region.getByText('Confirmed revision 2.')).toBeVisible();
    await expect.element(article).toMatchTextContent('review this ticket’s execution restriction');
    await expect.element(article.getByRole('button', { name: 'Retry work' })).toBeDisabled();
    await expect.element(check).not.toBeInTheDocument();
    expect(settled).toBe(true);
    expect(http.writes).toHaveLength(1);
    expect(http.unexpected).toEqual([]);
  } finally {
    await view.unmount();
    http.restore();
  }
});

test('paused work cannot retry; explicit retry and cancellation target their own generations', async () => {
  const { organization } = office();
  const failed = { ...run(organization), status: 'failed', reason: 'timeout' };
  // A separate assignment already appears in history; Retry does not launch it.
  const active = {
    ...failed,
    id: crypto.randomUUID(),
    generation: 4,
    actionKind: 'assignment',
    status: 'running',
    reason: '',
  };
  let paused = true,
    confirmations = 0;
  const http = fixtureHTTP(
    (path) => {
      if (path !== scopedRuntime) return;
      return Response.json({
        paused,
        runnerAvailable: true,
        toolCalls: [],
        attempts: [
          confirmations === 0
            ? { ...failed, canRetry: !paused, retryBlockedReason: paused ? 'paused' : null }
            : { ...failed, status: 'retry', reason: 'owner-decision' },
          confirmations < 2
            ? active
            : { ...active, status: 'cancelling', reason: 'owner-decision' },
        ],
      });
    },
    (path, operationId, n) => {
      if (path !== runtimePath || n > 2) return;
      confirmations = n;
      return Response.json({ operationId, revision: n });
    },
  );
  const view = await render(history(organization, failed));
  try {
    const region = page.getByRole('region', { name: 'Run history' });
    const article = region.getByRole('article');
    const retry = article.getByRole('button', { name: 'Retry work' });
    await expect.element(region).toMatchTextContent('Execution is paused for recovery.');
    await expect.element(retry).toBeDisabled();
    paused = false;
    await region.getByRole('button', { name: 'Refresh runs' }).click();
    await expect.element(retry).toBeEnabled();
    expect(http.writes).toEqual([]);
    await retry.click();
    await expect.element(article.getByText('retry', { exact: true })).toBeVisible();
    await expect.element(article).not.toMatchTextContent(active.id);
    await view.rerender(history(organization, active));
    await expect.element(article).toMatchTextContent(`Attempt ${active.id} · Generation 4 ·`);
    const cancel = article.getByRole('button', { name: 'Cancel attempt' });
    await cancel.click();
    await expect.element(article.getByText('cancelling', { exact: true })).toBeVisible();
    await expect.element(retry).not.toBeInTheDocument();
    await expect.element(cancel).not.toBeInTheDocument();
    expect(http.writes.map((entry) => entry.body)).toEqual([
      {
        operationId: http.writes[0]?.operationId,
        attemptId: failed.id,
        expectedGeneration: 3,
        action: 'retry',
        note: '',
      },
      {
        operationId: http.writes[1]?.operationId,
        attemptId: active.id,
        expectedGeneration: 4,
        action: 'cancel',
        note: '',
      },
    ]);
    expect(http.writes[0]?.operationId).not.toBe(http.writes[1]?.operationId);
    expect(http.unexpected).toEqual([]);
  } finally {
    await view.unmount();
    http.restore();
  }
});

function OwnerBoard({
  workspace,
  organization,
  ownerId,
}: ReturnType<typeof office> & { ownerId: string }) {
  const delivery = useTicketDelivery(ownerId, workspace.company.id);
  const [route, navigate] = useState<Route>({ kind: 'board', workspace: 'owner' });
  return (
    <RootTickets
      selectedBoard={workspace.board}
      delivery={delivery}
      workspace={workspace}
      organization={organization}
      route={route}
      navigate={navigate}
    />
  );
}

const question = 'Which period should the brief cover?';
const answer = 'Use Q3 only.';
const clarificationId = 'clar-period';

function directBrief(organization: Organization, canAnswer: boolean, confirmed?: string) {
  const ticketId = 'ticket-brief';
  const owner = { kind: 'owner' },
    agent = { kind: 'agent', agentId: organization.rootAgentId };
  const opening = {
    id: 'msg-opening',
    ticketId,
    sequence: 1,
    actor: owner,
    body: 'Prepare the brief.',
    createdAt: at,
    operationId: 'opening',
  };
  const questionMessage = {
    ...opening,
    id: 'msg-question',
    sequence: 2,
    actor: agent,
    body: question,
    operationId: 'question',
  };
  const messages = [
    opening,
    questionMessage,
    ...(confirmed
      ? [{ ...opening, id: 'msg-answer', sequence: 3, body: answer, operationId: confirmed }]
      : []),
  ];
  const activities = [
    {
      id: 'activity-created',
      ticketId,
      sequence: 1,
      at,
      operationId: 'opening',
      kind: 'ticket-created',
      actor: owner,
      toStatus: 'todo',
    },
    {
      id: 'activity-claim',
      ticketId,
      sequence: 2,
      at,
      operationId: 'claim',
      kind: 'ticket-claimed',
      actor: agent,
      fromStatus: 'todo',
      toStatus: 'in-progress',
    },
    {
      id: 'activity-question',
      ticketId,
      sequence: 3,
      at,
      operationId: 'question',
      kind: 'ticket-clarification-opened',
      actor: agent,
      respondent: owner,
      clarificationId,
      routeKind: 'brief',
      blocking: true,
      blockerId: 'blocker-period',
    },
    ...(confirmed
      ? [
          {
            id: 'activity-answer',
            ticketId,
            sequence: 4,
            at,
            operationId: confirmed,
            kind: 'ticket-clarification-resolved',
            actor: owner,
            clarificationId,
            blockerId: 'blocker-period',
            remainingBlockers: 0,
            toStatus: 'todo',
          },
        ]
      : []),
  ];
  const companyId = organization.companyId;
  const status = confirmed ? 'resolved' : 'open';
  return {
    ticket: {
      id: ticketId,
      key: ticketKey,
      number: 1,
      companyId,
      boardId: organization.boardId,
      kind: 'work',
      state: confirmed
        ? { status: 'todo' }
        : { status: 'waiting', waitingSince: at, resumeTo: 'todo' },
      requester: owner,
      assigneeAgentId: organization.rootAgentId,
      nextActor: confirmed ? agent : owner,
      openingMessageId: opening.id,
      openingMessage: opening.body,
      messageCount: messages.length,
      activityCount: activities.length,
      originalReadyAt: at,
      createdAt: at,
      updatedAt: at,
    },
    messages,
    activities,
    assistanceRequests: [],
    deliveries: [],
    revisions: [],
    children: [],
    blockers: [
      {
        id: 'blocker-period',
        kind: 'clarification',
        companyId,
        ticketId,
        clarificationId,
        createdAt: at,
        status,
        ...(confirmed
          ? { resolvedAt: at, resolvedBy: owner, decisionSource: 'Direct owner reply' }
          : {}),
      },
    ],
    clarifications: [
      {
        id: clarificationId,
        companyId,
        ticketId,
        ticketKey,
        routeKind: 'brief',
        requester: agent,
        currentRespondent: owner,
        blocking: true,
        blockerId: 'blocker-period',
        question,
        questionMessageId: questionMessage.id,
        status,
        ...(canAnswer && !confirmed ? { canAnswer: true } : {}),
        createdAt: at,
        updatedAt: at,
        operationId: 'question',
        hops: [
          { at, actor: agent, action: 'opened', toRespondent: owner },
          ...(confirmed ? [{ at, actor: owner, action: 'resolved' }] : []),
        ],
        ...(confirmed
          ? {
              resolution: {
                decision: answer,
                decidedBy: owner,
                decidedAt: at,
                sourceDecision: 'Direct owner reply',
                sourceMessageId: 'msg-answer',
              },
            }
          : {}),
      },
    ],
  };
}

test('a direct owner answer needs fresh permission and retries its original clarification, not the chat draft', async () => {
  const setup = office();
  const detailPath = '/api/tickets/' + ticketKey;
  const answerPath = detailPath + '/clarification_answer';
  let canAnswer = false,
    listUnavailable = false;
  let original: string | undefined, confirmed: string | undefined;
  const record = () => directBrief(setup.organization, canAnswer, confirmed);
  const http = fixtureHTTP(
    (path) => {
      if (path === '/api/tickets' && listUnavailable)
        return Response.json({ code: 'unauthenticated' }, { status: 401 });
      if (path === '/api/tickets' || path === '/api/tickets/board/' + setup.workspace.board.id)
        return Response.json({ tickets: [record().ticket] });
      if (path === detailPath) return Response.json(record());
    },
    (path, id, n) => {
      if (path !== answerPath) return;
      if (n === 1) {
        original = id;
        return Response.json({ code: 'pending-write' }, { status: 503 });
      }
      if (n === 2 && id === original) {
        confirmed = id;
        return Response.json({
          ...record(),
          outcome: 'replayed',
          messageId: 'msg-answer',
          clarificationId,
        });
      }
    },
  );
  const view = await render(<OwnerBoard {...setup} ownerId={crypto.randomUUID()} />);
  try {
    await page.getByRole('button', { name: 'Talk to Rowan' }).click();
    const chat = page.getByRole('dialog', { name: 'Root conversation' });
    await chat
      .getByRole('list', { name: 'Threads with Rowan' })
      .getByRole('button', { name: /NS-1/u })
      .click();
    const form = chat.getByRole('form', { name: 'Answer: ' + question });
    const field = form.getByRole('textbox', { name: 'Answer' });
    const reply = chat.getByRole('textbox', { name: 'Reply as Owner' });
    const refresh = chat.getByRole('button', { name: 'Refresh tickets' });
    await expect.element(chat.getByText(question, { exact: true })).toBeVisible();
    await expect.element(form).not.toBeInTheDocument();
    canAnswer = true;
    await refresh.click();
    await field.fill('  ' + answer + '  ');
    await reply.fill('Keep this ordinary reply separate.');

    listUnavailable = true;
    await refresh.click();
    await expect
      .element(chat.getByRole('alert'))
      .toHaveTextContent('Sign in again to see tickets. Use Reconnect to continue.');
    await expect.element(form).not.toBeInTheDocument();
    expect(http.writes).toEqual([]);
    listUnavailable = false;
    await refresh.click();
    await expect.element(field).toHaveValue('  ' + answer + '  ');
    await form.getByRole('button', { name: 'Send answer' }).click();
    await expect
      .element(chat.getByRole('alert'))
      .toMatchTextContent('Unconfirmed answer to NS-1. Retry the original message.');
    await expect.element(chat.getByRole('button', { name: 'Send reply' })).toBeDisabled();
    await chat.getByRole('button', { name: 'Retry send' }).click();
    await expect.element(chat.getByText(answer, { exact: true })).toBeVisible();
    await expect.element(form).not.toBeInTheDocument();
    await expect.element(chat.getByRole('button', { name: 'Retry send' })).not.toBeInTheDocument();
    await expect.element(reply).toHaveValue('Keep this ordinary reply separate.');
    const submission = {
      path: answerPath,
      operationId: original,
      body: { operationId: original, clarificationId, body: answer },
    };
    expect(http.writes).toEqual([submission, submission]);
    expect(http.unexpected).toEqual([]);
  } finally {
    await view.unmount();
    http.restore();
  }
});
