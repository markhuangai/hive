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
import {
  summarizeWork,
  latestActions,
  type AgentStatus,
  type AgentWait,
} from '../features/organization/status';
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
  AssistanceRequestSchema,
  buildAgentWorklist,
  compareTicketOrder,
  DeliveredAnswerSchema,
  type TicketBlocker,
  TicketBlockerSchema,
  TicketClarificationSchema,
  TicketRevisionSchema,
  type AdvanceClarificationInput,
  type AgentWorkSummary,
  ClaimInputSchema,
  ChildDeliverableInputSchema,
  siblingBoards,
  type ChildDeliverableInput,
  type CreateClarificationInput,
  DelegationInputSchema,
  type ClaimInput,
  type DelegationInput,
  type DispatchAssistanceInput,
  directReviewerForAgent,
  formatTicketKey,
  newActivityId,
  newMessageId,
  newTicketId,
  type PublicReviewSummary,
  type QuestionRequestInput,
  RecordedOperationSchema,
  type ResolveClarificationInput,
  type ReviewDecisionInput,
  type StartReviewInput,
  type SubmitTicketInput,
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
  type TicketRevision,
} from '../features/tickets/ticket';
import {
  SETUP_STORES,
  ORGANIZATION_EDIT_STORES,
  TICKET_ACTION_STORES,
  TICKET_CREATE_STORES,
  TICKET_DETAIL_STORES,
  TICKET_HANDOFF_STORES,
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
  AdvanceClarificationInputSchema,
  CreateClarificationInputSchema,
  DispatchAssistanceInputSchema,
  QuestionRequestInputSchema,
  ResolveClarificationInputSchema,
  ReviewDecisionInputSchema,
  StartReviewInputSchema,
  SubmitTicketInputSchema,
  advanceClarificationTx,
  computeQueuePosition,
  createClarificationTx,
  decideReviewTx,
  dispatchAssistanceTx,
  listReviewsTx,
  requestQuestionTx,
  rerouteReviewsOnOrgEdit,
  resolveClarificationTx,
  resolveWaitingNextActor,
  startReviewTx,
  submitRevisionTx,
  syncWaitingParentsForQuestion,
  type ClarificationActionResult,
  type DispatchAssistanceResult,
  type ListReviewsResult,
  type QuestionRequestResult,
  type ReviewDecisionResult,
  type StartReviewResult,
  type SubmitField,
  type SubmitTicketResult,
} from './handoffStore';

export type {
  ClarificationActionResult,
  DispatchAssistanceResult,
  ListReviewsResult,
  QuestionRequestResult,
  ReviewDecisionResult,
  StartReviewResult,
  SubmitField,
  SubmitTicketResult,
};
import { createLiveUpdates, isChangeId } from './liveUpdates';
import {
  createDiagnosticLog,
  statusDecisions,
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
        | 'requester-cannot-answer'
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
  | {
      status: 'loaded';
      tickets: Ticket[];
      threads: Ticket[];
      activeCrossBoardReviews?: Ticket[];
      threadFailure?: StorageFailure;
    }
  | { status: 'setup-required' }
  | { status: 'failed'; failure: StorageFailure };

export type TicketDetailResult =
  | { status: 'loaded'; detail: TicketDetail }
  | { status: 'not-found' }
  | { status: 'failed'; failure: StorageFailure };

export type OrganizationStatusRead =
  | { status: 'loaded'; organization: Organization; agents: Map<AgentId, AgentStatus> }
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
  submitTicketForReview(input: SubmitTicketInput): Promise<SubmitTicketResult>;
  startTicketReview(input: StartReviewInput): Promise<StartReviewResult>;
  decideTicketReview(input: ReviewDecisionInput): Promise<ReviewDecisionResult>;
  listReviews(actor: Actor): Promise<ListReviewsResult>;
  requestQuestionAssistance(input: QuestionRequestInput): Promise<QuestionRequestResult>;
  dispatchAssistanceRequest(input: DispatchAssistanceInput): Promise<DispatchAssistanceResult>;
  createClarification(input: CreateClarificationInput): Promise<ClarificationActionResult>;
  advanceClarification(input: AdvanceClarificationInput): Promise<ClarificationActionResult>;
  resolveClarification(input: ResolveClarificationInput): Promise<ClarificationActionResult>;
  loadAgentWork(
    agentId: AgentId,
  ): Promise<
    | { status: 'loaded'; agent: Agent; summary: AgentWorkSummary }
    | { status: 'failed'; failure: StorageFailure }
  >;
  loadOrganization(): Promise<OrganizationRead>;
  loadOrganizationStatus(sourceOperationId?: string): Promise<OrganizationStatusRead>;
  onWorkChanged: ReturnType<typeof createLiveUpdates>['subscribe'];
  saveOrganization(input: OrganizationInput): Promise<OrganizationResult>;
  listBoardTickets(
    boardId?: BoardId,
    refresh?: { operationId: OperationId; ticketId: TicketId; attempt: number },
  ): Promise<ListTicketsResult>;
  loadTicketDetail(ticketId: TicketId, actor?: Actor): Promise<TicketDetailResult>;
  loadTicketDetailByKey(rawKey: string, actor?: Actor): Promise<TicketDetailResult>;
  recordTicketView: (input: {
    operationId: OperationId;
    actor: Actor;
    reason: 'inbox-feedback-discarded' | 'submission-pending-retained';
    ticketId?: TicketId;
    assistanceRequestId?: DispatchAssistanceInput['assistanceRequestId'];
  }) => void;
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

function parseStrictCompanyTickets(raw: unknown[], companyId: Company['id']): Ticket[] {
  return parseStored(z.array(TicketSchema), raw, 'tickets').filter(
    (ticket) => ticket.companyId === companyId,
  );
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
    | typeof TICKET_CREATE_STORES
    | typeof TICKET_HANDOFF_STORES
    | typeof TICKET_LIST_STORES
    | typeof TICKET_DETAIL_STORES,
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
    if (change.kind === 'profile' && previous && previous.managerId !== agent.managerId) {
      const reroutes = await rerouteReviewsOnOrgEdit(
        tx,
        organization,
        next,
        agent,
        input.actor,
        fields.operationId,
        fields,
      );
      writes.push(...reroutes);
    }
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
    : { ...receipt, kind: 'ticket.claim', boardId: ticket.boardId };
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
    const boardMove = history.findLast(
      (entry) =>
        entry.kind === 'ticket-delegated' ||
        entry.kind === 'ticket-changes-requested' ||
        ((entry.kind === 'ticket-answer-delivered' ||
          entry.kind === 'ticket-clarification-resolved') &&
          entry.toBoardId !== undefined),
    );
    const originalBoardId =
      receipt.boardId ??
      (boardMove && 'toBoardId' in boardMove ? boardMove.toBoardId : undefined) ??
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
  const allCompanyTickets =
    agent.kind === 'manager'
      ? (await tickets.getAll())
          .filter((raw) => {
            const candidate = raw as {
              assigneeAgentId?: unknown;
              state?: { status?: unknown; reviewer?: { kind?: unknown; agentId?: unknown } };
            };
            return (
              (candidate.assigneeAgentId === agent.id &&
                (candidate.state?.status === 'todo' ||
                  candidate.state?.status === 'in-progress')) ||
              (candidate.state?.status === 'in-review' &&
                candidate.state.reviewer?.kind === 'agent' &&
                candidate.state.reviewer.agentId === agent.id)
            );
          })
          .map((raw) => parseStored(TicketSchema, raw, 'ticket'))
          .filter((ticket) => {
            if (ticket.companyId !== board.companyId) {
              if (ticket.boardId === board.id && ticket.assigneeAgentId === agent.id) {
                throw new InvalidStoredDataError('Foreign ticket');
              }
              return false;
            }
            return true;
          })
      : [];
  const rawActive = await tickets.index('by-assignee-status').getAll([agent.id, 'in-progress']);
  const activeAssignments = parseStored(z.array(TicketSchema), rawActive, 'active tickets');
  const activeReviews =
    agent.kind === 'manager'
      ? allCompanyTickets.filter(
          (ticket) =>
            ticket.state.status === 'in-review' &&
            ticket.state.reviewPhase === 'active' &&
            ticket.state.reviewer.kind === 'agent' &&
            ticket.state.reviewer.agentId === agent.id,
        )
      : [];
  const activeTickets = [...activeAssignments, ...activeReviews];
  const target = agent.kind === 'sme' ? agent.scale : 1;
  if (agent.kind === 'manager' && activeTickets.length > 1)
    throw new InvalidStoredDataError('Multiple active tickets found for manager');
  fields.activeCapacity = activeTickets.length;
  fields.targetCapacity = target;
  fields.draining = activeTickets.length > target;
  fields.activeAttempts = activeTickets.map((ticket) => {
    if (ticket.state.status === 'in-progress') {
      if (ticket.companyId !== board.companyId || ticket.state.claimedByAgentId !== agent.id)
        throw new InvalidStoredDataError('Invalid active attempt');
      return { ticketId: ticket.id, executionAttemptId: ticket.state.executionAttemptId };
    }
    if (
      ticket.state.status === 'in-review' &&
      ticket.state.reviewPhase === 'active' &&
      ticket.state.reviewAttemptId
    ) {
      return { ticketId: ticket.id, executionAttemptId: ticket.state.reviewAttemptId };
    }
    throw new InvalidStoredDataError('Invalid active attempt');
  });
  const worklist =
    agent.kind === 'manager'
      ? buildAgentWorklist(agent, allCompanyTickets, boardId)
      : parseStored(
          z.array(TicketSchema),
          await tickets
            .index('by-board-assignee-status-number')
            .getAll(
              IDBKeyRange.bound(
                [boardId, agent.id, 'todo', 1],
                [boardId, agent.id, 'todo', Number.MAX_SAFE_INTEGER],
              ),
            ),
          'eligible tickets',
        )
          .sort(compareTicketOrder)
          .map((ticket) => ({
            kind: 'assignment' as const,
            ticket,
            readyAt: ticket.originalReadyAt,
          }));
  if (worklist.some((item) => item.ticket.companyId !== board.companyId))
    throw new InvalidStoredDataError('Foreign ticket');
  fields.readyOrder = worklist.map((item) => ({
    ticketId: item.ticket.id,
    key: item.ticket.key,
    originalReadyAt: item.readyAt,
    number: item.ticket.number,
    itemKind: item.kind,
  }));
  const oldestItem = worklist[0];
  const oldest = oldestItem?.kind === 'assignment' ? oldestItem.ticket : undefined;
  if (oldestItem) fields.eligibleTicketId = oldestItem.ticket.id;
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
  if (!oldestItem) return { status: 'rejected', reason: 'no-eligible-ticket' };
  if (oldestItem.kind === 'review') {
    return {
      status: 'rejected',
      reason: 'not-oldest-eligible-ticket',
      eligibleTicketId: oldestItem.ticket.id,
      eligibleTicketKey: oldestItem.ticket.key,
    };
  }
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
  if (
    original.kind === 'question' &&
    original.requester.kind === 'agent' &&
    recipient.id === original.requester.agentId
  )
    return { status: 'rejected', reason: 'requester-cannot-answer' };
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
  if (ticket.kind === 'question') {
    const syncWrites: Promise<unknown>[] = [];
    try {
      await syncWaitingParentsForQuestion(tx, ticket, syncWrites);
      await Promise.all(syncWrites);
    } catch (error) {
      try {
        tx.abort();
      } catch {
        // Transaction may already be aborted.
      }
      await Promise.allSettled(syncWrites);
      throw error;
    }
  }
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
    Math.ceil(
      Math.max(
        fields.readyOrder?.length ?? 0,
        fields.activeAttempts?.length ?? 0,
        fields.statusDecisions?.length ?? 0,
      ) / 25,
    ),
  );
  return Array.from({ length: parts }, (_, part) => ({
    ...fields,
    decisionPart: part,
    decisionParts: parts,
    ...(fields.statusDecisions
      ? { statusDecisions: fields.statusDecisions.slice(part * 25, (part + 1) * 25) }
      : {}),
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
  const live = createLiveUpdates(kind, log);
  listeners.add(live.close);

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
      if (result.status === 'claimed' || result.status === 'delegated')
        live.publish(input.operationId);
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

  async function runHandoffAction<I, R extends { status: string; reason?: string }>(
    event: 'ticket.submit' | 'ticket.review' | 'ticket.question' | 'ticket.clarification',
    operation: StorageOperation,
    schema: z.ZodType<I>,
    request: I,
    apply: (
      tx: IDBPTransaction<HiveDatabase, typeof TICKET_HANDOFF_STORES, 'readwrite'>,
      organization: Organization,
      input: I,
      fields: DiagnosticFields,
    ) => Promise<R>,
  ): Promise<
    | R
    | { status: 'rejected'; reason: 'invalid-input' | 'workspace-not-set-up' }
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
    const rawObj = input as Record<string, unknown>;
    const opId = typeof rawObj.operationId === 'string' ? rawObj.operationId : crypto.randomUUID();
    const fields: DiagnosticFields = {
      event,
      operationId: opId,
      ...(rawObj.actor !== undefined ? { actor: rawObj.actor as Actor } : {}),
      ...(typeof rawObj.ticketId === 'string' ? { ticketId: rawObj.ticketId as TicketId } : {}),
      attempt: 1,
      stage: 'validate',
      level: 'info',
      outcome: 'started',
    };
    await log.record(fields);
    try {
      fields.stage = 'read';
      const tx = db.transaction(TICKET_HANDOFF_STORES, 'readwrite');
      const action = (async () => {
        const workspace = await loadWorkspace(tx);
        if (!workspace) {
          return { status: 'rejected', reason: 'workspace-not-set-up' } as const;
        }
        const { organization } = await readOrganization(tx, fields);
        return apply(tx, organization, input, fields);
      })().catch((error: unknown) => {
        try {
          tx.abort();
        } catch {
          // The transaction may already be finished after an explicit or failed-request abort.
        }
        throw error;
      });
      const [write, commit] = await Promise.allSettled([action, tx.done]);
      if (write.status === 'rejected') throw write.reason;
      if (commit.status === 'rejected') throw commit.reason;
      const result = write.value;
      if (
        result.status !== 'failed' &&
        result.status !== 'rejected' &&
        result.status !== 'replayed'
      )
        live.publish(opId);
      fields.elapsedMs = performance.now() - started;
      const { readyOrder, activeAttempts } = fields;
      if (readyOrder || activeAttempts) {
        delete fields.readyOrder;
        delete fields.activeAttempts;
        for (const part of splitDecisionFields({
          ...fields,
          outcome: 'evaluated',
          ...(readyOrder ? { readyOrder } : {}),
          ...(activeAttempts ? { activeAttempts } : {}),
          reason: result.status === 'rejected' ? (result.reason ?? 'rejected') : result.status,
        })) {
          await log.record(part);
        }
      }
      if (result.status === 'rejected') {
        const missing =
          'fields' in result && Array.isArray(result.fields)
            ? `missing:${(result.fields as string[]).join(',')}`
            : (result.reason ?? 'rejected');
        await log.record({ ...fields, level: 'warn', outcome: 'rejected', reason: missing });
      } else if (result.status === 'replayed') {
        await log.record({
          ...fields,
          level: 'warn',
          outcome: 'replayed',
          reason: 'duplicate-operation',
        });
      } else if (result.status !== 'failed') {
        await log.record({
          ...fields,
          level: 'info',
          outcome: result.status as DiagnosticFields['outcome'],
        });
      }
      return result;
    } catch (error) {
      delete fields.deliveryId;
      delete fields.blockerCountAfter;
      delete fields.blockerIds;
      const failure: StorageFailure = { operation, errorType: errorType(error) };
      for (const part of splitDecisionFields({
        ...fields,
        level: 'error',
        outcome: 'failed',
        attemptedOperation: failure.operation,
        errorType: failure.errorType,
        elapsedMs: performance.now() - started,
      })) {
        await log.record(part);
      }
      return { status: 'failed', failure };
    }
  }

  async function loadDetailFromTicket(
    lookup: (
      tickets: IDBPObjectStore<HiveDatabase, typeof TICKET_DETAIL_STORES, 'tickets'>,
    ) => Promise<Ticket | undefined>,
    fallbackTicketId?: TicketId,
    actor?: Actor,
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
        const fields: DiagnosticFields = {
          event: 'ticket.detail',
          operationId,
          level: 'info',
          outcome: 'loaded',
        };
        const { organization } = await readOrganization(transaction, fields);
        const range = IDBKeyRange.bound([ticket.id, 1], [ticket.id, Number.MAX_SAFE_INTEGER]);
        const needsQueuePosition =
          ticket.state.status === 'in-review' && ticket.state.reviewPhase === 'queued';
        const [
          rawMessages,
          rawActivities,
          origins,
          rawRevisions,
          rawBlockers,
          rawAssistance,
          rawDeliveries,
          rawClarifications,
          rawAllTickets,
        ] = await Promise.all([
          transaction.objectStore('ticketMessages').index('by-ticket-sequence').getAll(range),
          transaction.objectStore('ticketActivities').index('by-ticket-sequence').getAll(range),
          transaction.objectStore('ticketActivities').getAll(),
          transaction.objectStore('ticketRevisions').index('by-ticket').getAll(ticket.id),
          transaction.objectStore('ticketBlockers').index('by-ticket').getAll(ticket.id),
          transaction.objectStore('assistanceRequests').index('by-origin-ticket').getAll(ticket.id),
          transaction.objectStore('ticketDeliveries').index('by-origin-ticket').getAll(ticket.id),
          transaction.objectStore('ticketClarifications').index('by-ticket').getAll(ticket.id),
          needsQueuePosition ? transaction.objectStore('tickets').getAll() : Promise.resolve([]),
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
        const allRevisions = parseStored(
          z.array(TicketRevisionSchema),
          rawRevisions,
          'ticket revisions',
        ).sort((left, right) => left.revision - right.revision);
        const blockers = parseStored(
          z.array(TicketBlockerSchema),
          rawBlockers,
          'ticket blockers',
        ).sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt));
        const assistanceRequests = parseStored(
          z.array(AssistanceRequestSchema),
          rawAssistance,
          'assistance requests',
        ).sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt));
        const deliveries = parseStored(
          z.array(DeliveredAnswerSchema),
          rawDeliveries,
          'delivered answers',
        ).sort((left, right) => Date.parse(left.deliveredAt) - Date.parse(right.deliveredAt));
        const clarifications = parseStored(
          z.array(TicketClarificationSchema),
          rawClarifications,
          'ticket clarifications',
        ).sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt));
        const allCompanyTickets = parseStrictCompanyTickets(rawAllTickets, organization.companyId);

        const assignee = organization.agents.find((agent) => agent.id === ticket.assigneeAgentId);
        const currentReviewer = assignee ? directReviewerForAgent(assignee) : undefined;
        const isQuestionRequester =
          ticket.kind === 'question' && actor !== undefined && actorsEqual(actor, ticket.requester);
        const canSeePrivateRevision = (rev: TicketRevision) => {
          if (ticket.kind !== 'question') return true;
          if (!actor) return false;
          if (currentReviewer !== undefined && actorsEqual(actor, currentReviewer)) return true;
          if (isQuestionRequester) return false;
          return actor.kind === 'agent' && actor.agentId === rev.submittedByAgentId;
        };
        const visibleRevisions = allRevisions.flatMap((rev) => {
          if (canSeePrivateRevision(rev)) return [rev];
          if (rev.decision?.outcome !== 'approved') return [];
          return [
            {
              ...rev,
              decision: {
                outcome: rev.decision.outcome,
                decidedAt: rev.decision.decidedAt,
                decidedBy: rev.decision.decidedBy,
                ...(rev.decision.deliveryId ? { deliveryId: rev.decision.deliveryId } : {}),
              },
            },
          ];
        });
        const latestRev = allRevisions.at(-1);
        let publicReview: PublicReviewSummary | undefined;
        if (latestRev) {
          const { position } =
            ticket.state.status === 'in-review' && ticket.state.reviewPhase === 'queued'
              ? computeQueuePosition(
                  ticket.state.reviewer,
                  ticket.id,
                  organization,
                  allCompanyTickets,
                )
              : {};
          publicReview = {
            revisionNumber: latestRev.revision,
            reviewStatus: latestRev.reviewStatus,
            reviewer: latestRev.reviewer,
            submittedAt: latestRev.submittedAt,
            ...(position !== undefined ? { queuePosition: position } : {}),
          };
        }

        const detail: TicketDetail = {
          ticket,
          messages,
          activities,
          ...(visibleRevisions.length ? { revisions: visibleRevisions } : {}),
          ...(publicReview ? { publicReview } : {}),
          ...(blockers.length ? { blockers } : {}),
          ...(assistanceRequests.length ? { assistanceRequests } : {}),
          ...(deliveries.length ? { deliveries } : {}),
          ...(clarifications.length ? { clarifications } : {}),
        };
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
        if (ticket.escalationLink) {
          const [rawSourceTicket, rawSourceClar] = await Promise.all([
            transaction.objectStore('tickets').get(ticket.escalationLink.ticketId),
            transaction
              .objectStore('ticketClarifications')
              .get(ticket.escalationLink.clarificationId),
          ]);
          if (rawSourceTicket && rawSourceClar) {
            detail.escalationSource = {
              ticket: parseStored(TicketSchema, rawSourceTicket, 'escalation source ticket'),
              clarification: parseStored(
                TicketClarificationSchema,
                rawSourceClar,
                'escalation clarification',
              ),
            };
          }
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
        stage: 'read',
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

      live.publish(operationId);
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

        live.publish(input.operationId);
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
        if (result.status === 'created') live.publish(input.operationId);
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
        const rootReplyForEscalation =
          input.actor.kind === 'owner' && ticket.escalationLink !== undefined;
        const nextActor: Actor = rootReplyForEscalation
          ? { kind: 'agent', agentId: ticket.assigneeAgentId }
          : ticket.state.status === 'waiting'
            ? ticket.nextActor
            : input.actor.kind === 'agent'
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

        const messageWrites: Promise<unknown>[] = [];
        try {
          messageWrites.push(
            transaction.objectStore('tickets').put(updatedTicket),
            transaction.objectStore('ticketMessages').add(message),
            transaction.objectStore('operations').add(recordedOp),
          );
          if (rootReplyForEscalation && ticket.escalationLink) {
            const [rawClar, rawSource] = await Promise.all([
              transaction
                .objectStore('ticketClarifications')
                .get(ticket.escalationLink.clarificationId),
              transaction.objectStore('tickets').get(ticket.escalationLink.ticketId),
            ]);
            if (rawClar && rawSource) {
              const clar = parseStored(TicketClarificationSchema, rawClar, 'clarification');
              const sourceTicket = parseStored(TicketSchema, rawSource, 'source ticket');
              if (clar.status === 'open') {
                const rootActor: Actor = { kind: 'agent', agentId: ticket.assigneeAgentId };
                const updatedClar = {
                  ...clar,
                  currentRespondent: rootActor,
                  updatedAt: createdAt,
                };
                messageWrites.push(
                  transaction.objectStore('ticketClarifications').put(updatedClar),
                );
                if (sourceTicket.state.status === 'waiting') {
                  const [sourceBlockersRaw, allTicketsRaw, allClarsRaw] = await Promise.all([
                    transaction
                      .objectStore('ticketBlockers')
                      .index('by-ticket')
                      .getAll(sourceTicket.id),
                    transaction.objectStore('tickets').getAll(),
                    transaction.objectStore('ticketClarifications').getAll(),
                  ]);
                  const openBlockers = parseStored(
                    z.array(TicketBlockerSchema),
                    sourceBlockersRaw,
                    'source blockers',
                  ).filter((b) => b.status === 'open');
                  const ticketsById = new Map(
                    parseStored(z.array(TicketSchema), allTicketsRaw, 'tickets').map((t) => [
                      t.id,
                      t,
                    ]),
                  );
                  const clarsById = new Map(
                    parseStored(
                      z.array(TicketClarificationSchema),
                      allClarsRaw,
                      'clarifications',
                    ).map((c) => [c.id, c]),
                  );
                  clarsById.set(updatedClar.id, updatedClar);
                  const nextSourceActor = resolveWaitingNextActor(
                    sourceTicket,
                    openBlockers,
                    ticketsById,
                    clarsById,
                  );
                  if (!actorsEqual(sourceTicket.nextActor, nextSourceActor)) {
                    const updatedSource: Ticket = {
                      ...sourceTicket,
                      nextActor: nextSourceActor,
                      updatedAt: createdAt,
                    };
                    messageWrites.push(transaction.objectStore('tickets').put(updatedSource));
                    if (updatedSource.kind === 'question') {
                      await syncWaitingParentsForQuestion(
                        transaction,
                        updatedSource,
                        messageWrites,
                      );
                    }
                  }
                }
              }
            }
          }
          await Promise.all([...messageWrites, transaction.done]);
        } catch (error) {
          try {
            transaction.abort();
          } catch {
            // Transaction may already be aborted.
          }
          await Promise.allSettled([...messageWrites, transaction.done]);
          throw error;
        }

        live.publish(input.operationId);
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

    onWorkChanged: live.subscribe,

    async loadOrganizationStatus(sourceOperationId) {
      const fields: DiagnosticFields = {
        event: 'organization.status',
        ...(isChangeId(sourceOperationId) ? { sourceOperationId } : {}),
        operationId: crypto.randomUUID(),
        attempt: 1,
        level: 'info',
        outcome: 'started',
        stage: 'read',
      };
      const started = performance.now();
      await log.record(fields);
      try {
        const tx = db.transaction(TICKET_DETAIL_STORES, 'readonly');
        const [{ organization }, rows, activityRows, messageRows, blockerRows, clarificationRows] =
          await Promise.all([
            readOrganization(tx, fields),
            tx.objectStore('tickets').getAll(),
            tx.objectStore('ticketActivities').getAll(),
            tx.objectStore('ticketMessages').getAll(),
            tx.objectStore('ticketBlockers').getAll(),
            tx.objectStore('ticketClarifications').getAll(),
            tx.done,
          ]);
        fields.stage = 'validate';
        const agentIds = new Set(organization.agents.map((agent) => agent.id));
        const keys = new Map<TicketId, TicketKey>();
        const tickets: Ticket[] = [];
        const identity = TicketSchema.pick({ id: true, key: true, companyId: true });
        for (const row of rows) {
          if ((row as { state?: { status?: unknown } }).state?.status === 'done') {
            const ticket = parseStored(identity, row, 'ticket key');
            if (ticket.companyId === organization.companyId) keys.set(ticket.id, ticket.key);
            continue;
          }
          const ticket = parseStored(TicketSchema, row, 'ticket');
          if (ticket.companyId !== organization.companyId) continue;
          if (!agentIds.has(ticket.assigneeAgentId)) {
            await log.record({
              ...fields,
              level: 'warn',
              outcome: 'evaluated',
              reason: 'unknown-assignee',
              agentId: ticket.assigneeAgentId,
              ticketId: ticket.id,
              expectedAgentCount: 1,
              observedAgentCount: 0,
              elapsedMs: performance.now() - started,
            });
            throw new InvalidStoredDataError('Unknown ticket assignee');
          }
          keys.set(ticket.id, ticket.key);
          tickets.push(ticket);
        }
        const byId = new Map(tickets.map((ticket) => [ticket.id, ticket]));
        const activities = parseStored(z.array(TicketActivitySchema), activityRows, 'activities');
        const messages = parseStored(
          z.array(TicketMessageSchema.omit({ body: true })),
          messageRows,
          'message metadata',
        );
        const latest = latestActions(keys, activities, messages);
        const open = new Map<TicketId, TicketBlocker[]>();
        for (const blocker of parseStored(z.array(TicketBlockerSchema), blockerRows, 'blockers')) {
          if (blocker.status !== 'open' || blocker.companyId !== organization.companyId) continue;
          const list = open.get(blocker.ticketId) ?? [];
          list.push(blocker);
          open.set(blocker.ticketId, list);
        }
        const clarifications = new Map(
          parseStored(z.array(TicketClarificationSchema), clarificationRows, 'clarifications')
            .filter((item) => item.companyId === organization.companyId && item.status === 'open')
            .map((item) => [item.id, item]),
        );
        function waitFor(ticket: Ticket): AgentWait {
          if (ticket.state.status === 'in-review')
            return {
              ticket,
              kind: 'review',
              key: ticket.key,
              actor: ticket.state.reviewer,
              blockers: [],
            };
          const blockers = open.get(ticket.id) ?? [];
          const first = blockers.toSorted(
            (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt),
          )[0];
          if (!first && !ticket.escalationLink)
            throw new InvalidStoredDataError('Missing ticket blocker');
          if (
            first?.kind === 'question' &&
            first.questionTicketId &&
            !byId.has(first.questionTicketId)
          )
            throw new InvalidStoredDataError('Missing blocking question');
          if (first?.kind === 'clarification' && !clarifications.has(first.clarificationId))
            throw new InvalidStoredDataError('Missing blocking clarification');
          return {
            ticket,
            kind: first?.kind ?? 'clarification',
            key: first?.kind === 'question' ? (first.questionTicketKey ?? ticket.key) : ticket.key,
            actor: first
              ? resolveWaitingNextActor(ticket, blockers, byId, clarifications)
              : ticket.nextActor,
            blockers,
          };
        }
        const agents = new Map<AgentId, AgentStatus>();
        const decisions: NonNullable<DiagnosticFields['statusDecisions']> = [];
        for (const [id, summary] of summarizeWork(organization, tickets)) {
          const work = { ...summary, latest: latest.get(id), waits: summary.waiting.map(waitFor) };
          agents.set(id, work);
          const rows = statusDecisions(id, work);
          for (const row of rows) decisions.push(row);
          if (work.active > work.target) {
            for (const part of splitDecisionFields({
              ...fields,
              stage: 'capacity',
              level: 'warn',
              outcome: 'evaluated',
              reason: work.draining ? 'scale-draining' : 'manager-over-capacity',
              agentId: id,
              targetCapacity: work.target,
              activeCapacity: work.active,
              draining: work.draining,
              statusDecisions: rows.filter((row) => row.item === 'active'),
              elapsedMs: performance.now() - started,
            }))
              await log.record(part);
          }
        }
        for (const part of splitDecisionFields({
          ...fields,
          stage: 'order',
          outcome: 'evaluated',
          statusDecisions: decisions,
          elapsedMs: performance.now() - started,
        }))
          await log.record(part);
        await log.record({
          ...fields,
          stage: 'order',
          outcome: 'loaded',
          elapsedMs: performance.now() - started,
        });
        return { status: 'loaded', organization, agents };
      } catch (error) {
        const failure: StorageFailure = { operation: 'org-read', errorType: errorType(error) };
        await log.record({
          ...fields,
          level: 'error',
          outcome: 'failed',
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
          const reports = new Set(
            organization.agents.filter((a) => a.managerId === agentId).map((a) => a.id),
          );
          const rawTickets = (await tx.objectStore('tickets').getAll()).filter((raw) => {
            const { assigneeAgentId, state } = raw as {
              assigneeAgentId: AgentId;
              state?: { status?: unknown; reviewer?: Actor; resumeTo?: unknown };
            };
            return (
              (assigneeAgentId === agentId && state?.status !== 'done') ||
              (state?.status === 'in-review' &&
                state.reviewer?.kind === 'agent' &&
                state.reviewer.agentId === agentId) ||
              (state?.status === 'waiting' &&
                state.resumeTo === 'in-review' &&
                reports.has(assigneeAgentId))
            );
          });
          const tickets = parseStrictCompanyTickets(rawTickets, organization.companyId);
          fields.boardId = board.id;
          fields.prefix = board.prefix;
          const summary = summarizeWork(organization, tickets, agentId).get(agentId);
          if (!summary) throw new InvalidStoredDataError('Missing agent work');
          return { agent, summary };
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
        live.publish(fields.operationId);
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
          const [rawTickets, rawThreads, rawAllTickets] = await Promise.all([
            ticketsStore.index('by-board-number').getAll(range),
            ticketsStore.index('by-key').getAll(IDBKeyRange.bound(prefix, `${prefix}\uffff`)),
            ticketsStore.getAll(),
            transaction.done,
          ]);
          const tickets = parseStored(z.array(TicketSchema), rawTickets, 'board tickets').sort(
            compareTicketOrder,
          );
          const rawCrossBoardReviews = rawAllTickets.filter((raw) => {
            const candidate = raw as {
              companyId?: unknown;
              boardId?: unknown;
              state?: {
                status?: unknown;
                reviewPhase?: unknown;
                reviewer?: { kind?: unknown; agentId?: unknown };
              };
            };
            return (
              candidate.companyId === workspace.company.id &&
              candidate.boardId !== board.id &&
              candidate.state?.status === 'in-review' &&
              (candidate.state.reviewPhase === 'active' ||
                candidate.state.reviewPhase === 'queued') &&
              candidate.state.reviewer?.kind === 'agent' &&
              candidate.state.reviewer.agentId === board.ownerAgentId
            );
          });
          const activeCrossBoardReviews = parseStored(
            z.array(TicketSchema),
            rawCrossBoardReviews,
            'cross-board reviews',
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
            return {
              status: 'loaded',
              tickets,
              threads: [],
              ...(activeCrossBoardReviews.length > 0 ? { activeCrossBoardReviews } : {}),
              threadFailure,
            };
          }
          return {
            status: 'loaded',
            tickets,
            threads,
            ...(activeCrossBoardReviews.length > 0 ? { activeCrossBoardReviews } : {}),
          };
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

    submitTicketForReview(input) {
      return runHandoffAction(
        'ticket.submit',
        'ticket-submit',
        SubmitTicketInputSchema,
        input,
        submitRevisionTx,
      );
    },

    startTicketReview(input) {
      return runHandoffAction(
        'ticket.review',
        'ticket-review',
        StartReviewInputSchema,
        input,
        startReviewTx,
      );
    },

    decideTicketReview(input) {
      return runHandoffAction(
        'ticket.review',
        'ticket-review',
        ReviewDecisionInputSchema,
        input,
        decideReviewTx,
      );
    },

    async listReviews(actor) {
      const started = performance.now();
      const operationId = crypto.randomUUID();
      const fields: DiagnosticFields = {
        event: 'ticket.list',
        operationId,
        actor,
        stage: 'read',
        level: 'info',
        outcome: 'started',
        attempt: 1,
      };
      await log.record(fields);
      try {
        const tx = db.transaction(TICKET_LIST_STORES, 'readonly');
        const read = async (): Promise<ListReviewsResult> => {
          const workspace = await loadWorkspace(tx);
          if (!workspace) return { status: 'setup-required' };
          const { organization } = await readOrganization(tx, fields);
          const inbox = await listReviewsTx(tx, organization, actor);
          fields.inboxCounts = {
            active: inbox.active.length,
            queued: inbox.queued.length,
            paused: inbox.paused.length,
            pendingDispatches: inbox.pendingDispatches.length,
          };
          return { status: 'loaded', inbox };
        };
        const [result, completion] = await Promise.allSettled([read(), tx.done]);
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
          outcome: 'failed',
          attemptedOperation: failure.operation,
          errorType: failure.errorType,
          elapsedMs: performance.now() - started,
        });
        return { status: 'failed', failure };
      }
    },

    requestQuestionAssistance(input) {
      return runHandoffAction(
        'ticket.question',
        'ticket-question',
        QuestionRequestInputSchema,
        input,
        requestQuestionTx,
      );
    },

    dispatchAssistanceRequest(input) {
      return runHandoffAction(
        'ticket.question',
        'ticket-question',
        DispatchAssistanceInputSchema,
        input,
        dispatchAssistanceTx,
      );
    },

    createClarification(input) {
      return runHandoffAction(
        'ticket.clarification',
        'ticket-clarification',
        CreateClarificationInputSchema,
        input,
        createClarificationTx,
      );
    },

    advanceClarification(input) {
      return runHandoffAction(
        'ticket.clarification',
        'ticket-clarification',
        AdvanceClarificationInputSchema,
        input,
        advanceClarificationTx,
      );
    },

    resolveClarification(input) {
      return runHandoffAction(
        'ticket.clarification',
        'ticket-clarification',
        ResolveClarificationInputSchema,
        input,
        resolveClarificationTx,
      );
    },

    loadTicketDetail(ticketId, actor) {
      return loadDetailFromTicket((tickets) => tickets.get(ticketId), ticketId, actor);
    },

    loadTicketDetailByKey(rawKey, actor) {
      const parsedKey = TicketKeySchema.safeParse(rawKey);
      if (!parsedKey.success) {
        return Promise.resolve({ status: 'not-found' });
      }
      return loadDetailFromTicket(
        (tickets) => tickets.index('by-key').get(parsedKey.data),
        undefined,
        actor,
      );
    },

    recordTicketView(input) {
      void log.record({
        ...input,
        event: 'ticket.ui',
        level: 'info',
        outcome: 'evaluated',
        attempt: 1,
      });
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
      live.close();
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
