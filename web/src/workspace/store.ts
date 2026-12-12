import type { IDBPObjectStore, IDBPTransaction, StoreNames } from 'idb';
import { z } from 'zod';
import { AgentSchema, newAgentId, type Agent } from '../features/agents/agent';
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
  deriveTicketPrefix,
  newBoardId,
  type Board,
  type BoardId,
  type IssuedPrefix,
} from '../features/tickets/board';
import {
  formatTicketKey,
  newActivityId,
  newMessageId,
  newTicketId,
  RecordedOperationSchema,
  TicketActivitySchema,
  TicketCounterSchema,
  TicketKeySchema,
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
  TICKET_CLAIM_STORES,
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

export interface ClaimRootTicketInput {
  operationId: OperationId;
  ticketId?: TicketId;
}

export type ClaimTicketResult =
  | { status: 'claimed'; ticket: Ticket; activity: TicketActivity }
  | { status: 'replayed'; ticket: Ticket; activity: TicketActivity }
  | {
      status: 'rejected';
      reason: 'active-slot-occupied';
      activeTicketId: TicketId;
      activeTicketKey: TicketKey;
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
  | { status: 'loaded'; tickets: Ticket[] }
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
  claimRootTicket(input: ClaimRootTicketInput): Promise<ClaimTicketResult>;
  appendTicketMessage(input: AppendTicketMessageInput): Promise<AppendMessageResult>;
  loadOrganization(): Promise<OrganizationRead>;
  saveOrganization(input: OrganizationInput): Promise<OrganizationResult>;
  listBoardTickets(boardId?: BoardId): Promise<ListTicketsResult>;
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
  tx: IDBPTransaction<HiveDatabase, typeof SETUP_STORES, 'readonly' | 'readwrite'>,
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
  tx: IDBPTransaction<HiveDatabase, typeof SETUP_STORES, 'readwrite'>,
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

function createWorkspaceStore(
  kind: WorkspaceKind,
  db: HiveDb,
  log: DiagnosticLog,
  listeners: Set<() => void>,
): WorkspaceStore {
  async function loadDetailFromTicket(
    lookup: (
      tickets: IDBPObjectStore<HiveDatabase, typeof TICKET_DETAIL_STORES, 'tickets'>,
    ) => Promise<Ticket | undefined>,
    fallbackTicketId?: TicketId,
  ): Promise<TicketDetailResult> {
    const operationId = crypto.randomUUID();
    try {
      const transaction = db.transaction(TICKET_DETAIL_STORES, 'readonly');
      const rawTicket = await lookup(transaction.objectStore('tickets'));
      if (!rawTicket) {
        await transaction.done;
        return { status: 'not-found' };
      }
      const ticket = parseStored(TicketSchema, rawTicket, 'ticket');
      const range = IDBKeyRange.bound([ticket.id, 1], [ticket.id, Number.MAX_SAFE_INTEGER]);
      const [rawMessages, rawActivities] = await Promise.all([
        transaction.objectStore('ticketMessages').index('by-ticket-sequence').getAll(range),
        transaction.objectStore('ticketActivities').index('by-ticket-sequence').getAll(range),
        transaction.done,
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
        throw new InvalidStoredDataError('Stored ticket detail counts or opening message mismatch');
      }
      assertContiguousSequences(messages, 'ticket messages');
      assertContiguousSequences(activities, 'ticket activities');
      return { status: 'loaded', detail: { ticket, messages, activities } };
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
        workspace = await loadWorkspace(transaction);
        await transaction.done;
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

    async claimRootTicket(input) {
      try {
        const transaction = db.transaction(TICKET_CLAIM_STORES, 'readwrite');
        const rawOperation = await transaction.objectStore('operations').get(input.operationId);
        if (rawOperation !== undefined) {
          const existingOp = parseStored(RecordedOperationSchema, rawOperation, 'operation');
          if (
            existingOp.kind !== 'ticket.claim' ||
            (input.ticketId !== undefined && existingOp.ticketId !== input.ticketId)
          ) {
            await transaction.done;
            await log.record({
              level: 'warn',
              event: 'ticket.claim',
              operationId: input.operationId,
              outcome: 'rejected',
              reason: 'operation-id-conflict',
              ...(input.ticketId !== undefined ? { ticketId: input.ticketId } : {}),
            });
            return { status: 'rejected', reason: 'operation-id-conflict' };
          }
          const [rawTicket, rawActivity] = await Promise.all([
            transaction.objectStore('tickets').get(existingOp.ticketId),
            transaction.objectStore('ticketActivities').get(existingOp.activityId),
            transaction.done,
          ]);
          const ticket = parseStored(TicketSchema, rawTicket, 'ticket');
          const activity = parseStored(TicketActivitySchema, rawActivity, 'ticket activity');
          await log.record({
            level: 'warn',
            event: 'ticket.claim',
            operationId: input.operationId,
            actor: activity.actor,
            ticketId: ticket.id,
            ticketKey: ticket.key,
            activitySequence: activity.sequence,
            state: ticket.state.status,
            outcome: 'replayed',
            reason: 'duplicate-operation',
          });
          return { status: 'replayed', ticket, activity };
        }

        const workspace = await loadWorkspace(transaction);
        if (!workspace) {
          await transaction.done;
          await log.record({
            level: 'warn',
            event: 'ticket.claim',
            operationId: input.operationId,
            outcome: 'rejected',
            reason: 'workspace-not-set-up',
            ...(input.ticketId !== undefined ? { ticketId: input.ticketId } : {}),
          });
          return { status: 'rejected', reason: 'workspace-not-set-up' };
        }

        const rootActor: AgentActor = { kind: 'agent', agentId: workspace.rootAgent.id };
        const ticketsStore = transaction.objectStore('tickets');
        const rawActive = await ticketsStore
          .index('by-assignee-status')
          .getAll([workspace.rootAgent.id, 'in-progress']);
        const activeTickets = parseStored(z.array(TicketSchema), rawActive, 'active tickets');
        if (activeTickets.length > 1) {
          throw new InvalidStoredDataError('Multiple active tickets found for root agent');
        }
        const active = activeTickets[0];
        if (active !== undefined) {
          await transaction.done;
          await log.record({
            level: 'warn',
            event: 'ticket.claim',
            operationId: input.operationId,
            actor: rootActor,
            activeTicketId: active.id,
            outcome: 'rejected',
            reason: 'active-slot-occupied',
            ...(input.ticketId !== undefined ? { ticketId: input.ticketId } : {}),
          });
          return {
            status: 'rejected',
            reason: 'active-slot-occupied',
            activeTicketId: active.id,
            activeTicketKey: active.key,
          };
        }

        const todoRange = IDBKeyRange.bound(
          [workspace.board.id, workspace.rootAgent.id, 'todo', 1],
          [workspace.board.id, workspace.rootAgent.id, 'todo', Number.MAX_SAFE_INTEGER],
        );
        const oldestCursor = await ticketsStore
          .index('by-board-assignee-status-number')
          .openCursor(todoRange);
        if (!oldestCursor) {
          const targetExists =
            input.ticketId !== undefined && (await ticketsStore.get(input.ticketId)) !== undefined;
          const reason =
            input.ticketId !== undefined && !targetExists
              ? 'ticket-not-found'
              : 'no-eligible-ticket';
          await transaction.done;
          await log.record({
            level: 'warn',
            event: 'ticket.claim',
            operationId: input.operationId,
            actor: rootActor,
            outcome: 'rejected',
            reason,
            ...(input.ticketId !== undefined ? { ticketId: input.ticketId } : {}),
          });
          return { status: 'rejected', reason };
        }

        const oldest = parseStored(TicketSchema, oldestCursor.value, 'oldest eligible ticket');
        if (input.ticketId !== undefined && input.ticketId !== oldest.id) {
          const target = await ticketsStore.get(input.ticketId);
          await transaction.done;
          if (!target) {
            await log.record({
              level: 'warn',
              event: 'ticket.claim',
              operationId: input.operationId,
              actor: rootActor,
              ticketId: input.ticketId,
              outcome: 'rejected',
              reason: 'ticket-not-found',
            });
            return { status: 'rejected', reason: 'ticket-not-found' };
          }
          await log.record({
            level: 'warn',
            event: 'ticket.claim',
            operationId: input.operationId,
            actor: rootActor,
            ticketId: input.ticketId,
            eligibleTicketId: oldest.id,
            outcome: 'rejected',
            reason: 'not-oldest-eligible-ticket',
          });
          return {
            status: 'rejected',
            reason: 'not-oldest-eligible-ticket',
            eligibleTicketId: oldest.id,
            eligibleTicketKey: oldest.key,
          };
        }

        const claimedAt = new Date().toISOString();
        const nextActivitySequence = oldest.activityCount + 1;
        const updatedTicket: Ticket = {
          ...oldest,
          state: {
            status: 'in-progress',
            claimedAt,
            claimedByAgentId: workspace.rootAgent.id,
          },
          activityCount: nextActivitySequence,
          updatedAt: claimedAt,
        };
        const activity: TicketActivity = {
          id: newActivityId(),
          ticketId: updatedTicket.id,
          sequence: nextActivitySequence,
          at: claimedAt,
          operationId: input.operationId,
          kind: 'ticket-claimed',
          actor: rootActor,
          fromStatus: 'todo',
          toStatus: 'in-progress',
        };
        const recordedOp: RecordedOperation = {
          kind: 'ticket.claim',
          operationId: input.operationId,
          ticketId: updatedTicket.id,
          activityId: activity.id,
          recordedAt: claimedAt,
        };

        await Promise.all([
          ticketsStore.put(updatedTicket),
          transaction.objectStore('ticketActivities').add(activity),
          transaction.objectStore('operations').add(recordedOp),
          transaction.done,
        ]);

        await log.record({
          level: 'info',
          event: 'ticket.claim',
          operationId: input.operationId,
          actor: rootActor,
          ticketId: updatedTicket.id,
          ticketKey: updatedTicket.key,
          activitySequence: activity.sequence,
          state: updatedTicket.state.status,
          outcome: 'claimed',
        });
        return { status: 'claimed', ticket: updatedTicket, activity };
      } catch (error) {
        const failure: StorageFailure = { operation: 'ticket-claim', errorType: errorType(error) };
        await log.record({
          level: 'error',
          event: 'ticket.claim',
          operationId: input.operationId,
          outcome: 'failed',
          attemptedOperation: failure.operation,
          errorType: failure.errorType,
          ...(input.ticketId !== undefined ? { ticketId: input.ticketId } : {}),
        });
        return { status: 'failed', failure };
      }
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
          if (input.actor.agentId !== ticket.assigneeAgentId) {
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
        const tx = db.transaction(SETUP_STORES, 'readwrite');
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
        await log.record({ ...fields, ...result.committed, outcome: 'saved' });
        return { status: 'saved', organization: result.organization };
      } catch (error) {
        const failure: StorageFailure = { operation: 'org-save', errorType: errorType(error) };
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

    async listBoardTickets(boardId) {
      const operationId = crypto.randomUUID();
      try {
        const transaction = db.transaction(TICKET_LIST_STORES, 'readonly');
        const workspace = await loadWorkspace(transaction);
        if (!workspace) {
          await transaction.done;
          return { status: 'setup-required' };
        }
        const board =
          boardId === undefined || boardId === workspace.board.id
            ? workspace.board
            : parseStored(
                BoardSchema,
                await transaction.objectStore('boards').get(boardId),
                'team board',
              );
        if (board.companyId !== workspace.company.id)
          throw new InvalidStoredDataError('Foreign board');
        const range = IDBKeyRange.bound([board.id, 1], [board.id, Number.MAX_SAFE_INTEGER]);
        const rawTickets = await transaction
          .objectStore('tickets')
          .index('by-board-number')
          .getAll(range);
        await transaction.done;
        const tickets = parseStored(z.array(TicketSchema), rawTickets, 'board tickets');
        const activeCount = tickets.filter(
          (ticket) =>
            ticket.assigneeAgentId === workspace.rootAgent.id &&
            ticket.state.status === 'in-progress',
        ).length;
        if (
          tickets.some(
            (ticket) => ticket.companyId !== workspace.company.id || ticket.boardId !== board.id,
          )
        )
          throw new InvalidStoredDataError('Foreign ticket');
        if (board.id === workspace.board.id && activeCount > 1) {
          throw new InvalidStoredDataError('Multiple active tickets stored on root board');
        }
        return { status: 'loaded', tickets };
      } catch (error) {
        const failure: StorageFailure = { operation: 'ticket-list', errorType: errorType(error) };
        await log.record({
          level: 'error',
          event: 'ticket.list',
          ...(boardId ? { boardId } : {}),
          operationId,
          outcome: 'failed',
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
