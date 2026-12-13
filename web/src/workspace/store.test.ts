import { AgentIdSchema, newAgentId, type AgentId } from '../features/agents/agent';
import { newCompanyId } from '../features/organization/company';
import { IDBDatabase, IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDB } from 'idb';
import { BoardIdSchema, deriveTicketPrefix } from '../features/tickets/board';
import {
  formatTicketKey,
  newActivityId,
  newAssistanceRequestId,
  newClarificationId,
  newOperationId,
  newRevisionId,
  OperationIdSchema,
  summarizeAgentWork,
  TicketIdSchema,
  TicketSchema,
  type ChildDeliverableInput,
  type Ticket,
} from '../features/tickets/ticket';
import { DATABASE_NAMES, openHiveDatabase, WORKSPACE_KEY, type HiveDatabase } from './database';
import { createDiagnosticLog, type DiagnosticExport } from './diagnostics';
import { ensureSampleTickets } from './sample';
import { openWorkspaceStore, type WorkspaceStore } from './store';

const opened: WorkspaceStore[] = [];

async function peerWork() {
  const store = await open();
  const setup = await store.setUp({ companyName: 'Atlas Research', rootManagerName: 'Rowan' });
  if (setup.status !== 'created') throw Error('Setup failed');
  const loaded = await store.loadOrganization();
  if (loaded.status !== 'loaded') throw Error('Organization failed');
  let organization = loaded.organization;
  async function add(name: string, managerId: AgentId, team?: string) {
    const agentId = newAgentId();
    const base = { agentId, name, managerId, role: '', responsibilities: '' };
    const saved = await store.saveOrganization({
      actor: { kind: 'owner' },
      expectedRevision: organization.orgRevision,
      change: team
        ? { ...base, kind: 'team', teamName: team, prefix: deriveTicketPrefix(team) }
        : { ...base, kind: 'sme' },
    });
    if (saved.status !== 'saved') throw Error('Profile failed');
    organization = saved.organization;
    return agentId;
  }
  const root = setup.workspace.rootAgent.id;
  const sales = await add('Avery', root, 'Sales');
  const maya = await add('Maya', root, 'Finance');
  const dana = await add('Dana', maya, 'Billing');
  const ben = await add('Ben', maya);
  const created = await store.createRootRequest({
    body: 'Customer plan',
    operationId: newOperationId(),
  });
  if (created.status !== 'created') throw Error('Create failed');
  async function claim(ticket: Ticket) {
    const result = await store.claimTicket({
      actor: { kind: 'agent', agentId: ticket.assigneeAgentId },
      ticketId: ticket.id,
      boardId: ticket.boardId,
      operationId: newOperationId(),
    });
    if (result.status !== 'claimed') throw Error('Claim failed');
    return result.ticket;
  }
  async function delegate(ticket: Ticket, recipientId: typeof root) {
    const result = await store.delegateTicket({
      actor: { kind: 'agent', agentId: ticket.assigneeAgentId },
      ticketId: ticket.id,
      boardId: ticket.boardId,
      operationId: newOperationId(),
      recipientId,
      expectedRevision: organization.orgRevision,
      expectedAssigneeId: ticket.assigneeAgentId,
      expectedActivityCount: ticket.activityCount,
      expectedMessageCount: ticket.messageCount,
      title: ticket.brief?.title ?? 'Customer plan',
      outcome: ticket.brief?.outcome ?? 'Plan the customer work',
      criteria: ticket.brief?.criteria ?? '',
      context: '',
    });
    if (result.status !== 'delegated') throw Error('Delegate failed');
    return result.ticket;
  }
  const parent = await claim(await delegate(await claim(created.ticket), sales));
  const finance = organization.boards.find((board) => board.ownerAgentId === maya);
  const billing = organization.boards.find((board) => board.ownerAgentId === dana);
  if (!finance || !billing) throw Error('Missing board');
  const input: ChildDeliverableInput = {
    actor: { kind: 'agent', agentId: sales },
    operationId: newOperationId(),
    boardId: parent.boardId,
    ticketId: parent.id,
    receivingBoardId: finance.id,
    expectedAssigneeId: sales,
    expectedRevision: organization.orgRevision,
    expectedActivityCount: parent.activityCount,
    expectedMessageCount: parent.messageCount,
    title: ' Forecast ',
    outcome: ' Annual revenue ',
    criteria: ' ',
  };
  return {
    store,
    root,
    sales,
    maya,
    dana,
    ben,
    finance,
    billing,
    organization,
    parent,
    input,
    claim,
    delegate,
  };
}

async function open(kind: 'owner' | 'sample' = 'owner'): Promise<WorkspaceStore> {
  const result = await openWorkspaceStore(kind);
  if (result.status !== 'opened') {
    throw new Error(`open failed: ${result.failure.errorType}`);
  }
  opened.push(result.store);
  return result.store;
}

async function diagnosticsOf(store: WorkspaceStore): Promise<DiagnosticExport> {
  const result = await store.exportDiagnostics();
  if (result.status !== 'exported') {
    throw new Error(`export failed: ${result.failure.errorType}`);
  }
  return result.diagnostics;
}

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  for (const store of opened.splice(0)) {
    store.close();
  }
  vi.restoreAllMocks();
});

describe('child deliverables', () => {
  it.each(['body', 'sequence', 'operation'] as const)(
    'rejects a replay with a corrupted opening message %s',
    async (field) => {
      const { store, input } = await peerWork();
      const created = await store.createChildDeliverable(input);
      if (created.status !== 'created') throw Error('Create failed');
      const db = await openHiveDatabase('owner', () => undefined);
      await db.put('ticketMessages', {
        ...created.message,
        ...(field === 'body'
          ? { body: 'Altered outcome' }
          : field === 'sequence'
            ? { sequence: 2 }
            : { operationId: newOperationId() }),
      });
      db.close();
      expect(await store.createChildDeliverable(input)).toEqual({
        status: 'failed',
        failure: { operation: 'ticket-create', errorType: 'InvalidStoredData' },
      });
    },
  );

  it('rejects a malformed creation kind from both linked details', async () => {
    const { store, input, parent } = await peerWork();
    const created = await store.createChildDeliverable(input);
    if (created.status !== 'created' || input.actor.kind !== 'agent') throw Error('Create failed');
    const db = await openHiveDatabase('owner', () => undefined);
    const activity = await db.getFromIndex('ticketActivities', 'by-ticket-sequence', [
      created.ticket.id,
      1,
    ]);
    if (!activity) throw Error('Missing creation activity');
    await db.put('ticketActivities', {
      ...activity,
      kind: 'ticket-claimed',
      actor: input.actor,
      fromStatus: 'todo',
      toStatus: 'in-progress',
    });
    db.close();
    for (const id of [parent.id, created.ticket.id])
      expect(await store.loadTicketDetail(id)).toEqual({
        status: 'failed',
        failure: { operation: 'ticket-detail', errorType: 'InvalidStoredData' },
      });
  });

  it('creates and replays one child across connections and preserves its origin after Billing handoff', async () => {
    const { store, input, parent, maya, dana, finance, billing, claim, delegate } =
      await peerWork();
    const before = await store.loadTicketDetail(parent.id);
    const other = await open();
    const results = await Promise.all([
      store.createChildDeliverable(input),
      other.createChildDeliverable(input),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual(['created', 'replayed']);
    const child = results[0];
    if (child.status !== 'created' && child.status !== 'replayed') throw Error('Create failed');
    expect(child.ticket).toMatchObject({
      key: 'FIN-1',
      boardId: finance.id,
      requester: input.actor,
      assigneeAgentId: maya,
      state: { status: 'todo' },
      brief: { title: 'Forecast', outcome: 'Annual revenue' },
    });
    expect(await store.loadTicketDetail(parent.id)).toMatchObject({
      status: 'loaded',
      detail: {
        ticket: parent,
        children: [
          {
            ticket: child.ticket,
            origin: { parentId: parent.id, receivingBoardId: finance.id, firstManagerId: maya },
          },
        ],
      },
    });
    expect(before).toMatchObject({ status: 'loaded', detail: { ticket: parent } });
    const moved = await delegate(await claim(child.ticket), dana);
    expect(moved).toMatchObject({
      id: child.ticket.id,
      key: 'FIN-1',
      boardId: billing.id,
      assigneeAgentId: dana,
    });
    expect(await other.createChildDeliverable(input)).toMatchObject({
      status: 'replayed',
      ticket: moved,
    });
    const reopened = await open();
    expect(await reopened.loadTicketDetail(moved.id)).toMatchObject({
      status: 'loaded',
      detail: {
        parent,
        ticket: moved,
        activities: [
          expect.objectContaining({
            kind: 'ticket-created',
            origin: { parentId: parent.id, receivingBoardId: finance.id, firstManagerId: maya },
          }),
          expect.objectContaining({ kind: 'ticket-claimed' }),
          expect.objectContaining({ kind: 'ticket-delegated' }),
        ],
      },
    });
    const db = await openHiveDatabase('owner', () => undefined);
    expect(await db.get('ticketCounters', billing.id)).toBeUndefined();
    expect(await db.count('tickets')).toBe(2);
    db.close();
    expect(
      await store.createChildDeliverable({ ...input, operationId: newOperationId() }),
    ).toMatchObject({ status: 'created', ticket: { key: 'FIN-2' } });
    expect(await store.createChildDeliverable({ ...input, title: 'Changed request' })).toEqual({
      status: 'rejected',
      reason: 'operation-id-conflict',
    });
  });

  it('rejects bypassed, missing and stale requests without allocating records', async () => {
    const { store, input, parent, root, ben, sales, billing } = await peerWork();
    const db = await openHiveDatabase('owner', () => undefined);
    const rootBoard = (await db.getAll('boards')).find((board) => board.ownerAgentId === root);
    if (!rootBoard) throw Error('Root missing');
    const cases = [
      [{ actor: { kind: 'agent', agentId: ben } }, 'claim-required'],
      [{ actor: { kind: 'owner' } }, 'claim-required'],
      [{ expectedAssigneeId: root }, 'stale-ticket'],
      [{ expectedActivityCount: 1 }, 'stale-ticket'],
      [{ expectedMessageCount: 9 }, 'stale-ticket'],
      [{ expectedRevision: 0 }, 'stale-organization'],
      [{ receivingBoardId: parent.boardId }, 'not-sibling-team'],
      [{ receivingBoardId: billing.id }, 'not-sibling-team'],
      [{ receivingBoardId: rootBoard.id }, 'not-sibling-team'],
      [{ receivingBoardId: 'board-foreign' }, 'not-sibling-team'],
      [{ recipientId: ben }, 'invalid-input'],
    ] as const;
    for (const [change, reason] of cases) {
      expect(
        await store.createChildDeliverable({ ...input, ...change } as ChildDeliverableInput),
      ).toEqual({ status: 'rejected', reason });
    }
    expect(
      await store.createChildDeliverable({
        ...input,
        title: ' ',
        outcome: '',
        receivingBoardId: null,
      }),
    ).toEqual({
      status: 'rejected',
      reason: 'missing-fields',
      fields: ['title', 'outcome', 'receivingBoardId'],
    });
    const maya = (await db.getAll('agents')).find((agent) => agent.name === 'Maya');
    if (!maya) throw Error('Maya missing');
    await db.put('agents', { ...maya, managerId: sales });
    expect(await store.createChildDeliverable(input)).toEqual({
      status: 'rejected',
      reason: 'not-sibling-team',
    });
    expect(await db.count('tickets')).toBe(1);
    expect(await db.count('ticketCounters')).toBe(1);
    db.close();
  });

  it('rolls back the child, history, receipt and counter on a real key collision', async () => {
    const { store, input, finance } = await peerWork();
    expect(await store.createChildDeliverable(input)).toMatchObject({ status: 'created' });
    const db = await openHiveDatabase('owner', () => undefined);
    await db.put('ticketCounters', { boardId: finance.id, lastNumber: 0 });
    const counts = await Promise.all(
      ['tickets', 'ticketMessages', 'ticketActivities', 'operations'].map((name) =>
        db.count(name as 'tickets'),
      ),
    );
    const failedInput = { ...input, operationId: newOperationId() };
    expect(await store.createChildDeliverable(failedInput)).toEqual({
      status: 'failed',
      failure: { operation: 'ticket-create', errorType: 'ConstraintError' },
    });
    expect(
      await Promise.all(
        ['tickets', 'ticketMessages', 'ticketActivities', 'operations'].map((name) =>
          db.count(name as 'tickets'),
        ),
      ),
    ).toEqual(counts);
    expect(await db.get('operations', failedInput.operationId)).toBeUndefined();
    expect(await db.get('ticketCounters', finance.id)).toMatchObject({ lastNumber: 0 });
    db.close();
    expect((await diagnosticsOf(store)).events).toContainEqual(
      expect.objectContaining({
        event: 'ticket.create',
        operationId: failedInput.operationId,
        outcome: 'failed',
        errorType: 'ConstraintError',
      }),
    );
  });

  it('#39 pairs the current Billing board with BIL while retaining FIN-1 and root-issued AR-1 lookup', async () => {
    const { store, input, parent, dana, finance, billing, claim, delegate } = await peerWork();
    const created = await store.createChildDeliverable(input);
    if (created.status !== 'created') throw Error('Create failed');
    await delegate(await claim(created.ticket), dana);
    for (const board of [finance, billing]) {
      const operationId = newOperationId();
      expect(
        await store.listBoardTickets(board.id, {
          operationId,
          ticketId: created.ticket.id,
          attempt: 1,
        }),
      ).toMatchObject({
        status: 'loaded',
        threads: [expect.objectContaining({ id: parent.id, key: 'AR-1' })],
      });
      expect(
        (await diagnosticsOf(store)).events.find((event) => event.operationId === operationId),
      ).toMatchObject({ boardId: board.id, prefix: board.prefix });
    }
    expect(await store.loadTicketDetailByKey('FIN-1')).toMatchObject({
      status: 'loaded',
      detail: { ticket: { boardId: billing.id } },
    });
  });

  it('#40 returns valid team tickets with a typed owner-thread failure and keeps invalid board reads strict', async () => {
    const { store, input, finance, parent } = await peerWork();
    const created = await store.createChildDeliverable(input);
    if (created.status !== 'created') throw Error('Create failed');
    const unrelated = await store.createRootRequest({
      body: 'Other owner request',
      operationId: newOperationId(),
    });
    if (unrelated.status !== 'created') throw Error('Create failed');
    const db = await openHiveDatabase('owner', () => undefined);
    await db.put('tickets', { ...unrelated.ticket, messageCount: 0 });
    expect(await store.listBoardTickets(finance.id)).toMatchObject({
      status: 'loaded',
      tickets: [created.ticket],
      threadFailure: { operation: 'ticket-list', errorType: 'InvalidStoredData' },
    });
    expect(await store.loadTicketDetail(parent.id)).toMatchObject({ status: 'loaded' });
    await db.put('tickets', { ...created.ticket, messageCount: 0 });
    expect(await store.listBoardTickets(finance.id)).toEqual({
      status: 'failed',
      failure: { operation: 'ticket-list', errorType: 'InvalidStoredData' },
    });
    const listings = (await diagnosticsOf(store)).events.filter(
      (event) => event.event === 'ticket.list',
    );
    expect(new Set(listings.map((event) => event.level))).toEqual(
      new Set(['info', 'warn', 'error']),
    );
    expect(listings.every((event) => event.attempt === 1)).toBe(true);
    db.close();
  });
});

describe('setUp', () => {
  it('rejects missing names without writing records', async () => {
    const store = await open();

    const result = await store.setUp({ companyName: '  ', rootManagerName: '' });

    expect(result).toEqual({
      status: 'rejected',
      fields: ['companyName', 'rootManagerName'],
    });
    expect(await store.reopen()).toEqual({ status: 'setup-required' });
    const diagnostics = await diagnosticsOf(store);
    expect(diagnostics.events.find((event) => event.outcome === 'rejected')).toMatchObject({
      level: 'warn',
      event: 'workspace.setup',
      outcome: 'rejected',
      reason: 'company-name-missing,root-manager-name-missing',
    });
  });

  it('creates the company, root agent, board and prefix, then reopens the same IDs', async () => {
    const store = await open();

    const created = await store.setUp({
      companyName: ' Acme Robotics ',
      rootManagerName: 'Dana Ruiz',
    });

    expect(created.status).toBe('created');
    if (created.status !== 'created') return;
    const { company, rootAgent, board } = created.workspace;
    expect(company.name).toBe('Acme Robotics');
    expect(rootAgent).toMatchObject({ companyId: company.id, name: 'Dana Ruiz', managerId: null });
    expect(board).toMatchObject({
      companyId: company.id,
      ownerAgentId: rootAgent.id,
      prefix: 'AR',
    });

    store.close();
    const reopenedStore = await open();
    expect(await reopenedStore.reopen()).toEqual({
      status: 'reopened',
      workspace: created.workspace,
    });
  });

  it('returns the existing workspace when setup is retried', async () => {
    const store = await open();
    const first = await store.setUp({ companyName: 'Acme', rootManagerName: 'Dana' });
    const retry = await store.setUp({ companyName: 'Other', rootManagerName: 'Lee' });

    expect(first.status).toBe('created');
    expect(retry.status).toBe('existing');
    if (first.status !== 'created' || retry.status !== 'existing') return;
    expect(retry.workspace).toEqual(first.workspace);
  });

  it('lets exactly one of two concurrent connections create the workspace', async () => {
    const [left, right] = await Promise.all([open(), open()]);

    const results = await Promise.all([
      left.setUp({ companyName: 'Acme', rootManagerName: 'Dana' }),
      right.setUp({ companyName: 'Beacon', rootManagerName: 'Lee' }),
    ]);

    expect(results.map((result) => result.status).sort()).toEqual(['created', 'existing']);
    const [a, b] = results;
    if (a.status === 'rejected' || a.status === 'failed') throw new Error('unexpected');
    if (b.status === 'rejected' || b.status === 'failed') throw new Error('unexpected');
    expect(a.workspace).toEqual(b.workspace);

    const events = (await diagnosticsOf(left)).events.filter(
      (event) => event.event === 'workspace.setup',
    );
    expect(events.map((event) => [event.level, event.outcome]).sort()).toEqual([
      ['info', 'created'],
      ['warn', 'existing'],
    ]);
  });

  it('reports a closed database as a typed storage failure and logs it to the console', async () => {
    const store = await open();
    store.close();

    const result = await store.setUp({ companyName: 'Acme', rootManagerName: 'Dana' });

    expect(result).toEqual({
      status: 'failed',
      failure: { operation: 'setup', errorType: 'InvalidStateError' },
    });
    const fallback = vi
      .mocked(console.error)
      .mock.calls.find(([message]) => message === 'Hive could not record a diagnostic event');
    expect(fallback?.[1]).toContain('"attemptedOperation":"setup"');
    expect(fallback?.[1]).toContain('"errorType":"InvalidStateError"');
    expect(fallback?.[1]).not.toContain('Acme');
  });
});

describe('root tickets, claims, messages and idempotency', () => {
  it('creates numbered Work tickets, keeps distinct identical-text sends separate, and replays same operationId', async () => {
    const store = await open();
    const setup = await store.setUp({ companyName: 'Acme Robotics', rootManagerName: 'Rowan' });
    if (setup.status !== 'created') throw new Error('setup failed');

    const empty = await store.createRootRequest({ body: '   ', operationId: newOperationId() });
    expect(empty).toEqual({ status: 'rejected', reason: 'message-empty' });

    const firstOp = newOperationId();
    const first = await store.createRootRequest({
      body: 'Draft the Q3 roadmap.',
      operationId: firstOp,
    });
    expect(first.status).toBe('created');
    if (first.status !== 'created') return;
    expect(first.ticket).toMatchObject({
      key: 'AR-1',
      number: 1,
      kind: 'work',
      state: { status: 'todo' },
      requester: { kind: 'owner' },
      assigneeAgentId: setup.workspace.rootAgent.id,
      nextActor: { kind: 'agent', agentId: setup.workspace.rootAgent.id },
      openingMessage: 'Draft the Q3 roadmap.',
    });

    const replay = await store.createRootRequest({
      body: 'Draft the Q3 roadmap.',
      operationId: firstOp,
    });
    expect(replay).toEqual({
      status: 'replayed',
      ticket: first.ticket,
      message: first.message,
    });

    const editedConflict = await store.createRootRequest({
      body: 'Edited request text.',
      operationId: firstOp,
    });
    expect(editedConflict).toEqual({
      status: 'rejected',
      reason: 'operation-id-conflict',
    });

    const second = await store.createRootRequest({
      body: 'Draft the Q3 roadmap.',
      operationId: newOperationId(),
    });
    expect(second.status).toBe('created');
    if (second.status !== 'created') return;
    expect(second.ticket.key).toBe('AR-2');
    expect(second.ticket.id).not.toBe(first.ticket.id);

    const listed = await store.listBoardTickets();
    expect(listed.status).toBe('loaded');
    if (listed.status !== 'loaded') return;
    expect(listed.tickets.map((ticket) => ticket.key)).toEqual(['AR-1', 'AR-2']);

    const diagnostics = await diagnosticsOf(store);
    const correlated = diagnostics.events.filter((event) => event.operationId === firstOp);
    expect(correlated.map((event) => [event.level, event.outcome, event.reason])).toEqual([
      ['info', 'created', undefined],
      ['warn', 'replayed', 'duplicate-operation'],
      ['warn', 'rejected', 'operation-id-conflict'],
    ]);
    expect(JSON.stringify(diagnostics)).not.toContain('Draft the Q3 roadmap.');
  });

  it('enforces oldest-eligible FIFO claim, single active slot, concurrent claim serialization, and claim replay', async () => {
    const [left, right] = await Promise.all([open(), open()]);
    const setup = await left.setUp({ companyName: 'Acme Robotics', rootManagerName: 'Rowan' });
    if (setup.status !== 'created') throw new Error('setup failed');

    const first = await left.createRootRequest({
      body: 'First request',
      operationId: newOperationId(),
    });
    const second = await left.createRootRequest({
      body: 'Second request',
      operationId: newOperationId(),
    });
    if (first.status !== 'created' || second.status !== 'created') throw new Error('create failed');

    const manager = {
      actor: { kind: 'agent' as const, agentId: setup.workspace.rootAgent.id },
      boardId: setup.workspace.board.id,
    };
    const skipOldest = await left.claimTicket({
      ...manager,
      operationId: newOperationId(),
      ticketId: second.ticket.id,
    });
    expect(skipOldest).toEqual({
      status: 'rejected',
      reason: 'not-oldest-eligible-ticket',
      eligibleTicketId: first.ticket.id,
      eligibleTicketKey: 'AR-1',
    });

    const raceOpA = newOperationId();
    const raceOpB = newOperationId();
    const race = await Promise.all([
      left.claimTicket({ ...manager, operationId: raceOpA }),
      right.claimTicket({ ...manager, operationId: raceOpB }),
    ]);
    expect(race.map((result) => result.status).sort()).toEqual(['claimed', 'rejected']);
    const winner = race.find((result) => result.status === 'claimed');
    const loser = race.find((result) => result.status === 'rejected');
    expect(winner?.ticket.key).toBe('AR-1');
    expect(loser).toEqual({
      status: 'rejected',
      reason: 'active-slot-occupied',
      activeTicketId: first.ticket.id,
      activeTicketKey: 'AR-1',
    });

    const [firstRace] = race;
    const winningOp = firstRace.status === 'claimed' ? raceOpA : raceOpB;
    const claimReplay = await left.claimTicket({ ...manager, operationId: winningOp });
    expect(claimReplay.status).toBe('replayed');
    if (claimReplay.status !== 'replayed') return;
    expect(claimReplay.ticket.key).toBe('AR-1');

    const claimReplaySameTarget = await left.claimTicket({
      ...manager,
      operationId: winningOp,
      ticketId: first.ticket.id,
    });
    expect(claimReplaySameTarget.status).toBe('replayed');

    const claimReplayDifferentTarget = await left.claimTicket({
      ...manager,
      operationId: winningOp,
      ticketId: second.ticket.id,
    });
    expect(claimReplayDifferentTarget).toEqual({
      status: 'rejected',
      reason: 'operation-id-conflict',
    });

    const diagnostics = await diagnosticsOf(left);
    const occupied = diagnostics.events.find(
      (event) => event.reason === 'active-slot-occupied' && event.outcome === 'rejected',
    );
    expect(occupied).toMatchObject({
      level: 'warn',
      event: 'ticket.claim',
      outcome: 'rejected',
      activeTicketId: first.ticket.id,
    });
  });

  it('requires claim before root follow-up, tracks actor turns, keeps identical messages distinct, and deduplicates message replay', async () => {
    const store = await open();
    const setup = await store.setUp({ companyName: 'Acme Robotics', rootManagerName: 'Rowan' });
    if (setup.status !== 'created') throw new Error('setup failed');
    const rootActor = { kind: 'agent', agentId: setup.workspace.rootAgent.id } as const;

    const created = await store.createRootRequest({
      body: 'Plan the release.',
      operationId: newOperationId(),
    });
    if (created.status !== 'created') throw new Error('create failed');

    const beforeClaim = await store.appendTicketMessage({
      ticketId: created.ticket.id,
      actor: rootActor,
      body: 'Which region launches first?',
      operationId: newOperationId(),
    });
    expect(beforeClaim).toEqual({ status: 'rejected', reason: 'ticket-not-in-progress' });

    const claimed = await store.claimTicket({
      actor: rootActor,
      boardId: setup.workspace.board.id,
      operationId: newOperationId(),
    });
    expect(claimed.status).toBe('claimed');

    const followUp = await store.appendTicketMessage({
      ticketId: created.ticket.id,
      actor: rootActor,
      body: 'Which region launches first?',
      operationId: newOperationId(),
    });
    expect(followUp.status).toBe('appended');
    if (followUp.status !== 'appended') return;
    expect(followUp.ticket.nextActor).toEqual({ kind: 'owner' });

    const replyOp = newOperationId();
    const reply = await store.appendTicketMessage({
      ticketId: created.ticket.id,
      actor: { kind: 'owner' },
      body: 'Start with EU.',
      operationId: replyOp,
    });
    expect(reply.status).toBe('appended');
    if (reply.status !== 'appended') return;
    expect(reply.ticket.nextActor).toEqual(rootActor);

    const replay = await store.appendTicketMessage({
      ticketId: created.ticket.id,
      actor: { kind: 'owner' },
      body: 'Start with EU.',
      operationId: replyOp,
    });
    expect(replay).toEqual({
      status: 'replayed',
      ticket: reply.ticket,
      message: reply.message,
    });

    const editedBodyConflict = await store.appendTicketMessage({
      ticketId: created.ticket.id,
      actor: { kind: 'owner' },
      body: 'Start with APAC instead.',
      operationId: replyOp,
    });
    expect(editedBodyConflict).toEqual({
      status: 'rejected',
      reason: 'operation-id-conflict',
    });

    const switchedActorConflict = await store.appendTicketMessage({
      ticketId: created.ticket.id,
      actor: rootActor,
      body: 'Start with EU.',
      operationId: replyOp,
    });
    expect(switchedActorConflict).toEqual({
      status: 'rejected',
      reason: 'operation-id-conflict',
    });

    const distinctSameWords = await store.appendTicketMessage({
      ticketId: created.ticket.id,
      actor: { kind: 'owner' },
      body: 'Start with EU.',
      operationId: newOperationId(),
    });
    expect(distinctSameWords.status).toBe('appended');

    const detail = await store.loadTicketDetailByKey('AR-1');
    expect(detail.status).toBe('loaded');
    if (detail.status !== 'loaded') return;
    expect(
      detail.detail.messages.map((message) => [message.sequence, message.actor.kind, message.body]),
    ).toEqual([
      [1, 'owner', 'Plan the release.'],
      [2, 'agent', 'Which region launches first?'],
      [3, 'owner', 'Start with EU.'],
      [4, 'owner', 'Start with EU.'],
    ]);
    expect(detail.detail.activities.map((activity) => activity.kind)).toEqual([
      'ticket-created',
      'ticket-claimed',
    ]);

    const diagnostics = await diagnosticsOf(store);
    const replayEvents = diagnostics.events.filter((event) => event.operationId === replyOp);
    expect(replayEvents).toHaveLength(4);
    expect(replayEvents[0]).toMatchObject({
      level: 'info',
      event: 'ticket.message.append',
      outcome: 'appended',
      ticketId: created.ticket.id,
      messageId: reply.message.id,
      messageSequence: 3,
      state: 'in-progress',
    });
    expect(replayEvents[1]).toMatchObject({
      level: 'warn',
      event: 'ticket.message.append',
      outcome: 'replayed',
      reason: 'duplicate-operation',
      ticketId: created.ticket.id,
      messageId: reply.message.id,
      messageSequence: 3,
      state: 'in-progress',
    });
    expect(replayEvents[2]).toMatchObject({
      level: 'warn',
      event: 'ticket.message.append',
      outcome: 'rejected',
      reason: 'operation-id-conflict',
      ticketId: created.ticket.id,
    });
    expect(replayEvents[3]).toMatchObject({
      level: 'warn',
      event: 'ticket.message.append',
      outcome: 'rejected',
      reason: 'operation-id-conflict',
      ticketId: created.ticket.id,
    });
    expect(JSON.stringify(diagnostics)).not.toContain('Start with EU.');
    expect(JSON.stringify(diagnostics)).not.toContain('Which region launches first?');
  });

  it('returns not-found for malformed or missing ticket keys and detects corrupted detail counts', async () => {
    const store = await open();
    await store.setUp({ companyName: 'Acme Robotics', rootManagerName: 'Rowan' });
    const created = await store.createRootRequest({
      body: 'Check storage validation.',
      operationId: newOperationId(),
    });
    if (created.status !== 'created') throw new Error('create failed');

    expect(await store.loadTicketDetailByKey('not-a-key')).toEqual({ status: 'not-found' });
    expect(await store.loadTicketDetailByKey('AR-999')).toEqual({ status: 'not-found' });
    expect(
      await store.loadTicketDetail(TicketIdSchema.parse(`ticket-${crypto.randomUUID()}`)),
    ).toEqual({ status: 'not-found' });

    store.close();
    const db = await openHiveDatabase('owner', () => undefined);
    await db.put('tickets', { ...created.ticket, messageCount: 9 });
    db.close();

    const reopened = await open();
    expect(await reopened.loadTicketDetailByKey('AR-1')).toEqual({
      status: 'failed',
      failure: { operation: 'ticket-detail', errorType: 'InvalidStoredData' },
    });
  });

  it('seeds the sample idempotently and finishes after a mid-seed interruption', async () => {
    const sample = await open('sample');
    const setup = await sample.setUp({
      companyName: 'Northstar Studio',
      rootManagerName: 'Mira Chen',
    });
    if (setup.status !== 'created') throw new Error('sample setup failed');

    const seededFirst = await sample.createRootRequest({
      body: 'Prepare the autumn release launch checklist.',
      operationId: OperationIdSchema.parse('sample-ns-1-create'),
    });
    expect(seededFirst.status).toBe('created');
    if (seededFirst.status !== 'created') return;

    const seeded = await ensureSampleTickets(sample, setup.workspace);
    expect(seeded.status).toBe('ready');
    if (seeded.status !== 'ready') return;
    expect(seeded.tickets[0]?.id).toBe(seededFirst.ticket.id);
    expect(seeded.tickets.map((ticket) => [ticket.key, ticket.state.status])).toEqual([
      ['NS-1', 'in-progress'],
      ['NS-2', 'todo'],
    ]);

    const beforeCount = (await diagnosticsOf(sample)).events.length;
    const secondRun = await ensureSampleTickets(sample, setup.workspace);
    expect(secondRun.status).toBe('ready');
    const events = (await diagnosticsOf(sample)).events;
    expect(events).toHaveLength(beforeCount + 1);
    expect(events.at(-1)).toMatchObject({ event: 'ticket.list', outcome: 'loaded', attempt: 1 });
  });

  it('reopens moved sample threads without replaying the seed operations', async () => {
    const store = await open('sample');
    const setup = await store.setUp({
      companyName: 'Northstar Studio',
      rootManagerName: 'Mira Chen',
    });
    if (setup.status !== 'created') throw new Error('Setup failed');
    const { workspace } = setup;
    const seeded = await ensureSampleTickets(store, workspace);
    if (seeded.status !== 'ready') throw new Error('Sample unavailable');
    const actor = { kind: 'agent' as const, agentId: workspace.rootAgent.id };
    for (const ticket of seeded.tickets) {
      const target = { actor, boardId: ticket.boardId, ticketId: ticket.id };
      if (ticket.state.status === 'todo')
        expect(await store.claimTicket({ ...target, operationId: newOperationId() })).toMatchObject(
          { status: 'claimed' },
        );
      expect(
        await store.delegateTicket({
          ...target,
          operationId: newOperationId(),
          expectedRevision: 7,
          expectedAssigneeId: actor.agentId,
          expectedActivityCount: 2,
          expectedMessageCount: ticket.messageCount,
          recipientId: AgentIdSchema.parse('agent-sample-finance'),
          title: 'Launch',
          outcome: 'Checklist',
          criteria: '',
          context: '',
        }),
      ).toMatchObject({ status: 'delegated' });
    }
    const before = await diagnosticsOf(store);
    const reopened = await ensureSampleTickets(store, workspace);
    expect(reopened).toMatchObject({ status: 'ready', tickets: [] });
    const events = (await diagnosticsOf(store)).events;
    expect(events.slice(0, before.events.length)).toEqual(before.events);
    expect(events.slice(before.events.length)).toEqual([
      expect.objectContaining({ event: 'ticket.list', outcome: 'loaded', attempt: 1 }),
    ]);
    expect(await store.listBoardTickets()).toMatchObject({
      threads: [{ key: 'NS-1', messageCount: 3 }, { key: 'NS-2' }],
    });
  });

  it('upgrades a schema v1 browser database in place while preserving existing records and diagnostics', async () => {
    const companyId = 'company-11111111-1111-4111-8111-111111111111';
    const rootAgentId = 'agent-22222222-2222-4222-8222-222222222222';
    const boardId = 'board-33333333-3333-4333-8333-333333333333';
    const createdAt = '2026-12-10T12:00:00.000Z';

    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open('hive-owner', 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        db.createObjectStore('workspace');
        db.createObjectStore('companies', { keyPath: 'id' });
        db.createObjectStore('agents', { keyPath: 'id' });
        db.createObjectStore('boards', { keyPath: 'id' });
        db.createObjectStore('prefixes', { keyPath: 'prefix' });
        db.createObjectStore('diagnostics', { keyPath: 'sequence', autoIncrement: true });
        db.createObjectStore('diagnosticCounters');
      };
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction(
          ['workspace', 'companies', 'agents', 'boards', 'prefixes', 'diagnostics'],
          'readwrite',
        );
        tx.objectStore('workspace').add(
          { companyId, rootAgentId, boardId, setupOperationId: 'op-v1-setup', createdAt },
          WORKSPACE_KEY,
        );
        tx.objectStore('companies').add({ id: companyId, name: 'Legacy Corp', createdAt });
        tx.objectStore('agents').add({
          id: rootAgentId,
          companyId,
          name: 'Rowan',
          managerId: null,
          createdAt,
        });
        tx.objectStore('boards').add({
          id: boardId,
          companyId,
          ownerAgentId: rootAgentId,
          prefix: 'LC',
          createdAt,
        });
        tx.objectStore('prefixes').add({ prefix: 'LC', boardId, issuedAt: createdAt });
        tx.objectStore('diagnostics').add({
          at: createdAt,
          level: 'info',
          event: 'workspace.setup',
          operationId: 'op-v1-setup',
          workspaceKind: 'owner',
          schemaVersion: 1,
          outcome: 'created',
          companyId,
          rootAgentId,
          boardId,
          prefix: 'LC',
        });
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => {
          reject(tx.error ?? new Error('v1 seed failed'));
        };
      };
      request.onerror = () => {
        reject(request.error ?? new Error('v1 open failed'));
      };
    });

    const upgraded = await open('owner');
    const reopened = await upgraded.reopen();
    expect(reopened.status).toBe('reopened');
    if (reopened.status !== 'reopened') return;
    expect(reopened.workspace.company.id).toBe(companyId);
    expect(reopened.workspace.rootAgent.id).toBe(rootAgentId);
    expect(reopened.workspace.board.id).toBe(boardId);
    expect(reopened.workspace.board.prefix).toBe('LC');

    const created = await upgraded.createRootRequest({
      body: 'First ticket after upgrade.',
      operationId: newOperationId(),
    });
    expect(created.status).toBe('created');
    if (created.status !== 'created') return;
    expect(created.ticket.key).toBe('LC-1');

    const diagnostics = await diagnosticsOf(upgraded);
    expect(diagnostics.events.some((event) => event.operationId === 'op-v1-setup')).toBe(true);
    expect(diagnostics.events.some((event) => event.event === 'ticket.create')).toBe(true);
  });
});

describe('workspaces', () => {
  it('keeps owner and sample records in separate databases', async () => {
    const owner = await open('owner');
    const sample = await open('sample');

    await sample.setUp({ companyName: 'Northstar Studio', rootManagerName: 'Mira Chen' });

    expect(await owner.reopen()).toEqual({ status: 'setup-required' });
    const sampleDiagnostics = await diagnosticsOf(sample);
    expect(sampleDiagnostics.workspaceKind).toBe('sample');
    expect((await diagnosticsOf(owner)).events.map((event) => event.outcome)).toEqual([
      'setup-required',
    ]);
  });

  it('reports invalid stored records instead of using them', async () => {
    const store = await open();
    const created = await store.setUp({ companyName: 'Acme', rootManagerName: 'Dana' });
    if (created.status !== 'created') throw new Error('setup failed');
    store.close();

    const db = await openHiveDatabase('owner', () => undefined);
    await db.put('companies', { ...created.workspace.company, name: '' });
    db.close();

    const reopened = await open();
    expect(await reopened.reopen()).toEqual({
      status: 'failed',
      failure: { operation: 'reopen', errorType: 'InvalidStoredData' },
    });
  });
});

describe('diagnostic log', () => {
  it('observes a real duplicate diagnostic request failure without unhandled aborts', async () => {
    const legacy = await openDB('hive-owner', 1, {
      upgrade(db) {
        for (const name of ['workspace', 'diagnosticCounters']) db.createObjectStore(name);
        for (const name of ['companies', 'agents', 'boards'])
          db.createObjectStore(name, { keyPath: 'id' });
        db.createObjectStore('prefixes', { keyPath: 'prefix' });
        const events = db.createObjectStore('diagnostics', {
          keyPath: 'sequence',
          autoIncrement: true,
        });
        events.createIndex('unique-operation', 'operationId', { unique: true });
      },
    });
    legacy.close();
    const db = await openHiveDatabase('owner', () => undefined);
    try {
      const log = createDiagnosticLog('owner', db);
      const event = {
        event: 'workspace.reopen' as const,
        level: 'info' as const,
        operationId: 'duplicate',
        outcome: 'setup-required' as const,
      };
      await log.record(event);
      await log.record(event);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(await db.count('diagnostics')).toBe(1);
      expect(console.error).toHaveBeenCalledWith(
        'Hive could not record a diagnostic event',
        expect.stringContaining('"writeErrorType":"ConstraintError"'),
      );
    } finally {
      db.close();
    }
  });

  it('observes reopen completion when a real pending request aborts', async () => {
    const store = await open();
    await store.setUp({ companyName: 'Atlas', rootManagerName: 'Rowan' });
    const descriptor = Object.getOwnPropertyDescriptor(
      IDBDatabase.prototype,
      'transaction',
    ) as TypedPropertyDescriptor<typeof IDBDatabase.prototype.transaction>;
    const transaction = descriptor.value;
    if (!transaction) throw new Error('Missing native transaction method');
    const intercept = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (
      this: IDBDatabase,
      ...args: Parameters<typeof transaction>
    ) {
      const tx = transaction.apply(this, args);
      if (args[1] === 'readonly' && Array.isArray(args[0]) && args[0].includes('workspace'))
        queueMicrotask(() => {
          tx.abort();
        });
      return tx;
    });
    try {
      expect(await store.reopen()).toEqual({
        status: 'failed',
        failure: { operation: 'reopen', errorType: 'AbortError' },
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect((await diagnosticsOf(store)).events.at(-1)).toMatchObject({
        event: 'workspace.reopen',
        level: 'error',
        outcome: 'failed',
        errorType: 'AbortError',
      });
    } finally {
      intercept.mockRestore();
    }
  });

  it('keeps a bounded history and reports the first retained event and dropped count', async () => {
    const db = await openHiveDatabase('owner', () => undefined);
    const log = createDiagnosticLog('owner', db, 3);

    for (let index = 0; index < 5; index += 1) {
      await log.record({
        level: 'info',
        event: 'workspace.reopen',
        operationId: `op-${String(index)}`,
        outcome: 'setup-required',
      });
    }

    const exported = await log.exportAll();
    db.close();
    expect(exported).toMatchObject({
      capacity: 3,
      retainedCount: 3,
      droppedCount: 2,
      firstRetainedSequence: 3,
    });
    expect(exported.events.map((event) => event.operationId)).toEqual(['op-2', 'op-3', 'op-4']);
  });
});

describe('deriveTicketPrefix', () => {
  it.each([
    ['Acme Robotics', 'AR'],
    ['Northstar Studio', 'NS'],
    ['Acme', 'ACM'],
    ['Café Nova', 'CN'],
    ['a b c d e', 'ABCD'],
    ['日本', 'HQ'],
  ])('derives %s as %s', (name, prefix) => {
    expect(deriveTicketPrefix(name)).toBe(prefix);
  });
});

describe('organization', () => {
  async function setupTree() {
    const store = await open();
    const setup = await store.setUp({ companyName: 'Hive', rootManagerName: 'Rowan' });
    if (setup.status !== 'created') throw new Error('Setup failed');
    const root = setup.workspace.rootAgent.id;
    async function team(name: string, managerId: typeof root, expectedRevision: number) {
      const change = {
        kind: 'team' as const,
        agentId: newAgentId(),
        name,
        teamName: name,
        prefix: deriveTicketPrefix(name),
        managerId,
        role: 'Manager',
        responsibilities: 'Reporting',
      };
      const saved = await store.saveOrganization({
        actor: { kind: 'owner' },
        expectedRevision,
        change,
      });
      if (saved.status !== 'saved') throw new Error('Create team failed');
      return change.agentId;
    }
    const maya = await team('Finance', root, 0);
    const dana = await team('Billing', maya, 1);
    const lee = await team('Collections', dana, 2);
    return { store, root, maya, dana, lee };
  }

  async function claimedWork() {
    const tree = await setupTree();
    const { store, root, maya } = tree;
    const created = await store.createRootRequest({
      body: 'Private renewal request',
      operationId: newOperationId(),
    });
    if (created.status !== 'created') throw new Error('Request failed');
    const claim = {
      actor: { kind: 'agent' as const, agentId: root },
      boardId: created.ticket.boardId,
      ticketId: created.ticket.id,
    };
    const claimed = await store.claimTicket({ ...claim, operationId: newOperationId() });
    if (claimed.status !== 'claimed') throw new Error('Claim failed');
    const input = {
      ...claim,
      operationId: newOperationId(),
      expectedAssigneeId: root,
      expectedRevision: 3,
      expectedActivityCount: 2,
      expectedMessageCount: 1,
      recipientId: maya,
      title: ' Renewal ',
      outcome: ' Quote the plan ',
      criteria: '   ',
      context: 'Private instructions',
    };
    return { ...tree, claim, input, ticket: claimed.ticket };
  }

  it('delegation rejects stale revisions, wrong actors and indirect reports without changing Work', async () => {
    const { store, input, maya, dana, ticket } = await claimedWork();
    const before = await store.loadTicketDetail(ticket.id);
    const missing = { ...input, title: '  ', outcome: '  ', recipientId: null };
    expect(await store.delegateTicket(missing)).toEqual({
      status: 'rejected',
      reason: 'missing-fields',
      fields: ['title', 'outcome', 'recipientId'],
    });
    expect((await diagnosticsOf(store)).events).toContainEqual(
      expect.objectContaining({
        operationId: input.operationId,
        event: 'ticket.delegate',
        level: 'warn',
        reason: 'missing:title,outcome,recipientId',
      }),
    );
    for (const change of [
      { actor: { kind: 'owner' as const } },
      { actor: { kind: 'agent' as const, agentId: maya } },
      { recipientId: dana },
      { expectedRevision: 2 },
      { expectedActivityCount: 1 },
      { expectedAssigneeId: maya },
      { title: '  ' },
      { outcome: '' },
    ]) {
      expect(await store.delegateTicket({ ...input, ...change })).toMatchObject({
        status: 'rejected',
      });
    }
    expect(await store.loadTicketDetail(ticket.id)).toEqual(before);
    expect(
      await store.appendTicketMessage({
        ticketId: ticket.id,
        actor: { kind: 'owner' },
        body: 'Updated deadline',
        operationId: newOperationId(),
      }),
    ).toMatchObject({ status: 'appended' });
    expect(await store.delegateTicket(input)).toEqual({
      status: 'rejected',
      reason: 'stale-ticket',
    });
    const fresh = { ...input, expectedMessageCount: 2 };
    expect(
      await store.saveOrganization({
        actor: { kind: 'owner' },
        expectedRevision: 3,
        change: {
          kind: 'profile',
          agentId: dana,
          managerId: maya,
          role: 'Lead',
          responsibilities: 'Billing',
        },
      }),
    ).toMatchObject({ status: 'saved' });
    expect(await store.delegateTicket(fresh)).toEqual({
      status: 'rejected',
      reason: 'stale-organization',
    });
    const logs = await diagnosticsOf(store);
    expect(logs.events).toContainEqual(
      expect.objectContaining({
        event: 'ticket.delegate',
        level: 'warn',
        reason: 'not-direct-report',
        attemptedManagerId: input.actor.agentId,
        previousManagerId: maya,
      }),
    );
    expect(logs.events).toContainEqual(
      expect.objectContaining({
        reason: 'stale-ticket',
        expectedMessageCount: 1,
        observedMessageCount: 2,
      }),
    );
    expect(JSON.stringify(logs)).not.toMatch(/Private|Quote the plan/);
  });

  it('delegation serializes two connections, releases the slot, and replays only identical handoffs', async () => {
    const { store, input, ticket, maya, claim, dana } = await claimedWork();
    const other = await open();
    const second = await store.createRootRequest({ body: 'Second', operationId: newOperationId() });
    if (second.status !== 'created') throw new Error('Second failed');
    const finance = await store.createRootRequest({
      body: 'Existing Finance ticket',
      operationId: newOperationId(),
    });
    const organization = await store.loadOrganization();
    if (finance.status !== 'created' || organization.status !== 'loaded')
      throw new Error('Finance fixture failed');
    const board = organization.organization.boards.find((board) => board.ownerAgentId === maya);
    if (!board) throw new Error('Finance board missing');
    const fixture = await openHiveDatabase('owner', () => undefined);
    try {
      const tx = fixture.transaction(['tickets', 'ticketCounters'], 'readwrite');
      await Promise.all([
        tx.objectStore('tickets').put({
          ...finance.ticket,
          boardId: board.id,
          assigneeAgentId: maya,
          nextActor: { kind: 'agent', agentId: maya },
          number: 1,
          key: formatTicketKey(board.prefix, 1),
        }),
        tx.objectStore('ticketCounters').add({ boardId: board.id, lastNumber: 1 }),
        tx.done,
      ]);
    } finally {
      fixture.close();
    }
    const rival = { ...input, operationId: newOperationId() };
    const race = await Promise.all([store.delegateTicket(input), other.delegateTicket(rival)]);
    expect(race.map((r) => r.status).sort()).toEqual(['delegated', 'rejected']);
    const winning = race[0].status === 'delegated' ? input : rival;
    const replay = await store.delegateTicket(winning);
    if (replay.status !== 'replayed') throw new Error('Not replayed');
    const moved = replay.ticket;
    const collided = await store.listBoardTickets(moved.boardId);
    if (collided.status !== 'loaded') throw new Error('Cannot read receiving board');
    expect(collided.tickets.map((ticket) => ticket.key).sort()).toEqual(
      [ticket.key, 'FIN-1'].sort(),
    );
    expect(moved.boardId).not.toBe(ticket.boardId);
    expect(moved.brief).toStrictEqual({ title: 'Renewal', outcome: 'Quote the plan' });
    expect(moved).toMatchObject({
      id: ticket.id,
      key: ticket.key,
      number: ticket.number,
      requester: ticket.requester,
      activityCount: 3,
      assigneeAgentId: maya,
      nextActor: { kind: 'agent', agentId: maya },
      state: { status: 'todo' },
    });
    for (const change of [
      { recipientId: dana },
      { context: 'Changed' },
      { title: 'Other' },
      { expectedMessageCount: 2 },
    ]) {
      expect(await store.delegateTicket({ ...winning, ...change })).toEqual({
        status: 'rejected',
        reason: 'operation-id-conflict',
      });
    }
    expect(
      await store.claimTicket({ ...claim, operationId: newOperationId(), boardId: moved.boardId }),
    ).toMatchObject({ status: 'rejected' });
    expect(
      await store.claimTicket({
        ...claim,
        ticketId: second.ticket.id,
        operationId: newOperationId(),
      }),
    ).toMatchObject({ status: 'claimed' });
    expect(
      await store.delegateTicket({
        ...input,
        ticketId: second.ticket.id,
        operationId: newOperationId(),
      }),
    ).toMatchObject({ status: 'delegated' });
    const mayaClaim = {
      actor: { kind: 'agent' as const, agentId: maya },
      boardId: moved.boardId,
      ticketId: moved.id,
      operationId: newOperationId(),
    };
    expect(await store.claimTicket({ ...mayaClaim, ticketId: second.ticket.id })).toMatchObject({
      status: 'rejected',
      reason: 'not-oldest-eligible-ticket',
    });
    expect(await store.claimTicket(mayaClaim)).toMatchObject({ status: 'claimed' });
    expect(
      await store.claimTicket({
        ...mayaClaim,
        ticketId: second.ticket.id,
        operationId: newOperationId(),
      }),
    ).toMatchObject({ status: 'rejected', reason: 'active-slot-occupied' });
    expect(await store.claimTicket({ ...claim, operationId: mayaClaim.operationId })).toMatchObject(
      { status: 'rejected' },
    );
    expect(
      await store.delegateTicket({
        ...input,
        ...mayaClaim,
        operationId: newOperationId(),
        expectedAssigneeId: maya,
        expectedActivityCount: 4,
        recipientId: dana,
        title: 'Changed',
      }),
    ).toMatchObject({ status: 'rejected' });
    const loaded = await other.loadTicketDetail(ticket.id);
    if (loaded.status !== 'loaded') throw new Error('Missing ticket');
    expect(loaded.detail.activities.map((a) => a.kind)).toEqual([
      'ticket-created',
      'ticket-claimed',
      'ticket-delegated',
      'ticket-claimed',
    ]);
    expect(loaded.detail.messages.map((m) => m.body)).toEqual([ticket.openingMessage]);
  });

  it('delegation rolls back the ticket and receipt when history collides', async () => {
    const { store, input, ticket } = await claimedWork();
    const db = await openHiveDatabase('owner', () => undefined);
    try {
      const [first] = await db.getAll('ticketActivities');
      if (!first) throw new Error('Missing activity');
      await db.add('ticketActivities', { ...first, id: newActivityId(), sequence: 3 });
      expect(await store.delegateTicket(input)).toEqual({
        status: 'failed',
        failure: { operation: 'ticket-delegate', errorType: 'ConstraintError' },
      });
      expect(await db.get('tickets', ticket.id)).toEqual(ticket);
      expect(await db.get('operations', input.operationId)).toBeUndefined();
      expect((await diagnosticsOf(store)).events.at(-1)).toMatchObject({
        level: 'error',
        errorType: 'ConstraintError',
        ticketId: ticket.id,
      });
    } finally {
      db.close();
    }
  });

  it('delegation upgrades v3 board indexes without losing counters, keys or equal numbers', async () => {
    const legacy = await openDB('hive-owner', 3, {
      upgrade(db) {
        const tickets = db.createObjectStore('tickets', { keyPath: 'id' });
        tickets.createIndex('by-key', 'key', { unique: true });
        tickets.createIndex('by-board-number', ['boardId', 'number'], { unique: true });
        tickets.createIndex(
          'by-board-assignee-status-number',
          ['boardId', 'assigneeAgentId', 'state.status', 'number'],
          { unique: true },
        );
        db.createObjectStore('ticketCounters', { keyPath: 'boardId' });
      },
    });
    const record = {
      companyId: 'company-legacy',
      kind: 'work',
      requester: { kind: 'owner' },
      nextActor: { kind: 'agent', agentId: 'agent-rowan' },
      openingMessageId: 'msg-legacy',
      openingMessage: 'Legacy',
      messageCount: 1,
      activityCount: 1,
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:00:00.000Z',
      id: 'ticket-a',
      key: 'AR-1',
      boardId: 'board-root',
      assigneeAgentId: 'agent-rowan',
      state: { status: 'todo' },
      number: 1,
    };
    const finance = {
      ...record,
      id: 'ticket-b',
      key: 'FIN-1',
      boardId: 'board-finance',
      assigneeAgentId: 'agent-maya',
    };
    await legacy.add('tickets', record);
    await legacy.add('tickets', finance);
    await legacy.add('ticketCounters', { boardId: record.boardId, lastNumber: 1 });
    legacy.close();
    const db = await openHiveDatabase('owner', () => undefined);
    try {
      expect(db.version).toBe(6);
      const tx = db.transaction('tickets', 'readwrite');
      expect(tx.store.index('by-key').unique).toBe(true);
      const saved = await tx.store.get(TicketIdSchema.parse(record.id));
      const destination = await tx.store.get(TicketIdSchema.parse(finance.id));
      if (!saved || !destination) throw new Error('Lost ticket');
      await tx.store.put({
        ...saved,
        boardId: destination.boardId,
        assigneeAgentId: destination.assigneeAgentId,
      });
      await tx.done;
      expect(
        await db.getAllFromIndex('tickets', 'by-board-number', [destination.boardId, 1]),
      ).toHaveLength(2);
      expect(await db.get('ticketCounters', saved.boardId)).toEqual({
        boardId: saved.boardId,
        lastNumber: 1,
      });
    } finally {
      db.close();
    }
  });

  it('rejects an entire multi-level cycle and preserves the moving subtree and board on a valid move', async () => {
    const { store, maya, dana, lee, root } = await setupTree();
    const before = await store.loadOrganization();
    if (before.status !== 'loaded') throw new Error('Read failed');
    const change = {
      kind: 'profile' as const,
      agentId: maya,
      managerId: lee,
      role: 'Lead',
      responsibilities: 'Invoices',
    };
    const input = { actor: { kind: 'owner' as const }, expectedRevision: 3, change };
    expect(await store.saveOrganization(input)).toMatchObject({
      status: 'rejected',
      reason: 'reporting-cycle',
      path: [maya, lee, dana, maya],
    });
    for (const invalid of [
      { managerId: maya },
      { managerId: newAgentId() },
      { agentId: root, managerId: maya },
      { managerId: null },
      { scale: 2, managerId: root },
    ]) {
      expect(
        await store.saveOrganization({ ...input, change: { ...change, ...invalid } }),
      ).toMatchObject({ status: 'rejected' });
    }
    expect(await store.loadOrganization()).toEqual(before);
    const moved = await store.saveOrganization({
      ...input,
      change: { ...change, agentId: dana, managerId: root },
    });
    if (moved.status !== 'saved') throw new Error('Move failed');
    expect(moved.organization.boards).toEqual(before.organization.boards);
    expect(moved.organization.agents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: lee, managerId: dana }),
        expect.objectContaining({ id: dana, managerId: root }),
      ]),
    );
  });

  it('reserves prefixes atomically, checks ownership, and serializes competing connections', async () => {
    const { store, root } = await setupTree();
    const other = await open();
    const before = await store.loadOrganization();
    const change = {
      kind: 'team' as const,
      agentId: newAgentId(),
      name: 'Bea',
      teamName: 'Payments',
      prefix: deriveTicketPrefix('Hive'),
      managerId: root,
      role: 'Lead',
      responsibilities: 'Invoices',
    };
    const input = { actor: { kind: 'owner' as const }, expectedRevision: 3, change };
    expect(await store.saveOrganization(input)).toMatchObject({
      status: 'rejected',
      reason: 'prefix-taken',
    });
    expect(
      await store.saveOrganization({ ...input, actor: { kind: 'agent', agentId: root } }),
    ).toMatchObject({ status: 'rejected', reason: 'owner-required' });
    expect(await store.loadOrganization()).toEqual(before);
    const results = await Promise.all(
      [store, other].map((connection) =>
        connection.saveOrganization({
          ...input,
          change: { ...change, agentId: newAgentId(), prefix: deriveTicketPrefix('Payments') },
        }),
      ),
    );
    expect(results).toContainEqual(
      expect.objectContaining({ status: 'rejected', reason: 'stale-revision' }),
    );
    const winner = results.find((result) => result.status === 'saved');
    expect(winner?.organization.agents).toHaveLength(5);
    expect(winner?.organization.prefixes).toHaveLength(5);
    const persisted = await other.loadOrganization();
    if (!winner || persisted.status !== 'loaded') throw new Error('Missing successful edit');
    expect(persisted.organization.orgRevision).toBe(4);
    for (const key of ['agents', 'boards', 'prefixes'] as const) {
      expect(persisted.organization[key]).toHaveLength(5);
      for (const record of winner.organization[key])
        expect(persisted.organization[key]).toContainEqual(record);
    }
  });

  it('rejects invalid Scale, SME managers and corrupt foreign records without overwriting them', async () => {
    const { store, root, maya } = await setupTree();
    const actor = { kind: 'owner' as const };
    const agentId = newAgentId();
    const profile = { agentId, managerId: root, role: 'Analyst', responsibilities: 'Invoices' };
    expect(
      await store.saveOrganization({
        actor,
        expectedRevision: 3,
        change: { ...profile, kind: 'sme', name: 'Ben' },
      }),
    ).toMatchObject({ status: 'saved' });
    const before = await store.loadOrganization();
    for (const scale of [0, -1, 0.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(
        await store.saveOrganization({
          actor,
          expectedRevision: 7,
          change: { ...profile, kind: 'profile', scale },
        }),
      ).toMatchObject({ status: 'rejected' });
    }
    expect(
      await store.saveOrganization({
        actor,
        expectedRevision: 4,
        change: { ...profile, kind: 'profile', agentId: maya, managerId: agentId },
      }),
    ).toMatchObject({ status: 'rejected', reason: 'invalid-manager' });
    expect(await store.loadOrganization()).toEqual(before);
    const db = await openHiveDatabase('owner', () => undefined);
    try {
      const agent = await db.get('agents', agentId);
      if (!agent) throw new Error('Missing agent');
      await db.put('agents', { ...agent, companyId: newCompanyId() });
      expect(
        await store.saveOrganization({
          actor,
          expectedRevision: 7,
          change: { ...profile, kind: 'profile', scale: 2 },
        }),
      ).toMatchObject({ status: 'failed', failure: { errorType: 'InvalidStoredData' } });
      expect((await db.get('workspace', 'current'))?.orgRevision).toBe(4);
    } finally {
      db.close();
    }
  });

  it('resumes a partial sample tree after NS-2, even across concurrent opens, without changing earlier edits', async () => {
    const left = await open('sample');
    const right = await open('sample');
    const setup = await left.setUp({
      companyName: 'Northstar Studio',
      rootManagerName: 'Mira Chen',
    });
    if (setup.status !== 'created') throw new Error('Sample setup failed');
    const { workspace } = setup;
    for (const body of ['Existing request', 'Other request']) {
      expect((await left.createRootRequest({ body, operationId: newOperationId() })).status).toBe(
        'created',
      );
    }
    const tickets = await left.listBoardTickets();
    const maya = {
      kind: 'team' as const,
      agentId: AgentIdSchema.parse('agent-sample-finance'),
      managerId: workspace.rootAgent.id,
      teamName: 'Finance',
      name: 'Maya',
      prefix: deriveTicketPrefix('Finance'),
      role: 'Owner edit',
      responsibilities: 'Edited responsibilities',
    };
    expect(
      (await left.saveOrganization({ actor: { kind: 'owner' }, expectedRevision: 0, change: maya }))
        .status,
    ).toBe('saved');
    const seeded = await Promise.all(
      [left, right].map((store) => ensureSampleTickets(store, workspace)),
    );
    expect(seeded.map((seed) => seed.status)).toEqual(['ready', 'ready']);
    const result = await left.loadOrganization();
    if (result.status !== 'loaded') throw new Error('Sample tree missing');
    expect(result.organization.agents).toHaveLength(8);
    expect(result.organization.boards).toHaveLength(5);
    expect(result.organization.prefixes).toHaveLength(5);
    expect(result.organization.agents.find((agent) => agent.id === maya.agentId)).toMatchObject({
      role: maya.role,
      responsibilities: maya.responsibilities,
    });
    expect((await ensureSampleTickets(right, workspace)).status).toBe('ready');
    expect(await right.loadOrganization()).toEqual(result);
    expect(await right.listBoardTickets()).toEqual(tickets);
  });

  it('rolls back an agent, board, prefix and revision when a later IndexedDB request fails', async () => {
    const legacy = await openDB('hive-owner', 1, {
      upgrade(db) {
        db.createObjectStore('workspace');
        db.createObjectStore('companies', { keyPath: 'id' });
        db.createObjectStore('agents', { keyPath: 'id' });
        const boards = db.createObjectStore('boards', { keyPath: 'id' });
        // A real constraint on the second write forces an abort after the agent insert.
        boards.createIndex('one-board-only', 'companyId', { unique: true });
        db.createObjectStore('prefixes', { keyPath: 'prefix' });
        db.createObjectStore('diagnostics', { keyPath: 'sequence', autoIncrement: true });
        db.createObjectStore('diagnosticCounters');
      },
    });
    legacy.close();
    const store = await open();
    const setup = await store.setUp({ companyName: 'Atlas', rootManagerName: 'Rowan' });
    if (setup.status !== 'created') throw new Error('Setup failed');
    const before = await store.loadOrganization();
    const change = {
      kind: 'team' as const,
      agentId: newAgentId(),
      managerId: setup.workspace.rootAgent.id,
      teamName: 'Finance',
      name: 'Maya',
      prefix: deriveTicketPrefix('Finance'),
      role: 'Lead',
      responsibilities: 'Reporting',
    };
    expect(
      await store.saveOrganization({ actor: { kind: 'owner' }, expectedRevision: 0, change }),
    ).toMatchObject({ status: 'failed', failure: { operation: 'org-save' } });
    expect(await store.loadOrganization()).toEqual(before);
    const event = (await diagnosticsOf(store)).events.at(-1);
    expect(event).toMatchObject({
      event: 'organization.edit',
      level: 'error',
      outcome: 'failed',
      errorType: 'ConstraintError',
    });
  });

  it('retains correlated console evidence without profile text if the database closes', async () => {
    const { store, maya, root } = await setupTree();
    store.close();
    const change = {
      kind: 'profile' as const,
      agentId: maya,
      managerId: root,
      role: 'Private instructions',
      responsibilities: 'Private notes',
    };
    expect(
      await store.saveOrganization({ actor: { kind: 'owner' }, expectedRevision: 3, change }),
    ).toEqual({
      status: 'failed',
      failure: { operation: 'org-save', errorType: 'InvalidStateError' },
    });
    const failure = vi
      .mocked(console.error)
      .mock.calls.find(([label]) => label === 'Hive organization.edit failed');
    const start = vi
      .mocked(console.info)
      .mock.calls.findLast(([label]) => label === 'Hive organization.edit started');
    const event = JSON.parse(String(failure?.[1])) as { operationId: string };
    expect(event).toMatchObject({
      level: 'error',
      attemptedOperation: 'org-save',
      agentId: maya,
      errorType: 'InvalidStateError',
    });
    expect(start?.[1]).toContain(event.operationId);
    expect(JSON.stringify([start, failure])).not.toContain('Private');
  });

  it('does not apply root operations to a ticket on a different board', async () => {
    const { store, maya } = await setupTree();
    const created = await store.createRootRequest({
      body: 'Board fixture',
      operationId: newOperationId(),
    });
    const snapshot = await store.loadOrganization();
    if (created.status !== 'created' || snapshot.status !== 'loaded')
      throw new Error('Missing board fixture');
    const board = snapshot.organization.boards.find((item) => item.ownerAgentId === maya);
    if (!board) throw new Error('Missing Finance board');
    const ticket = {
      ...created.ticket,
      boardId: board.id,
      assigneeAgentId: maya,
      key: formatTicketKey(board.prefix, 1),
      nextActor: { kind: 'agent' as const, agentId: maya },
    };
    const db = await openHiveDatabase('owner', () => undefined);
    try {
      await db.put('tickets', ticket);
    } finally {
      db.close();
    }
    expect(await store.listBoardTickets()).toEqual({ status: 'loaded', tickets: [], threads: [] });
    expect(await store.listBoardTickets(board.id)).toEqual({
      status: 'loaded',
      tickets: [ticket],
      threads: [],
    });
    const before = await store.loadTicketDetail(ticket.id);
    expect(
      (
        await store.claimTicket({
          actor: { kind: 'agent', agentId: snapshot.organization.rootAgentId },
          boardId: created.ticket.boardId,
          ticketId: ticket.id,
          operationId: newOperationId(),
        })
      ).status,
    ).toBe('rejected');
    expect(
      (
        await store.appendTicketMessage({
          ticketId: ticket.id,
          actor: { kind: 'owner' },
          body: 'Wrong board',
          operationId: newOperationId(),
        })
      ).status,
    ).toBe('rejected');
    expect(await store.loadTicketDetail(ticket.id)).toEqual(before);
  });
});

describe('replica pickup', () => {
  async function readyWork(total = 3) {
    const fixture = await peerWork();
    const tickets: Ticket[] = [];
    for (let index = 0; index < total; index += 1) {
      const created = await fixture.store.createChildDeliverable({
        ...fixture.input,
        operationId: newOperationId(),
      });
      if (created.status !== 'created') throw Error('Child failed');
      tickets.push(await fixture.delegate(await fixture.claim(created.ticket), fixture.ben));
    }
    const db = await openHiveDatabase('owner', () => undefined);
    for (const [index, ticket] of tickets.entries()) {
      const ready = {
        ...ticket,
        originalReadyAt: new Date(Date.UTC(2026, 11, 12, 0, 0, index)).toISOString(),
      };
      await db.put('tickets', ready);
      tickets[index] = ready;
    }
    db.close();
    const saved = await fixture.store.saveOrganization({
      actor: { kind: 'owner' },
      expectedRevision: fixture.organization.orgRevision,
      change: {
        kind: 'profile',
        agentId: fixture.ben,
        managerId: fixture.maya,
        role: '',
        responsibilities: '',
        scale: 2,
      },
    });
    if (saved.status !== 'saved') throw Error('Scale failed');
    const input = {
      actor: { kind: 'agent' as const, agentId: fixture.ben },
      boardId: fixture.finance.id,
      operationId: newOperationId(),
    };
    return {
      ...fixture,
      tickets,
      input,
      childInput: fixture.input,
      revision: saved.organization.orgRevision,
    };
  }

  async function statuses(store: WorkspaceStore) {
    const result = await store.loadOrganizationStatus();
    if (result.status !== 'loaded') throw Error(result.failure.errorType);
    return result.agents;
  }

  it('org status agrees with agent work during pickup, draining and multiple blockers', async () => {
    const { store, input, revision, ben, maya, dana, sales, tickets } = await readyWork(2);
    const agents = await statuses(store);
    expect(agents.get(ben)).toMatchObject({ status: 'Ready', target: 2, active: 0 });
    expect(agents.get(ben)?.worklist).toHaveLength(2);
    expect(agents.get(dana)?.status).toBe('Idle');
    expect(agents.get(sales)?.status).toBe('Working');
    const first = await store.claimTicket(input);
    if (first.status !== 'claimed') throw Error('First claim failed');
    expect((await statuses(store)).get(ben)).toMatchObject({
      status: 'Working',
      active: 1,
      latest: { kind: 'ticket-claimed', key: 'FIN-1' },
      nextItem: { ticket: { id: tickets[1]?.id } },
    });
    expect((await store.claimTicket({ ...input, operationId: newOperationId() })).status).toBe(
      'claimed',
    );
    expect(
      (
        await store.saveOrganization({
          actor: { kind: 'owner' },
          expectedRevision: revision,
          change: {
            kind: 'profile',
            agentId: ben,
            managerId: maya,
            role: '',
            responsibilities: '',
            scale: 1,
          },
        })
      ).status,
    ).toBe('saved');
    expect((await statuses(store)).get(ben)).toMatchObject({
      status: 'Working',
      active: 2,
      target: 1,
      draining: true,
    });
    for (const ticket of tickets) {
      const question = await store.requestQuestionAssistance({
        actor: input.actor,
        operationId: newOperationId(),
        originTicketId: ticket.id,
        targetAgentId: sales,
        blocking: true,
        questionPrompt: 'Confirm the margin?',
      });
      expect(question.status).toBe('requested');
      if (ticket.id === first.ticket.id) {
        expect((await statuses(store)).get(ben)).toMatchObject({ status: 'Working', active: 1 });
        expect(
          (
            await store.createClarification({
              actor: input.actor,
              operationId: newOperationId(),
              ticketId: ticket.id,
              routeKind: 'brief',
              blocking: true,
              question: 'Which year?',
            })
          ).status,
        ).toBe('created');
      }
    }
    const waiting = (await statuses(store)).get(ben);
    expect(waiting).toMatchObject({ status: 'Waiting', active: 0, draining: false });
    expect(waiting?.waits[0]).toMatchObject({ kind: 'question', actor: { agentId: maya } });
    expect(waiting?.waits[0]?.blockers).toHaveLength(2);
    expect(await store.loadAgentWork(ben)).toMatchObject({
      summary: { status: 'Waiting', waiting: waiting?.waiting },
    });
  });

  it('org status keeps an older clarification visible beside ready work and ignores replays', async () => {
    const { store, input, ben, maya, root } = await readyWork(2);
    const updates: (string | null)[] = [];
    const stop = store.onWorkChanged((id) => updates.push(id));
    const first = await store.claimTicket(input);
    if (first.status !== 'claimed') throw Error('Claim failed');
    expect((await store.claimTicket(input)).status).toBe('replayed');
    const ticketId = first.ticket.id;
    const clarification = await store.createClarification({
      actor: input.actor,
      operationId: newOperationId(),
      ticketId,
      routeKind: 'brief',
      blocking: true,
      question: 'Which period?',
    });
    if (clarification.status !== 'created') throw Error('Clarification failed');
    const summary = (await statuses(store)).get(ben);
    expect(summary).toMatchObject({
      status: 'Ready',
      active: 0,
      waits: [{ kind: 'clarification', actor: { agentId: maya } }],
      latest: { kind: 'ticket-clarification-opened' },
    });
    expect(summary?.worklist).toHaveLength(1);
    expect(
      (
        await store.claimTicket({
          ...input,
          actor: { kind: 'agent', agentId: root },
          operationId: newOperationId(),
        })
      ).status,
    ).toBe('rejected');
    expect(updates).toHaveLength(2);
    expect(updates[0]).toBe(input.operationId);
    stop();
  });

  it('org status accepts only valid changes from the same workspace channel', async () => {
    const { store, root } = await peerWork();
    const peer = await open();
    const sample = await open('sample');
    await sample.setUp({ companyName: 'Northstar Studio', rootManagerName: 'Mira Chen' });
    const ownerChanges: (string | null)[] = [];
    const sampleChanges: (string | null)[] = [];
    const ownerId = newOperationId();
    const sampleId = newOperationId();
    const received = new Promise<void>((resolve) => {
      peer.onWorkChanged((id) => {
        ownerChanges.push(id);
        if (id === ownerId) resolve();
      });
    });
    sample.onWorkChanged((id) => sampleChanges.push(id));
    const channel = new BroadcastChannel(DATABASE_NAMES.owner + '-status');
    try {
      channel.postMessage({ message: 'PRIVATE-CHANNEL' });
      channel.postMessage('PRIVATE-CHANNEL');
      channel.postMessage('op-' + 'x'.repeat(256));
      expect(
        (await sample.createRootRequest({ operationId: sampleId, body: 'Sample request' })).status,
      ).toBe('created');
      expect(
        (await store.createRootRequest({ operationId: ownerId, body: 'Owner request' })).status,
      ).toBe('created');
      await received;
      expect((await statuses(peer)).get(root)?.nextItem?.ticket.key).toBe('AR-2');
      expect((await statuses(sample)).has(root)).toBe(false);
      expect(ownerChanges).toEqual([ownerId]);
      expect(sampleChanges).toEqual([sampleId]);
      expect(JSON.stringify(await diagnosticsOf(peer))).not.toContain('PRIVATE-CHANNEL');
    } finally {
      channel.close();
    }
  });

  it('org status warns once when a closed channel cannot publish and preserves both committed writes', async () => {
    const { store, root } = await peerWork();
    const updates: (string | null)[] = [];
    const stop = store.onWorkChanged((id) => updates.push(id));
    // Capture the native channel so its next post hits the browser's closed-channel error.
    const posts = vi.spyOn(BroadcastChannel.prototype, 'postMessage');
    const first = await store.createRootRequest({ operationId: newOperationId(), body: 'First' });
    if (first.status !== 'created') throw Error('Create failed');
    const channel = posts.mock.contexts[0];
    if (!(channel instanceof BroadcastChannel)) throw Error('Missing workspace channel');
    posts.mockRestore();
    channel.close();
    for (const body of ['Second', 'Third']) {
      expect((await store.createRootRequest({ operationId: newOperationId(), body })).status).toBe(
        'created',
      );
    }
    stop();
    const other = await open();
    expect((await statuses(other)).get(root)?.worklist.map((item) => item.ticket.key)).toEqual([
      'AR-2',
      'AR-3',
      'AR-4',
    ]);
    expect(updates.filter((id) => id === null)).toHaveLength(1);
    expect(updates.filter((id) => id !== null)).toHaveLength(3);
    const log = await diagnosticsOf(other);
    expect(log.events.filter((row) => row.reason === 'live-unavailable')).toMatchObject([
      { level: 'warn', errorType: 'InvalidStateError' },
    ]);
  });

  it('org status orders a mixed queue and retains moved and completed activity despite irrelevant done fields', async () => {
    const { store, input, childInput, revision, ben, maya } = await readyWork(1);
    const claim = await store.claimTicket(input);
    if (claim.status !== 'claimed' || claim.ticket.state.status !== 'in-progress')
      throw Error('Claim failed');
    const ticketId = claim.ticket.id;
    expect((await statuses(store)).get(maya)?.latest).toMatchObject({
      kind: 'ticket-delegated',
      key: 'FIN-1',
    });
    const submission = await store.submitTicketForReview({
      actor: input.actor,
      operationId: newOperationId(),
      ticketId,
      expectedExecutionAttemptId: claim.ticket.state.executionAttemptId,
      expectedActivityCount: claim.ticket.activityCount,
      result: 'Private result',
      evidence: [{ kind: 'note', body: 'Private evidence' }],
    });
    if (submission.status !== 'submitted') throw Error('Submission failed');
    const assignment = await store.createChildDeliverable({
      ...childInput,
      expectedRevision: revision,
      operationId: newOperationId(),
    });
    if (assignment.status !== 'created') throw Error('Child failed');
    const mixed = (await statuses(store)).get(maya);
    expect(mixed).toMatchObject({
      status: 'Ready',
      nextItem: { kind: 'review', ticket: { id: ticketId } },
      worklist: [
        { kind: 'review', ticket: { id: ticketId } },
        { kind: 'assignment', ticket: { id: assignment.ticket.id } },
      ],
    });
    expect(mixed?.worklist).toHaveLength(2);
    expect(await store.loadAgentWork(maya)).toMatchObject({
      status: 'loaded',
      summary: { status: 'Ready', worklist: mixed?.worklist, nextItem: mixed?.nextItem },
    });
    const review = {
      actor: { kind: 'agent' as const, agentId: maya },
      ticketId,
      expectedRevisionId: submission.revision.id,
      expectedRevisionNumber: 1,
    };
    const started = await store.startTicketReview({ ...review, operationId: newOperationId() });
    if (started.status !== 'review-started') throw Error('Review failed');
    const done = await store.decideTicketReview({
      ...review,
      operationId: newOperationId(),
      decision: 'approve',
      feedback: '',
      expectedReviewAttemptId: started.activity.id,
    });
    if (done.status !== 'approved') throw Error('Approval failed');
    const db = await openHiveDatabase('owner', () => undefined);
    await db.put('tickets', { ...done.ticket, openingMessage: '' });
    db.close();
    const result = await statuses(store);
    expect(result.get(ben)).toMatchObject({
      status: 'Idle',
      latest: { kind: 'ticket-submitted', key: 'FIN-1' },
    });
    expect(result.get(maya)).toMatchObject({
      status: 'Ready',
      nextItem: { kind: 'assignment', ticket: { id: assignment.ticket.id } },
      latest: { kind: 'ticket-approved', key: 'FIN-1' },
    });
  });

  it('org status diagnostics distinguish invalid manager occupancy and an unknown assignee', async () => {
    const { store, input, maya } = await readyWork(2);
    const db = await openHiveDatabase('owner', () => undefined);
    const assignments: Ticket[] = [];
    for (let index = 0; index < 2; index++) {
      const claim = await store.claimTicket({ ...input, operationId: newOperationId() });
      if (claim.status !== 'claimed' || claim.ticket.state.status !== 'in-progress')
        throw Error('Claim failed');
      assignments.push({
        ...claim.ticket,
        assigneeAgentId: maya,
        nextActor: { kind: 'agent', agentId: maya },
        state: { ...claim.ticket.state, claimedByAgentId: maya },
      });
    }
    for (const ticket of assignments) await db.put('tickets', ticket);
    expect((await statuses(store)).get(maya)).toMatchObject({
      status: 'Working',
      active: 2,
      target: 1,
      draining: false,
    });
    const unknown = newAgentId();
    const first = assignments[0];
    if (!first) throw Error('Missing assignment');
    await db.put('tickets', { ...first, assigneeAgentId: unknown });
    db.close();
    expect(await store.loadOrganizationStatus()).toMatchObject({
      status: 'failed',
      failure: { errorType: 'InvalidStoredData' },
    });
    const log = await diagnosticsOf(store);
    expect(log.events.find((row) => row.reason === 'manager-over-capacity')).toMatchObject({
      agentId: maya,
      activeCapacity: 2,
      targetCapacity: 1,
      draining: false,
      level: 'warn',
      statusDecisions: assignments.map((ticket) => ({ item: 'active', ticketId: ticket.id })),
    });
    expect(log.events.find((row) => row.reason === 'unknown-assignee')).toMatchObject({
      agentId: unknown,
      ticketId: first.id,
      expectedAgentCount: 1,
      observedAgentCount: 0,
      level: 'warn',
    });
    expect(log.events.at(-1)).toMatchObject({
      event: 'organization.status',
      level: 'error',
      outcome: 'failed',
      stage: 'validate',
      errorType: 'InvalidStoredData',
    });
  });

  it('org status diagnostics retain ordered work across numbered parts without titles or replies', async () => {
    const { store, root, claim } = await peerWork();
    const openedTicket = await store.createRootRequest({
      operationId: newOperationId(),
      body: 'Private draft',
    });
    if (openedTicket.status !== 'created') throw Error('Create failed');
    const active = await claim(openedTicket.ticket);
    for (let i = 0; i < 23; i++) {
      expect(
        (await store.createRootRequest({ operationId: newOperationId(), body: 'Private draft' }))
          .status,
      ).toBe('created');
    }
    const operationId = newOperationId();
    const signals: (string | null)[] = [];
    const stop = store.onWorkChanged((id) => signals.push(id));
    const reply = await store.appendTicketMessage({
      actor: { kind: 'agent', agentId: root },
      ticketId: active.id,
      operationId,
      body: 'Private reply',
    });
    if (reply.status !== 'appended') throw Error('Reply failed');
    expect(signals).toEqual([operationId]);
    stop();
    const work = await store.loadOrganizationStatus(operationId);
    if (work.status !== 'loaded') throw Error('Read failed');
    const manager = work.agents.get(root);
    if (!manager) throw Error('Missing root status');
    expect(manager.latest).toMatchObject({ kind: 'reply', key: active.key });
    const log = await diagnosticsOf(store);
    const parts = log.events.filter(
      (row) =>
        row.event === 'organization.status' &&
        row.sourceOperationId === operationId &&
        row.outcome === 'evaluated',
    );
    expect(parts.map((row) => row.decisionPart)).toEqual([0, 1]);
    expect(
      parts.every((row) => row.decisionParts === 2 && (row.statusDecisions?.length ?? 0) <= 25),
    ).toBe(true);
    const rows = parts.flatMap((row) => row.statusDecisions ?? []);
    expect(rows.filter((row) => row.item === 'queued')).toMatchObject(
      manager.worklist.map(({ ticket }, index) => ({ ticketId: ticket.id, position: index + 1 })),
    );
    expect(JSON.stringify(log)).not.toMatch(/Private draft|Private reply|Customer plan|Rowan/);
  });

  it('org status separates the submitter from queued, active and paused reviewers', async () => {
    const { store, input, ben, maya, root, dana, revision } = await readyWork(1);
    const claim = await store.claimTicket(input);
    if (claim.status !== 'claimed' || claim.ticket.state.status !== 'in-progress')
      throw Error('Claim failed');
    const ticketId = claim.ticket.id;
    const result = await store.submitTicketForReview({
      actor: input.actor,
      operationId: newOperationId(),
      ticketId,
      expectedExecutionAttemptId: claim.ticket.state.executionAttemptId,
      expectedActivityCount: claim.ticket.activityCount,
      result: 'Private result',
      evidence: [{ kind: 'note', body: 'Private note' }],
    });
    if (result.status !== 'submitted') throw Error('Submission failed');
    const queued = await statuses(store);
    expect(queued.get(ben)).toMatchObject({
      status: 'Waiting',
      waits: [{ kind: 'review', actor: { agentId: maya } }],
      latest: { kind: 'ticket-submitted' },
    });
    expect(queued.get(maya)).toMatchObject({ status: 'Ready', nextItem: { kind: 'review' } });
    expect(await store.loadAgentWork(ben)).toMatchObject({ summary: { status: 'Waiting' } });
    const actor = { kind: 'agent' as const, agentId: maya };
    expect(
      (
        await store.startTicketReview({
          actor,
          operationId: newOperationId(),
          ticketId,
          expectedRevisionId: result.revision.id,
          expectedRevisionNumber: 1,
        })
      ).status,
    ).toBe('review-started');
    expect((await statuses(store)).get(maya)).toMatchObject({ status: 'Working', active: 1 });
    expect(
      (
        await store.requestQuestionAssistance({
          actor,
          operationId: newOperationId(),
          originTicketId: ticketId,
          targetAgentId: root,
          blocking: true,
          questionPrompt: 'Check assumptions?',
        })
      ).status,
    ).toBe('dispatched');
    expect((await statuses(store)).get(maya)).toMatchObject({
      status: 'Waiting',
      active: 0,
      waits: [{ kind: 'question', actor: { agentId: root } }],
    });
    expect(
      (
        await store.saveOrganization({
          actor: { kind: 'owner' },
          expectedRevision: revision,
          change: {
            kind: 'profile',
            agentId: ben,
            managerId: dana,
            role: '',
            responsibilities: '',
            scale: 2,
          },
        })
      ).status,
    ).toBe('saved');
    const moved = await statuses(store);
    expect(moved.get(maya)?.status).toBe('Idle');
    expect(moved.get(dana)?.status).toBe('Waiting');
    expect(await store.loadAgentWork(dana)).toMatchObject({ summary: { status: 'Waiting' } });
  });

  it('claims two distinct SME attempts and keeps occupied work when Scale drains', async () => {
    const { store, tickets, input, ben, maya, revision } = await readyWork();
    const other = await open();
    const results = await Promise.all([
      store.claimTicket(input),
      other.claimTicket({ ...input, operationId: newOperationId() }),
    ]);
    expect(results.map((result) => result.status)).toEqual(['claimed', 'claimed']);
    expect(await store.loadAgentWork(ben)).toMatchObject({
      status: 'loaded',
      summary: { active: 2, target: 2 },
    });
    expect(
      new Set(results.flatMap((result) => (result.status === 'claimed' ? [result.ticket.id] : [])))
        .size,
    ).toBe(2);
    expect(await store.claimTicket({ ...input, operationId: newOperationId() })).toMatchObject({
      status: 'rejected',
      reason: 'active-slot-occupied',
    });
    expect(
      await store.saveOrganization({
        actor: { kind: 'owner' },
        expectedRevision: revision,
        change: {
          kind: 'profile',
          agentId: ben,
          managerId: maya,
          role: '',
          responsibilities: '',
          scale: 1,
        },
      }),
    ).toMatchObject({ status: 'saved' });
    store.close();
    const reopened = await open();
    const list = await reopened.listBoardTickets(input.boardId);
    if (list.status !== 'loaded') throw Error('Read failed');
    expect(list.tickets.filter((ticket) => ticket.state.status === 'in-progress')).toHaveLength(2);
    expect(await reopened.claimTicket({ ...input, operationId: newOperationId() })).toMatchObject({
      status: 'rejected',
      reason: 'active-slot-occupied',
    });
    expect(await reopened.claimTicket(input)).toMatchObject({
      status: 'replayed',
      ticket: { id: tickets[0]?.id },
    });
  });

  it('orders mixed prefixes by original readiness and rejects a wrong named assignee', async () => {
    const { store, tickets, input, root } = await readyWork();
    const oldest = tickets[0];
    if (!oldest) throw Error('Missing ticket');
    const db = await openHiveDatabase('owner', () => undefined);
    await db.put('tickets', {
      ...oldest,
      key: formatTicketKey(deriveTicketPrefix('Atlas Research'), 20),
      number: 20,
    });
    db.close();
    const list = await store.listBoardTickets(input.boardId);
    if (list.status !== 'loaded') throw Error('Read failed');
    expect(list.tickets[0]?.id).toBe(oldest.id);
    expect(
      await store.claimTicket({
        ...input,
        actor: { kind: 'agent', agentId: root },
        ticketId: oldest.id,
      }),
    ).toMatchObject({ status: 'rejected' });
    expect(await store.claimTicket({ ...input, ticketId: oldest.id })).toMatchObject({
      status: 'claimed',
      ticket: { id: oldest.id },
    });
  });

  it('reclaims an original-ready return with a fresh attempt and replays the earlier attempt', async () => {
    const { store, input, tickets } = await readyWork();
    const first = await store.claimTicket(input);
    if (first.status !== 'claimed') throw Error('Claim failed');
    const db = await openHiveDatabase('owner', () => undefined);
    await db.put('tickets', { ...first.ticket, state: { status: 'todo' } });
    db.close();
    const reclaimed = await store.claimTicket({ ...input, operationId: newOperationId() });
    expect(reclaimed).toMatchObject({
      status: 'claimed',
      ticket: { id: tickets[0]?.id, originalReadyAt: first.ticket.originalReadyAt },
    });
    if (reclaimed.status !== 'claimed') throw Error('Reclaim failed');
    expect(reclaimed.activity.id).not.toBe(first.activity.id);
    expect(reclaimed.ticket.state).toMatchObject({ executionAttemptId: reclaimed.activity.id });
    expect(await store.claimTicket(input)).toMatchObject({
      status: 'replayed',
      activity: { id: first.activity.id },
    });
    const detail = await store.loadTicketDetail(first.ticket.id);
    if (detail.status !== 'loaded') throw Error('Detail failed');
    expect(
      detail.detail.activities.filter(
        (activity) =>
          activity.kind === 'ticket-claimed' && activity.actor.agentId === input.actor.agentId,
      ),
    ).toHaveLength(2);
  });

  async function legacyWorkspace(corrupt: boolean) {
    const fixture = await readyWork();
    const claimed = await fixture.store.claimTicket(fixture.input);
    if (claimed.status !== 'claimed') throw Error('Claim failed');
    const db = await openHiveDatabase('owner', () => undefined);
    const names = [...db.objectStoreNames];
    const tx = db.transaction(names, 'readonly');
    const snapshot = await Promise.all(
      names.map(async (name) => {
        const store = tx.objectStore(name);
        const values = await store.getAll();
        const keys = await store.getAllKeys();
        return {
          name,
          keyPath: store.keyPath,
          autoIncrement: store.autoIncrement,
          indexes: [...store.indexNames].map((indexName) => {
            const index = store.index(indexName);
            return {
              name: indexName,
              keyPath: index.keyPath,
              unique: index.unique,
              multiEntry: index.multiEntry,
            };
          }),
          values: values.map((value, i) => ({
            value: value as unknown as Record<string, unknown>,
            key: keys[i],
          })),
        };
      }),
    );
    await tx.done;
    db.close();
    for (const store of opened) store.close();
    globalThis.indexedDB = new IDBFactory();
    const legacy = await openDB('hive-owner', 4, {
      upgrade(database) {
        for (const saved of snapshot) {
          const store = database.createObjectStore(saved.name, {
            keyPath: saved.keyPath,
            autoIncrement: saved.autoIncrement,
          });
          for (const index of saved.indexes)
            store.createIndex(index.name, index.keyPath, {
              unique: index.unique,
              multiEntry: index.multiEntry,
            });
        }
      },
    });
    for (const saved of snapshot)
      for (const { value, key } of saved.values) {
        if (saved.name === 'tickets') {
          delete value.originalReadyAt;
          const state = value.state as Record<string, unknown>;
          delete state.executionAttemptId;
          if (corrupt && value.id === claimed.ticket.id) state.claimedByAgentId = fixture.root;
        }
        if (saved.keyPath === null) await legacy.add(saved.name, value, key);
        else await legacy.add(saved.name, value);
      }
    legacy.close();
    return { ...fixture, claimed };
  }

  it('upgrades v4 ready times and active attempts without changing history or receipts', async () => {
    const { claimed, ben } = await legacyWorkspace(false);
    const store = await open();
    const detail = await store.loadTicketDetail(claimed.ticket.id);
    expect(detail).toMatchObject({
      status: 'loaded',
      detail: {
        ticket: {
          originalReadyAt: claimed.ticket.createdAt,
          state: { executionAttemptId: claimed.activity.id },
        },
      },
    });
    expect(await store.loadAgentWork(ben)).toMatchObject({
      status: 'loaded',
      summary: { active: 1, target: 2 },
    });
  });

  it('aborts an inconsistent v4 claim upgrade and leaves the original database intact', async () => {
    const { claimed, root } = await legacyWorkspace(true);
    const result = await openWorkspaceStore('owner');
    expect(result).toMatchObject({ status: 'failed', failure: { errorType: 'InvalidStoredData' } });
    const original = await openDB('hive-owner');
    expect(original.version).toBe(4);
    const ticket = (await original.get('tickets', claimed.ticket.id)) as {
      originalReadyAt?: unknown;
      state: unknown;
    };
    expect(ticket.originalReadyAt).toBeUndefined();
    expect(ticket.state).toEqual({
      status: 'in-progress',
      claimedAt: claimed.activity.at,
      claimedByAgentId: root,
    });
    original.close();
  });

  it('uses stable number and key ties and counts active work after a reporting move', async () => {
    const { store, input, tickets, ben, dana, revision } = await readyWork();
    const first = await store.claimTicket(input);
    if (first.status !== 'claimed') throw Error('Claim failed');
    const saved = await store.saveOrganization({
      actor: { kind: 'owner' },
      expectedRevision: revision,
      change: {
        kind: 'profile',
        agentId: ben,
        managerId: dana,
        role: '',
        responsibilities: '',
        scale: 1,
      },
    });
    expect(saved.status).toBe('saved');
    expect(await store.loadAgentWork(ben)).toMatchObject({
      status: 'loaded',
      summary: { active: 1, target: 1, next: null },
    });
    expect(
      await store.claimTicket({
        ...input,
        operationId: newOperationId(),
        ticketId: tickets[1]?.id,
      }),
    ).toMatchObject({ status: 'rejected', reason: 'wrong-agent' });
  });

  it('breaks equal ready-time ties by number and then key in the board and claim operation', async () => {
    const { store, input, tickets } = await readyWork();
    const db = await openHiveDatabase('owner', () => undefined);
    for (const [index, ticket] of tickets.entries()) {
      const key = ['ZZ-7', 'AA-7', 'BB-2'][index];
      if (!key) throw Error('Missing key');
      await db.put('tickets', {
        ...ticket,
        key: formatTicketKey(
          deriveTicketPrefix(key.split('-')[0] ?? ''),
          Number(key.split('-')[1]),
        ),
        number: Number(key.split('-')[1]),
        originalReadyAt: '2026-12-12T00:00:00.000Z',
      });
    }
    db.close();
    const list = await store.listBoardTickets(input.boardId);
    if (list.status !== 'loaded') throw Error('Read failed');
    expect(list.tickets.map((ticket) => ticket.key)).toEqual(['BB-2', 'AA-7', 'ZZ-7']);
    expect(await store.claimTicket(input)).toMatchObject({
      status: 'claimed',
      ticket: { key: 'BB-2' },
    });
    expect(await store.loadAgentWork(input.actor.agentId)).toMatchObject({
      status: 'loaded',
      summary: { next: { key: 'AA-7' } },
    });
  });

  it('diagnostics explain a busy scale cut and its capacity rejection without ticket prose', async () => {
    const { store, input, ben, maya, revision } = await readyWork();
    await store.claimTicket(input);
    await store.claimTicket({ ...input, operationId: newOperationId() });
    await store.saveOrganization({
      actor: { kind: 'owner' },
      expectedRevision: revision,
      change: {
        kind: 'profile',
        agentId: ben,
        managerId: maya,
        role: '',
        responsibilities: '',
        scale: 1,
      },
    });
    await store.claimTicket({ ...input, operationId: newOperationId() });
    const log = await diagnosticsOf(store);
    expect(log.events).toContainEqual(
      expect.objectContaining({
        event: 'organization.edit',
        outcome: 'saved',
        previousScale: 2,
        resultingScale: 1,
        activeCapacity: 2,
        targetCapacity: 1,
        draining: true,
      }),
    );
    expect(log.events).toContainEqual(
      expect.objectContaining({
        event: 'ticket.claim',
        outcome: 'rejected',
        reason: 'active-slot-occupied',
        level: 'warn',
        activeCapacity: 2,
        targetCapacity: 1,
        draining: true,
      }),
    );
    expect(log.events).toContainEqual(
      expect.objectContaining({
        event: 'ticket.claim',
        outcome: 'evaluated',
        level: 'info',
        activeCapacity: 2,
        targetCapacity: 1,
        decisionParts: 1,
      }),
    );
    const scale = log.events.find(
      (event) =>
        event.event === 'organization.edit' &&
        event.outcome === 'saved' &&
        event.previousScale === 2 &&
        event.resultingScale === 1,
    );
    expect(scale?.activeAttempts).toHaveLength(2);
    for (const attempt of scale?.activeAttempts ?? [])
      expect(attempt.executionAttemptId).toMatch(/^activity-/);
    expect(JSON.stringify(log)).not.toMatch(/Customer plan|Annual revenue|Ben|Maya/);
  });

  it('keeps root chat and manager operations unavailable to an active root-reporting SME', async () => {
    const f = await peerWork();
    const expert = newAgentId();
    const saved = await f.store.saveOrganization({
      actor: { kind: 'owner' },
      expectedRevision: f.organization.orgRevision,
      change: {
        kind: 'sme',
        agentId: expert,
        managerId: f.root,
        name: 'Root expert',
        role: '',
        responsibilities: '',
      },
    });
    if (saved.status !== 'saved') throw Error('Profile failed');
    const created = await f.store.createRootRequest({
      body: 'Expert work',
      operationId: newOperationId(),
    });
    if (created.status !== 'created') throw Error('Create failed');
    const active = await f.claim(created.ticket);
    const action = {
      actor: { kind: 'agent' as const, agentId: f.root },
      ticketId: active.id,
      boardId: active.boardId,
      operationId: newOperationId(),
      expectedRevision: saved.organization.orgRevision,
      expectedAssigneeId: f.root,
      expectedActivityCount: active.activityCount,
      expectedMessageCount: active.messageCount,
      title: 'Expert work',
      outcome: 'Expert result',
      criteria: '',
      context: '',
      recipientId: expert,
    };
    const delegated = await f.store.delegateTicket(action);
    if (delegated.status !== 'delegated') throw Error('Delegate failed');
    const held = await f.claim(delegated.ticket);
    const actor = { kind: 'agent' as const, agentId: expert };
    expect(
      await f.store.appendTicketMessage({
        actor,
        ticketId: held.id,
        body: 'Private root reply',
        operationId: newOperationId(),
      }),
    ).toMatchObject({ status: 'rejected', reason: 'actor-not-assignee' });
    const current = {
      ...action,
      actor,
      expectedAssigneeId: expert,
      expectedActivityCount: held.activityCount,
      operationId: newOperationId(),
      recipientId: f.root,
    };
    expect(await f.store.delegateTicket(current)).toMatchObject({
      status: 'rejected',
      reason: 'claim-required',
    });
    const child = {
      actor,
      ticketId: held.id,
      boardId: held.boardId,
      operationId: newOperationId(),
      expectedAssigneeId: expert,
      expectedRevision: saved.organization.orgRevision,
      expectedActivityCount: held.activityCount,
      expectedMessageCount: held.messageCount,
      title: 'Expert work',
      outcome: 'Result',
      criteria: '',
    };
    expect(
      await f.store.createChildDeliverable({ ...child, receivingBoardId: f.finance.id }),
    ).toMatchObject({ status: 'rejected', reason: 'claim-required' });
    expect(
      await f.store.saveOrganization({
        actor,
        expectedRevision: saved.organization.orgRevision,
        change: {
          kind: 'profile',
          agentId: expert,
          managerId: f.root,
          role: '',
          responsibilities: '',
          scale: 3,
        },
      }),
    ).toMatchObject({ status: 'rejected', reason: 'owner-required' });
  });

  it('rejects unknown and same-team wrong agents and replays before checking changed membership', async () => {
    const { store, input, tickets, ben, dana, maya, revision } = await readyWork();
    const unknown = { kind: 'agent' as const, agentId: AgentIdSchema.parse('agent-unknown') };
    expect(await store.claimTicket({ ...input, actor: unknown })).toMatchObject({
      status: 'rejected',
      reason: 'wrong-agent',
    });
    const bea = newAgentId();
    const saved = await store.saveOrganization({
      actor: { kind: 'owner' },
      expectedRevision: revision,
      change: {
        kind: 'sme',
        agentId: bea,
        managerId: maya,
        name: 'Bea',
        role: '',
        responsibilities: '',
      },
    });
    if (saved.status !== 'saved') throw Error('Create failed');
    expect(
      await store.claimTicket({
        ...input,
        actor: { kind: 'agent', agentId: bea },
        ticketId: tickets[0]?.id,
      }),
    ).toMatchObject({ status: 'rejected', reason: 'wrong-agent' });
    const first = await store.claimTicket(input);
    if (first.status !== 'claimed') throw Error('Claim failed');
    await store.saveOrganization({
      actor: { kind: 'owner' },
      expectedRevision: saved.organization.orgRevision,
      change: {
        kind: 'profile',
        agentId: ben,
        managerId: dana,
        role: '',
        responsibilities: '',
        scale: 2,
      },
    });
    expect(await store.claimTicket(input)).toMatchObject({
      status: 'replayed',
      activity: { id: first.activity.id },
    });
    expect(await store.claimTicket({ ...input, actor: { kind: 'owner' } })).toMatchObject({
      status: 'rejected',
      reason: 'operation-id-conflict',
    });
  });

  it('replays a manager claim after handing the same ticket to a colleague', async () => {
    const f = await peerWork();
    const created = await f.store.createRootRequest({
      body: 'Later work',
      operationId: newOperationId(),
    });
    if (created.status !== 'created') throw Error('Create failed');
    const input = {
      actor: { kind: 'agent' as const, agentId: f.root },
      boardId: created.ticket.boardId,
      ticketId: created.ticket.id,
      operationId: newOperationId(),
    };
    const claimed = await f.store.claimTicket(input);
    if (claimed.status !== 'claimed') throw Error('Claim failed');
    await f.delegate(claimed.ticket, f.maya);
    expect(await f.store.claimTicket(input)).toMatchObject({
      status: 'replayed',
      activity: { id: claimed.activity.id },
    });
    expect(await f.store.claimTicket({ ...input, boardId: f.finance.id })).toMatchObject({
      status: 'rejected',
      reason: 'operation-id-conflict',
    });
  });

  it('rejects a changed replay board for an SME claim and logs no replay eligibility decision', async () => {
    const { store, input, billing } = await readyWork();
    const claimed = await store.claimTicket(input);
    if (claimed.status !== 'claimed') throw Error('Claim failed');
    expect(await store.claimTicket(input)).toMatchObject({
      status: 'replayed',
      activity: { id: claimed.activity.id },
    });
    const events = (await diagnosticsOf(store)).events.filter(
      (event) => event.operationId === input.operationId,
    );
    expect(events.filter((event) => event.outcome === 'evaluated')).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({
      outcome: 'replayed',
      executionAttemptId: claimed.activity.id,
      reason: 'duplicate-operation',
    });
    expect(await store.claimTicket({ ...input, boardId: billing.id })).toMatchObject({
      status: 'rejected',
      reason: 'operation-id-conflict',
    });
    const detail = await store.loadTicketDetail(claimed.ticket.id);
    if (detail.status !== 'loaded') throw Error('Read failed');
    expect(
      detail.detail.activities.filter((activity) => activity.id === claimed.activity.id),
    ).toHaveLength(1);
  });

  it('serializes a Scale cut against a competing claim without evicting either active attempt', async () => {
    const { store, input, ben, maya, revision } = await readyWork();
    await store.claimTicket(input);
    const other = await open();
    const [cut, claim] = await Promise.all([
      store.saveOrganization({
        actor: { kind: 'owner' },
        expectedRevision: revision,
        change: {
          kind: 'profile',
          agentId: ben,
          managerId: maya,
          role: '',
          responsibilities: '',
          scale: 1,
        },
      }),
      other.claimTicket({ ...input, operationId: newOperationId() }),
    ]);
    expect(cut.status).toBe('saved');
    expect(['claimed', 'rejected']).toContain(claim.status);
    const summary = await other.loadAgentWork(ben);
    expect(summary).toMatchObject({
      status: 'loaded',
      summary: { active: claim.status === 'claimed' ? 2 : 1, target: 1 },
    });
    expect(await other.claimTicket({ ...input, operationId: newOperationId() })).toMatchObject({
      status: 'rejected',
      reason: 'active-slot-occupied',
    });
  });

  it('seeds sample replica capacity once and preserves a later owner edit', async () => {
    const sample = await open('sample');
    const setup = await sample.setUp({
      companyName: 'Northstar Studio',
      rootManagerName: 'Mira Chen',
    });
    if (setup.status !== 'created') throw Error('Setup failed');
    await ensureSampleTickets(sample, setup.workspace);
    const org = await sample.loadOrganization();
    if (org.status !== 'loaded') throw Error('Read failed');
    const ben = org.organization.agents.find((agent) => agent.name === 'Ben');
    expect(ben).toMatchObject({ kind: 'sme', scale: 2 });
    expect(org.organization.agents.find((agent) => agent.name === 'Bea')).toMatchObject({
      kind: 'sme',
      scale: 1,
    });
    if (ben?.kind !== 'sme') throw Error('Missing Ben');
    await sample.saveOrganization({
      actor: { kind: 'owner' },
      expectedRevision: org.organization.orgRevision,
      change: {
        kind: 'profile',
        agentId: ben.id,
        managerId: ben.managerId,
        role: ben.role,
        responsibilities: ben.responsibilities,
        scale: 3,
      },
    });
    await ensureSampleTickets(sample, setup.workspace);
    expect(await sample.loadAgentWork(ben.id)).toMatchObject({
      status: 'loaded',
      summary: { target: 3 },
    });
    expect(await (await open('owner')).reopen()).toMatchObject({ status: 'setup-required' });
  });

  it('returns a typed agent-work read failure from a closed connection', async () => {
    const { store, ben } = await readyWork();
    store.close();
    expect(await store.loadAgentWork(ben)).toMatchObject({
      status: 'failed',
      failure: { errorType: 'InvalidStateError' },
    });
    expect(await (await open()).loadAgentWork(ben)).toMatchObject({ status: 'loaded' });
  });

  it('diagnostics explain an out-of-order mixed-prefix claim and real claim rollback', async () => {
    const { store, input, tickets } = await readyWork();
    const [first, second] = tickets;
    if (!first || !second) throw Error('Missing tickets');
    const db = await openHiveDatabase('owner', () => undefined);
    await db.put('tickets', {
      ...first,
      key: formatTicketKey(deriveTicketPrefix('Atlas Research'), 20),
      number: 20,
    });
    const skipped = { ...input, ticketId: second.id };
    expect(await store.claimTicket(skipped)).toMatchObject({
      status: 'rejected',
      reason: 'not-oldest-eligible-ticket',
    });
    const decision = (await diagnosticsOf(store)).events.find(
      (event) => event.operationId === input.operationId && event.outcome === 'evaluated',
    );
    expect(decision).toMatchObject({
      level: 'info',
      activeCapacity: 0,
      targetCapacity: 2,
      ticketId: second.id,
      eligibleTicketId: first.id,
      reason: 'not-oldest-eligible-ticket',
      readyOrder: [
        { ticketId: first.id, key: 'AR-20', originalReadyAt: first.originalReadyAt, number: 20 },
        {
          ticketId: second.id,
          key: second.key,
          originalReadyAt: second.originalReadyAt,
          number: second.number,
        },
        expect.any(Object),
      ],
    });
    await db.add('ticketActivities', {
      id: newActivityId(),
      ticketId: first.id,
      sequence: first.activityCount + 1,
      at: first.createdAt,
      operationId: newOperationId(),
      kind: 'ticket-claimed',
      actor: input.actor,
      fromStatus: 'todo',
      toStatus: 'in-progress',
    });
    const operation = newOperationId();
    expect(
      await store.claimTicket({ ...input, operationId: operation, ticketId: first.id }),
    ).toMatchObject({ status: 'failed', failure: { errorType: 'ConstraintError' } });
    expect((await db.get('tickets', first.id))?.state.status).toBe('todo');
    expect(await db.get('operations', operation)).toBeUndefined();
    db.close();
    expect((await diagnosticsOf(store)).events).toContainEqual(
      expect.objectContaining({
        level: 'error',
        event: 'ticket.claim',
        operationId: operation,
        stage: 'write',
        errorType: 'ConstraintError',
      }),
    );
  });

  it('diagnostics retain bounded and complete capacity parts for a large Scale cut', async () => {
    const { store, input, ben, maya, revision } = await readyWork(26);
    const change = {
      kind: 'profile' as const,
      agentId: ben,
      managerId: maya,
      role: '',
      responsibilities: '',
      scale: 26,
    };
    await store.saveOrganization({ actor: { kind: 'owner' }, expectedRevision: revision, change });
    for (let i = 0; i < 26; i += 1)
      expect((await store.claimTicket({ ...input, operationId: newOperationId() })).status).toBe(
        'claimed',
      );
    await store.saveOrganization({
      actor: { kind: 'owner' },
      expectedRevision: revision + 1,
      change: { ...change, scale: 1 },
    });
    const events = (await diagnosticsOf(store)).events.filter(
      (event) =>
        event.event === 'organization.edit' &&
        event.outcome === 'saved' &&
        event.resultingScale === 1 &&
        event.previousScale === 26,
    );
    expect(events).toHaveLength(2);
    expect(events.map((event) => event.decisionPart)).toEqual([0, 1]);
    expect(
      events.every(
        (event) => event.decisionParts === 2 && (event.activeAttempts?.length ?? 0) <= 25,
      ),
    ).toBe(true);
    expect(
      new Set(
        events.flatMap(
          (event) => event.activeAttempts?.map((attempt) => attempt.executionAttemptId) ?? [],
        ),
      ).size,
    ).toBe(26);
  });

  it('diagnostics identify the failed v4 upgrade stage and preserve its cause', async () => {
    await legacyWorkspace(true);
    const result = await openWorkspaceStore('owner');
    expect(result).toMatchObject({ status: 'failed' });
    const failure = vi
      .mocked(console.error)
      .mock.calls.find(([label]) => label === 'Hive workspace.reopen failed');
    const log = JSON.parse(String(failure?.[1])) as {
      stage: string;
      errorType: string;
      operationId: string;
    };
    expect(log).toMatchObject({
      stage: 'upgrade',
      errorType: 'InvalidStoredData',
    });
    expect(log.operationId.length).toBeGreaterThan(0);
  });

  it('upgrades a v5 workspace to v6 preserving tickets, counters, prefixes, operations, and diagnostics', async () => {
    const legacy = await openDB('hive-owner', 5, {
      upgrade(db) {
        db.createObjectStore('workspace');
        db.createObjectStore('companies', { keyPath: 'id' });
        db.createObjectStore('agents', { keyPath: 'id' });
        db.createObjectStore('boards', { keyPath: 'id' });
        db.createObjectStore('prefixes', { keyPath: 'prefix' });
        db.createObjectStore('diagnostics', { keyPath: 'sequence', autoIncrement: true });
        db.createObjectStore('diagnosticCounters');
        db.createObjectStore('ticketCounters', { keyPath: 'boardId' });
        const tickets = db.createObjectStore('tickets', { keyPath: 'id' });
        tickets.createIndex('by-key', 'key', { unique: true });
        tickets.createIndex('by-board-number', ['boardId', 'number']);
        tickets.createIndex('by-assignee-status', ['assigneeAgentId', 'state.status']);
        tickets.createIndex('by-board-assignee-status-number', [
          'boardId',
          'assigneeAgentId',
          'state.status',
          'number',
        ]);
        const messages = db.createObjectStore('ticketMessages', { keyPath: 'id' });
        messages.createIndex('by-ticket-sequence', ['ticketId', 'sequence'], { unique: true });
        const activities = db.createObjectStore('ticketActivities', { keyPath: 'id' });
        activities.createIndex('by-ticket-sequence', ['ticketId', 'sequence'], { unique: true });
        db.createObjectStore('operations', { keyPath: 'operationId' });
      },
    });
    const createdAt = '2026-12-01T00:00:00.000Z';
    const companyId = newCompanyId();
    const rootAgentId = newAgentId();
    const boardId = 'board-legacy-v5';
    const ticketId = TicketIdSchema.parse('ticket-legacy-v5');
    const msgId = 'msg-legacy-v5';
    const actId = newActivityId();
    const claimActId = newActivityId();
    await legacy.put(
      'workspace',
      { companyId, rootAgentId, boardId, orgRevision: 0, setupOperationId: 'op-v5', createdAt },
      WORKSPACE_KEY,
    );
    await legacy.put('companies', { id: companyId, name: 'Legacy V5', createdAt });
    await legacy.put('agents', {
      id: rootAgentId,
      companyId,
      name: 'Rowan',
      kind: 'manager',
      role: '',
      responsibilities: '',
      managerId: null,
      createdAt,
    });
    await legacy.put('boards', {
      id: boardId,
      companyId,
      ownerAgentId: rootAgentId,
      teamName: 'Legacy V5',
      prefix: 'LV',
      createdAt,
    });
    await legacy.put('prefixes', { prefix: 'LV', boardId, issuedAt: createdAt });
    await legacy.put('ticketCounters', { boardId, lastNumber: 1 });
    await legacy.put('tickets', {
      id: ticketId,
      key: formatTicketKey('LV' as never, 1),
      number: 1,
      boardId,
      companyId,
      kind: 'work',
      state: {
        status: 'in-progress',
        claimedAt: createdAt,
        claimedByAgentId: rootAgentId,
        executionAttemptId: claimActId,
      },
      requester: { kind: 'owner' },
      assigneeAgentId: rootAgentId,
      nextActor: { kind: 'agent', agentId: rootAgentId },
      openingMessageId: msgId,
      openingMessage: 'Existing v5 ticket',
      messageCount: 1,
      activityCount: 2,
      originalReadyAt: createdAt,
      createdAt,
      updatedAt: createdAt,
    });
    await legacy.put('ticketMessages', {
      id: msgId,
      ticketId,
      sequence: 1,
      actor: { kind: 'owner' },
      body: 'Existing v5 ticket',
      createdAt,
      operationId: 'op-v5-create',
    });
    await legacy.put('ticketActivities', {
      id: actId,
      ticketId,
      sequence: 1,
      at: createdAt,
      operationId: 'op-v5-create',
      kind: 'ticket-created',
      actor: { kind: 'owner' },
      toStatus: 'todo',
    });
    await legacy.put('ticketActivities', {
      id: claimActId,
      ticketId,
      sequence: 2,
      at: createdAt,
      operationId: 'op-v5-claim',
      kind: 'ticket-claimed',
      actor: { kind: 'agent', agentId: rootAgentId },
      fromStatus: 'todo',
      toStatus: 'in-progress',
    });
    await legacy.put('operations', {
      kind: 'ticket.create',
      operationId: 'op-v5-create',
      ticketId,
      messageId: msgId,
      activityId: actId,
      recordedAt: createdAt,
    });
    await legacy.put('operations', {
      kind: 'ticket.claim',
      operationId: 'op-v5-claim',
      ticketId,
      activityId: claimActId,
      recordedAt: createdAt,
    });
    await legacy.put('diagnostics', {
      at: createdAt,
      level: 'info',
      event: 'workspace.setup',
      operationId: 'op-v5',
      workspaceKind: 'owner',
      schemaVersion: 5,
      outcome: 'created',
      companyId,
    });
    await legacy.put('diagnosticCounters', { droppedCount: 3 }, 'counters');
    legacy.close();

    // Test concurrent opens during v5 -> v6 upgrade.
    const [openA, openB] = await Promise.all([
      openWorkspaceStore('owner'),
      openWorkspaceStore('owner'),
    ]);
    expect(openA.status).toBe('opened');
    expect(openB.status).toBe('opened');
    if (openA.status !== 'opened' || openB.status !== 'opened')
      throw Error('Concurrent open failed');
    opened.push(openA.store, openB.store);
    const store = openA.store;
    const reopened = await store.reopen();
    expect(reopened.status).toBe('reopened');
    const listed = await store.listBoardTickets();
    expect(listed.status).toBe('loaded');
    if (listed.status === 'loaded') {
      expect(listed.tickets).toHaveLength(1);
      expect(listed.tickets[0]?.key).toBe('LV-1');
      expect(listed.tickets[0]?.state).toMatchObject({
        status: 'in-progress',
        executionAttemptId: claimActId,
      });
    }
    const detail = await store.loadTicketDetailByKey('LV-1');
    expect(detail.status).toBe('loaded');
    const exported = await diagnosticsOf(store);
    expect(exported.droppedCount).toBe(3);
    expect(exported.events.some((e) => e.operationId === 'op-v5' && e.schemaVersion === 5)).toBe(
      true,
    );
    // Replay seeded v5 create and claim receipts after v6 upgrade.
    const replayedCreate = await store.createRootRequest({
      body: 'Existing v5 ticket',
      operationId: OperationIdSchema.parse('op-v5-create'),
    });
    expect(replayedCreate.status).toBe('replayed');
    if (replayedCreate.status === 'replayed') {
      expect(replayedCreate.ticket.id).toBe(ticketId);
      expect(replayedCreate.message.id).toBe(msgId);
    }
    const replayedClaim = await store.claimTicket({
      actor: { kind: 'agent', agentId: rootAgentId },
      boardId: BoardIdSchema.parse(boardId),
      ticketId,
      operationId: OperationIdSchema.parse('op-v5-claim'),
    });
    expect(replayedClaim.status).toBe('replayed');
    if (replayedClaim.status === 'replayed') {
      expect(replayedClaim.ticket.id).toBe(ticketId);
      expect(replayedClaim.activity.id).toBe(claimActId);
    }
    const nextReq = await store.createRootRequest({
      body: 'Second after v6 upgrade',
      operationId: newOperationId(),
    });
    expect(nextReq.status).toBe('created');
    if (nextReq.status === 'created') expect(nextReq.ticket.key).toBe('LV-2');
  });

  it('validates Work evidence URLs (rejecting embedded credentials), enforces concurrent review decisions, and reroutes paused vs open reviews on org edit', async () => {
    const f = await peerWork();
    const child = await f.store.createChildDeliverable({
      actor: { kind: 'agent', agentId: f.sales },
      operationId: newOperationId(),
      ticketId: f.parent.id,
      boardId: f.parent.boardId,
      expectedRevision: f.organization.orgRevision,
      expectedAssigneeId: f.sales,
      expectedActivityCount: f.parent.activityCount,
      expectedMessageCount: f.parent.messageCount,
      receivingBoardId: f.finance.id,
      title: 'Revenue check',
      outcome: 'Check Q3 revenue',
      criteria: '',
    });
    if (child.status !== 'created') throw Error('Child failed');
    const mayaClaim = await f.store.claimTicket({
      actor: { kind: 'agent', agentId: f.maya },
      boardId: f.finance.id,
      ticketId: child.ticket.id,
      operationId: newOperationId(),
    });
    if (mayaClaim.status !== 'claimed') throw Error('Maya claim failed');
    const toBen = await f.store.delegateTicket({
      actor: { kind: 'agent', agentId: f.maya },
      boardId: f.finance.id,
      ticketId: child.ticket.id,
      operationId: newOperationId(),
      expectedRevision: f.organization.orgRevision,
      expectedAssigneeId: f.maya,
      expectedActivityCount: mayaClaim.ticket.activityCount,
      expectedMessageCount: mayaClaim.ticket.messageCount,
      recipientId: f.ben,
      title: 'Revenue check',
      outcome: 'Check Q3 revenue',
      criteria: '',
      context: 'Tax',
    });
    if (toBen.status !== 'delegated') throw Error('Delegate failed');
    const benClaim = await f.store.claimTicket({
      actor: { kind: 'agent', agentId: f.ben },
      boardId: f.finance.id,
      ticketId: child.ticket.id,
      operationId: newOperationId(),
    });
    if (benClaim.status !== 'claimed' || benClaim.ticket.state.status !== 'in-progress')
      throw Error('Ben claim failed');

    // Reject URL with embedded credentials and javascript: URLs.
    const badCreds = await f.store.submitTicketForReview({
      actor: { kind: 'agent', agentId: f.ben },
      operationId: newOperationId(),
      ticketId: child.ticket.id,
      expectedExecutionAttemptId: benClaim.ticket.state.executionAttemptId,
      expectedActivityCount: benClaim.ticket.activityCount,
      result: 'Revenue is 90',
      evidence: [{ kind: 'link', url: 'https://user:secret@example.org/ledger', label: 'Ledger' }],
    });
    expect(badCreds).toEqual({
      status: 'rejected',
      reason: 'missing-fields',
      fields: ['evidence-url'],
    });

    const badScheme = await f.store.submitTicketForReview({
      actor: { kind: 'agent', agentId: f.ben },
      operationId: newOperationId(),
      ticketId: child.ticket.id,
      expectedExecutionAttemptId: benClaim.ticket.state.executionAttemptId,
      expectedActivityCount: benClaim.ticket.activityCount,
      result: 'Revenue is 90',
      evidence: [{ kind: 'link', url: 'javascript:alert(1)', label: 'Bad' }],
    });
    expect(badScheme).toEqual({
      status: 'rejected',
      reason: 'missing-fields',
      fields: ['evidence-url'],
    });

    const submitOp = newOperationId();
    const submitInput = {
      actor: { kind: 'agent' as const, agentId: f.ben },
      operationId: submitOp,
      ticketId: child.ticket.id,
      expectedExecutionAttemptId: benClaim.ticket.state.executionAttemptId,
      expectedActivityCount: benClaim.ticket.activityCount,
      result: 'Revenue is 90',
      evidence: [
        { kind: 'link' as const, url: 'https://example.org/ledger', label: 'Ledger' },
        { kind: 'note' as const, body: '100 - 10 = 90' },
      ],
    };
    const submitted = await f.store.submitTicketForReview(submitInput);
    expect(submitted.status).toBe('submitted');
    if (submitted.status !== 'submitted') throw Error('Submit failed');
    // Same op replays; conflicting op is rejected.
    expect((await f.store.submitTicketForReview(submitInput)).status).toBe('replayed');
    expect(
      (await f.store.submitTicketForReview({ ...submitInput, result: 'Different' })).status,
    ).toBe('rejected');

    // Competing tabs race to start review on Revision 1 -> only one succeeds!
    const [startA, startB] = await Promise.all([
      f.store.startTicketReview({
        actor: { kind: 'agent', agentId: f.maya },
        operationId: newOperationId(),
        ticketId: child.ticket.id,
        expectedRevisionId: submitted.revision.id,
        expectedRevisionNumber: 1,
      }),
      f.store.startTicketReview({
        actor: { kind: 'agent', agentId: f.maya },
        operationId: newOperationId(),
        ticketId: child.ticket.id,
        expectedRevisionId: submitted.revision.id,
        expectedRevisionNumber: 1,
      }),
    ]);
    const started = [startA, startB].filter((r) => r.status === 'review-started');
    const rejectedStart = [startA, startB].filter((r) => r.status === 'rejected');
    expect(started).toHaveLength(1);
    expect(rejectedStart).toHaveLength(1);

    // Maya pauses active review by asking blocking Question to Rowan -> ticket moves to Waiting (paused).
    const pauseQ = await f.store.requestQuestionAssistance({
      actor: { kind: 'agent', agentId: f.maya },
      operationId: newOperationId(),
      originTicketId: child.ticket.id,
      targetAgentId: f.root,
      blocking: true,
      questionPrompt: 'Confirm audit threshold?',
    });
    expect(pauseQ.status).toBe('dispatched');
    if (pauseQ.status !== 'dispatched' || !pauseQ.questionTicket) throw Error('Pause Q failed');
    expect(pauseQ.originTicket.state.status).toBe('waiting');

    // Reporting-line edit moves Ben from Maya to Dana while review is paused -> paused review stays paused, reviewer becomes Dana!
    const moved = await f.store.saveOrganization({
      actor: { kind: 'owner' },
      expectedRevision: f.organization.orgRevision,
      change: {
        kind: 'profile',
        agentId: f.ben,
        managerId: f.dana,
        role: '',
        responsibilities: '',
        scale: 1,
      },
    });
    expect(moved.status).toBe('saved');
    const afterMove = await f.store.loadTicketDetail(child.ticket.id, {
      kind: 'agent',
      agentId: f.dana,
    });
    expect(afterMove.status).toBe('loaded');
    if (afterMove.status === 'loaded') {
      expect(afterMove.detail.ticket.state.status).toBe('waiting');
      expect(afterMove.detail.publicReview?.reviewStatus).toBe('paused');
      expect(afterMove.detail.publicReview?.reviewer).toEqual({
        kind: 'agent',
        agentId: f.dana,
      });
    }
  });

  it('enforces manager-routed Question bypasses, draft privacy, idempotent approval replay, and atomic rollback on real storage collision', async () => {
    const f = await peerWork();
    // Add Ada under Sales manager Avery
    const adaId = newAgentId();
    const addAda = await f.store.saveOrganization({
      actor: { kind: 'owner' },
      expectedRevision: f.organization.orgRevision,
      change: {
        kind: 'sme',
        agentId: adaId,
        name: 'Ada',
        managerId: f.sales,
        role: 'Sales SME',
        responsibilities: 'Pricing',
      },
    });
    if (addAda.status !== 'saved') throw Error('Add Ada failed');
    const org = addAda.organization;

    // Delegate parent AR-1 from Avery to Ada, Ada claims it.
    const toAda = await f.store.delegateTicket({
      actor: { kind: 'agent', agentId: f.sales },
      boardId: f.parent.boardId,
      ticketId: f.parent.id,
      operationId: newOperationId(),
      expectedRevision: org.orgRevision,
      expectedAssigneeId: f.sales,
      expectedActivityCount: f.parent.activityCount,
      expectedMessageCount: f.parent.messageCount,
      recipientId: adaId,
      title: f.parent.brief?.title ?? 'Customer plan',
      outcome: f.parent.brief?.outcome ?? 'Plan the customer work',
      criteria: f.parent.brief?.criteria ?? '',
      context: 'Pricing',
    });
    if (toAda.status !== 'delegated') throw Error('Delegate to Ada failed');
    const adaClaim = await f.store.claimTicket({
      actor: { kind: 'agent', agentId: adaId },
      boardId: f.parent.boardId,
      ticketId: f.parent.id,
      operationId: newOperationId(),
    });
    if (adaClaim.status !== 'claimed') throw Error('Ada claim failed');

    // Unsupported route: Ada -> Dana (Billing is not sibling of Sales) rejected in storage.
    expect(
      await f.store.requestQuestionAssistance({
        actor: { kind: 'agent', agentId: adaId },
        operationId: newOperationId(),
        originTicketId: f.parent.id,
        targetAgentId: f.dana,
        blocking: true,
        questionPrompt: 'Can I bypass?',
      }),
    ).toEqual({ status: 'rejected', reason: 'unsupported-route' });

    // Ada records blocking request to Avery for Ben (Finance).
    const req = await f.store.requestQuestionAssistance({
      actor: { kind: 'agent', agentId: adaId },
      operationId: newOperationId(),
      originTicketId: f.parent.id,
      targetAgentId: f.ben,
      blocking: true,
      questionPrompt: 'Need approved margin floor.',
    });
    expect(req.status).toBe('requested');
    if (req.status !== 'requested') throw Error('Request failed');

    // SME bypass attempt: Ada cannot dispatch her own request!
    expect(
      await f.store.dispatchAssistanceRequest({
        actor: { kind: 'agent', agentId: adaId },
        operationId: newOperationId(),
        assistanceRequestId: req.assistanceRequest.id,
      }),
    ).toEqual({ status: 'rejected', reason: 'not-routing-manager' });

    // Avery dispatches -> creates Finance Question FIN-1.
    const dispatched = await f.store.dispatchAssistanceRequest({
      actor: { kind: 'agent', agentId: f.sales },
      operationId: newOperationId(),
      assistanceRequestId: req.assistanceRequest.id,
    });
    if (dispatched.status !== 'dispatched') throw Error('Dispatch failed');
    const qTicket = dispatched.questionTicket;

    // Maya claims FIN-1, delegates to Ben; Ben claims and submits DRAFT-ONLY-90.
    const mClaim = await f.store.claimTicket({
      actor: { kind: 'agent', agentId: f.maya },
      boardId: qTicket.boardId,
      ticketId: qTicket.id,
      operationId: newOperationId(),
    });
    if (mClaim.status !== 'claimed') throw Error('Maya Q claim failed');
    const qToBen = await f.store.delegateTicket({
      actor: { kind: 'agent', agentId: f.maya },
      boardId: qTicket.boardId,
      ticketId: qTicket.id,
      operationId: newOperationId(),
      expectedRevision: org.orgRevision,
      expectedAssigneeId: f.maya,
      expectedActivityCount: mClaim.ticket.activityCount,
      expectedMessageCount: mClaim.ticket.messageCount,
      recipientId: f.ben,
      title: qTicket.brief?.title ?? 'Question',
      outcome: qTicket.brief?.outcome ?? qTicket.openingMessage,
      criteria: '',
      context: 'Tax',
    });
    if (qToBen.status !== 'delegated') throw Error('Delegate Q failed');
    const bClaim = await f.store.claimTicket({
      actor: { kind: 'agent', agentId: f.ben },
      boardId: qTicket.boardId,
      ticketId: qTicket.id,
      operationId: newOperationId(),
    });
    if (bClaim.status !== 'claimed' || bClaim.ticket.state.status !== 'in-progress')
      throw Error('Ben Q claim failed');

    const rev1 = await f.store.submitTicketForReview({
      actor: { kind: 'agent', agentId: f.ben },
      operationId: newOperationId(),
      ticketId: qTicket.id,
      expectedExecutionAttemptId: bClaim.ticket.state.executionAttemptId,
      expectedActivityCount: bClaim.ticket.activityCount,
      result: 'DRAFT-ONLY-90 secret draft',
      evidence: [{ kind: 'note', body: 'DRAFT-EVIDENCE-ONLY' }],
    });
    if (rev1.status !== 'submitted') throw Error('Rev1 submit failed');

    // Draft privacy check at store layer: Ada sees ZERO draft prose; Ben and Maya DO see it.
    const adaView = await f.store.loadTicketDetail(qTicket.id, { kind: 'agent', agentId: adaId });
    expect(adaView.status).toBe('loaded');
    if (adaView.status === 'loaded') {
      expect(JSON.stringify(adaView.detail)).not.toMatch(/DRAFT-ONLY-90|DRAFT-EVIDENCE-ONLY/);
      expect(adaView.detail.publicReview?.reviewStatus).toBe('queued');
    }
    const mayaView = await f.store.loadTicketDetail(qTicket.id, { kind: 'agent', agentId: f.maya });
    expect(mayaView.status).toBe('loaded');
    if (mayaView.status === 'loaded') {
      expect(mayaView.detail.revisions?.[0]?.result).toBe('DRAFT-ONLY-90 secret draft');
    }

    // Maya starts review on rev1; induce a REAL IndexedDB storage collision on ticketActivities to prove full rollback!
    const startRev = await f.store.startTicketReview({
      actor: { kind: 'agent', agentId: f.maya },
      operationId: newOperationId(),
      ticketId: qTicket.id,
      expectedRevisionId: rev1.revision.id,
      expectedRevisionNumber: 1,
    });
    if (startRev.status !== 'review-started' || startRev.ticket.state.status !== 'in-review')
      throw Error('Start Q review failed');
    const reviewAttemptId = startRev.ticket.state.reviewAttemptId;
    if (!reviewAttemptId) throw Error('Missing reviewAttemptId');

    // Insert a colliding activity sequence on origin AR-1 to force ConstraintError during atomic delivery!
    const rawDb = await openDB<HiveDatabase>('hive-owner', 6);
    const originSnap = await rawDb.get('tickets', f.parent.id);
    if (!originSnap) throw Error('Missing origin snapshot');
    const collidingActId = newActivityId();
    await rawDb.add('ticketActivities', {
      id: collidingActId,
      ticketId: f.parent.id,
      sequence: originSnap.activityCount + 1,
      at: new Date().toISOString(),
      operationId: OperationIdSchema.parse('op-collision'),
      kind: 'ticket-claimed',
      actor: { kind: 'agent', agentId: adaId },
      fromStatus: 'todo',
      toStatus: 'in-progress',
    });

    const failedApprove = await f.store.decideTicketReview({
      actor: { kind: 'agent', agentId: f.maya },
      operationId: newOperationId(),
      ticketId: qTicket.id,
      expectedRevisionId: rev1.revision.id,
      expectedRevisionNumber: 1,
      expectedReviewAttemptId: reviewAttemptId,
      decision: 'approve',
      feedback: '',
    });
    expect(failedApprove.status).toBe('failed');
    // Verify ERROR diagnostic records stage, errorType, and outcome!
    const errDiag = (await diagnosticsOf(f.store)).events.find(
      (e) =>
        e.event === 'ticket.review' &&
        e.level === 'error' &&
        e.outcome === 'failed' &&
        e.errorType === 'ConstraintError',
    );
    expect(errDiag).toMatchObject({
      stage: 'write',
      errorType: 'ConstraintError',
      outcome: 'failed',
    });
    expect(errDiag?.deliveryId).toBeUndefined();
    expect(errDiag?.blockerCountAfter).toBeUndefined();
    // Verify complete rollback: Question is STILL In Review, origin is STILL Waiting, ZERO deliveries committed!
    const afterAbortQ = await rawDb.get('tickets', qTicket.id);
    const afterAbortOrigin = await rawDb.get('tickets', f.parent.id);
    const deliveriesAfterAbort = await rawDb.getAll('ticketDeliveries');
    expect(afterAbortQ?.state.status).toBe('in-review');
    expect(afterAbortOrigin?.state.status).toBe('waiting');
    expect(deliveriesAfterAbort).toHaveLength(0);

    // Clean up injected collision, then approve with optional private feedback and idempotent retry!
    await rawDb.delete('ticketActivities', collidingActId);
    rawDb.close();

    const approveOp = newOperationId();
    const approveInput = {
      actor: { kind: 'agent' as const, agentId: f.maya },
      operationId: approveOp,
      ticketId: qTicket.id,
      expectedRevisionId: rev1.revision.id,
      expectedRevisionNumber: 1,
      expectedReviewAttemptId: reviewAttemptId,
      decision: 'approve' as const,
      feedback: 'PRIVATE-APPROVAL-NOTE-FOR-BEN',
    };
    const approved = await f.store.decideTicketReview(approveInput);
    expect(approved.status).toBe('approved');
    if (approved.status !== 'approved' || !approved.delivery) throw Error('Approve failed');
    // Unauthorized requester Ada must NOT receive private approval feedback on approved Question revision!
    const adaApprovedQ = await f.store.loadTicketDetail(qTicket.id, {
      kind: 'agent',
      agentId: adaId,
    });
    expect(adaApprovedQ.status).toBe('loaded');
    if (adaApprovedQ.status === 'loaded') {
      expect(JSON.stringify(adaApprovedQ.detail)).not.toContain('PRIVATE-APPROVAL-NOTE-FOR-BEN');
    }
    const replayed = await f.store.decideTicketReview(approveInput);
    expect(replayed.status).toBe('replayed');
    if (replayed.status === 'replayed') {
      expect(replayed.delivery?.id).toBe(approved.delivery.id);
    }
    // Different op after approval is rejected (already-decided), zero duplicate delivery!
    expect(
      await f.store.decideTicketReview({ ...approveInput, operationId: newOperationId() }),
    ).toEqual({ status: 'rejected', reason: 'already-decided' });
    const originAfter = await f.store.loadTicketDetail(f.parent.id, {
      kind: 'agent',
      agentId: adaId,
    });
    expect(originAfter.status).toBe('loaded');
    if (originAfter.status === 'loaded') {
      expect(originAfter.detail.ticket.state.status).toBe('todo');
      expect(originAfter.detail.deliveries).toHaveLength(1);
    }

    // Verify committed write + failed read/refresh are logged separately with stage: 'read'.
    const corruptDb = await openDB<HiveDatabase>('hive-owner', 6);
    const savedOrigin = await corruptDb.get('tickets', f.parent.id);
    if (!savedOrigin) throw Error('Missing origin');
    await corruptDb.put('tickets', { ...savedOrigin, messageCount: 999 });
    corruptDb.close();
    const failedRead = await f.store.loadTicketDetail(f.parent.id, {
      kind: 'agent',
      agentId: adaId,
    });
    expect(failedRead.status).toBe('failed');
    const postReadEvents = (await diagnosticsOf(f.store)).events;
    expect(
      postReadEvents.some(
        (e) => e.event === 'ticket.review' && e.level === 'info' && e.outcome === 'approved',
      ),
    ).toBe(true);
    expect(
      postReadEvents.some(
        (e) =>
          e.event === 'ticket.detail' &&
          e.level === 'error' &&
          e.outcome === 'failed' &&
          e.stage === 'read' &&
          e.errorType === 'InvalidStoredData',
      ),
    ).toBe(true);
  });

  it('rejects wrong-respondent replies and skip-to-owner escalations at WARN while tracking 2 -> 1 -> 0 blockers', async () => {
    const f = await peerWork();
    const child = await f.store.createChildDeliverable({
      actor: { kind: 'agent', agentId: f.sales },
      operationId: newOperationId(),
      ticketId: f.parent.id,
      boardId: f.parent.boardId,
      expectedRevision: f.organization.orgRevision,
      expectedAssigneeId: f.sales,
      expectedActivityCount: f.parent.activityCount,
      expectedMessageCount: f.parent.messageCount,
      receivingBoardId: f.finance.id,
      title: 'Deal forecast',
      outcome: 'Build forecast',
      criteria: '',
    });
    if (child.status !== 'created') throw Error('Child failed');
    const mClaim = await f.store.claimTicket({
      actor: { kind: 'agent', agentId: f.maya },
      boardId: f.finance.id,
      ticketId: child.ticket.id,
      operationId: newOperationId(),
    });
    if (mClaim.status !== 'claimed') throw Error('Claim failed');
    const toBen = await f.store.delegateTicket({
      actor: { kind: 'agent', agentId: f.maya },
      boardId: f.finance.id,
      ticketId: child.ticket.id,
      operationId: newOperationId(),
      expectedRevision: f.organization.orgRevision,
      expectedAssigneeId: f.maya,
      expectedActivityCount: mClaim.ticket.activityCount,
      expectedMessageCount: mClaim.ticket.messageCount,
      recipientId: f.ben,
      title: 'Deal forecast',
      outcome: 'Build forecast',
      criteria: '',
      context: 'Forecast',
    });
    if (toBen.status !== 'delegated') throw Error('Delegate failed');
    const bClaim = await f.store.claimTicket({
      actor: { kind: 'agent', agentId: f.ben },
      boardId: f.finance.id,
      ticketId: child.ticket.id,
      operationId: newOperationId(),
    });
    if (bClaim.status !== 'claimed') throw Error('Ben claim failed');

    // Blocker 1: Brief clarification Ben -> Maya
    const c1 = await f.store.createClarification({
      actor: { kind: 'agent', agentId: f.ben },
      operationId: newOperationId(),
      ticketId: child.ticket.id,
      routeKind: 'brief',
      blocking: true,
      question: 'Clarify scope?',
    });
    if (c1.status !== 'created') throw Error('C1 failed');

    // Blocker 2: Escalation Ben -> Maya on same waiting ticket
    const c2 = await f.store.createClarification({
      actor: { kind: 'agent', agentId: f.ben },
      operationId: newOperationId(),
      ticketId: child.ticket.id,
      routeKind: 'escalation',
      blocking: true,
      question: 'Need discount authority.',
    });
    if (c2.status !== 'created') throw Error('C2 failed');

    // Wrong respondent (Dana) rejected!
    expect(
      await f.store.resolveClarification({
        actor: { kind: 'agent', agentId: f.dana },
        operationId: newOperationId(),
        ticketId: child.ticket.id,
        clarificationId: c2.clarification.id,
        decision: 'Unauthorized answer',
      }),
    ).toEqual({ status: 'rejected', reason: 'wrong-respondent' });

    // Skip-to-owner attempt by Maya rejected!
    expect(
      await f.store.advanceClarification({
        actor: { kind: 'agent', agentId: f.maya },
        operationId: newOperationId(),
        ticketId: child.ticket.id,
        clarificationId: c2.clarification.id,
        action: 'escalate-owner',
        note: '',
      }),
    ).toEqual({ status: 'rejected', reason: 'skip-to-owner-not-allowed' });

    // Maya forwards brief clarification c1 to Sales (Avery); Avery resolves c1 (2 -> 1) -> still Waiting!
    const fwd = await f.store.advanceClarification({
      actor: { kind: 'agent', agentId: f.maya },
      operationId: newOperationId(),
      ticketId: child.ticket.id,
      clarificationId: c1.clarification.id,
      action: 'forward-brief',
      note: '',
    });
    expect(fwd.status).toBe('forwarded');
    const res1 = await f.store.resolveClarification({
      actor: { kind: 'agent', agentId: f.sales },
      operationId: newOperationId(),
      ticketId: child.ticket.id,
      clarificationId: c1.clarification.id,
      decision: 'Include renewals',
    });
    expect(res1.status).toBe('resolved');
    if (res1.status === 'resolved') expect(res1.ticket.state.status).toBe('waiting');

    // Maya resolves c2 (1 -> 0) -> returns to To Do preserving assignee Ben!
    const res2Op = newOperationId();
    const res2 = await f.store.resolveClarification({
      actor: { kind: 'agent', agentId: f.maya },
      operationId: res2Op,
      ticketId: child.ticket.id,
      clarificationId: c2.clarification.id,
      decision: '15% limit approved',
    });
    expect(res2.status).toBe('resolved');
    if (res2.status === 'resolved') {
      expect(res2.ticket.state.status).toBe('todo');
      expect(res2.ticket.assigneeAgentId).toBe(f.ben);
    }
    // Replay returns replayed!
    expect(
      (
        await f.store.resolveClarification({
          actor: { kind: 'agent', agentId: f.maya },
          operationId: res2Op,
          ticketId: child.ticket.id,
          clarificationId: c2.clarification.id,
          decision: '15% limit approved',
        })
      ).status,
    ).toBe('replayed');
  });

  it('fails closed on actorless reads of root-assigned Question drafts, replays claim after transfer+changes, and handles two-connection concurrent review decisions and transfers', async () => {
    const f = await peerWork();
    const second = await open('owner');

    // 1) Root-assigned Question draft: Maya asks Rowan; Rowan submits ROOT-DRAFT-SECRET.
    const child = await f.store.createChildDeliverable({
      actor: { kind: 'agent', agentId: f.sales },
      operationId: newOperationId(),
      ticketId: f.parent.id,
      boardId: f.parent.boardId,
      expectedRevision: f.organization.orgRevision,
      expectedAssigneeId: f.sales,
      expectedActivityCount: f.parent.activityCount,
      expectedMessageCount: f.parent.messageCount,
      receivingBoardId: f.finance.id,
      title: 'Policy check',
      outcome: 'Verify policy',
      criteria: '',
    });
    if (child.status !== 'created') throw Error('Child failed');
    const mClaim = await f.store.claimTicket({
      actor: { kind: 'agent', agentId: f.maya },
      boardId: f.finance.id,
      ticketId: child.ticket.id,
      operationId: newOperationId(),
    });
    if (mClaim.status !== 'claimed') throw Error('Maya claim failed');
    const qToRowan = await f.store.requestQuestionAssistance({
      actor: { kind: 'agent', agentId: f.maya },
      operationId: newOperationId(),
      originTicketId: child.ticket.id,
      targetAgentId: f.root,
      blocking: false,
      questionPrompt: 'Can we waive standard net-30?',
    });
    if (qToRowan.status !== 'dispatched' || !qToRowan.questionTicket)
      throw Error('Question to Rowan failed');
    const rClaim = await f.store.claimTicket({
      actor: { kind: 'agent', agentId: f.root },
      boardId: qToRowan.questionTicket.boardId,
      ticketId: qToRowan.questionTicket.id,
      operationId: newOperationId(),
    });
    if (rClaim.status !== 'claimed' || rClaim.ticket.state.status !== 'in-progress')
      throw Error('Rowan claim failed');
    const rSub = await f.store.submitTicketForReview({
      actor: { kind: 'agent', agentId: f.root },
      operationId: newOperationId(),
      ticketId: qToRowan.questionTicket.id,
      expectedExecutionAttemptId: rClaim.ticket.state.executionAttemptId,
      expectedActivityCount: rClaim.ticket.activityCount,
      result: 'ROOT-DRAFT-SECRET-42',
      evidence: [],
    });
    if (rSub.status !== 'submitted') throw Error('Rowan submit failed');
    // Actorless loadTicketDetail MUST fail closed (NOT default to OWNER_ACTOR)!
    const actorless = await f.store.loadTicketDetail(qToRowan.questionTicket.id);
    expect(actorless.status).toBe('loaded');
    if (actorless.status === 'loaded') {
      expect(JSON.stringify(actorless.detail)).not.toContain('ROOT-DRAFT-SECRET-42');
    }
    // Explicit Owner actor (Rowan's direct reviewer) CAN read it.
    const explicitOwner = await f.store.loadTicketDetail(qToRowan.questionTicket.id, {
      kind: 'owner',
    });
    expect(explicitOwner.status).toBe('loaded');
    if (explicitOwner.status === 'loaded') {
      expect(explicitOwner.detail.revisions?.[0]?.result).toBe('ROOT-DRAFT-SECRET-42');
    }

    // 2) Two-connection concurrent decideTicketReview vs decideTicketReview: only ONE succeeds!
    const ownerStart = await f.store.startTicketReview({
      actor: { kind: 'owner' },
      operationId: newOperationId(),
      ticketId: qToRowan.questionTicket.id,
      expectedRevisionId: rSub.revision.id,
      expectedRevisionNumber: 1,
    });
    if (
      ownerStart.status !== 'review-started' ||
      ownerStart.ticket.state.status !== 'in-review' ||
      !ownerStart.ticket.state.reviewAttemptId
    )
      throw Error('Owner start failed');
    const [decA, decB] = await Promise.all([
      f.store.decideTicketReview({
        actor: { kind: 'owner' },
        operationId: newOperationId(),
        ticketId: qToRowan.questionTicket.id,
        expectedRevisionId: rSub.revision.id,
        expectedRevisionNumber: 1,
        expectedReviewAttemptId: ownerStart.ticket.state.reviewAttemptId,
        decision: 'approve',
        feedback: '',
      }),
      second.decideTicketReview({
        actor: { kind: 'owner' },
        operationId: newOperationId(),
        ticketId: qToRowan.questionTicket.id,
        expectedRevisionId: rSub.revision.id,
        expectedRevisionNumber: 1,
        expectedReviewAttemptId: ownerStart.ticket.state.reviewAttemptId,
        decision: 'request-changes',
        feedback: 'Competing change request',
      }),
    ]);
    const won = [decA, decB].filter(
      (r) => r.status === 'approved' || r.status === 'changes-requested',
    );
    const lost = [decA, decB].filter((r) => r.status === 'rejected');
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);

    // 3) Reporting-line transfer + Request changes -> claimTicket replay on NEW board succeeds!
    const refreshedChild = await f.store.loadTicketDetail(child.ticket.id, {
      kind: 'agent',
      agentId: f.maya,
    });
    if (refreshedChild.status !== 'loaded') throw Error('Refresh child failed');
    const toBen = await f.store.delegateTicket({
      actor: { kind: 'agent', agentId: f.maya },
      boardId: f.finance.id,
      ticketId: child.ticket.id,
      operationId: newOperationId(),
      expectedRevision: f.organization.orgRevision,
      expectedAssigneeId: f.maya,
      expectedActivityCount: refreshedChild.detail.ticket.activityCount,
      expectedMessageCount: refreshedChild.detail.ticket.messageCount,
      recipientId: f.ben,
      title: 'Policy check',
      outcome: 'Verify policy',
      criteria: '',
      context: 'Check',
    });
    if (toBen.status !== 'delegated') throw Error('Delegate to Ben failed');
    const benClaim1 = await f.store.claimTicket({
      actor: { kind: 'agent', agentId: f.ben },
      boardId: f.finance.id,
      ticketId: child.ticket.id,
      operationId: newOperationId(),
    });
    if (benClaim1.status !== 'claimed' || benClaim1.ticket.state.status !== 'in-progress')
      throw Error('Ben claim 1 failed');
    const benClaim1AttemptId = benClaim1.ticket.state.executionAttemptId;
    const benSub1 = await f.store.submitTicketForReview({
      actor: { kind: 'agent', agentId: f.ben },
      operationId: newOperationId(),
      ticketId: child.ticket.id,
      expectedExecutionAttemptId: benClaim1AttemptId,
      expectedActivityCount: benClaim1.ticket.activityCount,
      result: 'Policy checked',
      evidence: [{ kind: 'note', body: 'Notes v1' }],
    });
    if (benSub1.status !== 'submitted') throw Error('Ben submit 1 failed');
    const mayaStart = await f.store.startTicketReview({
      actor: { kind: 'agent', agentId: f.maya },
      operationId: newOperationId(),
      ticketId: child.ticket.id,
      expectedRevisionId: benSub1.revision.id,
      expectedRevisionNumber: 1,
    });
    if (
      mayaStart.status !== 'review-started' ||
      mayaStart.ticket.state.status !== 'in-review' ||
      !mayaStart.ticket.state.reviewAttemptId
    )
      throw Error('Maya start failed');

    // Race two connections: Maya deciding vs Owner transferring Ben to Dana!
    const [raceDecision, raceTransfer] = await Promise.all([
      second.decideTicketReview({
        actor: { kind: 'agent', agentId: f.maya },
        operationId: newOperationId(),
        ticketId: child.ticket.id,
        expectedRevisionId: benSub1.revision.id,
        expectedRevisionNumber: 1,
        expectedReviewAttemptId: mayaStart.ticket.state.reviewAttemptId,
        decision: 'approve',
        feedback: '',
      }),
      f.store.saveOrganization({
        actor: { kind: 'owner' },
        expectedRevision: f.organization.orgRevision,
        change: {
          kind: 'profile',
          agentId: f.ben,
          managerId: f.dana,
          role: '',
          responsibilities: '',
          scale: 1,
        },
      }),
    ]);
    expect(raceTransfer.status).toBe('saved');
    expect(['approved', 'rejected']).toContain(raceDecision.status);
    if (raceDecision.status === 'rejected') {
      expect(raceDecision.reason).toBe('wrong-reviewer');
    }

    // Create another Finance ticket for Ben under Dana, request changes, and verify claim replay on Dana's board!
    const loadedOrg = await f.store.loadOrganization();
    if (loadedOrg.status !== 'loaded') throw Error('Org read failed');
    const danaBoard = loadedOrg.organization.boards.find((b) => b.ownerAgentId === f.dana);
    if (!danaBoard) throw Error('Missing Dana board');
    // Verify listReviews emits started + loaded with stage: 'read', and ticket.submit records executionAttemptId!
    const inboxRes = await f.store.listReviews({ kind: 'agent', agentId: f.dana });
    expect(inboxRes.status).toBe('loaded');
    const diagEvents = (await diagnosticsOf(f.store)).events;
    expect(
      diagEvents.some(
        (e) =>
          e.event === 'ticket.submit' &&
          e.outcome === 'submitted' &&
          e.executionAttemptId === benClaim1AttemptId,
      ),
    ).toBe(true);
    expect(
      diagEvents.some(
        (e) =>
          e.event === 'ticket.list' &&
          e.outcome === 'started' &&
          e.stage === 'read' &&
          e.actor?.kind === 'agent' &&
          e.actor.agentId === f.dana,
      ),
    ).toBe(true);

    // Move Ben back to Maya -> create ticket -> submit -> move Ben to Dana -> Dana requests changes -> Ben claims & replays on Dana's board!
    const moveBack = await f.store.saveOrganization({
      actor: { kind: 'owner' },
      expectedRevision: loadedOrg.organization.orgRevision,
      change: {
        kind: 'profile',
        agentId: f.ben,
        managerId: f.maya,
        role: '',
        responsibilities: '',
        scale: 1,
      },
    });
    if (moveBack.status !== 'saved') throw Error('Move back failed');
    const child2 = await f.store.createChildDeliverable({
      actor: { kind: 'agent', agentId: f.sales },
      operationId: newOperationId(),
      ticketId: f.parent.id,
      boardId: f.parent.boardId,
      expectedRevision: moveBack.organization.orgRevision,
      expectedAssigneeId: f.sales,
      expectedActivityCount: f.parent.activityCount,
      expectedMessageCount: f.parent.messageCount,
      receivingBoardId: f.finance.id,
      title: 'Transfer replay test',
      outcome: 'Check transfer replay',
      criteria: '',
    });
    if (child2.status !== 'created') throw Error('Child2 failed');
    const mClaim2 = await f.store.claimTicket({
      actor: { kind: 'agent', agentId: f.maya },
      boardId: f.finance.id,
      ticketId: child2.ticket.id,
      operationId: newOperationId(),
    });
    if (mClaim2.status !== 'claimed') throw Error('Maya claim2 failed');
    const toBen2 = await f.store.delegateTicket({
      actor: { kind: 'agent', agentId: f.maya },
      boardId: f.finance.id,
      ticketId: child2.ticket.id,
      operationId: newOperationId(),
      expectedRevision: moveBack.organization.orgRevision,
      expectedAssigneeId: f.maya,
      expectedActivityCount: mClaim2.ticket.activityCount,
      expectedMessageCount: mClaim2.ticket.messageCount,
      recipientId: f.ben,
      title: 'Transfer replay test',
      outcome: 'Check transfer replay',
      criteria: '',
      context: 'Check',
    });
    if (toBen2.status !== 'delegated') throw Error('Delegate2 failed');
    const benClaim2 = await f.store.claimTicket({
      actor: { kind: 'agent', agentId: f.ben },
      boardId: f.finance.id,
      ticketId: child2.ticket.id,
      operationId: newOperationId(),
    });
    if (benClaim2.status !== 'claimed' || benClaim2.ticket.state.status !== 'in-progress')
      throw Error('Ben claim2 failed');
    const benSub2 = await f.store.submitTicketForReview({
      actor: { kind: 'agent', agentId: f.ben },
      operationId: newOperationId(),
      ticketId: child2.ticket.id,
      expectedExecutionAttemptId: benClaim2.ticket.state.executionAttemptId,
      expectedActivityCount: benClaim2.ticket.activityCount,
      result: 'Initial check',
      evidence: [{ kind: 'note', body: 'Initial note' }],
    });
    if (benSub2.status !== 'submitted') throw Error('Ben sub2 failed');
    const moveToDana = await f.store.saveOrganization({
      actor: { kind: 'owner' },
      expectedRevision: moveBack.organization.orgRevision,
      change: {
        kind: 'profile',
        agentId: f.ben,
        managerId: f.dana,
        role: '',
        responsibilities: '',
        scale: 1,
      },
    });
    if (moveToDana.status !== 'saved') throw Error('Move to Dana failed');
    const danaStart = await f.store.startTicketReview({
      actor: { kind: 'agent', agentId: f.dana },
      operationId: newOperationId(),
      ticketId: child2.ticket.id,
      expectedRevisionId: benSub2.revision.id,
      expectedRevisionNumber: 1,
    });
    if (
      danaStart.status !== 'review-started' ||
      danaStart.ticket.state.status !== 'in-review' ||
      !danaStart.ticket.state.reviewAttemptId
    )
      throw Error('Dana start failed');
    const danaChanges = await f.store.decideTicketReview({
      actor: { kind: 'agent', agentId: f.dana },
      operationId: newOperationId(),
      ticketId: child2.ticket.id,
      expectedRevisionId: benSub2.revision.id,
      expectedRevisionNumber: 1,
      expectedReviewAttemptId: danaStart.ticket.state.reviewAttemptId,
      decision: 'request-changes',
      feedback: 'Revise under Billing',
    });
    expect(danaChanges.status).toBe('changes-requested');
    if (danaChanges.status === 'changes-requested') {
      expect(danaChanges.ticket.boardId).toBe(danaBoard.id);
    }
    const replayClaimOp = newOperationId();
    const claimOnNewBoard = await f.store.claimTicket({
      actor: { kind: 'agent', agentId: f.ben },
      boardId: danaBoard.id,
      ticketId: child2.ticket.id,
      operationId: replayClaimOp,
    });
    expect(claimOnNewBoard.status).toBe('claimed');
    const replayedOnNewBoard = await f.store.claimTicket({
      actor: { kind: 'agent', agentId: f.ben },
      boardId: danaBoard.id,
      ticketId: child2.ticket.id,
      operationId: replayClaimOp,
    });
    expect(replayedOnNewBoard.status).toBe('replayed');
  });

  it('enforces CodeRabbit review regressions: replay privacy, unblocked board return, org-edit pending requests, delegation rollback, owner-reply binding, and waiting nextActor', async () => {
    const f = await peerWork();
    const org0 = await f.store.loadOrganization();
    if (org0.status !== 'loaded') throw Error('org load failed');
    const rootBoard = org0.organization.boards.find((b) => b.ownerAgentId === f.root);
    const salesBoard = org0.organization.boards.find((b) => b.ownerAgentId === f.sales);
    if (!rootBoard || !salesBoard) throw Error('Missing root/sales board');

    // Add Ada under Sales and Elena's Legal team under Root (sibling to Sales & Finance).
    const adaId = newAgentId();
    const addAda = await f.store.saveOrganization({
      actor: { kind: 'owner' },
      expectedRevision: org0.organization.orgRevision,
      change: {
        kind: 'sme',
        agentId: adaId,
        name: 'Ada',
        managerId: f.sales,
        role: 'Account executive',
        responsibilities: 'Deals',
      },
    });
    if (addAda.status !== 'saved') throw Error('Ada add failed');

    const elenaId = newAgentId();
    const addLegal = await f.store.saveOrganization({
      actor: { kind: 'owner' },
      expectedRevision: addAda.organization.orgRevision,
      change: {
        kind: 'team',
        agentId: elenaId,
        name: 'Elena',
        managerId: f.root,
        teamName: 'Legal',
        prefix: deriveTicketPrefix('Legal'),
        role: 'Legal lead',
        responsibilities: 'Contracts',
      },
    });
    if (addLegal.status !== 'saved') throw Error('Legal add failed');
    const legalBoard = addLegal.organization.boards.find((b) => b.ownerAgentId === elenaId);
    if (!legalBoard) throw Error('Missing Legal board');

    const delegateAt = async (ticket: Ticket, recipientId: AgentId) => {
      const latestOrg = await f.store.loadOrganization();
      if (latestOrg.status !== 'loaded') throw Error('org load failed');
      const res = await f.store.delegateTicket({
        actor: { kind: 'agent', agentId: ticket.assigneeAgentId },
        ticketId: ticket.id,
        boardId: ticket.boardId,
        operationId: newOperationId(),
        recipientId,
        expectedRevision: latestOrg.organization.orgRevision,
        expectedAssigneeId: ticket.assigneeAgentId,
        expectedActivityCount: ticket.activityCount,
        expectedMessageCount: ticket.messageCount,
        title: ticket.brief?.title ?? 'Work item',
        outcome: ticket.brief?.outcome ?? 'Deliver result',
        criteria: ticket.brief?.criteria ?? '',
        context: '',
      });
      if (res.status !== 'delegated') throw Error(`delegate failed: ${res.status}`);
      return res.ticket;
    };

    // 1. CR-9: Owner ordinary reply on a Waiting root ticket preserves the blocker's nextActor.
    const rootWaitingReq = await f.store.createRootRequest({
      body: 'Need pricing approval from owner',
      operationId: newOperationId(),
    });
    if (rootWaitingReq.status !== 'created') throw Error('rootWaitingReq failed');
    const rootClaim = await f.store.claimTicket({
      actor: { kind: 'agent', agentId: f.root },
      boardId: rootBoard.id,
      ticketId: rootWaitingReq.ticket.id,
      operationId: newOperationId(),
    });
    if (rootClaim.status !== 'claimed') throw Error('rootClaim failed');
    const rootEsc = await f.store.createClarification({
      actor: { kind: 'agent', agentId: f.root },
      operationId: newOperationId(),
      ticketId: rootWaitingReq.ticket.id,
      routeKind: 'escalation',
      blocking: true,
      question: 'Confirm ceiling?',
    });
    if (rootEsc.status !== 'created' || !rootEsc.ownerThread) throw Error('rootEsc failed');
    const ordinaryOwnerReply = await f.store.appendTicketMessage({
      ticketId: rootWaitingReq.ticket.id,
      actor: { kind: 'owner' },
      body: 'Checking numbers now',
      operationId: newOperationId(),
    });
    expect(ordinaryOwnerReply.status).toBe('appended');
    if (ordinaryOwnerReply.status === 'appended') {
      expect(ordinaryOwnerReply.ticket.state.status).toBe('waiting');
      expect(ordinaryOwnerReply.ticket.nextActor).toEqual({ kind: 'owner' });
    }

    // 2. CR-1 & CR-5: Owner-reply resolution always binds to latest stored owner reply, ignoring stale caller decision.
    const ownerFirst = await f.store.appendTicketMessage({
      ticketId: rootEsc.ownerThread.id,
      actor: { kind: 'owner' },
      body: 'Older owner reply 10%',
      operationId: newOperationId(),
    });
    expect(ownerFirst.status).toBe('appended');
    const ownerLatest = await f.store.appendTicketMessage({
      ticketId: rootEsc.ownerThread.id,
      actor: { kind: 'owner' },
      body: 'Latest owner reply 20%',
      operationId: newOperationId(),
    });
    expect(ownerLatest.status).toBe('appended');
    const resolvedEsc = await f.store.resolveClarification({
      actor: { kind: 'agent', agentId: f.root },
      operationId: newOperationId(),
      ticketId: rootWaitingReq.ticket.id,
      clarificationId: rootEsc.clarification.id,
      decision: 'STALE-ROOT-DRAFT',
      ownerThreadTicketId: rootEsc.ownerThread.id,
    });
    expect(resolvedEsc.status).toBe('resolved');
    if (resolvedEsc.status === 'resolved') {
      expect(resolvedEsc.clarification.resolution?.decision).toBe('Latest owner reply 20%');
      expect(resolvedEsc.clarification.resolution?.decision).not.toContain('STALE-ROOT-DRAFT');
    }

    // 3. M-7 & CR2-13: TicketStateSchema rejects waiting(in-review) without paused revision and active review missing any claim field.
    expect(
      TicketSchema.shape.state.safeParse({
        status: 'waiting',
        waitingSince: new Date().toISOString(),
        resumeTo: 'in-review',
      }).success,
    ).toBe(false);
    const validActiveReviewState = {
      status: 'in-review' as const,
      revisionId: 'rev-valid-claim',
      revisionNumber: 1,
      submittedAt: new Date().toISOString(),
      reviewer: { kind: 'owner' as const },
      reviewPhase: 'active' as const,
      reviewClaimedAt: new Date().toISOString(),
      reviewClaimedBy: { kind: 'owner' as const },
      reviewAttemptId: newActivityId(),
    };
    expect(TicketSchema.shape.state.safeParse(validActiveReviewState).success).toBe(true);
    for (const omittedField of ['reviewAttemptId', 'reviewClaimedAt', 'reviewClaimedBy'] as const) {
      const incomplete = Object.fromEntries(
        Object.entries(validActiveReviewState).filter(([key]) => key !== omittedField),
      );
      const parsed = TicketSchema.shape.state.safeParse(incomplete);
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues.some((issue) => issue.path.includes(omittedField))).toBe(true);
      }
    }

    // 4. CR-6 & M-2 & CR-4: Pending blocking Question reroutes on SME transfer and unblocked work resumes on SME's current board.
    const delToAda = await delegateAt(f.parent, adaId);
    const adaClaimReal = await f.store.claimTicket({
      actor: { kind: 'agent', agentId: adaId },
      boardId: salesBoard.id,
      ticketId: delToAda.id,
      operationId: newOperationId(),
    });
    if (adaClaimReal.status !== 'claimed') throw Error('adaClaimReal failed');

    const pendingQ = await f.store.requestQuestionAssistance({
      actor: { kind: 'agent', agentId: adaId },
      operationId: newOperationId(),
      originTicketId: delToAda.id,
      targetAgentId: f.ben,
      blocking: true,
      questionPrompt: 'Need tax rate from Ben',
    });
    if (pendingQ.status !== 'requested') throw Error('pendingQ failed');
    expect(pendingQ.assistanceRequest.routingManagerId).toBe(f.sales);

    // Move Ada from Sales -> Legal (Elena). Pending request & blocker reroute to Elena!
    const orgBeforeMove = await f.store.loadOrganization();
    if (orgBeforeMove.status !== 'loaded') throw Error('orgBeforeMove failed');
    const moveAdaToLegal = await f.store.saveOrganization({
      actor: { kind: 'owner' },
      expectedRevision: orgBeforeMove.organization.orgRevision,
      change: {
        kind: 'profile',
        agentId: adaId,
        managerId: elenaId,
        role: 'Account executive',
        responsibilities: 'Deals',
        scale: 1,
      },
    });
    if (moveAdaToLegal.status !== 'saved') {
      throw Error(`moveAdaToLegal failed: ${JSON.stringify(moveAdaToLegal)}`);
    }
    // Verify waiting origin ticket now points at Elena before dispatch.
    const waitingBeforeDispatch = await f.store.loadTicketDetail(delToAda.id, {
      kind: 'agent',
      agentId: adaId,
    });
    expect(waitingBeforeDispatch.status).toBe('loaded');
    if (waitingBeforeDispatch.status === 'loaded') {
      expect(waitingBeforeDispatch.detail.ticket.nextActor).toEqual({
        kind: 'agent',
        agentId: elenaId,
      });
    }

    // Old routing manager Avery can no longer dispatch; new routing manager Elena CAN dispatch!
    const averyDispatch = await f.store.dispatchAssistanceRequest({
      actor: { kind: 'agent', agentId: f.sales },
      operationId: newOperationId(),
      assistanceRequestId: pendingQ.assistanceRequest.id,
    });
    expect(averyDispatch.status).toBe('rejected');

    const elenaDispatch = await f.store.dispatchAssistanceRequest({
      actor: { kind: 'agent', agentId: elenaId },
      operationId: newOperationId(),
      assistanceRequestId: pendingQ.assistanceRequest.id,
    });
    expect(elenaDispatch.status).toBe('dispatched');
    if (elenaDispatch.status !== 'dispatched') throw Error('elenaDispatch failed');
    const qTicket = elenaDispatch.questionTicket;

    // 5. CR-8 & M-10: Corrupt blocker during Question delegation rolls back atomically and surfaces InvalidStoredData.
    const mayaClaimQ = await f.store.claimTicket({
      actor: { kind: 'agent', agentId: f.maya },
      boardId: f.finance.id,
      ticketId: qTicket.id,
      operationId: newOperationId(),
    });
    if (mayaClaimQ.status !== 'claimed') throw Error('mayaClaimQ failed');

    const rawDb = await openDB<HiveDatabase>('hive-owner', 6);
    const corruptBlockerId =
      'blocker-corrupt' as unknown as import('./database').HiveDatabase['ticketBlockers']['key'];
    await rawDb.put('ticketBlockers', { id: corruptBlockerId, broken: true } as never);
    rawDb.close();

    const orgForDel = await f.store.loadOrganization();
    if (orgForDel.status !== 'loaded') throw Error('orgForDel failed');
    const delQOp = newOperationId();
    const delQInput = {
      actor: { kind: 'agent' as const, agentId: f.maya },
      operationId: delQOp,
      ticketId: qTicket.id,
      boardId: f.finance.id,
      expectedRevision: orgForDel.organization.orgRevision,
      expectedAssigneeId: f.maya,
      expectedActivityCount: mayaClaimQ.ticket.activityCount,
      expectedMessageCount: mayaClaimQ.ticket.messageCount,
      recipientId: f.ben,
      title: qTicket.brief?.title ?? 'Tax rate check',
      outcome: qTicket.brief?.outcome ?? 'Confirm tax rate',
      criteria: qTicket.brief?.criteria ?? '',
      context: 'For Ada',
    };
    const failedDelQ = await f.store.delegateTicket(delQInput);
    expect(failedDelQ.status).toBe('failed');
    if (failedDelQ.status === 'failed') {
      expect(failedDelQ.failure.errorType).toBe('InvalidStoredData');
    }
    // Verify full rollback: assignee is still Maya and operation receipt was NOT committed.
    const verifyDb = await openDB<HiveDatabase>('hive-owner', 6);
    const qAfterAbort = await verifyDb.get('tickets', qTicket.id);
    const receiptAfterAbort = await verifyDb.get('operations', delQOp);
    expect(qAfterAbort?.assigneeAgentId).toBe(f.maya);
    expect(receiptAfterAbort).toBeUndefined();
    await verifyDb.delete('ticketBlockers', corruptBlockerId);
    verifyDb.close();

    // Retry with same operationId now succeeds!
    const okDelQ = await f.store.delegateTicket(delQInput);
    expect(okDelQ.status).toBe('delegated');
    if (okDelQ.status !== 'delegated') throw Error('okDelQ failed');

    // 6. CR-3: Former reviewer replaying startTicketReview on Question after SME transfer is rejected (no private leak!).
    const benClaimQ = await f.store.claimTicket({
      actor: { kind: 'agent', agentId: f.ben },
      boardId: f.finance.id,
      ticketId: qTicket.id,
      operationId: newOperationId(),
    });
    if (benClaimQ.status !== 'claimed' || benClaimQ.ticket.state.status !== 'in-progress') {
      throw Error('benClaimQ failed');
    }
    const benSubQ = await f.store.submitTicketForReview({
      actor: { kind: 'agent', agentId: f.ben },
      operationId: newOperationId(),
      ticketId: qTicket.id,
      expectedExecutionAttemptId: benClaimQ.ticket.state.executionAttemptId,
      expectedActivityCount: benClaimQ.ticket.activityCount,
      result: 'PRIVATE-TAX-ANSWER-1',
      evidence: [],
    });
    if (benSubQ.status !== 'submitted') throw Error('benSubQ failed');
    const mayaStartOp = newOperationId();
    const mayaStartQ = await f.store.startTicketReview({
      actor: { kind: 'agent', agentId: f.maya },
      operationId: mayaStartOp,
      ticketId: qTicket.id,
      expectedRevisionId: benSubQ.revision.id,
      expectedRevisionNumber: 1,
    });
    expect(mayaStartQ.status).toBe('review-started');

    // Move Ben from Finance (Maya) -> Billing (Dana).
    const orgBeforeBenMove = await f.store.loadOrganization();
    if (orgBeforeBenMove.status !== 'loaded') throw Error('orgBeforeBenMove failed');
    const moveBen = await f.store.saveOrganization({
      actor: { kind: 'owner' },
      expectedRevision: orgBeforeBenMove.organization.orgRevision,
      change: {
        kind: 'profile',
        agentId: f.ben,
        managerId: f.dana,
        role: 'Finance SME',
        responsibilities: 'Invoices, tax',
        scale: 1,
      },
    });
    if (moveBen.status !== 'saved') throw Error('moveBen failed');

    // Dana starts review and requests private changes.
    const danaStartQ = await f.store.startTicketReview({
      actor: { kind: 'agent', agentId: f.dana },
      operationId: newOperationId(),
      ticketId: qTicket.id,
      expectedRevisionId: benSubQ.revision.id,
      expectedRevisionNumber: 1,
    });
    if (
      danaStartQ.status !== 'review-started' ||
      danaStartQ.ticket.state.status !== 'in-review' ||
      !danaStartQ.ticket.state.reviewAttemptId
    ) {
      throw Error('danaStartQ failed');
    }
    const danaReqChanges = await f.store.decideTicketReview({
      actor: { kind: 'agent', agentId: f.dana },
      operationId: newOperationId(),
      ticketId: qTicket.id,
      expectedRevisionId: benSubQ.revision.id,
      expectedRevisionNumber: 1,
      expectedReviewAttemptId: danaStartQ.ticket.state.reviewAttemptId,
      decision: 'request-changes',
      feedback: 'SECRET-DANA-PRIVATE-FEEDBACK',
    });
    expect(danaReqChanges.status).toBe('changes-requested');

    // Former reviewer Maya replaying her old startTicketReview operationId MUST be rejected!
    const staleReplay = await f.store.startTicketReview({
      actor: { kind: 'agent', agentId: f.maya },
      operationId: mayaStartOp,
      ticketId: qTicket.id,
      expectedRevisionId: benSubQ.revision.id,
      expectedRevisionNumber: 1,
    });
    expect(staleReplay).toEqual({ status: 'rejected', reason: 'wrong-reviewer' });

    // Ben reclaims on Billing, submits Rev 2, Dana approves -> Ada's origin returns to Legal (her current board!), NOT old Sales board!
    const benClaimRev2 = await f.store.claimTicket({
      actor: { kind: 'agent', agentId: f.ben },
      boardId: f.billing.id,
      ticketId: qTicket.id,
      operationId: newOperationId(),
    });
    if (benClaimRev2.status !== 'claimed' || benClaimRev2.ticket.state.status !== 'in-progress') {
      throw Error('benClaimRev2 failed');
    }
    const benSubRev2 = await f.store.submitTicketForReview({
      actor: { kind: 'agent', agentId: f.ben },
      operationId: newOperationId(),
      ticketId: qTicket.id,
      expectedExecutionAttemptId: benClaimRev2.ticket.state.executionAttemptId,
      expectedActivityCount: benClaimRev2.ticket.activityCount,
      result: 'Final tax rate is 8%',
      evidence: [],
    });
    if (benSubRev2.status !== 'submitted') throw Error('benSubRev2 failed');
    const danaStartRev2 = await f.store.startTicketReview({
      actor: { kind: 'agent', agentId: f.dana },
      operationId: newOperationId(),
      ticketId: qTicket.id,
      expectedRevisionId: benSubRev2.revision.id,
      expectedRevisionNumber: 2,
    });
    if (
      danaStartRev2.status !== 'review-started' ||
      danaStartRev2.ticket.state.status !== 'in-review' ||
      !danaStartRev2.ticket.state.reviewAttemptId
    ) {
      throw Error('danaStartRev2 failed');
    }
    const danaApproveRev2 = await f.store.decideTicketReview({
      actor: { kind: 'agent', agentId: f.dana },
      operationId: newOperationId(),
      ticketId: qTicket.id,
      expectedRevisionId: benSubRev2.revision.id,
      expectedRevisionNumber: 2,
      expectedReviewAttemptId: danaStartRev2.ticket.state.reviewAttemptId,
      decision: 'approve',
      feedback: '',
    });
    expect(danaApproveRev2.status).toBe('approved');
    if (danaApproveRev2.status === 'approved') {
      expect(danaApproveRev2.originTicket?.state.status).toBe('todo');
      expect(danaApproveRev2.originTicket?.boardId).toBe(legalBoard.id);
    }

    // Ada claims her unblocked ticket on Legal (her current board) AND replays that claim!
    const adaReclaimOp = newOperationId();
    const adaReclaim = await f.store.claimTicket({
      actor: { kind: 'agent', agentId: adaId },
      boardId: legalBoard.id,
      ticketId: delToAda.id,
      operationId: adaReclaimOp,
    });
    expect(adaReclaim.status).toBe('claimed');
    const adaReclaimReplay = await f.store.claimTicket({
      actor: { kind: 'agent', agentId: adaId },
      boardId: legalBoard.id,
      ticketId: delToAda.id,
      operationId: adaReclaimOp,
    });
    expect(adaReclaimReplay.status).toBe('replayed');

    // 7. CR-7 & M-8: Unrelated corrupt inactive (done) row assigned to manager or SME does not block valid pickup or loadAgentWork.
    const corruptDoneDb = await openDB<HiveDatabase>('hive-owner', 6);
    const badTicketId = TicketIdSchema.parse('ticket-corrupt-done');
    const badBenTicketId = TicketIdSchema.parse('ticket-corrupt-done-ben');
    await corruptDoneDb.put('tickets', {
      id: badTicketId,
      key: 'FIN-99',
      number: 99,
      boardId: f.finance.id,
      companyId: org0.organization.companyId,
      kind: 'work',
      state: {
        status: 'done',
        completedAt: new Date().toISOString(),
        approvedBy: { kind: 'owner' },
      },
      requester: { kind: 'owner' },
      assigneeAgentId: f.maya,
      nextActor: { kind: 'owner' },
      openingMessageId: 'msg-corrupt',
      openingMessage: '',
      messageCount: 1,
      activityCount: 1,
      originalReadyAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    } as never);
    await corruptDoneDb.put('tickets', {
      id: badBenTicketId,
      key: 'BIL-99',
      number: 99,
      boardId: f.billing.id,
      companyId: org0.organization.companyId,
      kind: 'work',
      state: {
        status: 'done',
        completedAt: new Date().toISOString(),
        approvedBy: { kind: 'owner' },
      },
      requester: { kind: 'owner' },
      assigneeAgentId: f.ben,
      nextActor: { kind: 'owner' },
      openingMessageId: 'msg-corrupt-ben',
      openingMessage: '',
      messageCount: 1,
      activityCount: 1,
      originalReadyAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    } as never);
    corruptDoneDb.close();

    // Reclaim the older unblocked root ticket and delegate it to Maya, then verify Maya claims it despite the corrupt done row!
    const claimFreshRoot = await f.store.claimTicket({
      actor: { kind: 'agent', agentId: f.root },
      boardId: rootBoard.id,
      ticketId: rootWaitingReq.ticket.id,
      operationId: newOperationId(),
    });
    if (claimFreshRoot.status !== 'claimed') throw Error('claimFreshRoot failed');
    const delFreshToMaya = await delegateAt(claimFreshRoot.ticket, f.maya);
    const mayaClaimDespiteCorruptDone = await f.store.claimTicket({
      actor: { kind: 'agent', agentId: f.maya },
      boardId: f.finance.id,
      ticketId: delFreshToMaya.id,
      operationId: newOperationId(),
    });
    expect(mayaClaimDespiteCorruptDone.status).toBe('claimed');

    const benWork = await f.store.loadAgentWork(f.ben);
    expect(benWork.status).toBe('loaded');

    // Clean up corrupt done rows.
    const cleanDb = await openDB<HiveDatabase>('hive-owner', 6);
    await cleanDb.delete('tickets', badTicketId);
    await cleanDb.delete('tickets', badBenTicketId);
    cleanDb.close();

    // 8. CR2-15 & CR2-16: Moving a manager invalidates a pending sibling Question -> cancels it and unblocks origin cleanly.
    const pendingBeforeMgrMove = await f.store.requestQuestionAssistance({
      actor: { kind: 'agent', agentId: adaId },
      operationId: newOperationId(),
      originTicketId: delToAda.id,
      targetAgentId: f.maya,
      blocking: true,
      questionPrompt: 'Need finance budget check',
    });
    expect(pendingBeforeMgrMove.status).toBe('requested');
    const orgBeforeMgrMove = await f.store.loadOrganization();
    if (orgBeforeMgrMove.status !== 'loaded') throw Error('orgBeforeMgrMove failed');
    const moveMayaUnderElena = await f.store.saveOrganization({
      actor: { kind: 'owner' },
      expectedRevision: orgBeforeMgrMove.organization.orgRevision,
      change: {
        kind: 'profile',
        agentId: f.maya,
        managerId: elenaId,
        role: 'Finance lead',
        responsibilities: 'Finance',
      },
    });
    expect(moveMayaUnderElena.status).toBe('saved');
    const originAfterMgrMove = await f.store.loadTicketDetail(delToAda.id, {
      kind: 'agent',
      agentId: adaId,
    });
    expect(originAfterMgrMove.status).toBe('loaded');
    if (originAfterMgrMove.status === 'loaded' && pendingBeforeMgrMove.status === 'requested') {
      expect(originAfterMgrMove.detail.ticket.state.status).toBe('todo');
      const cancelledReq = originAfterMgrMove.detail.assistanceRequests?.find(
        (req) => req.id === pendingBeforeMgrMove.assistanceRequest.id,
      );
      expect(cancelledReq?.status).toBe('cancelled');
      const resolvedBlocker = originAfterMgrMove.detail.blockers?.find(
        (blocker) =>
          blocker.kind === 'question' &&
          blocker.assistanceRequestId === pendingBeforeMgrMove.assistanceRequest.id,
      );
      expect(resolvedBlocker?.status).toBe('resolved');
    }

    // Verify customized sample with pre-existing SAL prefix opens cleanly and creates built-in Sales with an unused prefix (M-12).
    const sampleStore = await open('sample');
    const sampleCreated = await sampleStore.setUp({
      companyName: 'Northstar Studio',
      rootManagerName: 'Mira Chen',
    });
    if (sampleCreated.status !== 'created') throw Error('sample setup failed');
    const sOrg = await sampleStore.loadOrganization();
    if (sOrg.status !== 'loaded') throw Error('sample org failed');
    const customSal = await sampleStore.saveOrganization({
      actor: { kind: 'owner' },
      expectedRevision: sOrg.organization.orgRevision,
      change: {
        kind: 'team',
        agentId: newAgentId(),
        name: 'Custom Sal',
        managerId: sampleCreated.workspace.rootAgent.id,
        teamName: 'Custom Sales',
        prefix: deriveTicketPrefix('Sales'),
        role: 'Custom',
        responsibilities: 'Custom',
      },
    });
    expect(customSal.status).toBe('saved');
    const seeded = await ensureSampleTickets(sampleStore, sampleCreated.workspace);
    expect(seeded.status).toBe('ready');
    const sOrgAfter = await sampleStore.loadOrganization();
    expect(sOrgAfter.status).toBe('loaded');
    if (sOrgAfter.status === 'loaded') {
      const customBoard = sOrgAfter.organization.boards.find((b) => b.teamName === 'Custom Sales');
      const builtInSalesBoard = sOrgAfter.organization.boards.find((b) => b.teamName === 'Sales');
      expect(customBoard?.prefix).toBe('SAL');
      expect(builtInSalesBoard).toBeDefined();
      expect(builtInSalesBoard?.prefix).not.toBe('SAL');
    }
  });

  it('prevents Question redelegation leaks, unstrands transferred todo Questions, enforces ADR 0005 brief routing, hands owner replies to root, orders clarifications by arrival, and reflects queued reviews in board nextItem', async () => {
    const f = await peerWork();
    const org0 = await f.store.loadOrganization();
    if (org0.status !== 'loaded') throw Error('org load failed');
    const rootBoard = org0.organization.boards.find((b) => b.ownerAgentId === f.root);
    const salesBoard = org0.organization.boards.find((b) => b.ownerAgentId === f.sales);
    if (!rootBoard || !salesBoard) throw Error('Missing root/sales board');

    const adaId = newAgentId();
    const addAda = await f.store.saveOrganization({
      actor: { kind: 'owner' },
      expectedRevision: org0.organization.orgRevision,
      change: {
        kind: 'sme',
        agentId: adaId,
        name: 'Ada',
        managerId: f.sales,
        role: 'Sales SME',
        responsibilities: 'Pricing',
      },
    });
    if (addAda.status !== 'saved') throw Error('Ada add failed');

    const samId = newAgentId();
    const addSam = await f.store.saveOrganization({
      actor: { kind: 'owner' },
      expectedRevision: addAda.organization.orgRevision,
      change: {
        kind: 'sme',
        agentId: samId,
        name: 'Sam',
        managerId: f.sales,
        role: 'Sales SME 2',
        responsibilities: 'Renewals',
      },
    });
    if (addSam.status !== 'saved') throw Error('Sam add failed');

    const delegateNow = async (ticket: Ticket, recipientId: AgentId) => {
      const latestOrg = await f.store.loadOrganization();
      if (latestOrg.status !== 'loaded') throw Error('org load failed');
      return f.store.delegateTicket({
        actor: { kind: 'agent', agentId: ticket.assigneeAgentId },
        ticketId: ticket.id,
        boardId: ticket.boardId,
        operationId: newOperationId(),
        recipientId,
        expectedRevision: latestOrg.organization.orgRevision,
        expectedAssigneeId: ticket.assigneeAgentId,
        expectedActivityCount: ticket.activityCount,
        expectedMessageCount: ticket.messageCount,
        title: ticket.brief?.title ?? 'Question work',
        outcome: ticket.brief?.outcome ?? 'Answer question',
        criteria: ticket.brief?.criteria ?? '',
        context: '',
      });
    };

    // P1-1: Ada asks Avery a Question -> Avery submits R1 -> Rowan requests changes -> Avery cannot delegate back to Ada,
    // and even if delegated to Sam, neither Ada nor Sam sees Avery's rejected draft or Rowan's private feedback!
    const delParentToAda = await delegateNow(f.parent, adaId);
    if (delParentToAda.status !== 'delegated') throw Error('delParentToAda failed');
    const adaWork = await f.store.claimTicket({
      actor: { kind: 'agent', agentId: adaId },
      boardId: salesBoard.id,
      ticketId: delParentToAda.ticket.id,
      operationId: newOperationId(),
    });
    if (adaWork.status !== 'claimed') throw Error('adaWork claim failed');

    const qOwn = await f.store.requestQuestionAssistance({
      actor: { kind: 'agent', agentId: adaId },
      operationId: newOperationId(),
      originTicketId: adaWork.ticket.id,
      targetAgentId: f.sales,
      blocking: true,
      questionPrompt: 'Can we discount 15%?',
    });
    if (qOwn.status !== 'dispatched' || !qOwn.questionTicket) throw Error('qOwn failed');
    const averyClaimQ = await f.store.claimTicket({
      actor: { kind: 'agent', agentId: f.sales },
      boardId: salesBoard.id,
      ticketId: qOwn.questionTicket.id,
      operationId: newOperationId(),
    });
    if (averyClaimQ.status !== 'claimed' || averyClaimQ.ticket.state.status !== 'in-progress') {
      throw Error('averyClaimQ failed');
    }
    const averySub = await f.store.submitTicketForReview({
      actor: { kind: 'agent', agentId: f.sales },
      operationId: newOperationId(),
      ticketId: qOwn.questionTicket.id,
      expectedExecutionAttemptId: averyClaimQ.ticket.state.executionAttemptId,
      expectedActivityCount: averyClaimQ.ticket.activityCount,
      result: 'SECRET-AVERY-DRAFT-R1',
      evidence: [{ kind: 'note', body: 'SECRET-AVERY-EVIDENCE-R1' }],
    });
    if (averySub.status !== 'submitted') throw Error('averySub failed');

    // P2-3: While qOwn is queued for Rowan's review on Sales board, a later AR-2 on Rowan's board must NOT be nextItem!
    const laterRoot = await f.store.createRootRequest({
      body: 'Later management work',
      operationId: newOperationId(),
    });
    if (laterRoot.status !== 'created') throw Error('laterRoot failed');
    const rootBoardList = await f.store.listBoardTickets(rootBoard.id);
    expect(rootBoardList.status).toBe('loaded');
    if (rootBoardList.status === 'loaded') {
      const latestOrg = await f.store.loadOrganization();
      if (latestOrg.status !== 'loaded') throw Error('org load failed');
      const rootAgent = latestOrg.organization.agents.find((a) => a.id === f.root);
      if (!rootAgent) throw Error('missing root agent');
      const rootSummary = summarizeAgentWork(
        rootAgent,
        [...rootBoardList.tickets, ...(rootBoardList.activeCrossBoardReviews ?? [])],
        rootBoard.id,
      );
      expect(rootSummary.nextItem?.kind).toBe('review');
      expect(rootSummary.nextItem?.ticket.id).toBe(qOwn.questionTicket.id);
    }

    const rowanStart = await f.store.startTicketReview({
      actor: { kind: 'agent', agentId: f.root },
      operationId: newOperationId(),
      ticketId: qOwn.questionTicket.id,
      expectedRevisionId: averySub.revision.id,
      expectedRevisionNumber: 1,
    });
    if (
      rowanStart.status !== 'review-started' ||
      rowanStart.ticket.state.status !== 'in-review' ||
      !rowanStart.ticket.state.reviewAttemptId
    ) {
      throw Error('rowanStart failed');
    }
    const rowanChanges = await f.store.decideTicketReview({
      actor: { kind: 'agent', agentId: f.root },
      operationId: newOperationId(),
      ticketId: qOwn.questionTicket.id,
      expectedRevisionId: averySub.revision.id,
      expectedRevisionNumber: 1,
      expectedReviewAttemptId: rowanStart.ticket.state.reviewAttemptId,
      decision: 'request-changes',
      feedback: 'SECRET-ROWAN-FEEDBACK-R1',
    });
    expect(rowanChanges.status).toBe('changes-requested');
    const averyReclaim = await f.store.claimTicket({
      actor: { kind: 'agent', agentId: f.sales },
      boardId: salesBoard.id,
      ticketId: qOwn.questionTicket.id,
      operationId: newOperationId(),
    });
    if (averyReclaim.status !== 'claimed') throw Error('averyReclaim failed');

    // Delegating the Question back to its requester Ada MUST be rejected!
    const badDelegateBack = await delegateNow(averyReclaim.ticket, adaId);
    expect(badDelegateBack).toEqual({ status: 'rejected', reason: 'requester-cannot-answer' });

    // Delegating to Sam is allowed, and neither Ada nor Sam sees Avery's rejected draft/feedback!
    const delToSam = await delegateNow(averyReclaim.ticket, samId);
    expect(delToSam.status).toBe('delegated');
    for (const readerId of [adaId, samId]) {
      const read = await f.store.loadTicketDetail(qOwn.questionTicket.id, {
        kind: 'agent',
        agentId: readerId,
      });
      expect(read.status).toBe('loaded');
      if (read.status === 'loaded') {
        expect(JSON.stringify(read.detail)).not.toMatch(
          /SECRET-AVERY-DRAFT-R1|SECRET-AVERY-EVIDENCE-R1|SECRET-ROWAN-FEEDBACK-R1/,
        );
      }
    }

    // Complete qOwn via Sam -> Avery approves -> Ada's work returns to To Do and Ada reclaims it.
    const samClaim = await f.store.claimTicket({
      actor: { kind: 'agent', agentId: samId },
      boardId: salesBoard.id,
      ticketId: qOwn.questionTicket.id,
      operationId: newOperationId(),
    });
    if (samClaim.status !== 'claimed' || samClaim.ticket.state.status !== 'in-progress') {
      throw Error('samClaim failed');
    }
    const samSub = await f.store.submitTicketForReview({
      actor: { kind: 'agent', agentId: samId },
      operationId: newOperationId(),
      ticketId: qOwn.questionTicket.id,
      expectedExecutionAttemptId: samClaim.ticket.state.executionAttemptId,
      expectedActivityCount: samClaim.ticket.activityCount,
      result: 'Approved 15% discount',
      evidence: [],
    });
    if (samSub.status !== 'submitted') throw Error('samSub failed');
    const averyStartSam = await f.store.startTicketReview({
      actor: { kind: 'agent', agentId: f.sales },
      operationId: newOperationId(),
      ticketId: qOwn.questionTicket.id,
      expectedRevisionId: samSub.revision.id,
      expectedRevisionNumber: 2,
    });
    if (
      averyStartSam.status !== 'review-started' ||
      averyStartSam.ticket.state.status !== 'in-review' ||
      !averyStartSam.ticket.state.reviewAttemptId
    ) {
      throw Error('averyStartSam failed');
    }
    const averyApproveSam = await f.store.decideTicketReview({
      actor: { kind: 'agent', agentId: f.sales },
      operationId: newOperationId(),
      ticketId: qOwn.questionTicket.id,
      expectedRevisionId: samSub.revision.id,
      expectedRevisionNumber: 2,
      expectedReviewAttemptId: averyStartSam.ticket.state.reviewAttemptId,
      decision: 'approve',
      feedback: '',
    });
    expect(averyApproveSam.status).toBe('approved');
    const adaWork2 = await f.store.claimTicket({
      actor: { kind: 'agent', agentId: adaId },
      boardId: salesBoard.id,
      ticketId: delParentToAda.ticket.id,
      operationId: newOperationId(),
    });
    if (adaWork2.status !== 'claimed') throw Error('adaWork2 failed');

    // P1-3 & P1-2: Ada requests blocking Question for Ben via Avery -> Maya -> Ben.
    const reqFin = await f.store.requestQuestionAssistance({
      actor: { kind: 'agent', agentId: adaId },
      operationId: newOperationId(),
      originTicketId: adaWork2.ticket.id,
      targetAgentId: f.ben,
      blocking: true,
      questionPrompt: 'Need revenue split',
    });
    if (reqFin.status !== 'requested') throw Error('reqFin failed');
    const dispatchedFin = await f.store.dispatchAssistanceRequest({
      actor: { kind: 'agent', agentId: f.sales },
      operationId: newOperationId(),
      assistanceRequestId: reqFin.assistanceRequest.id,
    });
    if (dispatchedFin.status !== 'dispatched') throw Error('dispatchedFin failed');
    const mayaClaimFin = await f.store.claimTicket({
      actor: { kind: 'agent', agentId: f.maya },
      boardId: f.finance.id,
      ticketId: dispatchedFin.questionTicket.id,
      operationId: newOperationId(),
    });
    if (mayaClaimFin.status !== 'claimed') throw Error('mayaClaimFin failed');
    const delFinToBen = await delegateNow(mayaClaimFin.ticket, f.ben);
    if (delFinToBen.status !== 'delegated') throw Error('delFinToBen failed');

    // P1-2: Move Ben from Finance -> Billing BEFORE Ben claims the delegated Question!
    const orgBeforeBenMove = await f.store.loadOrganization();
    if (orgBeforeBenMove.status !== 'loaded') throw Error('orgBeforeBenMove failed');
    const moveBenToBilling = await f.store.saveOrganization({
      actor: { kind: 'owner' },
      expectedRevision: orgBeforeBenMove.organization.orgRevision,
      change: {
        kind: 'profile',
        agentId: f.ben,
        managerId: f.dana,
        role: '',
        responsibilities: '',
        scale: 1,
      },
    });
    expect(moveBenToBilling.status).toBe('saved');

    // Ben can now claim the transferred Question on Billing (not stranded!).
    const benClaimFin = await f.store.claimTicket({
      actor: { kind: 'agent', agentId: f.ben },
      boardId: f.billing.id,
      ticketId: dispatchedFin.questionTicket.id,
      operationId: newOperationId(),
    });
    expect(benClaimFin.status).toBe('claimed');
    if (benClaimFin.status !== 'claimed') throw Error('benClaimFin failed');

    // P1-3: Ben asks Maya a brief clarification; Maya forwards -> MUST route to Avery (Sales manager, ADR 0005), NOT Ada!
    const briefClar = await f.store.createClarification({
      actor: { kind: 'agent', agentId: f.ben },
      operationId: newOperationId(),
      ticketId: benClaimFin.ticket.id,
      routeKind: 'brief',
      blocking: true,
      question: 'Which fiscal quarter?',
    });
    if (briefClar.status !== 'created') throw Error('briefClar failed');
    expect(briefClar.clarification.currentRespondent).toEqual({ kind: 'agent', agentId: f.maya });
    const mayaForward = await f.store.advanceClarification({
      actor: { kind: 'agent', agentId: f.maya },
      operationId: newOperationId(),
      ticketId: benClaimFin.ticket.id,
      clarificationId: briefClar.clarification.id,
      action: 'forward-brief',
      note: '',
    });
    expect(mayaForward.status).toBe('forwarded');
    if (mayaForward.status === 'forwarded') {
      expect(mayaForward.clarification.currentRespondent).toEqual({
        kind: 'agent',
        agentId: f.sales,
      });
    }
    // Ada cannot bypass Avery while Avery is the respondent.
    expect(
      await f.store.resolveClarification({
        actor: { kind: 'agent', agentId: adaId },
        operationId: newOperationId(),
        ticketId: benClaimFin.ticket.id,
        clarificationId: briefClar.clarification.id,
        decision: 'Bypass attempt',
      }),
    ).toEqual({ status: 'rejected', reason: 'wrong-respondent' });
    // Avery can forward one more hop to Ada, and then Ada resolves!
    const averyForward = await f.store.advanceClarification({
      actor: { kind: 'agent', agentId: f.sales },
      operationId: newOperationId(),
      ticketId: benClaimFin.ticket.id,
      clarificationId: briefClar.clarification.id,
      action: 'forward-brief',
      note: '',
    });
    expect(averyForward.status).toBe('forwarded');
    if (averyForward.status === 'forwarded') {
      expect(averyForward.clarification.currentRespondent).toEqual({
        kind: 'agent',
        agentId: adaId,
      });
    }
    const adaResolve = await f.store.resolveClarification({
      actor: { kind: 'agent', agentId: adaId },
      operationId: newOperationId(),
      ticketId: benClaimFin.ticket.id,
      clarificationId: briefClar.clarification.id,
      decision: 'Use Q4 FY26',
    });
    expect(adaResolve.status).toBe('resolved');

    // P2-2 & P2-1: Arrival ordering at Rowan + Owner reply hands back to Rowan (both nextActor and Reviews inbox!).
    const benClaimAgain = await f.store.claimTicket({
      actor: { kind: 'agent', agentId: f.ben },
      boardId: f.billing.id,
      ticketId: benClaimFin.ticket.id,
      operationId: newOperationId(),
    });
    if (benClaimAgain.status !== 'claimed') throw Error('benClaimAgain failed');
    // Escalation A opened first (Ben -> Dana -> Maya -> Rowan, arrives SECOND at Rowan).
    const escA = await f.store.createClarification({
      actor: { kind: 'agent', agentId: f.ben },
      operationId: newOperationId(),
      ticketId: benClaimAgain.ticket.id,
      routeKind: 'escalation',
      blocking: true,
      question: 'Older escalation arriving second at Rowan',
    });
    if (escA.status !== 'created') throw Error('escA failed');
    await new Promise((resolve) => setTimeout(resolve, 10));
    // Escalation B opened directly to Rowan (arrives FIRST at Rowan).
    const rowanWork = await f.store.claimTicket({
      actor: { kind: 'agent', agentId: f.root },
      boardId: rootBoard.id,
      ticketId: laterRoot.ticket.id,
      operationId: newOperationId(),
    });
    if (rowanWork.status !== 'claimed') throw Error('rowanWork failed');
    const delLaterToMaya = await delegateNow(rowanWork.ticket, f.maya);
    if (delLaterToMaya.status !== 'delegated') throw Error('delLaterToMaya failed');
    const mayaLaterClaim = await f.store.claimTicket({
      actor: { kind: 'agent', agentId: f.maya },
      boardId: f.finance.id,
      ticketId: delLaterToMaya.ticket.id,
      operationId: newOperationId(),
    });
    if (mayaLaterClaim.status !== 'claimed') throw Error('mayaLaterClaim failed');
    const escB = await f.store.createClarification({
      actor: { kind: 'agent', agentId: f.maya },
      operationId: newOperationId(),
      ticketId: mayaLaterClaim.ticket.id,
      routeKind: 'escalation',
      blocking: true,
      question: 'Newer escalation arriving first at Rowan',
    });
    if (escB.status !== 'created') throw Error('escB failed');
    await new Promise((resolve) => setTimeout(resolve, 10));
    const escADana = await f.store.advanceClarification({
      actor: { kind: 'agent', agentId: f.dana },
      operationId: newOperationId(),
      ticketId: benClaimAgain.ticket.id,
      clarificationId: escA.clarification.id,
      action: 'escalate-manager',
      note: '',
    });
    if (escADana.status !== 'escalated') throw Error('escADana failed');
    const escAMaya = await f.store.advanceClarification({
      actor: { kind: 'agent', agentId: f.maya },
      operationId: newOperationId(),
      ticketId: benClaimAgain.ticket.id,
      clarificationId: escA.clarification.id,
      action: 'escalate-manager',
      note: '',
    });
    if (escAMaya.status !== 'escalated') throw Error('escAMaya failed');

    const rootInbox = await f.store.listReviews({ kind: 'agent', agentId: f.root });
    expect(rootInbox.status).toBe('loaded');
    if (rootInbox.status === 'loaded') {
      expect(rootInbox.inbox.pendingClarifications.map((c) => c.question)).toEqual([
        'Newer escalation arriving first at Rowan',
        'Older escalation arriving second at Rowan',
      ]);
    }

    // P2-1: Rowan escalates escB to Owner -> Owner replies -> source ticket nextActor becomes Rowan and Rowan's inbox lists it!
    const escBOwner = await f.store.advanceClarification({
      actor: { kind: 'agent', agentId: f.root },
      operationId: newOperationId(),
      ticketId: mayaLaterClaim.ticket.id,
      clarificationId: escB.clarification.id,
      action: 'escalate-owner',
      note: '',
    });
    if (escBOwner.status !== 'escalated' || !escBOwner.ownerThread) throw Error('escBOwner failed');
    const ownerEscReply = await f.store.appendTicketMessage({
      ticketId: escBOwner.ownerThread.id,
      actor: { kind: 'owner' },
      body: 'Owner approves this escalation',
      operationId: newOperationId(),
    });
    expect(ownerEscReply.status).toBe('appended');
    if (ownerEscReply.status === 'appended') {
      expect(ownerEscReply.ticket.nextActor).toEqual({ kind: 'agent', agentId: f.root });
    }
    const sourceAfterOwnerReply = await f.store.loadTicketDetail(mayaLaterClaim.ticket.id, {
      kind: 'agent',
      agentId: f.root,
    });
    expect(sourceAfterOwnerReply.status).toBe('loaded');
    if (sourceAfterOwnerReply.status === 'loaded') {
      expect(sourceAfterOwnerReply.detail.ticket.nextActor).toEqual({
        kind: 'agent',
        agentId: f.root,
      });
    }
    const rootInboxAfterOwnerReply = await f.store.listReviews({
      kind: 'agent',
      agentId: f.root,
    });
    expect(rootInboxAfterOwnerReply.status).toBe('loaded');
    if (rootInboxAfterOwnerReply.status === 'loaded') {
      expect(
        rootInboxAfterOwnerReply.inbox.pendingClarifications.some(
          (c) => c.id === escB.clarification.id,
        ),
      ).toBe(true);
    }

    // Resolving an unrelated nonblocking brief clarification on the owner escalation thread after owner reply preserves Rowan as nextActor.
    const nonblockingBriefOnEsc = await f.store.createClarification({
      actor: { kind: 'agent', agentId: f.root },
      operationId: newOperationId(),
      ticketId: escBOwner.ownerThread.id,
      routeKind: 'brief',
      blocking: false,
      question: 'Confirm timeline label for escalation thread?',
    });
    if (nonblockingBriefOnEsc.status !== 'created') throw Error('nonblockingBriefOnEsc failed');
    const resolvedBriefOnEsc = await f.store.resolveClarification({
      actor: { kind: 'owner' },
      operationId: newOperationId(),
      ticketId: escBOwner.ownerThread.id,
      clarificationId: nonblockingBriefOnEsc.clarification.id,
      decision: 'Use Q3 label.',
    });
    expect(resolvedBriefOnEsc.status).toBe('resolved');
    if (resolvedBriefOnEsc.status === 'resolved') {
      expect(resolvedBriefOnEsc.ticket.state.status).toBe('waiting');
      expect(resolvedBriefOnEsc.ticket.nextActor).toEqual({ kind: 'agent', agentId: f.root });
    }
  });

  it('aborts owner-reply escalation sync atomically on corrupt ticket and allows requester-turned-reviewer review replays', async () => {
    const f = await peerWork();

    // 1. Corrupt an unrelated ticket during owner reply -> transaction aborts cleanly (no message, no receipt), exact retry succeeds after cleanup.
    const escReq = await f.store.createClarification({
      actor: { kind: 'agent', agentId: f.sales },
      operationId: newOperationId(),
      ticketId: f.parent.id,
      routeKind: 'escalation',
      blocking: true,
      question: 'Need owner decision on scope',
    });
    if (escReq.status !== 'created') throw Error('escReq failed');
    const escalatedToOwner = await f.store.advanceClarification({
      actor: { kind: 'agent', agentId: f.root },
      operationId: newOperationId(),
      ticketId: f.parent.id,
      clarificationId: escReq.clarification.id,
      action: 'escalate-owner',
      note: '',
    });
    if (escalatedToOwner.status !== 'escalated' || !escalatedToOwner.ownerThread) {
      throw Error('escalatedToOwner failed');
    }

    const badTicketId = 'ticket-corrupt-owner-reply' as Ticket['id'];
    const rawDb = await openDB<HiveDatabase>('hive-owner', 6);
    await rawDb.put('tickets', {
      id: badTicketId,
      companyId: f.parent.companyId,
      boardId: f.parent.boardId,
      key: 'SAL-999',
      sequenceNumber: 999,
      kind: 'work',
      state: { status: 'done', completedAt: new Date().toISOString() },
      requester: { kind: 'owner' },
      assigneeAgentId: f.sales,
      nextActor: { kind: 'agent', agentId: f.sales },
      brief: { title: 'Corrupt', outcome: 'Corrupt' },
      openingMessage: '',
      messageCount: 1,
      activityCount: 1,
      originalReadyAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    } as never);
    rawDb.close();

    const ownerReplyOpId = newOperationId();
    const failedReply = await f.store.appendTicketMessage({
      ticketId: escalatedToOwner.ownerThread.id,
      actor: { kind: 'owner' },
      body: 'Proceed with option B',
      operationId: ownerReplyOpId,
    });
    expect(failedReply.status).toBe('failed');

    // Verify rollback: no operation receipt, message count unchanged, no appended message.
    const verifyDb = await openDB<HiveDatabase>('hive-owner', 6);
    const receiptAfterAbort = await verifyDb.get('operations', ownerReplyOpId);
    const threadAfterAbort = await verifyDb.get('tickets', escalatedToOwner.ownerThread.id);
    expect(receiptAfterAbort).toBeUndefined();
    expect(threadAfterAbort?.messageCount).toBe(escalatedToOwner.ownerThread.messageCount);
    await verifyDb.delete('tickets', badTicketId);
    verifyDb.close();

    // Exact retry with the same operationId now appends and syncs sourceTicket.nextActor to Rowan.
    const retriedReply = await f.store.appendTicketMessage({
      ticketId: escalatedToOwner.ownerThread.id,
      actor: { kind: 'owner' },
      body: 'Proceed with option B',
      operationId: ownerReplyOpId,
    });
    expect(retriedReply.status).toBe('appended');
    const sourceAfterRetry = await f.store.loadTicketDetail(f.parent.id, {
      kind: 'agent',
      agentId: f.root,
    });
    expect(sourceAfterRetry.status).toBe('loaded');
    if (sourceAfterRetry.status === 'loaded') {
      expect(sourceAfterRetry.detail.ticket.nextActor).toEqual({
        kind: 'agent',
        agentId: f.root,
      });
    }

    // 2. Manager M (Sales) requests a Question from sibling manager N (Maya), then N moves under M -> M is reviewer and startTicketReview exact replay succeeds.
    const resolveEsc = await f.store.resolveClarification({
      actor: { kind: 'agent', agentId: f.root },
      operationId: newOperationId(),
      ticketId: f.parent.id,
      clarificationId: escReq.clarification.id,
      decision: '',
    });
    if (resolveEsc.status !== 'resolved') throw Error('resolveEsc failed');
    const salesReclaim = await f.store.claimTicket({
      actor: { kind: 'agent', agentId: f.sales },
      boardId: f.parent.boardId,
      ticketId: f.parent.id,
      operationId: newOperationId(),
    });
    if (salesReclaim.status !== 'claimed') throw Error('salesReclaim failed');

    const mgrQuestion = await f.store.requestQuestionAssistance({
      actor: { kind: 'agent', agentId: f.sales },
      operationId: newOperationId(),
      originTicketId: f.parent.id,
      targetAgentId: f.maya,
      blocking: true,
      questionPrompt: 'Share FY26 budget ceiling',
    });
    if (mgrQuestion.status !== 'dispatched' || !mgrQuestion.questionTicket) {
      throw Error('mgrQuestion failed');
    }

    const mayaClaimQ = await f.store.claimTicket({
      actor: { kind: 'agent', agentId: f.maya },
      boardId: f.finance.id,
      ticketId: mgrQuestion.questionTicket.id,
      operationId: newOperationId(),
    });
    if (mayaClaimQ.status !== 'claimed' || mayaClaimQ.ticket.state.status !== 'in-progress') {
      throw Error('mayaClaimQ failed');
    }
    const mayaSubmitQ = await f.store.submitTicketForReview({
      actor: { kind: 'agent', agentId: f.maya },
      operationId: newOperationId(),
      ticketId: mayaClaimQ.ticket.id,
      expectedExecutionAttemptId: mayaClaimQ.ticket.state.executionAttemptId,
      expectedActivityCount: mayaClaimQ.ticket.activityCount,
      result: 'Budget ceiling is $1.2M',
      evidence: [{ kind: 'note', body: 'FY26 plan tab' }],
    });
    if (mayaSubmitQ.status !== 'submitted') throw Error('mayaSubmitQ failed');

    // Move Maya to report directly to Sales -> Sales is now Maya's direct reviewer.
    const orgLoaded = await f.store.loadOrganization();
    if (orgLoaded.status !== 'loaded') throw Error('orgLoaded failed');
    const moveMayaUnderSales = await f.store.saveOrganization({
      actor: { kind: 'owner' },
      expectedRevision: orgLoaded.organization.orgRevision,
      change: {
        kind: 'profile',
        agentId: f.maya,
        managerId: f.sales,
        role: 'Finance lead',
        responsibilities: 'Finance',
      },
    });
    expect(moveMayaUnderSales.status).toBe('saved');

    const startOpId = newOperationId();
    const startFresh = await f.store.startTicketReview({
      actor: { kind: 'agent', agentId: f.sales },
      operationId: startOpId,
      ticketId: mayaSubmitQ.ticket.id,
      expectedRevisionId: mayaSubmitQ.revision.id,
      expectedRevisionNumber: mayaSubmitQ.revision.revision,
    });
    expect(startFresh.status).toBe('review-started');

    const startReplay = await f.store.startTicketReview({
      actor: { kind: 'agent', agentId: f.sales },
      operationId: startOpId,
      ticketId: mayaSubmitQ.ticket.id,
      expectedRevisionId: mayaSubmitQ.revision.id,
      expectedRevisionNumber: mayaSubmitQ.revision.revision,
    });
    expect(startReplay.status).toBe('replayed');
    if (startReplay.status === 'replayed') {
      expect(startReplay.revision.result).toBe('Budget ceiling is $1.2M');
    }

    const detailAsNewReviewer = await f.store.loadTicketDetail(mayaSubmitQ.ticket.id, {
      kind: 'agent',
      agentId: f.sales,
    });
    expect(detailAsNewReviewer.status).toBe('loaded');
    if (detailAsNewReviewer.status === 'loaded') {
      expect(detailAsNewReviewer.detail.revisions?.[0]?.result).toBe('Budget ceiling is $1.2M');
    }
  });
});

it('replays SME Question creation, manager dispatch and upstream clarification forwarding without duplicate records', async () => {
  const f = await peerWork();
  const child = await f.store.createChildDeliverable(f.input);
  if (child.status !== 'created') throw Error('Child creation failed');
  const active = await f.claim(await f.delegate(await f.claim(child.ticket), f.ben));
  const question = {
    actor: { kind: 'agent' as const, agentId: f.ben },
    operationId: newOperationId(),
    originTicketId: active.id,
    targetAgentId: f.sales,
    blocking: true,
    questionPrompt: 'Confirm customer requirements',
  };
  const requested = await f.store.requestQuestionAssistance(question);
  if (requested.status !== 'requested') throw Error('Expected manager-routed request');
  const replay = await f.store.requestQuestionAssistance(question);
  expect(replay.status).toBe('replayed');
  if (replay.status === 'replayed')
    expect(replay.assistanceRequest.id).toBe(requested.assistanceRequest.id);
  expect(
    await f.store.requestQuestionAssistance({ ...question, questionPrompt: 'Changed prompt' }),
  ).toEqual({
    status: 'rejected',
    reason: 'operation-id-conflict',
  });
  const dispatch = {
    actor: { kind: 'agent' as const, agentId: f.maya },
    operationId: newOperationId(),
    assistanceRequestId: requested.assistanceRequest.id,
  };
  const dispatched = await f.store.dispatchAssistanceRequest(dispatch);
  if (dispatched.status !== 'dispatched') throw Error('Dispatch failed');
  const repeated = await f.store.dispatchAssistanceRequest(dispatch);
  expect(repeated.status).toBe('replayed');
  if (repeated.status === 'replayed')
    expect(repeated.questionTicket.id).toBe(dispatched.questionTicket.id);
  expect(
    await f.store.dispatchAssistanceRequest({ ...dispatch, operationId: newOperationId() }),
  ).toEqual({ status: 'rejected', reason: 'already-dispatched' });
  const clarification = {
    actor: question.actor,
    operationId: newOperationId(),
    ticketId: active.id,
    routeKind: 'brief' as const,
    blocking: true,
    question: 'Confirm the source ledger',
  };
  const created = await f.store.createClarification(clarification);
  if (created.status !== 'created') throw Error('Clarification failed');
  expect((await f.store.createClarification(clarification)).status).toBe('replayed');
  expect(
    await f.store.createClarification({ ...clarification, question: 'Different question' }),
  ).toEqual({ status: 'rejected', reason: 'operation-id-conflict' });
  const forward = {
    actor: { kind: 'agent' as const, agentId: f.maya },
    operationId: newOperationId(),
    ticketId: active.id,
    clarificationId: created.clarification.id,
    action: 'forward-brief' as const,
    note: 'Requester owns this requirement',
  };
  const advanced = await f.store.advanceClarification(forward);
  expect(advanced.status).toBe('forwarded');
  expect((await f.store.advanceClarification(forward)).status).toBe('replayed');
  const resolved = await f.store.resolveClarification({
    actor: { kind: 'agent', agentId: f.sales },
    operationId: newOperationId(),
    ticketId: active.id,
    clarificationId: created.clarification.id,
    decision: 'Use the original ledger',
  });
  expect(resolved.status).toBe('resolved');
  const detail = await f.store.loadTicketDetail(active.id, question.actor);
  if (detail.status !== 'loaded') throw Error('Detail read failed');
  expect(detail.detail.ticket.state.status).toBe('waiting');
});

for (const kind of ['question', 'clarification'] as const) {
  it(`resumes a paused Work review after its blocking ${kind} is resolved`, async () => {
    const f = await peerWork();
    const child = await f.store.createChildDeliverable(f.input);
    if (child.status !== 'created') throw Error('Child creation failed');
    const active = await f.claim(await f.delegate(await f.claim(child.ticket), f.ben));
    if (active.state.status !== 'in-progress') throw Error('Claim failed');
    const submitted = await f.store.submitTicketForReview({
      actor: { kind: 'agent', agentId: f.ben },
      operationId: newOperationId(),
      ticketId: active.id,
      expectedExecutionAttemptId: active.state.executionAttemptId,
      expectedActivityCount: active.activityCount,
      result: 'Forecast ready',
      evidence: [{ kind: 'note', body: 'Ledger reconciled' }],
    });
    if (submitted.status !== 'submitted') throw Error('Submission failed');
    const started = await f.store.startTicketReview({
      actor: { kind: 'agent', agentId: f.maya },
      operationId: newOperationId(),
      ticketId: active.id,
      expectedRevisionId: submitted.revision.id,
      expectedRevisionNumber: submitted.revision.revision,
    });
    if (started.status !== 'review-started') throw Error('Review failed');
    if (kind === 'clarification') {
      const clarification = await f.store.createClarification({
        actor: { kind: 'agent', agentId: f.maya },
        operationId: newOperationId(),
        ticketId: active.id,
        routeKind: 'escalation',
        blocking: true,
        question: 'Confirm review authority',
      });
      if (clarification.status !== 'created') throw Error('Review clarification failed');
      expect(clarification.ticket.state.status).toBe('waiting');
      const inbox = await f.store.listReviews({ kind: 'agent', agentId: f.maya });
      if (inbox.status !== 'loaded') throw Error('Inbox failed');
      expect(inbox.inbox.paused.map((item) => item.ticket.id)).toContain(active.id);
      const resolved = await f.store.resolveClarification({
        actor: { kind: 'agent', agentId: f.root },
        operationId: newOperationId(),
        ticketId: active.id,
        clarificationId: clarification.clarification.id,
        decision: 'Proceed with the review',
      });
      expect(resolved.status).toBe('resolved');
    } else {
      const question = await f.store.requestQuestionAssistance({
        actor: { kind: 'agent', agentId: f.maya },
        operationId: newOperationId(),
        originTicketId: active.id,
        targetAgentId: f.root,
        blocking: true,
        questionPrompt: 'Confirm the approval limit',
      });
      if (question.status !== 'dispatched' || !question.questionTicket)
        throw Error('Reviewer Question failed');
      const answer = await f.claim(question.questionTicket);
      if (answer.state.status !== 'in-progress') throw Error('Answer claim failed');
      const draft = await f.store.submitTicketForReview({
        actor: { kind: 'agent', agentId: f.root },
        operationId: newOperationId(),
        ticketId: answer.id,
        expectedExecutionAttemptId: answer.state.executionAttemptId,
        expectedActivityCount: answer.activityCount,
        result: 'Approval limit confirmed',
        evidence: [],
      });
      if (draft.status !== 'submitted') throw Error('Answer submission failed');
      const review = await f.store.startTicketReview({
        actor: { kind: 'owner' },
        operationId: newOperationId(),
        ticketId: answer.id,
        expectedRevisionId: draft.revision.id,
        expectedRevisionNumber: draft.revision.revision,
      });
      if (
        review.status !== 'review-started' ||
        review.ticket.state.status !== 'in-review' ||
        !review.ticket.state.reviewAttemptId
      )
        throw Error('Owner review failed');
      const approved = await f.store.decideTicketReview({
        actor: { kind: 'owner' },
        operationId: newOperationId(),
        ticketId: answer.id,
        expectedRevisionId: draft.revision.id,
        expectedRevisionNumber: draft.revision.revision,
        expectedReviewAttemptId: review.ticket.state.reviewAttemptId,
        decision: 'approve',
        feedback: '',
      });
      expect(approved.status).toBe('approved');
    }
    const resumed = await f.store.loadTicketDetail(active.id, { kind: 'agent', agentId: f.maya });
    if (resumed.status !== 'loaded') throw Error('Resumed review unavailable');
    expect(resumed.detail.ticket.state).toMatchObject({
      status: 'in-review',
      reviewPhase: 'queued',
    });
    expect(resumed.detail.publicReview?.reviewer).toEqual({ kind: 'agent', agentId: f.maya });
  });
}

it('rejects missing, empty and unauthorized handoffs without changing a claimed ticket', async () => {
  const f = await peerWork();
  const missing = TicketIdSchema.parse('ticket-missing');
  const question = {
    actor: { kind: 'agent' as const, agentId: f.sales },
    operationId: newOperationId(),
    originTicketId: f.parent.id,
    targetAgentId: f.maya,
    blocking: true,
    questionPrompt: 'Confirm budget',
  };
  for (const [input, reason] of [
    [{ ...question, questionPrompt: ' ' }, 'question-empty'],
    [{ ...question, originTicketId: missing }, 'ticket-not-found'],
    [{ ...question, actor: { kind: 'owner' as const } }, 'claim-required'],
    [{ ...question, actor: { kind: 'agent' as const, agentId: f.ben } }, 'claim-required'],
  ] as const) {
    expect(await f.store.requestQuestionAssistance(input)).toEqual({ status: 'rejected', reason });
  }
  expect(
    await f.store.dispatchAssistanceRequest({
      actor: question.actor,
      operationId: newOperationId(),
      assistanceRequestId: newAssistanceRequestId(),
    }),
  ).toEqual({ status: 'rejected', reason: 'request-not-found' });
  const clarification = {
    actor: question.actor,
    operationId: newOperationId(),
    ticketId: f.parent.id,
    routeKind: 'brief' as const,
    blocking: true,
    question: 'Confirm source',
  };
  for (const [input, reason] of [
    [{ ...clarification, question: ' ' }, 'question-empty'],
    [{ ...clarification, ticketId: missing }, 'ticket-not-found'],
    [{ ...clarification, actor: { kind: 'owner' as const } }, 'claim-required'],
    [{ ...clarification, actor: { kind: 'agent' as const, agentId: f.ben } }, 'claim-required'],
  ] as const) {
    expect(await f.store.createClarification(input)).toEqual({ status: 'rejected', reason });
  }
  const reference = {
    actor: question.actor,
    operationId: newOperationId(),
    ticketId: f.parent.id,
    clarificationId: newClarificationId(),
  };
  for (const ticketId of [missing, f.parent.id]) {
    const reason = ticketId === missing ? 'ticket-not-found' : 'clarification-not-found';
    expect(
      await f.store.advanceClarification({
        ...reference,
        ticketId,
        action: 'forward-brief',
        note: '',
      }),
    ).toEqual({ status: 'rejected', reason });
    expect(
      await f.store.resolveClarification({ ...reference, ticketId, decision: 'Proceed' }),
    ).toEqual({ status: 'rejected', reason });
  }
  const detail = await f.store.loadTicketDetail(f.parent.id, question.actor);
  if (detail.status !== 'loaded') throw Error('Read failed');
  expect(detail.detail.ticket).toEqual(f.parent);
  const db = await openHiveDatabase('owner', () => undefined);
  expect(await db.count('ticketBlockers')).toBe(0);
  db.close();
});

it('binds clarification hops and direction to the named respondent and exact operation', async () => {
  const f = await peerWork();
  const created = await f.store.createClarification({
    actor: { kind: 'agent', agentId: f.sales },
    operationId: newOperationId(),
    ticketId: f.parent.id,
    routeKind: 'escalation',
    blocking: false,
    question: 'Confirm authority',
  });
  if (created.status !== 'created') throw Error('Clarification failed');
  const reference = {
    actor: { kind: 'agent' as const, agentId: f.root },
    operationId: newOperationId(),
    ticketId: f.parent.id,
    clarificationId: created.clarification.id,
  };
  expect(
    await f.store.advanceClarification({
      ...reference,
      actor: { kind: 'owner' },
      action: 'escalate-owner',
      note: '',
    }),
  ).toEqual({ status: 'rejected', reason: 'wrong-respondent' });
  expect(
    await f.store.advanceClarification({ ...reference, action: 'forward-brief', note: '' }),
  ).toEqual({ status: 'rejected', reason: 'invalid-hop' });
  expect(
    await f.store.advanceClarification({ ...reference, action: 'escalate-manager', note: '' }),
  ).toEqual({ status: 'rejected', reason: 'invalid-hop' });
  expect(await f.store.resolveClarification({ ...reference, decision: '' })).toEqual({
    status: 'rejected',
    reason: 'decision-empty',
  });
  const direction = { ...reference, decision: 'Proceed within policy' };
  expect((await f.store.resolveClarification(direction)).status).toBe('resolved');
  expect((await f.store.resolveClarification(direction)).status).toBe('replayed');
  expect(
    await f.store.resolveClarification({ ...direction, decision: 'Different direction' }),
  ).toEqual({ status: 'rejected', reason: 'operation-id-conflict' });
  expect(
    await f.store.resolveClarification({ ...direction, operationId: newOperationId() }),
  ).toEqual({ status: 'rejected', reason: 'already-resolved' });
  expect(
    await f.store.advanceClarification({
      ...reference,
      operationId: newOperationId(),
      action: 'escalate-owner',
      note: '',
    }),
  ).toEqual({ status: 'rejected', reason: 'already-resolved' });
  const detail = await f.store.loadTicketDetail(f.parent.id, { kind: 'agent', agentId: f.sales });
  if (detail.status !== 'loaded') throw Error('Read failed');
  expect(detail.detail.ticket.state).toEqual(f.parent.state);
});

it('rejects absent and stale review targets without recording a revision or decision', async () => {
  const f = await peerWork();
  if (f.parent.state.status !== 'in-progress') throw Error('Claim failed');
  const missing = TicketIdSchema.parse('ticket-missing');
  const submission = {
    actor: { kind: 'agent' as const, agentId: f.sales },
    operationId: newOperationId(),
    ticketId: f.parent.id,
    expectedExecutionAttemptId: f.parent.state.executionAttemptId,
    expectedActivityCount: f.parent.activityCount,
    result: 'Plan ready',
    evidence: [{ kind: 'note' as const, body: 'Checked the source' }],
  };
  expect(await f.store.submitTicketForReview({ ...submission, ticketId: missing })).toEqual({
    status: 'rejected',
    reason: 'ticket-not-found',
  });
  expect(
    await f.store.submitTicketForReview({
      ...submission,
      expectedExecutionAttemptId: newActivityId(),
    }),
  ).toEqual({ status: 'rejected', reason: 'stale-ticket' });
  const review = {
    actor: { kind: 'agent' as const, agentId: f.root },
    operationId: newOperationId(),
    ticketId: missing,
    expectedRevisionId: newRevisionId(),
    expectedRevisionNumber: 1,
  };
  expect(await f.store.startTicketReview(review)).toEqual({
    status: 'rejected',
    reason: 'ticket-not-found',
  });
  expect(
    await f.store.decideTicketReview({
      ...review,
      expectedReviewAttemptId: newActivityId(),
      decision: 'approve',
      feedback: '',
    }),
  ).toEqual({ status: 'rejected', reason: 'ticket-not-found' });
  const detail = await f.store.loadTicketDetail(f.parent.id, submission.actor);
  if (detail.status !== 'loaded') throw Error('Read failed');
  expect(detail.detail.ticket).toEqual(f.parent);
  const db = await openHiveDatabase('owner', () => undefined);
  expect(await db.count('ticketRevisions')).toBe(0);
  db.close();
});

it('cannot append messages or expose a review inbox before company setup', async () => {
  const store = await open();
  expect(
    await store.appendTicketMessage({
      ticketId: TicketIdSchema.parse('ticket-not-created'),
      actor: { kind: 'owner' },
      body: 'This must not create an orphan message',
      operationId: newOperationId(),
    }),
  ).toEqual({ status: 'rejected', reason: 'workspace-not-set-up' });
  expect(await store.listReviews({ kind: 'owner' })).toEqual({ status: 'setup-required' });
  const db = await openHiveDatabase('owner', () => undefined);
  expect(await db.count('ticketMessages')).toBe(0);
  expect(await db.count('operations')).toBe(0);
  db.close();
  expect((await store.reopen()).status).toBe('setup-required');
});
