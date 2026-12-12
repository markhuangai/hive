import type { IDBPObjectStore, IDBPTransaction, StoreNames } from 'idb';
import { z } from 'zod';
import { type AgentId, AgentSchema, newAgentId, type Agent } from '../features/agents/agent';
import {
  OrganizationInputSchema,
  OrganizationSchema,
  applyOrganizationChange,
  validateOrganization,
  type Organization,
  type OrganizationInput,
  type OrganizationRejection,
} from '../features/organization/reporting';
import { CompanySchema, newCompanyId, type Company } from '../features/organization/company';
import {
  BoardSchema,
  IssuedPrefixSchema,
  TicketPrefixSchema,
  deriveTicketPrefix,
  newBoardId,
  type Board,
  type BoardId,
  type IssuedPrefix,
} from '../features/tickets/board';
import {
  compareTicketOrder,
  summarizeAgentWork,
  type AgentWorkSummary,
  ClaimInputSchema,
  ChildDeliverableInputSchema,
  siblingBoards,
  type ChildDeliverableInput,
  DelegationInputSchema,
  type ClaimInput,
  type DelegationInput,
  formatTicketKey,
  newActivityId,
  newMessageId,
  newTicketId,
  RecordedOperationSchema,
  TicketActivitySchema,
  TicketCounterSchema,
  TicketKeySchema,
  TicketIdSchema,
  TicketMessageSchema,
  TicketSchema,
  type Actor,
  type AgentActor,
  type OperationId,
  type RecordedOperation,
  type Ticket,
  type TicketActivity,
  type TicketCounter,
  type TicketDetail,
  type TicketId,
  type TicketKey,
  type TicketMessage,
} from '../features/tickets/ticket';
import {
  SETUP_STORES,
  ORGANIZATION_EDIT_STORES,
  TICKET_ACTION_STORES,
  TICKET_CREATE_STORES,
  TICKET_DETAIL_STORES,
  TICKET_LIST_STORES,
  TICKET_MESSAGE_STORES,
  WORKSPACE_KEY,
  WorkspacePointerSchema,
  openHiveDatabase,
  type HiveDatabase,
  type HiveDb,
  type WorkspaceKind,
  type WorkspacePointer,
} from './database';
import {
  createDiagnosticLog,
  errorType,
  type DiagnosticExport,
  type DiagnosticFields,
  type OrganizationFields,
  type DiagnosticLog,
  type StorageOperation,
} from './diagnostics';

export interface SetupInput {
  companyName: string;
  rootManagerName: string;
}

export type SetupField = keyof SetupInput;

export interface Workspace {
  company: Company;
  rootAgent: Agent;
  board: Board;
}

export interface StorageFailure {
  operation: StorageOperation;
  errorType: string;
}

export type SetupResult =
  | { status: 'created'; workspace: Workspace }
  | { status: 'existing'; workspace: Workspace }
  | { status: 'rejected'; fields: SetupField[] }
  | { status: 'failed'; failure: StorageFailure };

export type ReopenResult =
  | { status: 'reopened'; workspace: Workspace }
  | { status: 'setup-required' }
  | { status: 'failed'; failure: StorageFailure };

export type ExportResult =
  | { status: 'exported'; diagnostics: DiagnosticExport }
  | { status: 'failed'; failure: StorageFailure };

export type OpenResult =
  { status: 'opened'; store: WorkspaceStore } | { status: 'failed'; failure: StorageFailure };

export interface CreateRootRequestInput {
  body: string;
  operationId: OperationId;
}

export type CreateTicketRejectionReason =
  'message-empty' | 'workspace-not-set-up' | 'operation-id-conflict';

export type CreateTicketResult =
  | { status: 'created'; ticket: Ticket; message: TicketMessage }
  | { status: 'replayed'; ticket: Ticket; message: TicketMessage }
  | { status: 'rejected'; reason: CreateTicketRejectionReason }
  | { status: 'failed'; failure: StorageFailure };

export type ChildDeliverableResult =
  | { status: 'created'; ticket: Ticket; message: TicketMessage }
  | { status: 'replayed'; ticket: Ticket; message: TicketMessage }
  | {
      status: 'rejected';
      reason: 'missing-fields';
      fields: ('title' | 'outcome' | 'receivingBoardId')[];
    }
  | {
      status: 'rejected';
      reason:
        | 'invalid-input'
        | 'operation-id-conflict'
        | 'ticket-not-found'
        | 'stale-ticket'
        | 'stale-organization'
        | 'claim-required'
        | 'not-sibling-team';
    }
  | { status: 'failed'; failure: StorageFailure };

export type DelegationField = 'title' | 'outcome' | 'recipientId';
export type DelegationResult =
  | { status: 'delegated' | 'replayed'; ticket: Ticket; activity: TicketActivity }
  | { status: 'rejected'; reason: 'missing-fields'; fields: DelegationField[] }
  | {
      status: 'rejected';
      reason:
        | 'invalid-input'
        | 'ticket-not-found'
        | 'operation-id-conflict'
        | 'stale-ticket'
        | 'stale-organization'
        | 'claim-required'
        | 'not-direct-report'
        | 'brief-changed';
    }
  | { status: 'failed'; failure: StorageFailure };

export type ClaimTicketResult =
  | { status: 'claimed'; ticket: Ticket; activity: TicketActivity }
  | { status: 'replayed'; ticket: Ticket; activity: TicketActivity }
  | {
      status: 'rejected';
      reason: 'active-slot-occupied';
      activeTicketId: TicketId;
      activeTicketKey: TicketKey;
      activeCapacity?: number;
      targetCapacity?: number;
    }
  | {
      status: 'rejected';
      reason: 'not-oldest-eligible-ticket';
      eligibleTicketId: TicketId;
      eligibleTicketKey: TicketKey;
    }
  | {
      status: 'rejected';
      reason:
        | 'invalid-input'
        | 'manager-required'
        | 'wrong-agent'
        | 'ticket-already-claimed'
        | 'no-eligible-ticket'
        | 'ticket-not-found'
        | 'workspace-not-set-up'
        | 'operation-id-conflict';
    }
  | { status: 'failed'; failure: StorageFailure };

export interface AppendTicketMessageInput {
  ticketId: TicketId;
  actor: Actor;
  body: string;
  operationId: OperationId;
}

export type AppendMessageRejectionReason =
  | 'message-empty'
  | 'workspace-not-set-up'
  | 'ticket-not-found'
  | 'ticket-not-in-progress'
  | 'actor-not-assignee'
  | 'actor-not-requester'
  | 'operation-id-conflict';

export type AppendMessageResult =
  | { status: 'appended'; ticket: Ticket; message: TicketMessage }
  | { status: 'replayed'; ticket: Ticket; message: TicketMessage }
  | { status: 'rejected'; reason: AppendMessageRejectionReason }
  | { status: 'failed'; failure: StorageFailure };

export type ListTicketsResult =
  | { status: 'loaded'; tickets: Ticket[]; threads: Ticket[]; threadFailure?: StorageFailure }
  | { status: 'setup-required' }
  | { status: 'failed'; failure: StorageFailure };

export type TicketDetailResult =
  | { status: 'loaded'; detail: TicketDetail }
  | { status: 'not-found' }
  | { status: 'failed'; failure: StorageFailure };

export type OrganizationRead =
  { status: 'loaded'; organization: Organization } | { status: 'failed'; failure: StorageFailure };
export type OrganizationResult =
  | { status: 'saved'; organization: Organization }
  | OrganizationRejection
  | { status: 'failed'; failure: StorageFailure };

export interface WorkspaceStore {
  readonly kind: WorkspaceKind;
  setUp(input: SetupInput): Promise<SetupResult>;
  reopen(): Promise<ReopenResult>;
  createRootRequest(input: CreateRootRequestInput): Promise<CreateTicketResult>;
  createChildDeliverable(input: ChildDeliverableInput): Promise<ChildDeliverableResult>;
  claimTicket(input: ClaimInput): Promise<ClaimTicketResult>;
  delegateTicket(input: DelegationInput): Promise<DelegationResult>;
  appendTicketMessage(input: AppendTicketMessageInput): Promise<AppendMessageResult>;
  loadAgentWork(
    agentId: AgentId,
  ): Promise<
    | { status: 'loaded'; agent: Agent; summary: AgentWorkSummary }
    | { status: 'failed'; failure: StorageFailure }
  >;
  loadOrganization(): Promise<OrganizationRead>;
  saveOrganization(input: OrganizationInput): Promise<OrganizationResult>;
  listBoardTickets(
    boardId?: BoardId,
    refresh?: { operationId: OperationId; ticketId: TicketId; attempt: number },
  ): Promise<ListTicketsResult>;
  loadTicketDetail(ticketId: TicketId): Promise<TicketDetailResult>;
  loadTicketDetailByKey(rawKey: string): Promise<TicketDetailResult>;
  exportDiagnostics(): Promise<ExportResult>;
  /** Notifies when another tab deletes or upgrades this database, or the browser closes it. */
  onStorageClosed(listener: () => void): () => void;
  close(): void;
}

class InvalidStoredDataError extends Error {
  override name = 'InvalidStoredData';
}

const ChildOriginReferenceSchema = z.object({
  origin: z.object({ parentId: TicketIdSchema }),
});

const REJECTION_REASONS: Readonly<Record<SetupField, string>> = {
  companyName: 'company-name-missing',
  rootManagerName: 'root-manager-name-missing',
};

const OWNER_ACTOR: Actor = { kind: 'owner' };

const StoredWorkspaceSchema = z
  .object({ company: CompanySchema, rootAgent: AgentSchema, board: BoardSchema })
  .refine(
    ({ company, rootAgent, board }) =>
      rootAgent.companyId === company.id &&
      rootAgent.kind === 'manager' &&
      rootAgent.managerId === null &&
      board.companyId === company.id &&
      board.ownerAgentId === rootAgent.id,
  );

type WorkspaceReadStoreName = 'workspace' | 'companies' | 'agents' | 'boards';

async function loadWorkspace<
  Names extends readonly StoreNames<HiveDatabase>[],
  Mode extends IDBTransactionMode,
>(transaction: IDBPTransaction<HiveDatabase, Names, Mode>): Promise<Workspace | null> {
  const tx = transaction as unknown as IDBPTransaction<
    HiveDatabase,
    readonly WorkspaceReadStoreName[],
    Mode
  >;
  const saved = await tx.objectStore('workspace').get(WORKSPACE_KEY);
  if (saved === undefined) return null;
  const pointer = parseStored(WorkspacePointerSchema, saved, 'workspace');
  const [company, rootAgent, board] = await Promise.all([
    tx.objectStore('companies').get(pointer.companyId),
    tx.objectStore('agents').get(pointer.rootAgentId),
    tx.objectStore('boards').get(pointer.boardId),
  ]);
  const parsed = StoredWorkspaceSchema.safeParse({ company, rootAgent, board });
  if (!parsed.success || parsed.data.company.id !== pointer.companyId) {
    throw new InvalidStoredDataError('Stored workspace records are missing or inconsistent');
  }
  return parsed.data;
}

function parseStored<T>(schema: z.ZodType<T>, value: unknown, label: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new InvalidStoredDataError(`Stored ${label} record is invalid`);
  }
  return parsed.data;
}

function assertContiguousSequences(items: readonly { sequence: number }[], label: string): void {
  for (let index = 0; index < items.length; index += 1) {
    if (items[index]?.sequence !== index + 1) {
      throw new InvalidStoredDataError(`Stored ${label} sequences are not contiguous`);
    }
  }
}

function actorsEqual(left: Actor, right: Actor): boolean {
  if (left.kind !== right.kind) {
    return false;
  }
  return left.kind === 'owner' || (right.kind === 'agent' && left.agentId === right.agentId);
}

function workspaceFields(workspace: Workspace) {
  return {
    companyId: workspace.company.id,
    rootAgentId: workspace.rootAgent.id,
    boardId: workspace.board.id,
    prefix: workspace.board.prefix,
  };
}

async function readOrganization(
  tx: IDBPTransaction<
    HiveDatabase,
    | typeof SETUP_STORES
    | typeof ORGANIZATION_EDIT_STORES
    | typeof TICKET_ACTION_STORES
    | typeof TICKET_CREATE_STORES,
    'readonly' | 'readwrite'
  >,
  fields: DiagnosticFields,
) {
  const [saved, companies, agents, boards, prefixes] = await Promise.all([
    tx.objectStore('workspace').get(WORKSPACE_KEY),
    tx.objectStore('companies').getAll(),
    tx.objectStore('agents').getAll(),
    tx.objectStore('boards').getAll(),
    tx.objectStore('prefixes').getAll(),
  ]);
  const pointer = parseStored(WorkspacePointerSchema, saved, 'workspace');
  fields.companyId = pointer.companyId;
  fields.rootAgentId = pointer.rootAgentId;
  fields.observedRevision = pointer.orgRevision;
  const company = parseStored(CompanySchema, companies[0], 'company');
  const organization = parseStored(
    OrganizationSchema,
    { ...pointer, agents, boards, prefixes },
    'organization',
  );
  if (
    companies.length !== 1 ||
    company.id !== organization.companyId ||
    validateOrganization(organization)
  )
    throw new InvalidStoredDataError('Inconsistent organization');
  return { pointer, organization };
}

async function writeOrganization(
  tx: IDBPTransaction<HiveDatabase, typeof ORGANIZATION_EDIT_STORES, 'readwrite'>,
  input: OrganizationInput,
  fields: DiagnosticFields,
) {
  const { pointer, organization } = await readOrganization(tx, fields);
  const { change } = input;
  const previous = organization.agents.find((agent) => agent.id === change.agentId);
  const previousBoard = organization.boards.find(
    (item) =>
      item.ownerAgentId === (previous?.kind === 'sme' ? previous.managerId : change.agentId),
  );
  if (previousBoard) {
    fields.boardId = previousBoard.id;
    fields.prefix = previousBoard.prefix;
  }
  if (previous) {
    fields.previousManagerId = previous.managerId;
    if (previous.kind === 'sme') fields.previousScale = previous.scale;
  }
  const result = applyOrganizationChange(organization, input);
  if (result.status === 'rejected') return result;
  const { organization: next, agent, team } = result;
  const board = next.boards.find(
    (item) => item.ownerAgentId === (agent.kind === 'manager' ? agent.id : agent.managerId),
  );
  if (agent.kind === 'sme') {
    const active = parseStored(
      z.array(TicketSchema),
      await tx.objectStore('tickets').index('by-assignee-status').getAll([agent.id, 'in-progress']),
      'active tickets',
    );
    Object.assign(fields, {
      activeCapacity: active.length,
      targetCapacity: agent.scale,
      draining: active.length > agent.scale,
      activeAttempts: active.map((ticket) => {
        if (ticket.state.status !== 'in-progress')
          throw new InvalidStoredDataError('Invalid active ticket');
        return { ticketId: ticket.id, executionAttemptId: ticket.state.executionAttemptId };
      }),
    });
  }
  const changedFields: NonNullable<OrganizationFields['changedFields']> = [];
  if (previous?.role !== agent.role) changedFields.push('role');
  if (previous?.responsibilities !== agent.responsibilities) changedFields.push('responsibilities');
  if (!previous) changedFields.push('name');
  if (team) changedFields.push('teamName', 'prefix');
  if (previous?.managerId !== agent.managerId) changedFields.push('managerId');
  if (agent.kind === 'sme' && fields.previousScale !== agent.scale) changedFields.push('scale');
  const committed = {
    changedFields,
    resultingRevision: next.orgRevision,
    resultingManagerId: agent.managerId,
    ...(agent.kind === 'sme' ? { resultingScale: agent.scale } : {}),
    ...(board ? { boardId: board.id, prefix: board.prefix } : {}),
  };
  const writes: Promise<unknown>[] = [];
  try {
    const agents = tx.objectStore('agents');
    writes.push(change.kind === 'profile' ? agents.put(agent) : agents.add(agent));
    if (team) {
      writes.push(tx.objectStore('boards').add(team.board));
      writes.push(tx.objectStore('prefixes').add(team.issued));
    }
    writes.push(
      tx.objectStore('workspace').put({ ...pointer, orgRevision: next.orgRevision }, WORKSPACE_KEY),
    );
  } catch (error) {
    // A synchronous exception while queuing a request does not roll back earlier requests.
    tx.abort();
    await Promise.allSettled(writes);
    throw error;
  }
  await Promise.all(writes);
  return { status: 'saved' as const, organization: next, committed };
}

type ActionTransaction = IDBPTransaction<HiveDatabase, typeof TICKET_ACTION_STORES, 'readwrite'>;

async function persistAction(
  tx: ActionTransaction,
  ticket: Ticket,
  activity: TicketActivity,
  request?: DelegationInput,
) {
  const receipt = {
    operationId: activity.operationId,
    ticketId: ticket.id,
    activityId: activity.id,
    recordedAt: activity.at,
  };
  const operation: RecordedOperation = request
    ? { ...receipt, kind: 'ticket.delegate', request }
    : { ...receipt, kind: 'ticket.claim' };
  const writes: Promise<unknown>[] = [];
  try {
    writes.push(tx.objectStore('tickets').put(ticket));
    writes.push(tx.objectStore('ticketActivities').add(activity));
    writes.push(tx.objectStore('operations').add(operation));
  } catch (error) {
    tx.abort();
    await Promise.allSettled(writes);
    throw error;
  }
  await Promise.all(writes);
}

function observeTicket(fields: DiagnosticFields, ticket: Ticket) {
  Object.assign(fields, {
    companyId: ticket.companyId,
    ticketId: ticket.id,
    ticketKey: ticket.key,
    boardId: ticket.boardId,
    previousAssigneeId: ticket.assigneeAgentId,
    previousState: ticket.state.status,
    observedActivityCount: ticket.activityCount,
    observedMessageCount: ticket.messageCount,
  });
}

async function claimWork(
  tx: ActionTransaction,
  input: ClaimInput,
  fields: DiagnosticFields,
): Promise<ClaimTicketResult> {
  const { actor, boardId, operationId, ticketId } = input;
  fields.stage = 'read';
  const workspace = await loadWorkspace(tx);
  if (!workspace) return { status: 'rejected', reason: 'workspace-not-set-up' };
  fields.companyId = workspace.company.id;
  const tickets = tx.objectStore('tickets');
  const previous = await tx.objectStore('operations').get(operationId);
  if (previous !== undefined) {
    const receipt = parseStored(RecordedOperationSchema, previous, 'operation');
    if (
      receipt.kind !== 'ticket.claim' ||
      (ticketId !== undefined && ticketId !== receipt.ticketId)
    )
      return { status: 'rejected', reason: 'operation-id-conflict' };
    const activity = parseStored(
      TicketActivitySchema,
      await tx.objectStore('ticketActivities').get(receipt.activityId),
      'activity',
    );
    if (
      activity.kind !== 'ticket-claimed' ||
      activity.ticketId !== receipt.ticketId ||
      activity.operationId !== receipt.operationId ||
      activity.at !== receipt.recordedAt ||
      !actorsEqual(actor, activity.actor)
    )
      return { status: 'rejected', reason: 'operation-id-conflict' };
    const ticket = parseStored(TicketSchema, await tickets.get(receipt.ticketId), 'ticket');
    if (ticket.companyId !== workspace.company.id)
      return { status: 'rejected', reason: 'operation-id-conflict' };
    const history = parseStored(
      z.array(TicketActivitySchema),
      await tx
        .objectStore('ticketActivities')
        .index('by-ticket-sequence')
        .getAll(IDBKeyRange.bound([ticket.id, 1], [ticket.id, activity.sequence])),
      'claim history',
    );
    assertContiguousSequences(history, 'claim history');
    const creation = history[0];
    if (creation?.kind !== 'ticket-created' || history.at(-1)?.id !== activity.id)
      throw new InvalidStoredDataError('Missing claim history');
    const handoff = history.findLast((entry) => entry.kind === 'ticket-delegated');
    const originalBoardId =
      handoff?.toBoardId ??
      creation.origin?.receivingBoardId ??
      parseStored(
        IssuedPrefixSchema,
        await tx.objectStore('prefixes').get(TicketPrefixSchema.parse(ticket.key.split('-')[0])),
        'issued prefix',
      ).boardId;
    if (boardId !== originalBoardId) return { status: 'rejected', reason: 'operation-id-conflict' };
    observeTicket(fields, ticket);
    fields.executionAttemptId = activity.id;
    fields.agentId = activity.actor.agentId;
    fields.originalReadyAt = ticket.originalReadyAt;
    return { status: 'replayed', ticket, activity };
  }
  const saved = await tx.objectStore('boards').get(boardId);
  const board = saved && parseStored(BoardSchema, saved, 'board');
  if (actor.kind !== 'agent' || !board || board.companyId !== workspace.company.id)
    return { status: 'rejected', reason: 'manager-required' };
  const savedAgent = await tx.objectStore('agents').get(actor.agentId);
  if (savedAgent === undefined) return { status: 'rejected', reason: 'wrong-agent' };
  const agent = parseStored(AgentSchema, savedAgent, 'agent');
  fields.agentId = agent.id;
  fields.boardId = board.id;
  fields.prefix = board.prefix;
  fields.expectedAssigneeId = agent.id;
  if (
    agent.companyId !== board.companyId ||
    (agent.kind === 'manager'
      ? board.ownerAgentId !== agent.id
      : board.ownerAgentId !== agent.managerId)
  )
    return { status: 'rejected', reason: 'wrong-agent' };
  const rawActive = await tickets.index('by-assignee-status').getAll([agent.id, 'in-progress']);
  const activeTickets = parseStored(z.array(TicketSchema), rawActive, 'active tickets');
  const target = agent.kind === 'sme' ? agent.scale : 1;
  if (agent.kind === 'manager' && activeTickets.length > 1)
    throw new InvalidStoredDataError('Multiple active tickets found for manager');
  fields.activeCapacity = activeTickets.length;
  fields.targetCapacity = target;
  fields.draining = activeTickets.length > target;
  fields.activeAttempts = activeTickets.map((ticket) => {
    if (
      ticket.state.status !== 'in-progress' ||
      ticket.companyId !== board.companyId ||
      ticket.state.claimedByAgentId !== agent.id
    )
      throw new InvalidStoredDataError('Invalid active attempt');
    return { ticketId: ticket.id, executionAttemptId: ticket.state.executionAttemptId };
  });
  const todo = IDBKeyRange.bound(
    [boardId, agent.id, 'todo', 1],
    [boardId, agent.id, 'todo', Number.MAX_SAFE_INTEGER],
  );
  const candidates = parseStored(
    z.array(TicketSchema),
    await tickets.index('by-board-assignee-status-number').getAll(todo),
    'eligible tickets',
  ).sort(compareTicketOrder);
  if (candidates.some((ticket) => ticket.companyId !== board.companyId))
    throw new InvalidStoredDataError('Foreign ticket');
  fields.readyOrder = candidates.map((ticket) => ({
    ticketId: ticket.id,
    key: ticket.key,
    originalReadyAt: ticket.originalReadyAt,
    number: ticket.number,
  }));
  const oldest = candidates[0];
  if (oldest) fields.eligibleTicketId = oldest.id;
  if (ticketId) {
    const raw = await tickets.get(ticketId);
    if (!raw) return { status: 'rejected', reason: 'ticket-not-found' };
    const requested = parseStored(TicketSchema, raw, 'target ticket');
    observeTicket(fields, requested);
    fields.originalReadyAt = requested.originalReadyAt;
    if (
      requested.companyId !== board.companyId ||
      requested.boardId !== board.id ||
      requested.assigneeAgentId !== agent.id
    )
      return { status: 'rejected', reason: 'wrong-agent' };
    if (requested.state.status === 'in-progress') {
      fields.observedExecutionAttemptId = requested.state.executionAttemptId;
      return { status: 'rejected', reason: 'ticket-already-claimed' };
    }
  }
  const active = activeTickets[0];
  fields.stage = 'capacity';
  if (active && activeTickets.length >= target) {
    fields.activeTicketId = active.id;
    return {
      status: 'rejected',
      reason: 'active-slot-occupied',
      activeTicketId: active.id,
      activeTicketKey: active.key,
      ...(agent.kind === 'sme'
        ? { activeCapacity: activeTickets.length, targetCapacity: target }
        : {}),
    };
  }
  fields.stage = 'order';
  if (!oldest) return { status: 'rejected', reason: 'no-eligible-ticket' };
  if (ticketId && ticketId !== oldest.id)
    return {
      status: 'rejected',
      reason: 'not-oldest-eligible-ticket',
      eligibleTicketId: oldest.id,
      eligibleTicketKey: oldest.key,
    };
  observeTicket(fields, oldest);
  fields.originalReadyAt = oldest.originalReadyAt;
  const at = new Date().toISOString();
  const executionAttemptId = fields.executionAttemptId ?? newActivityId();
  const ticket: Ticket = {
    ...oldest,
    state: { status: 'in-progress', claimedAt: at, claimedByAgentId: agent.id, executionAttemptId },
    activityCount: oldest.activityCount + 1,
    updatedAt: at,
  };
  const activity: TicketActivity = {
    id: executionAttemptId,
    ticketId: ticket.id,
    sequence: ticket.activityCount,
    at,
    operationId,
    kind: 'ticket-claimed',
    actor,
    fromStatus: 'todo',
    toStatus: 'in-progress',
  };
  fields.stage = 'write';
  await persistAction(tx, ticket, activity);
  fields.stage = 'commit';
  fields.resultingCapacity = activeTickets.length + 1;
  return { status: 'claimed', ticket, activity };
}

async function delegateWork(
  tx: ActionTransaction,
  input: DelegationInput,
  fields: DiagnosticFields,
): Promise<DelegationResult> {
  const { actor, operationId, ticketId, recipientId, title, outcome, criteria } = input;
  const { organization } = await readOrganization(tx, fields);
  const raw = await tx.objectStore('tickets').get(ticketId);
  if (!raw) return { status: 'rejected', reason: 'ticket-not-found' };
  const original = parseStored(TicketSchema, raw, 'ticket');
  if (original.companyId !== organization.companyId)
    throw new InvalidStoredDataError('Foreign ticket');
  observeTicket(fields, original);
  const creation = parseStored(
    TicketActivitySchema,
    await tx.objectStore('ticketActivities').index('by-ticket-sequence').get([original.id, 1]),
    'creation activity',
  );
  if (creation.kind === 'ticket-created' && creation.origin) Object.assign(fields, creation.origin);
  const previous = await tx.objectStore('operations').get(operationId);
  if (previous !== undefined) {
    const receipt = parseStored(RecordedOperationSchema, previous, 'operation');
    // Both requests are normalized by the same strict schema before comparison.
    if (
      receipt.kind !== 'ticket.delegate' ||
      receipt.ticketId !== ticketId ||
      JSON.stringify(receipt.request) !== JSON.stringify(input)
    )
      return { status: 'rejected', reason: 'operation-id-conflict' };
    const activity = parseStored(
      TicketActivitySchema,
      await tx.objectStore('ticketActivities').get(receipt.activityId),
      'activity',
    );
    return { status: 'replayed', ticket: original, activity };
  }
  const recipient = organization.agents.find((a) => a.id === recipientId);
  fields.previousManagerId = recipient?.managerId ?? null;
  if (organization.orgRevision !== input.expectedRevision)
    return { status: 'rejected', reason: 'stale-organization' };
  if (
    original.boardId !== input.boardId ||
    original.assigneeAgentId !== input.expectedAssigneeId ||
    original.activityCount !== input.expectedActivityCount ||
    original.messageCount !== input.expectedMessageCount
  )
    return { status: 'rejected', reason: 'stale-ticket' };
  const manager = organization.boards.find((b) => b.id === original.boardId)?.ownerAgentId;
  if (
    actor.kind !== 'agent' ||
    actor.agentId !== manager ||
    manager !== original.assigneeAgentId ||
    original.state.status !== 'in-progress' ||
    original.state.claimedByAgentId !== manager
  )
    return { status: 'rejected', reason: 'claim-required' };
  const missing: DelegationField[] = [];
  if (!title) missing.push('title');
  if (!outcome) missing.push('outcome');
  if (!recipientId) missing.push('recipientId');
  if (missing.length) return { status: 'rejected', reason: 'missing-fields', fields: missing };
  if (!recipient || recipient.managerId !== manager)
    return { status: 'rejected', reason: 'not-direct-report' };
  const board = organization.boards.find(
    (b) => b.ownerAgentId === (recipient.kind === 'manager' ? recipient.id : manager),
  );
  if (!board) throw new InvalidStoredDataError('Missing destination board');
  const brief = original.brief ?? { title, outcome, ...(criteria ? { criteria } : {}) };
  if (brief.title !== title || brief.outcome !== outcome || (brief.criteria ?? '') !== criteria)
    return { status: 'rejected', reason: 'brief-changed' };
  const at = new Date().toISOString();
  const ticket: Ticket = {
    ...original,
    boardId: board.id,
    assigneeAgentId: recipient.id,
    nextActor: { kind: 'agent', agentId: recipient.id },
    state: { status: 'todo' },
    activityCount: original.activityCount + 1,
    updatedAt: at,
    brief,
  };
  const activity: TicketActivity = {
    id: newActivityId(),
    ticketId,
    sequence: ticket.activityCount,
    at,
    operationId,
    kind: 'ticket-delegated',
    actor,
    recipientId: recipient.id,
    fromBoardId: original.boardId,
    toBoardId: ticket.boardId,
    fromStatus: 'in-progress',
    toStatus: 'todo',
    context:
      input.context ||
      recipient.responsibilities ||
      recipient.role ||
      'Direct report selected by manager',
  };
  await persistAction(tx, ticket, activity, input);
  return { status: 'delegated', ticket, activity };
}

async function createChildWork(
  tx: IDBPTransaction<HiveDatabase, typeof TICKET_CREATE_STORES, 'readwrite'>,
  input: ChildDeliverableInput,
  fields: DiagnosticFields,
): Promise<ChildDeliverableResult> {
  const previous = await tx.objectStore('operations').get(input.operationId);
  if (previous !== undefined) {
    const receipt = parseStored(RecordedOperationSchema, previous, 'operation');
    if (
      receipt.kind !== 'ticket.child.create' ||
      JSON.stringify(receipt.request) !== JSON.stringify(input)
    )
      return { status: 'rejected', reason: 'operation-id-conflict' };
    const [rawTicket, rawMessage, rawCreation] = await Promise.all([
      tx.objectStore('tickets').get(receipt.ticketId),
      tx.objectStore('ticketMessages').get(receipt.messageId),
      tx.objectStore('ticketActivities').get(receipt.activityId),
    ]);
    const ticket = parseStored(TicketSchema, rawTicket, 'child ticket');
    const message = parseStored(TicketMessageSchema, rawMessage, 'opening message');
    const creation = parseStored(TicketActivitySchema, rawCreation, 'child origin');
    if (
      creation.kind !== 'ticket-created' ||
      creation.sequence !== 1 ||
      creation.origin?.parentId !== input.ticketId ||
      creation.origin.receivingBoardId !== input.receivingBoardId ||
      creation.ticketId !== ticket.id ||
      message.ticketId !== ticket.id ||
      ticket.openingMessageId !== message.id ||
      message.body !== input.outcome ||
      message.sequence !== 1 ||
      message.operationId !== input.operationId ||
      !actorsEqual(ticket.requester, input.actor) ||
      !actorsEqual(creation.actor, input.actor) ||
      !actorsEqual(message.actor, input.actor)
    )
      throw new InvalidStoredDataError('Inconsistent child receipt');
    Object.assign(fields, creation.origin);
    observeTicket(fields, ticket);
    return { status: 'replayed', ticket, message };
  }
  const { organization } = await readOrganization(tx, fields);
  const raw = await tx.objectStore('tickets').get(input.ticketId);
  if (!raw) return { status: 'rejected', reason: 'ticket-not-found' };
  const parent = parseStored(TicketSchema, raw, 'parent');
  if (parent.companyId !== organization.companyId)
    throw new InvalidStoredDataError('Foreign parent');
  Object.assign(fields, {
    observedActivityCount: parent.activityCount,
    observedMessageCount: parent.messageCount,
    previousAssigneeId: parent.assigneeAgentId,
    previousState: parent.state.status,
  });
  if (organization.orgRevision !== input.expectedRevision)
    return { status: 'rejected', reason: 'stale-organization' };
  if (
    parent.boardId !== input.boardId ||
    parent.assigneeAgentId !== input.expectedAssigneeId ||
    parent.activityCount !== input.expectedActivityCount ||
    parent.messageCount !== input.expectedMessageCount
  )
    return { status: 'rejected', reason: 'stale-ticket' };
  const manager = organization.boards.find((board) => board.id === parent.boardId)?.ownerAgentId;
  if (
    input.actor.kind !== 'agent' ||
    input.actor.agentId !== manager ||
    parent.assigneeAgentId !== manager ||
    parent.state.status !== 'in-progress' ||
    parent.state.claimedByAgentId !== manager
  )
    return { status: 'rejected', reason: 'claim-required' };
  const missing: ('title' | 'outcome' | 'receivingBoardId')[] = [];
  if (!input.title) missing.push('title');
  if (!input.outcome) missing.push('outcome');
  if (!input.receivingBoardId) missing.push('receivingBoardId');
  if (missing.length) return { status: 'rejected', reason: 'missing-fields', fields: missing };
  const board = siblingBoards(organization, manager).find(
    (candidate) => candidate.id === input.receivingBoardId,
  );
  if (!board) return { status: 'rejected', reason: 'not-sibling-team' };
  Object.assign(fields, {
    boardId: board.id,
    prefix: board.prefix,
    firstManagerId: board.ownerAgentId,
  });
  const savedCounter = await tx.objectStore('ticketCounters').get(board.id);
  const counter =
    savedCounter === undefined
      ? null
      : parseStored(TicketCounterSchema, savedCounter, 'ticket counter');
  const number = (counter?.lastNumber ?? 0) + 1;
  const at = new Date().toISOString();
  const ticket: Ticket = {
    id: newTicketId(),
    key: formatTicketKey(board.prefix, number),
    number,
    boardId: board.id,
    companyId: organization.companyId,
    kind: 'work',
    state: { status: 'todo' },
    requester: input.actor,
    assigneeAgentId: board.ownerAgentId,
    nextActor: { kind: 'agent', agentId: board.ownerAgentId },
    brief: {
      title: input.title,
      outcome: input.outcome,
      ...(input.criteria ? { criteria: input.criteria } : {}),
    },
    openingMessageId: newMessageId(),
    openingMessage: input.title,
    messageCount: 1,
    activityCount: 1,
    originalReadyAt: at,
    createdAt: at,
    updatedAt: at,
  };
  const message: TicketMessage = {
    id: ticket.openingMessageId,
    ticketId: ticket.id,
    sequence: 1,
    actor: input.actor,
    body: input.outcome,
    createdAt: at,
    operationId: input.operationId,
  };
  const activity: TicketActivity = {
    id: newActivityId(),
    ticketId: ticket.id,
    sequence: 1,
    at,
    operationId: input.operationId,
    kind: 'ticket-created',
    actor: input.actor,
    toStatus: 'todo',
    origin: { parentId: parent.id, receivingBoardId: board.id, firstManagerId: board.ownerAgentId },
  };
  observeTicket(fields, ticket);
  await Promise.all([
    tx.objectStore('ticketCounters').put({ boardId: board.id, lastNumber: number }),
    tx.objectStore('tickets').add(ticket),
    tx.objectStore('ticketMessages').add(message),
    tx.objectStore('ticketActivities').add(activity),
    tx.objectStore('operations').add({
      kind: 'ticket.child.create',
      operationId: input.operationId,
      ticketId: ticket.id,
      messageId: message.id,
      activityId: activity.id,
      recordedAt: at,
      request: input,
    }),
  ]);
  return { status: 'created', ticket, message };
}

function splitDecisionFields(fields: DiagnosticFields): DiagnosticFields[] {
  const parts = Math.max(
    1,
    Math.ceil(Math.max(fields.readyOrder?.length ?? 0, fields.activeAttempts?.length ?? 0) / 25),
  );
  return Array.from({ length: parts }, (_, part) => ({
    ...fields,
    decisionPart: part,
    decisionParts: parts,
    ...(fields.readyOrder
      ? { readyOrder: fields.readyOrder.slice(part * 25, (part + 1) * 25) }
      : {}),
    ...(fields.activeAttempts
      ? { activeAttempts: fields.activeAttempts.slice(part * 25, (part + 1) * 25) }
      : {}),
  }));
}

function createWorkspaceStore(
  kind: WorkspaceKind,
  db: HiveDb,
  log: DiagnosticLog,
  listeners: Set<() => void>,
): WorkspaceStore {
  async function runTicketAction<
    I extends ClaimInput | DelegationInput,
    R extends ClaimTicketResult | DelegationResult,
  >(
    event: 'ticket.claim' | 'ticket.delegate',
    schema: z.ZodType<I>,
    request: I,
    apply: (tx: ActionTransaction, input: I, fields: DiagnosticFields) => Promise<R>,
  ): Promise<
    | R
    | { status: 'rejected'; reason: 'invalid-input' }
    | { status: 'failed'; failure: StorageFailure }
  > {
    const started = performance.now();
    const parsed = schema.safeParse(request);
    if (!parsed.success) {
      await log.record({
        event,
        operationId: crypto.randomUUID(),
        attempt: 1,
        level: 'warn',
        outcome: 'rejected',
        reason: 'invalid-input',
      });
      return { status: 'rejected', reason: 'invalid-input' };
    }
    const input = parsed.data;
    const fields: DiagnosticFields = {
      event,
      operationId: input.operationId,
      actor: input.actor,
      expectedBoardId: input.boardId,
      ...(event === 'ticket.claim'
        ? { executionAttemptId: newActivityId(), stage: 'validate' as const }
        : {}),
      ...(input.ticketId ? { ticketId: input.ticketId } : {}),
      attempt: 1,
      level: 'info',
      outcome: 'started',
    };
    const delegation: ClaimInput | DelegationInput = input;
    if ('expectedAssigneeId' in delegation) {
      Object.assign(fields, {
        expectedAssigneeId: delegation.expectedAssigneeId,
        expectedRevision: delegation.expectedRevision,
        expectedActivityCount: delegation.expectedActivityCount,
        expectedMessageCount: delegation.expectedMessageCount,
        recipientId: delegation.recipientId ?? undefined,
        attemptedManagerId: input.actor.kind === 'agent' ? input.actor.agentId : null,
      });
    }
    await log.record(fields);
    try {
      const tx = db.transaction(TICKET_ACTION_STORES, 'readwrite');
      const [action, commit] = await Promise.allSettled([apply(tx, input, fields), tx.done]);
      if (action.status === 'rejected') throw action.reason;
      if (commit.status === 'rejected') throw commit.reason;
      const result = action.value;
      fields.elapsedMs = performance.now() - started;
      if (event === 'ticket.claim' && result.status !== 'replayed') {
        const { readyOrder = [], activeAttempts = [] } = fields;
        delete fields.readyOrder;
        delete fields.activeAttempts;
        const parts = Math.max(
          1,
          Math.ceil(Math.max(readyOrder.length, activeAttempts.length) / 25),
        );
        for (let index = 0; index < parts; index += 1)
          await log.record({
            ...fields,
            outcome: 'evaluated',
            reason: result.status === 'rejected' ? result.reason : 'eligible',
            decisionPart: index,
            decisionParts: parts,
            readyOrder: readyOrder.slice(index * 25, (index + 1) * 25),
            activeAttempts: activeAttempts.slice(index * 25, (index + 1) * 25),
          });
      }
      if (result.status === 'rejected') {
        const reason =
          result.reason === 'missing-fields' ? `missing:${result.fields.join(',')}` : result.reason;
        await log.record({ ...fields, level: 'warn', outcome: 'rejected', reason });
      } else if (result.status !== 'failed') {
        const { ticket, activity } = result;
        await log.record({
          ...fields,
          outcome: result.status,
          activitySequence: activity.sequence,
          resultingBoardId: ticket.boardId,
          resultingAssigneeId: ticket.assigneeAgentId,
          state: ticket.state.status,
          ...(result.status === 'replayed' ? { level: 'warn', reason: 'duplicate-operation' } : {}),
        });
      }
      return result;
    } catch (error) {
      const failure: StorageFailure = {
        operation: event === 'ticket.claim' ? 'ticket-claim' : 'ticket-delegate',
        errorType: errorType(error),
      };
      for (const part of splitDecisionFields({
        ...fields,
        level: 'error',
        outcome: 'failed',
        attemptedOperation: failure.operation,
        errorType: failure.errorType,
        elapsedMs: performance.now() - started,
      }))
        await log.record(part);
      return { status: 'failed', failure };
    }
  }

  async function loadDetailFromTicket(
    lookup: (
      tickets: IDBPObjectStore<HiveDatabase, typeof TICKET_DETAIL_STORES, 'tickets'>,
    ) => Promise<Ticket | undefined>,
    fallbackTicketId?: TicketId,
  ): Promise<TicketDetailResult> {
    const operationId = crypto.randomUUID();
    try {
      const transaction = db.transaction(TICKET_DETAIL_STORES, 'readonly');
      const read = async (): Promise<TicketDetailResult> => {
        const rawTicket = await lookup(transaction.objectStore('tickets'));
        if (!rawTicket) {
          return { status: 'not-found' };
        }
        const ticket = parseStored(TicketSchema, rawTicket, 'ticket');
        const range = IDBKeyRange.bound([ticket.id, 1], [ticket.id, Number.MAX_SAFE_INTEGER]);
        const [rawMessages, rawActivities, origins] = await Promise.all([
          transaction.objectStore('ticketMessages').index('by-ticket-sequence').getAll(range),
          transaction.objectStore('ticketActivities').index('by-ticket-sequence').getAll(range),
          transaction.objectStore('ticketActivities').getAll(),
        ]);
        const messages = parseStored(z.array(TicketMessageSchema), rawMessages, 'ticket messages');
        const activities = parseStored(
          z.array(TicketActivitySchema),
          rawActivities,
          'ticket activities',
        );
        if (
          messages.length !== ticket.messageCount ||
          activities.length !== ticket.activityCount ||
          messages[0]?.id !== ticket.openingMessageId
        ) {
          throw new InvalidStoredDataError(
            'Stored ticket detail counts or opening message mismatch',
          );
        }
        assertContiguousSequences(messages, 'ticket messages');
        assertContiguousSequences(activities, 'ticket activities');
        const creation = activities[0];
        if (creation?.kind !== 'ticket-created')
          throw new InvalidStoredDataError('Missing creation activity');
        const detail: TicketDetail = { ticket, messages, activities };
        if (creation.origin) {
          const parent = parseStored(
            TicketSchema,
            await transaction.objectStore('tickets').get(creation.origin.parentId),
            'parent',
          );
          if (
            parent.id === ticket.id ||
            parent.companyId !== ticket.companyId ||
            !actorsEqual(creation.actor, ticket.requester)
          )
            throw new InvalidStoredDataError('Invalid parent relationship');
          detail.parent = parent;
        }
        for (const candidate of origins) {
          const reference = ChildOriginReferenceSchema.safeParse(candidate);
          if (!reference.success || reference.data.origin.parentId !== ticket.id) continue;
          const activity = parseStored(TicketActivitySchema, candidate, 'child origin');
          const child = parseStored(
            TicketSchema,
            await transaction.objectStore('tickets').get(activity.ticketId),
            'child',
          );
          if (
            activity.kind !== 'ticket-created' ||
            !activity.origin ||
            activity.sequence !== 1 ||
            child.companyId !== ticket.companyId ||
            child.id === ticket.id ||
            !actorsEqual(activity.actor, child.requester)
          )
            throw new InvalidStoredDataError('Invalid child relationship');
          (detail.children ??= []).push({ ticket: child, origin: activity.origin });
        }
        return { status: 'loaded', detail };
      };
      const [result, completion] = await Promise.allSettled([read(), transaction.done]);
      if (result.status === 'rejected') throw result.reason;
      if (completion.status === 'rejected') throw completion.reason;
      return result.value;
    } catch (error) {
      const failure: StorageFailure = { operation: 'ticket-detail', errorType: errorType(error) };
      await log.record({
        level: 'error',
        event: 'ticket.detail',
        operationId,
        outcome: 'failed',
        attemptedOperation: failure.operation,
        errorType: failure.errorType,
        ...(fallbackTicketId !== undefined ? { ticketId: fallbackTicketId } : {}),
      });
      return { status: 'failed', failure };
    }
  }

  return {
    kind,

    async setUp(input) {
      const operationId = crypto.randomUUID();
      const companyName = input.companyName.trim();
      const rootManagerName = input.rootManagerName.trim();
      const fields: SetupField[] = [];
      if (companyName === '') fields.push('companyName');
      if (rootManagerName === '') fields.push('rootManagerName');
      if (fields.length > 0) {
        await log.record({
          level: 'warn',
          event: 'workspace.setup',
          operationId,
          outcome: 'rejected',
          reason: fields.map((field) => REJECTION_REASONS[field]).join(','),
        });
        return { status: 'rejected', fields };
      }

      const createdAt = new Date().toISOString();
      const company: Company = { id: newCompanyId(), name: companyName, createdAt };
      const rootAgent: Agent = {
        id: newAgentId(),
        companyId: company.id,
        name: rootManagerName,
        kind: 'manager',
        role: '',
        responsibilities: '',
        managerId: null,
        createdAt,
      };
      const board: Board = {
        id: newBoardId(),
        companyId: company.id,
        ownerAgentId: rootAgent.id,
        teamName: company.name,
        prefix: deriveTicketPrefix(companyName),
        createdAt,
      };
      const issuedPrefix: IssuedPrefix = {
        prefix: board.prefix,
        boardId: board.id,
        issuedAt: createdAt,
      };
      const pointer: WorkspacePointer = {
        companyId: company.id,
        rootAgentId: rootAgent.id,
        boardId: board.id,
        orgRevision: 0,
        setupOperationId: operationId,
        createdAt,
      };

      try {
        // Readwrite transactions on the same stores run one at a time across tabs, so the
        // existence check and the inserts below cannot interleave with another setup.
        const transaction = db.transaction(SETUP_STORES, 'readwrite');
        const existing = await loadWorkspace(transaction);
        if (existing) {
          await transaction.done;
          await log.record({
            level: 'warn',
            event: 'workspace.setup',
            operationId,
            outcome: 'existing',
            reason: 'workspace-already-set-up',
            ...workspaceFields(existing),
          });
          return { status: 'existing', workspace: existing };
        }
        await Promise.all([
          transaction.objectStore('workspace').add(pointer, WORKSPACE_KEY),
          transaction.objectStore('companies').add(company),
          transaction.objectStore('agents').add(rootAgent),
          transaction.objectStore('boards').add(board),
          transaction.objectStore('prefixes').add(issuedPrefix),
          transaction.done,
        ]);
      } catch (error) {
        const failure: StorageFailure = { operation: 'setup', errorType: errorType(error) };
        await log.record({
          level: 'error',
          event: 'workspace.setup',
          operationId,
          outcome: 'failed',
          attemptedOperation: failure.operation,
          errorType: failure.errorType,
        });
        return { status: 'failed', failure };
      }

      const workspace: Workspace = { company, rootAgent, board };
      await log.record({
        level: 'info',
        event: 'workspace.setup',
        operationId,
        outcome: 'created',
        ...workspaceFields(workspace),
      });
      return { status: 'created', workspace };
    },

    async reopen() {
      const operationId = crypto.randomUUID();
      let workspace: Workspace | null;
      try {
        const transaction = db.transaction(SETUP_STORES, 'readonly');
        const [read, completion] = await Promise.allSettled([
          loadWorkspace(transaction),
          transaction.done,
        ]);
        if (read.status === 'rejected') throw read.reason;
        if (completion.status === 'rejected') throw completion.reason;
        workspace = read.value;
      } catch (error) {
        const failure: StorageFailure = { operation: 'reopen', errorType: errorType(error) };
        await log.record({
          level: 'error',
          event: 'workspace.reopen',
          operationId,
          outcome: 'failed',
          attemptedOperation: failure.operation,
          errorType: failure.errorType,
        });
        return { status: 'failed', failure };
      }

      if (!workspace) {
        await log.record({
          level: 'info',
          event: 'workspace.reopen',
          operationId,
          outcome: 'setup-required',
        });
        return { status: 'setup-required' };
      }
      await log.record({
        level: 'info',
        event: 'workspace.reopen',
        operationId,
        outcome: 'reopened',
        ...workspaceFields(workspace),
      });
      return { status: 'reopened', workspace };
    },

    async createRootRequest(input) {
      const trimmed = input.body.trim();
      if (trimmed === '') {
        await log.record({
          level: 'warn',
          event: 'ticket.create',
          operationId: input.operationId,
          actor: OWNER_ACTOR,
          outcome: 'rejected',
          reason: 'message-empty',
        });
        return { status: 'rejected', reason: 'message-empty' };
      }

      try {
        const transaction = db.transaction(TICKET_CREATE_STORES, 'readwrite');
        const rawOperation = await transaction.objectStore('operations').get(input.operationId);
        if (rawOperation !== undefined) {
          const existingOp = parseStored(RecordedOperationSchema, rawOperation, 'operation');
          if (existingOp.kind !== 'ticket.create') {
            await transaction.done;
            await log.record({
              level: 'warn',
              event: 'ticket.create',
              operationId: input.operationId,
              actor: OWNER_ACTOR,
              outcome: 'rejected',
              reason: 'operation-id-conflict',
            });
            return { status: 'rejected', reason: 'operation-id-conflict' };
          }
          const [rawTicket, rawMessage] = await Promise.all([
            transaction.objectStore('tickets').get(existingOp.ticketId),
            transaction.objectStore('ticketMessages').get(existingOp.messageId),
            transaction.done,
          ]);
          const ticket = parseStored(TicketSchema, rawTicket, 'ticket');
          const message = parseStored(TicketMessageSchema, rawMessage, 'ticket message');
          if (message.body !== trimmed) {
            await log.record({
              level: 'warn',
              event: 'ticket.create',
              operationId: input.operationId,
              actor: OWNER_ACTOR,
              ticketId: ticket.id,
              ticketKey: ticket.key,
              outcome: 'rejected',
              reason: 'operation-id-conflict',
            });
            return { status: 'rejected', reason: 'operation-id-conflict' };
          }
          await log.record({
            level: 'warn',
            event: 'ticket.create',
            operationId: input.operationId,
            actor: OWNER_ACTOR,
            ticketId: ticket.id,
            ticketKey: ticket.key,
            messageId: message.id,
            messageSequence: message.sequence,
            state: ticket.state.status,
            outcome: 'replayed',
            reason: 'duplicate-operation',
          });
          return { status: 'replayed', ticket, message };
        }

        const workspace = await loadWorkspace(transaction);
        if (!workspace) {
          await transaction.done;
          await log.record({
            level: 'warn',
            event: 'ticket.create',
            operationId: input.operationId,
            actor: OWNER_ACTOR,
            outcome: 'rejected',
            reason: 'workspace-not-set-up',
          });
          return { status: 'rejected', reason: 'workspace-not-set-up' };
        }

        const rawCounter = await transaction.objectStore('ticketCounters').get(workspace.board.id);
        const counter =
          rawCounter === undefined
            ? null
            : parseStored(TicketCounterSchema, rawCounter, 'ticket counter');
        const nextNumber = (counter?.lastNumber ?? 0) + 1;
        const createdAt = new Date().toISOString();
        const ticketId = newTicketId();
        const messageId = newMessageId();
        const activityId = newActivityId();
        const rootActor: AgentActor = { kind: 'agent', agentId: workspace.rootAgent.id };

        const ticket: Ticket = {
          id: ticketId,
          key: formatTicketKey(workspace.board.prefix, nextNumber),
          number: nextNumber,
          boardId: workspace.board.id,
          companyId: workspace.company.id,
          kind: 'work',
          state: { status: 'todo' },
          requester: OWNER_ACTOR,
          assigneeAgentId: workspace.rootAgent.id,
          nextActor: rootActor,
          openingMessageId: messageId,
          openingMessage: trimmed,
          messageCount: 1,
          activityCount: 1,
          originalReadyAt: createdAt,
          createdAt,
          updatedAt: createdAt,
        };
        const message: TicketMessage = {
          id: messageId,
          ticketId,
          sequence: 1,
          actor: OWNER_ACTOR,
          body: trimmed,
          createdAt,
          operationId: input.operationId,
        };
        const activity: TicketActivity = {
          id: activityId,
          ticketId,
          sequence: 1,
          at: createdAt,
          operationId: input.operationId,
          kind: 'ticket-created',
          actor: OWNER_ACTOR,
          toStatus: 'todo',
        };
        const nextCounter: TicketCounter = { boardId: workspace.board.id, lastNumber: nextNumber };
        const recordedOp: RecordedOperation = {
          kind: 'ticket.create',
          operationId: input.operationId,
          ticketId,
          messageId,
          activityId,
          recordedAt: createdAt,
        };

        await Promise.all([
          transaction.objectStore('ticketCounters').put(nextCounter),
          transaction.objectStore('tickets').add(ticket),
          transaction.objectStore('ticketMessages').add(message),
          transaction.objectStore('ticketActivities').add(activity),
          transaction.objectStore('operations').add(recordedOp),
          transaction.done,
        ]);

        await log.record({
          level: 'info',
          event: 'ticket.create',
          operationId: input.operationId,
          actor: OWNER_ACTOR,
          ticketId: ticket.id,
          ticketKey: ticket.key,
          messageId: message.id,
          messageSequence: message.sequence,
          activitySequence: activity.sequence,
          state: ticket.state.status,
          outcome: 'created',
        });
        return { status: 'created', ticket, message };
      } catch (error) {
        const failure: StorageFailure = { operation: 'ticket-create', errorType: errorType(error) };
        await log.record({
          level: 'error',
          event: 'ticket.create',
          operationId: input.operationId,
          actor: OWNER_ACTOR,
          outcome: 'failed',
          attemptedOperation: failure.operation,
          errorType: failure.errorType,
        });
        return { status: 'failed', failure };
      }
    },

    async createChildDeliverable(request) {
      const parsed = ChildDeliverableInputSchema.safeParse(request);
      if (!parsed.success) {
        await log.record({
          level: 'warn',
          event: 'ticket.create',
          operationId: crypto.randomUUID(),
          outcome: 'rejected',
          reason: 'invalid-input',
        });
        return { status: 'rejected', reason: 'invalid-input' };
      }
      const input = parsed.data;
      const started = performance.now();
      const fields: DiagnosticFields = {
        event: 'ticket.create',
        level: 'info',
        outcome: 'started',
        operationId: input.operationId,
        actor: input.actor,
        parentId: input.ticketId,
        expectedBoardId: input.boardId,
        expectedAssigneeId: input.expectedAssigneeId,
        expectedRevision: input.expectedRevision,
        expectedActivityCount: input.expectedActivityCount,
        expectedMessageCount: input.expectedMessageCount,
        attempt: 1,
        ...(input.receivingBoardId ? { receivingBoardId: input.receivingBoardId } : {}),
      };
      await log.record(fields);
      try {
        const tx = db.transaction(TICKET_CREATE_STORES, 'readwrite');
        const action = createChildWork(tx, input, fields).catch((error: unknown) => {
          if (!tx.error) tx.abort();
          throw error;
        });
        const [write, commit] = await Promise.allSettled([action, tx.done]);
        if (write.status === 'rejected') throw write.reason;
        if (commit.status === 'rejected') throw commit.reason;
        const result = write.value;
        fields.elapsedMs = performance.now() - started;
        if (result.status === 'rejected') {
          await log.record({
            ...fields,
            level: 'warn',
            outcome: 'rejected',
            reason:
              result.reason === 'missing-fields'
                ? `missing:${result.fields.join(',')}`
                : result.reason,
          });
        } else if (result.status !== 'failed') {
          await log.record({
            ...fields,
            level: result.status === 'replayed' ? 'warn' : 'info',
            outcome: result.status,
            resultingBoardId: result.ticket.boardId,
            resultingAssigneeId: result.ticket.assigneeAgentId,
            state: result.ticket.state.status,
          });
        }
        return result;
      } catch (error) {
        const failure: StorageFailure = { operation: 'ticket-create', errorType: errorType(error) };
        await log.record({
          ...fields,
          level: 'error',
          outcome: 'failed',
          errorType: failure.errorType,
          attemptedOperation: failure.operation,
          elapsedMs: performance.now() - started,
        });
        return { status: 'failed', failure };
      }
    },

    claimTicket(input) {
      return runTicketAction('ticket.claim', ClaimInputSchema, input, claimWork);
    },
    delegateTicket(input) {
      return runTicketAction('ticket.delegate', DelegationInputSchema, input, delegateWork);
    },

    async appendTicketMessage(input) {
      const trimmed = input.body.trim();
      if (trimmed === '') {
        await log.record({
          level: 'warn',
          event: 'ticket.message.append',
          operationId: input.operationId,
          actor: input.actor,
          ticketId: input.ticketId,
          outcome: 'rejected',
          reason: 'message-empty',
        });
        return { status: 'rejected', reason: 'message-empty' };
      }

      try {
        const transaction = db.transaction(TICKET_MESSAGE_STORES, 'readwrite');
        const rawOperation = await transaction.objectStore('operations').get(input.operationId);
        if (rawOperation !== undefined) {
          const existingOp = parseStored(RecordedOperationSchema, rawOperation, 'operation');
          if (
            existingOp.kind !== 'ticket.message.append' ||
            existingOp.ticketId !== input.ticketId
          ) {
            await transaction.done;
            await log.record({
              level: 'warn',
              event: 'ticket.message.append',
              operationId: input.operationId,
              actor: input.actor,
              ticketId: input.ticketId,
              outcome: 'rejected',
              reason: 'operation-id-conflict',
            });
            return { status: 'rejected', reason: 'operation-id-conflict' };
          }
          const [rawTicket, rawMessage] = await Promise.all([
            transaction.objectStore('tickets').get(existingOp.ticketId),
            transaction.objectStore('ticketMessages').get(existingOp.messageId),
            transaction.done,
          ]);
          const ticket = parseStored(TicketSchema, rawTicket, 'ticket');
          const message = parseStored(TicketMessageSchema, rawMessage, 'ticket message');
          if (message.body !== trimmed || !actorsEqual(message.actor, input.actor)) {
            await log.record({
              level: 'warn',
              event: 'ticket.message.append',
              operationId: input.operationId,
              actor: input.actor,
              ticketId: ticket.id,
              ticketKey: ticket.key,
              outcome: 'rejected',
              reason: 'operation-id-conflict',
            });
            return { status: 'rejected', reason: 'operation-id-conflict' };
          }
          await log.record({
            level: 'warn',
            event: 'ticket.message.append',
            operationId: input.operationId,
            actor: message.actor,
            ticketId: ticket.id,
            ticketKey: ticket.key,
            messageId: message.id,
            messageSequence: message.sequence,
            state: ticket.state.status,
            outcome: 'replayed',
            reason: 'duplicate-operation',
          });
          return { status: 'replayed', ticket, message };
        }

        const workspace = await loadWorkspace(transaction);
        if (!workspace) {
          await transaction.done;
          await log.record({
            level: 'warn',
            event: 'ticket.message.append',
            operationId: input.operationId,
            actor: input.actor,
            ticketId: input.ticketId,
            outcome: 'rejected',
            reason: 'workspace-not-set-up',
          });
          return { status: 'rejected', reason: 'workspace-not-set-up' };
        }

        const rawTicket = await transaction.objectStore('tickets').get(input.ticketId);
        const ticket = rawTicket && parseStored(TicketSchema, rawTicket, 'ticket');
        if (
          !ticket ||
          ticket.boardId !== workspace.board.id ||
          ticket.companyId !== workspace.company.id
        ) {
          await transaction.done;
          await log.record({
            level: 'warn',
            event: 'ticket.message.append',
            operationId: input.operationId,
            actor: input.actor,
            ticketId: input.ticketId,
            outcome: 'rejected',
            reason: 'ticket-not-found',
          });
          return { status: 'rejected', reason: 'ticket-not-found' };
        }

        if (input.actor.kind === 'agent') {
          if (
            input.actor.agentId !== workspace.rootAgent.id ||
            input.actor.agentId !== ticket.assigneeAgentId
          ) {
            await transaction.done;
            await log.record({
              level: 'warn',
              event: 'ticket.message.append',
              operationId: input.operationId,
              actor: input.actor,
              ticketId: ticket.id,
              ticketKey: ticket.key,
              state: ticket.state.status,
              outcome: 'rejected',
              reason: 'actor-not-assignee',
            });
            return { status: 'rejected', reason: 'actor-not-assignee' };
          }
          if (ticket.state.status !== 'in-progress') {
            await transaction.done;
            await log.record({
              level: 'warn',
              event: 'ticket.message.append',
              operationId: input.operationId,
              actor: input.actor,
              ticketId: ticket.id,
              ticketKey: ticket.key,
              state: ticket.state.status,
              outcome: 'rejected',
              reason: 'ticket-not-in-progress',
            });
            return { status: 'rejected', reason: 'ticket-not-in-progress' };
          }
        } else if (ticket.requester.kind !== 'owner') {
          await transaction.done;
          await log.record({
            level: 'warn',
            event: 'ticket.message.append',
            operationId: input.operationId,
            actor: input.actor,
            ticketId: ticket.id,
            ticketKey: ticket.key,
            state: ticket.state.status,
            outcome: 'rejected',
            reason: 'actor-not-requester',
          });
          return { status: 'rejected', reason: 'actor-not-requester' };
        }

        const createdAt = new Date().toISOString();
        const nextSequence = ticket.messageCount + 1;
        const nextActor: Actor =
          input.actor.kind === 'agent'
            ? ticket.requester
            : { kind: 'agent', agentId: ticket.assigneeAgentId };
        const message: TicketMessage = {
          id: newMessageId(),
          ticketId: ticket.id,
          sequence: nextSequence,
          actor: input.actor,
          body: trimmed,
          createdAt,
          operationId: input.operationId,
        };
        const updatedTicket: Ticket = {
          ...ticket,
          nextActor,
          messageCount: nextSequence,
          updatedAt: createdAt,
        };
        const recordedOp: RecordedOperation = {
          kind: 'ticket.message.append',
          operationId: input.operationId,
          ticketId: ticket.id,
          messageId: message.id,
          recordedAt: createdAt,
        };

        await Promise.all([
          transaction.objectStore('tickets').put(updatedTicket),
          transaction.objectStore('ticketMessages').add(message),
          transaction.objectStore('operations').add(recordedOp),
          transaction.done,
        ]);

        await log.record({
          level: 'info',
          event: 'ticket.message.append',
          operationId: input.operationId,
          actor: input.actor,
          ticketId: updatedTicket.id,
          ticketKey: updatedTicket.key,
          messageId: message.id,
          messageSequence: message.sequence,
          state: updatedTicket.state.status,
          outcome: 'appended',
        });
        return { status: 'appended', ticket: updatedTicket, message };
      } catch (error) {
        const failure: StorageFailure = {
          operation: 'ticket-message-append',
          errorType: errorType(error),
        };
        await log.record({
          level: 'error',
          event: 'ticket.message.append',
          operationId: input.operationId,
          actor: input.actor,
          ticketId: input.ticketId,
          outcome: 'failed',
          attemptedOperation: failure.operation,
          errorType: failure.errorType,
        });
        return { status: 'failed', failure };
      }
    },

    async loadOrganization() {
      const fields: DiagnosticFields = {
        event: 'organization.read',
        operationId: crypto.randomUUID(),
        attempt: 1,
        level: 'error',
        outcome: 'failed',
      };
      const started = performance.now();
      try {
        const tx = db.transaction(SETUP_STORES, 'readonly');
        const [{ organization }] = await Promise.all([readOrganization(tx, fields), tx.done]);
        return { status: 'loaded', organization };
      } catch (error) {
        const failure: StorageFailure = { operation: 'org-read', errorType: errorType(error) };
        await log.record({
          ...fields,
          attemptedOperation: failure.operation,
          errorType: failure.errorType,
          elapsedMs: performance.now() - started,
        });
        return { status: 'failed', failure };
      }
    },

    async loadAgentWork(agentId) {
      const fields: DiagnosticFields = {
        event: 'ticket.list',
        operationId: crypto.randomUUID(),
        agentId,
        level: 'info',
        outcome: 'started',
        stage: 'read',
        attempt: 1,
      };
      const started = performance.now();
      try {
        const tx = db.transaction(TICKET_LIST_STORES, 'readonly');
        const read = async () => {
          const { organization } = await readOrganization(tx, fields);
          const agent = organization.agents.find((item) => item.id === agentId);
          if (!agent) throw new InvalidStoredDataError('Missing agent');
          const board = organization.boards.find(
            (item) => item.ownerAgentId === (agent.kind === 'manager' ? agent.id : agent.managerId),
          );
          if (!board) throw new InvalidStoredDataError('Missing agent board');
          const tickets = parseStored(
            z.array(TicketSchema),
            (
              await Promise.all(
                (['todo', 'in-progress'] as const).map((status) =>
                  tx.objectStore('tickets').index('by-assignee-status').getAll([agent.id, status]),
                ),
              )
            ).flat(),
            'agent work',
          );
          if (tickets.some((ticket) => ticket.companyId !== organization.companyId))
            throw new InvalidStoredDataError('Foreign ticket');
          fields.boardId = board.id;
          fields.prefix = board.prefix;
          return { agent, summary: summarizeAgentWork(agent, tickets, board.id) };
        };
        const [result, commit] = await Promise.allSettled([read(), tx.done]);
        if (result.status === 'rejected') throw result.reason;
        if (commit.status === 'rejected') throw commit.reason;
        const { agent, summary } = result.value;
        await log.record({
          ...fields,
          outcome: 'loaded',
          activeCapacity: summary.active,
          targetCapacity: summary.target,
          draining: summary.draining,
          elapsedMs: performance.now() - started,
        });
        return { status: 'loaded', agent, summary };
      } catch (error) {
        const failure: StorageFailure = { operation: 'ticket-list', errorType: errorType(error) };
        await log.record({
          ...fields,
          level: 'error',
          outcome: 'failed',
          errorType: failure.errorType,
          elapsedMs: performance.now() - started,
        });
        return { status: 'failed', failure };
      }
    },

    async saveOrganization(input) {
      const started = performance.now();
      const fields: DiagnosticFields = {
        event: 'organization.edit',
        operationId: crypto.randomUUID(),
        attempt: 1,
        level: 'info',
        outcome: 'started',
      };
      const parsed = OrganizationInputSchema.safeParse(input);
      if (!parsed.success) {
        await log.record({
          ...fields,
          level: 'warn',
          outcome: 'rejected',
          reason: 'invalid-input',
          elapsedMs: performance.now() - started,
        });
        return { status: 'rejected', reason: 'invalid-input' };
      }
      const { change, actor, expectedRevision } = parsed.data;
      Object.assign(fields, {
        actor,
        expectedRevision,
        agentId: change.agentId,
        editKind: change.kind,
        attemptedManagerId: change.managerId,
      });
      if (change.kind === 'profile' && change.scale !== undefined)
        fields.attemptedScale = change.scale;
      if (change.kind === 'team') fields.prefix = change.prefix;
      await log.record(fields);
      try {
        const tx = db.transaction(ORGANIZATION_EDIT_STORES, 'readwrite');
        // Preserve the failing request's cause even when IndexedDB also reports a generic abort.
        const [write, commit] = await Promise.allSettled([
          writeOrganization(tx, parsed.data, fields),
          tx.done,
        ]);
        if (write.status === 'rejected') throw write.reason;
        if (commit.status === 'rejected') throw commit.reason;
        const result = write.value;
        fields.elapsedMs = performance.now() - started;
        if (result.status === 'rejected') {
          await log.record({
            ...fields,
            level: 'warn',
            outcome: 'rejected',
            reason: result.reason,
            path: result.path,
            resultingRevision: fields.observedRevision,
            resultingManagerId: fields.previousManagerId,
            resultingScale: fields.previousScale,
          });
          return result;
        }
        for (const part of splitDecisionFields({
          ...fields,
          ...result.committed,
          outcome: 'saved',
        }))
          await log.record(part);
        return { status: 'saved', organization: result.organization };
      } catch (error) {
        const failure: StorageFailure = { operation: 'org-save', errorType: errorType(error) };
        for (const part of splitDecisionFields({
          ...fields,
          level: 'error',
          outcome: 'failed',
          attemptedOperation: failure.operation,
          errorType: failure.errorType,
          elapsedMs: performance.now() - started,
        }))
          await log.record(part);
        return { status: 'failed', failure };
      }
    },

    async listBoardTickets(boardId, refresh) {
      const started = performance.now();
      const operationId = refresh?.operationId ?? crypto.randomUUID();
      const fields: DiagnosticFields = {
        event: 'ticket.list',
        operationId,
        level: 'info',
        outcome: 'started',
        attempt: refresh?.attempt ?? 1,
        ...(boardId ? { boardId } : {}),
        ...(refresh ? { ticketId: refresh.ticketId } : {}),
      };
      try {
        const transaction = db.transaction(TICKET_LIST_STORES, 'readonly');
        const read = async (): Promise<ListTicketsResult> => {
          const workspace = await loadWorkspace(transaction);
          if (!workspace) {
            await transaction.done;
            return { status: 'setup-required' };
          }
          Object.assign(fields, workspaceFields(workspace));
          const board =
            boardId === undefined || boardId === workspace.board.id
              ? workspace.board
              : parseStored(
                  BoardSchema,
                  await transaction.objectStore('boards').get(boardId),
                  'team board',
                );
          fields.boardId = board.id;
          fields.prefix = board.prefix;
          fields.rootPrefix = workspace.board.prefix;
          if (board.companyId !== workspace.company.id)
            throw new InvalidStoredDataError('Foreign board');
          const range = IDBKeyRange.bound([board.id, 1], [board.id, Number.MAX_SAFE_INTEGER]);
          const ticketsStore = transaction.objectStore('tickets');
          const prefix = `${workspace.board.prefix}-`;
          const [rawTickets, rawThreads] = await Promise.all([
            ticketsStore.index('by-board-number').getAll(range),
            ticketsStore.index('by-key').getAll(IDBKeyRange.bound(prefix, `${prefix}\uffff`)),
            transaction.done,
          ]);
          const tickets = parseStored(z.array(TicketSchema), rawTickets, 'board tickets').sort(
            compareTicketOrder,
          );
          const activeCount = tickets.filter(
            (ticket) =>
              ticket.assigneeAgentId === board.ownerAgentId &&
              ticket.state.status === 'in-progress',
          ).length;
          if (
            tickets.some(
              (ticket) => ticket.companyId !== workspace.company.id || ticket.boardId !== board.id,
            )
          )
            throw new InvalidStoredDataError('Foreign ticket');
          if (activeCount > 1) {
            throw new InvalidStoredDataError('Multiple active tickets stored on manager board');
          }
          let threads: Ticket[];
          try {
            threads = parseStored(z.array(TicketSchema), rawThreads, 'owner threads')
              .filter((ticket) => ticket.requester.kind === 'owner')
              .sort((left, right) => left.number - right.number);
            if (threads.some((ticket) => ticket.companyId !== workspace.company.id))
              throw new InvalidStoredDataError('Foreign thread');
          } catch (error) {
            const threadFailure: StorageFailure = {
              operation: 'ticket-list',
              errorType: errorType(error),
            };
            await log.record({
              ...fields,
              level: 'warn',
              outcome: 'failed',
              failureScope: 'owner-threads',
              attemptedOperation: threadFailure.operation,
              errorType: threadFailure.errorType,
              elapsedMs: performance.now() - started,
            });
            return { status: 'loaded', tickets, threads: [], threadFailure };
          }
          return { status: 'loaded', tickets, threads };
        };
        const [result, completion] = await Promise.allSettled([read(), transaction.done]);
        if (result.status === 'rejected') throw result.reason;
        if (completion.status === 'rejected') throw completion.reason;
        await log.record({
          ...fields,
          outcome: result.value.status === 'loaded' ? 'loaded' : 'setup-required',
          elapsedMs: performance.now() - started,
        });
        return result.value;
      } catch (error) {
        const failure: StorageFailure = { operation: 'ticket-list', errorType: errorType(error) };
        await log.record({
          ...fields,
          level: 'error',
          elapsedMs: performance.now() - started,
          outcome: 'failed',
          failureScope: 'board',
          attemptedOperation: failure.operation,
          errorType: failure.errorType,
        });
        return { status: 'failed', failure };
      }
    },

    loadTicketDetail(ticketId) {
      return loadDetailFromTicket((tickets) => tickets.get(ticketId), ticketId);
    },

    loadTicketDetailByKey(rawKey) {
      const parsedKey = TicketKeySchema.safeParse(rawKey);
      if (!parsedKey.success) {
        return Promise.resolve({ status: 'not-found' });
      }
      return loadDetailFromTicket((tickets) => tickets.index('by-key').get(parsedKey.data));
    },

    async exportDiagnostics() {
      try {
        return { status: 'exported', diagnostics: await log.exportAll() };
      } catch (error) {
        const failure: StorageFailure = { operation: 'export', errorType: errorType(error) };
        console.error('Hive could not export diagnostics', JSON.stringify({ kind, ...failure }));
        return { status: 'failed', failure };
      }
    },

    onStorageClosed(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    close() {
      db.close();
    },
  };
}

export async function openWorkspaceStore(kind: WorkspaceKind): Promise<OpenResult> {
  const listeners = new Set<() => void>();
  let db: HiveDb;
  try {
    db = await openHiveDatabase(kind, () => {
      for (const listener of listeners) listener();
    });
  } catch (error) {
    const failure: StorageFailure = { operation: 'open', errorType: errorType(error) };
    await createDiagnosticLog(kind, null).record({
      level: 'error',
      event: 'workspace.reopen',
      operationId: crypto.randomUUID(),
      outcome: 'failed',
      stage:
        error instanceof DOMException && 'stage' in error && error.stage === 'upgrade'
          ? 'upgrade'
          : 'open',
      attemptedOperation: failure.operation,
      errorType: failure.errorType,
    });
    return { status: 'failed', failure };
  }
  return {
    status: 'opened',
    store: createWorkspaceStore(kind, db, createDiagnosticLog(kind, db), listeners),
  };
}
