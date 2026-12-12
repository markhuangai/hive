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
import type {
  ActivityId,
  MessageId,
  OperationId,
  RecordedOperation,
  Ticket,
  TicketActivity,
  TicketCounter,
  TicketId,
  TicketKey,
  TicketMessage,
  TicketStatus,
} from '../features/tickets/ticket';
import type { DiagnosticCounters, DiagnosticEventInput } from './diagnostics';

export const SCHEMA_VERSION = 4;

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
}

export type HiveDb = IDBPDatabase<HiveDatabase>;

export const SETUP_STORES = ['workspace', 'companies', 'agents', 'boards', 'prefixes'] as const;

export const TICKET_CREATE_STORES = [
  'workspace',
  'companies',
  'agents',
  'boards',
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
  'operations',
] as const;

export const TICKET_MESSAGE_STORES = [
  'workspace',
  'companies',
  'agents',
  'boards',
  'tickets',
  'ticketMessages',
  'operations',
] as const;

export const TICKET_LIST_STORES = [
  'workspace',
  'companies',
  'agents',
  'boards',
  'tickets',
] as const;

export const TICKET_DETAIL_STORES = ['tickets', 'ticketMessages', 'ticketActivities'] as const;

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
      if (oldVersion > 0 && oldVersion < 3) {
        // idb does not await the upgrade callback; a rejected validation must abort the upgrade.
        void transaction.done.catch((error: unknown) => {
          upgradeFailure ??= error;
        });
        void upgradeOrganization(transaction).catch((error: unknown) => {
          upgradeFailure =
            error instanceof DOMException
              ? error
              : new DOMException('Invalid legacy workspace', 'InvalidStoredData');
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
