import { expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-react';
import { newAgentId } from '../agents/agent';
import { newCompanyId } from '../organization/company';
import { OrganizationSchema } from '../organization/reporting';
import { newBoardId } from './board';
import { TicketKeySchema } from './ticket';
import { RunHistory } from './RunHistory';

function organization() {
  const companyId = newCompanyId(),
    rootAgentId = newAgentId(),
    boardId = newBoardId();
  const createdAt = '2026-12-18T00:00:00.000Z';
  return OrganizationSchema.parse({
    companyId,
    rootAgentId,
    boardId,
    orgRevision: 1,
    agents: [
      {
        id: rootAgentId,
        kind: 'manager',
        companyId,
        managerId: null,
        name: 'Rowan',
        role: '',
        responsibilities: '',
        createdAt,
      },
    ],
    boards: [
      {
        id: boardId,
        companyId,
        ownerAgentId: rootAgentId,
        teamName: 'Northstar',
        prefix: 'NS',
        createdAt,
      },
    ],
    prefixes: [{ boardId, prefix: 'NS', issuedAt: createdAt }],
  });
}

test('a linked run selects only the ticket and generation, and cannot retry a superseded run', async () => {
  const org = organization();
  const ticketKey = TicketKeySchema.parse('NS-1');
  const oldId = crypto.randomUUID();
  const newer = crypto.randomUUID();
  const operation = crypto.randomUUID();
  const base = {
    id: oldId,
    ticketKey,
    generation: 1,
    canRetry: false,
    retryBlockedReason: 'stale-attempt',
    agentId: org.rootAgentId,
    actionKind: 'clarification',
    status: 'cancelled',
    reason: 'timeout',
    model: 'fixture',
    provider: 'claude',
    connectionId: crypto.randomUUID(),
    runnerId: null,
    price: null,
    costUsd: null,
    tool: null,
    effort: null,
    slot: 0,
    startedAt: 0,
  };
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation((uri) => {
    if (uri !== '/api/runtime?ticketKey=NS-1')
      return Promise.reject(new Error('Unexpected request'));
    return Promise.resolve(
      Response.json({
        portable: true,
        paused: false,
        runnerAvailable: true,
        toolCalls: [],
        attempts: [
          {
            ...base,
            usageIncomplete: true,
            inputTokens: 32,
            outputTokens: 7,
            externalCalls: [
              {
                operationId: oldId,
                connectionId: base.connectionId,
                status: 'confirmed',
                durationMs: 22,
                arguments: 'not-for-display',
              },
              {
                operationId: operation,
                connectionId: base.connectionId,
                status: 'uncertain',
                durationMs: null,
              },
            ],
            providerExchanges: [
              { status: 400, durationMs: 710, requestId: oldId, reason: 'tools-with-reasoning' },
              { status: null, durationMs: 0, requestId: oldId, reason: 'unexpected-tools' },
              { status: null, durationMs: 2, requestId: oldId, reason: 'turn-limit' },
            ],
          },
          {
            ...base,
            id: newer,
            generation: 2,
            status: 'failed',
            canRetry: true,
            retryBlockedReason: null,
          },
          { ...base, ticketKey: 'NS-2', generation: 2, canRetry: true },
        ],
      }),
    );
  });
  try {
    const target = { id: oldId, generation: 2 };
    const view = await render(
      <RunHistory organization={org} ticketKey={ticketKey} attempt={target} />,
    );
    await expect.element(page.getByText(/this exact run is no longer available/i)).toBeVisible();
    await expect.element(page.getByRole('article')).not.toBeInTheDocument();
    await expect
      .element(page.getByRole('button', { name: /^retry work$/i }))
      .not.toBeInTheDocument();

    await view.rerender(
      <RunHistory
        organization={org}
        ticketKey={ticketKey}
        attempt={{ ...target, generation: 1 }}
      />,
    );
    const article = page.getByRole('article');
    await expect.element(article).toMatchTextContent('External MCP · confirmed · 22 ms');
    await expect.element(article).toMatchTextContent('External MCP · uncertain');
    await expect.element(article).toMatchTextContent('Operation ' + operation);
    await expect.element(article).not.toMatchTextContent('not-for-display');
    await expect.element(article).toMatchTextContent(`Attempt ${oldId} · Generation 1 ·`);
    await expect.element(article).toMatchTextContent('HTTP 400 · 710 ms');
    await expect.element(article).toMatchTextContent('function tools with reasoning');
    await expect.element(article).toMatchTextContent('Request validation');
    await expect.element(article).toMatchTextContent('outgoing tool list');
    await expect.element(article).toMatchTextContent('Turn limit · 2 ms');
    await expect.element(article).toMatchTextContent('Maximum turns');
    await expect.element(article).toMatchTextContent('Incomplete usage');
    await expect.element(article).toMatchTextContent('32 input tokens · 7 output tokens');
    await expect.element(article).toMatchTextContent('Trace ' + oldId);
    await expect.element(article).toMatchTextContent('timed out');
    await expect.element(article).toMatchTextContent('no longer the current retryable work');
    await expect.element(article.getByRole('button', { name: /^retry work$/i })).toBeDisabled();
    await expect.element(page.getByText(newer, { exact: false })).not.toBeInTheDocument();
    for (const [uri, init] of fetch.mock.calls) {
      expect(uri).toBe('/api/runtime?ticketKey=NS-1');
      expect(init?.method).toBe('GET');
    }
  } finally {
    fetch.mockRestore();
  }
});

test('agent history shows exact action scope and refuses a ticket-restricted retry', async () => {
  const org = organization(),
    id = crypto.randomUUID(),
    other = newAgentId();
  const run = {
    id,
    ticketKey: 'NS-1',
    generation: 2,
    canRetry: false,
    retryBlockedReason: 'ticket-restricted',
    usageIncomplete: true,
    agentId: org.rootAgentId,
    actionKind: 'assignment',
    status: 'failed',
    reason: 'timeout',
    model: 'fixture',
    provider: 'claude',
    connectionId: crypto.randomUUID(),
    runnerId: null,
    price: null,
    costUsd: null,
    tool: null,
    effort: null,
    slot: 0,
    startedAt: 0,
  };
  let idle = false;
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation((uri, init) => {
    if (uri !== '/api/runtime?agentId=' + org.rootAgentId || init?.method !== 'GET')
      return Promise.reject(new Error('Unexpected scope or write'));
    return Promise.resolve(
      Response.json({
        portable: true,
        paused: false,
        runnerAvailable: true,
        toolCalls: [],
        readiness: idle
          ? { status: 'idle', message: 'No action is waiting.', nextAction: 'none' }
          : {
              status: 'restricted-ticket',
              message: 'Review this restriction.',
              nextAction: 'review-restriction',
              ticketKey: 'NS-1',
              actionId: 'action-1',
              actionKind: 'assignment',
            },
        attempts: [
          {
            ...run,
            id: crypto.randomUUID(),
            ticketKey: 'NS-2',
            agentId: other,
            canRetry: true,
            retryBlockedReason: null,
          },
          ...(idle ? [] : [run]),
        ],
      }),
    );
  });
  try {
    const view = await render(<RunHistory organization={org} agentId={org.rootAgentId} />);
    const history = page.getByRole('region', { name: 'Run history' });
    const article = history.getByRole('article');
    await expect.element(article.getByText('NS-1 · assignment', { exact: true })).toBeVisible();
    await article.getByText('NS-1 · assignment', { exact: true }).click();
    await expect.element(article.getByRole('button', { name: 'Retry work' })).toBeDisabled();
    await expect.element(article).toMatchTextContent('review this ticket’s execution restriction');
    await expect.element(article).toMatchTextContent('Incomplete usage');
    await expect.element(article).not.toMatchTextContent('0 input tokens');
    await expect.element(history.getByText('NS-2', { exact: false })).not.toBeInTheDocument();
    idle = true;
    await history.getByRole('button', { name: 'Refresh runs' }).click();
    await expect.element(history).toMatchTextContent('No action is waiting.');
    await expect.element(history.getByText(/queued/iu)).not.toBeInTheDocument();
    await expect.element(history.getByRole('article')).not.toBeInTheDocument();
    await view.unmount();
    const reads = fetch.mock.calls.length;
    window.dispatchEvent(new Event('hive:reconnected'));
    expect(fetch.mock.calls).toHaveLength(reads);
    expect(fetch.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
  } finally {
    fetch.mockRestore();
  }
});
