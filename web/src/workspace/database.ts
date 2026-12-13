import {
  openDB,
  type DBSchema,
  type IDBPDatabase,
  type IDBPTransaction,
  type StoreNames,
} from 'idb';
import { z } from 'zod';
import { OrganizationSchema, validateOrganization } from '../features/organization/reporting';
import type { Agent, AgentId } from '../features/agents/agent';
import { CompanySchema, type Company, type CompanyId } from '../features/organization/company';
import type { Board, BoardId, IssuedPrefix, TicketPrefix } from '../features/tickets/board';
import {
  TicketSchema,
  TicketActivitySchema,
  RecordedOperationSchema,
} from '../features/tickets/ticket';
import type {
  ActivityId,
  AssistanceRequest,
  AssistanceRequestId,
  BlockerId,
  ClarificationId,
  DeliveredAnswer,
  DeliveryId,
  MessageId,
  OperationId,
  RecordedOperation,
  RevisionId,
  Ticket,
  TicketActivity,
  TicketBlocker,
  TicketClarification,
  TicketCounter,
  TicketId,
  TicketKey,
  TicketMessage,
  TicketRevision,
  TicketStatus,
} from '../features/tickets/ticket';
import type { DiagnosticCounters, DiagnosticEventInput } from './diagnostics';

export const SCHEMA_VERSION = 6;

export type WorkspaceKind = 'owner' | 'sample';

export const DATABASE_NAMES: Readonly<Record<WorkspaceKind, string>> = {
  owner: 'hive-owner',
  sample: 'hive-sample',
};

export const WorkspacePointerSchema = OrganizationSchema.pick({
  companyId: true,
  rootAgentId: true,
  boardId: true,
  orgRevision: true,
}).extend({
  setupOperationId: z.string().min(1),
  createdAt: z.iso.datetime(),
});
export type WorkspacePointer = z.infer<typeof WorkspacePointerSchema>;

export const WORKSPACE_KEY = 'current';
export const COUNTERS_KEY = 'counters';

export interface HiveDatabase extends DBSchema {
  workspace: { key: typeof WORKSPACE_KEY; value: WorkspacePointer };
  companies: { key: CompanyId; value: Company };
  agents: { key: AgentId; value: Agent };
  boards: { key: BoardId; value: Board };
  prefixes: { key: TicketPrefix; value: IssuedPrefix };
  diagnostics: { key: number; value: DiagnosticEventInput & { sequence?: number } };
  diagnosticCounters: { key: typeof COUNTERS_KEY; value: DiagnosticCounters };
  ticketCounters: { key: BoardId; value: TicketCounter };
  tickets: {
    key: TicketId;
    value: Ticket;
    indexes: {
      'by-key': TicketKey;
      'by-board-number': [BoardId, number];
      'by-assignee-status': [AgentId, TicketStatus];
      'by-board-assignee-status-number': [BoardId, AgentId, TicketStatus, number];
    };
  };
  ticketMessages: {
    key: MessageId;
    value: TicketMessage;
    indexes: {
      'by-ticket-sequence': [TicketId, number];
    };
  };
  ticketActivities: {
    key: ActivityId;
    value: TicketActivity;
    indexes: {
      'by-ticket-sequence': [TicketId, number];
    };
  };
  operations: {
    key: OperationId;
    value: RecordedOperation;
  };
  ticketRevisions: {
    key: RevisionId;
    value: TicketRevision;
    indexes: {
      'by-ticket': TicketId;
      'by-ticket-revision': [TicketId, number];
    };
  };
  ticketBlockers: {
    key: BlockerId;
    value: TicketBlocker;
    indexes: {
      'by-ticket': TicketId;
    };
  };
  assistanceRequests: {
    key: AssistanceRequestId;
    value: AssistanceRequest;
    indexes: {
      'by-origin-ticket': TicketId;
      'by-routing-manager': AgentId;
    };
  };
  ticketDeliveries: {
    key: DeliveryId;
    value: DeliveredAnswer;
    indexes: {
      'by-question-ticket': TicketId;
      'by-origin-ticket': TicketId;
    };
  };
  ticketClarifications: {
    key: ClarificationId;
    value: TicketClarification;
    indexes: {
      'by-ticket': TicketId;
    };
  };
}

export type HiveDb = IDBPDatabase<HiveDatabase>;

export const SETUP_STORES = ['workspace', 'companies', 'agents', 'boards', 'prefixes'] as const;

export const ORGANIZATION_EDIT_STORES = [
  ...SETUP_STORES,
  'tickets',
  'ticketRevisions',
  'ticketActivities',
  'ticketBlockers',
  'assistanceRequests',
  'ticketClarifications',
] as const;

export const TICKET_CREATE_STORES = [
  ...SETUP_STORES,
  'ticketCounters',
  'tickets',
  'ticketMessages',
  'ticketActivities',
  'operations',
] as const;

export const TICKET_ACTION_STORES = [
  ...SETUP_STORES,
  'tickets',
  'ticketActivities',
  'ticketBlockers',
  'ticketClarifications',
  'operations',
] as const;

export const TICKET_HANDOFF_STORES = [
  ...SETUP_STORES,
  'ticketCounters',
  'tickets',
  'ticketMessages',
  'ticketActivities',
  'ticketRevisions',
  'ticketBlockers',
  'assistanceRequests',
  'ticketDeliveries',
  'ticketClarifications',
  'operations',
] as const;

export const TICKET_MESSAGE_STORES = [
  'workspace',
  'companies',
  'agents',
  'boards',
  'tickets',
  'ticketMessages',
  'ticketBlockers',
  'ticketClarifications',
  'operations',
] as const;

export const TICKET_LIST_STORES = [
  'prefixes',
  'workspace',
  'companies',
  'agents',
  'boards',
  'tickets',
  'ticketRevisions',
  'ticketBlockers',
  'assistanceRequests',
  'ticketClarifications',
] as const;

export const TICKET_DETAIL_STORES = [
  'workspace',
  'companies',
  'agents',
  'boards',
  'prefixes',
  'tickets',
  'ticketMessages',
  'ticketActivities',
  'ticketRevisions',
  'ticketBlockers',
  'assistanceRequests',
  'ticketDeliveries',
  'ticketClarifications',
] as const;

async function upgradeOrganization(
  tx: IDBPTransaction<HiveDatabase, StoreNames<HiveDatabase>[], 'versionchange'>,
) {
  const [saved, companies, agents, boards, prefixes] = await Promise.all([
    tx.objectStore('workspace').get(WORKSPACE_KEY),
    tx.objectStore('companies').getAll(),
    tx.objectStore('agents').getAll(),
    tx.objectStore('boards').getAll(),
    tx.objectStore('prefixes').getAll(),
  ]);
  if (
    saved === undefined &&
    !companies.length &&
    !agents.length &&
    !boards.length &&
    !prefixes.length
  )
    return;
  const pointer = WorkspacePointerSchema.parse({ ...saved, orgRevision: 0 });
  const company = CompanySchema.parse(companies[0]);
  const org = OrganizationSchema.parse({
    ...pointer,
    agents: agents.map((agent) => ({ ...agent, kind: 'manager', role: '', responsibilities: '' })),
    boards: boards.map((board) => ({ ...board, teamName: company.name })),
    prefixes,
  });
  if (
    companies.length !== 1 ||
    company.id !== pointer.companyId ||
    agents.length !== 1 ||
    boards.length !== 1 ||
    validateOrganization(org)
  ) {
    throw new Error('Inconsistent legacy workspace');
  }
  await Promise.all([
    tx.objectStore('workspace').put(pointer, WORKSPACE_KEY),
    ...org.agents.map((agent) => tx.objectStore('agents').put(agent)),
    ...org.boards.map((board) => tx.objectStore('boards').put(board)),
  ]);
}

export function openHiveDatabase(kind: WorkspaceKind, onClosed: () => void): Promise<HiveDb> {
  let upgradeFailure: unknown;
  return openDB<HiveDatabase>(DATABASE_NAMES[kind], SCHEMA_VERSION, {
    upgrade(db, oldVersion, _newVersion, transaction) {
      if (oldVersion < 1) {
        db.createObjectStore('workspace');
        db.createObjectStore('companies', { keyPath: 'id' });
        db.createObjectStore('agents', { keyPath: 'id' });
        db.createObjectStore('boards', { keyPath: 'id' });
        db.createObjectStore('prefixes', { keyPath: 'prefix' });
        db.createObjectStore('diagnostics', { keyPath: 'sequence', autoIncrement: true });
        db.createObjectStore('diagnosticCounters');
      }
      if (oldVersion < 2) {
        db.createObjectStore('ticketCounters', { keyPath: 'boardId' });
        const tickets = db.createObjectStore('tickets', { keyPath: 'id' });
        tickets.createIndex('by-key', 'key', { unique: true });
        tickets.createIndex('by-assignee-status', ['assigneeAgentId', 'state.status']);
        const messages = db.createObjectStore('ticketMessages', { keyPath: 'id' });
        messages.createIndex('by-ticket-sequence', ['ticketId', 'sequence'], { unique: true });
        const activities = db.createObjectStore('ticketActivities', { keyPath: 'id' });
        activities.createIndex('by-ticket-sequence', ['ticketId', 'sequence'], { unique: true });
        db.createObjectStore('operations', { keyPath: 'operationId' });
      }
      if (oldVersion < 4) {
        const tickets = transaction.objectStore('tickets');
        // Numbers are unique within the issuing prefix, not the destination board.
        if (oldVersion >= 2) {
          tickets.deleteIndex('by-board-number');
          tickets.deleteIndex('by-board-assignee-status-number');
        }
        tickets.createIndex('by-board-number', ['boardId', 'number']);
        tickets.createIndex('by-board-assignee-status-number', [
          'boardId',
          'assigneeAgentId',
          'state.status',
          'number',
        ]);
      }
      if (oldVersion < 6) {
        if (!db.objectStoreNames.contains('ticketRevisions')) {
          const revisions = db.createObjectStore('ticketRevisions', { keyPath: 'id' });
          revisions.createIndex('by-ticket', 'ticketId');
          revisions.createIndex('by-ticket-revision', ['ticketId', 'revision'], { unique: true });
        }
        if (!db.objectStoreNames.contains('ticketBlockers')) {
          const blockers = db.createObjectStore('ticketBlockers', { keyPath: 'id' });
          blockers.createIndex('by-ticket', 'ticketId');
        }
        if (!db.objectStoreNames.contains('assistanceRequests')) {
          const assistance = db.createObjectStore('assistanceRequests', { keyPath: 'id' });
          assistance.createIndex('by-origin-ticket', 'originTicketId');
          assistance.createIndex('by-routing-manager', 'routingManagerId');
        }
        if (!db.objectStoreNames.contains('ticketDeliveries')) {
          const deliveries = db.createObjectStore('ticketDeliveries', { keyPath: 'id' });
          deliveries.createIndex('by-question-ticket', 'questionTicketId', { unique: true });
          deliveries.createIndex('by-origin-ticket', 'originTicketId');
        }
        if (!db.objectStoreNames.contains('ticketClarifications')) {
          const clarifications = db.createObjectStore('ticketClarifications', { keyPath: 'id' });
          clarifications.createIndex('by-ticket', 'ticketId');
        }
      }
      if (oldVersion > 0 && oldVersion < 5) {
        void transaction.done.catch((error: unknown) => {
          upgradeFailure ??= error;
        });
        void (async () => {
          if (oldVersion < 3) await upgradeOrganization(transaction);
          const tickets = transaction.objectStore('tickets');
          for (const raw of await tickets.getAll()) {
            const legacy = z
              .object({
                id: z.string(),
                createdAt: z.iso.datetime(),
                activityCount: z.number().int().positive(),
                state: z.object({
                  status: z.enum(['todo', 'in-progress']),
                  claimedAt: z.iso.datetime().optional(),
                  claimedByAgentId: z.string().optional(),
                }),
              })
              .parse(raw);
            let state: unknown = legacy.state;
            if (legacy.state.status === 'in-progress') {
              const activity = TicketActivitySchema.parse(
                await transaction
                  .objectStore('ticketActivities')
                  .index('by-ticket-sequence')
                  .get([raw.id, legacy.activityCount]),
              );
              if (
                activity.kind !== 'ticket-claimed' ||
                activity.ticketId !== legacy.id ||
                activity.actor.agentId !== raw.assigneeAgentId ||
                activity.actor.agentId !== legacy.state.claimedByAgentId ||
                activity.at !== legacy.state.claimedAt
              )
                throw new Error('Inconsistent legacy claim');
              const receipt = RecordedOperationSchema.parse(
                await transaction.objectStore('operations').get(activity.operationId),
              );
              if (
                receipt.kind !== 'ticket.claim' ||
                receipt.ticketId !== legacy.id ||
                receipt.activityId !== activity.id ||
                receipt.recordedAt !== activity.at
              )
                throw new Error('Inconsistent legacy claim receipt');
              state = { ...legacy.state, executionAttemptId: activity.id };
            }
            const ticket = TicketSchema.parse({ ...raw, originalReadyAt: legacy.createdAt, state });
            await tickets.put(ticket);
          }
        })().catch((error: unknown) => {
          upgradeFailure = Object.assign(
            error instanceof DOMException
              ? error
              : new DOMException('Invalid legacy workspace', 'InvalidStoredData'),
            { stage: 'upgrade' },
          );
          if (!transaction.error) transaction.abort();
        });
      }
    },
    // Another tab is deleting or upgrading this database; closing lets it proceed.
    blocking(_currentVersion, _blockedVersion, event) {
      (event.target as IDBDatabase).close();
      onClosed();
    },
    terminated: onClosed,
  }).catch((error: unknown) => {
    throw upgradeFailure ?? error;
  });
}
