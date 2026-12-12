import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { Agent, AgentId } from '../features/agents/agent';
import type { Company, CompanyId } from '../features/organization/company';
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

export const SCHEMA_VERSION = 2;

export type WorkspaceKind = 'owner' | 'sample';

export const DATABASE_NAMES: Readonly<Record<WorkspaceKind, string>> = {
  owner: 'hive-owner',
  sample: 'hive-sample',
};

export interface WorkspacePointer {
  companyId: CompanyId;
  rootAgentId: AgentId;
  boardId: BoardId;
  setupOperationId: string;
  createdAt: string;
}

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

export const TICKET_CLAIM_STORES = [
  'workspace',
  'companies',
  'agents',
  'boards',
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

export function openHiveDatabase(kind: WorkspaceKind, onClosed: () => void): Promise<HiveDb> {
  return openDB<HiveDatabase>(DATABASE_NAMES[kind], SCHEMA_VERSION, {
    upgrade(db, oldVersion) {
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
        tickets.createIndex('by-board-number', ['boardId', 'number'], { unique: true });
        tickets.createIndex('by-assignee-status', ['assigneeAgentId', 'state.status']);
        tickets.createIndex(
          'by-board-assignee-status-number',
          ['boardId', 'assigneeAgentId', 'state.status', 'number'],
          { unique: true },
        );
        const messages = db.createObjectStore('ticketMessages', { keyPath: 'id' });
        messages.createIndex('by-ticket-sequence', ['ticketId', 'sequence'], { unique: true });
        const activities = db.createObjectStore('ticketActivities', { keyPath: 'id' });
        activities.createIndex('by-ticket-sequence', ['ticketId', 'sequence'], { unique: true });
        db.createObjectStore('operations', { keyPath: 'operationId' });
      }
    },
    // Another tab is deleting or upgrading this database; closing lets it proceed.
    blocking(_currentVersion, _blockedVersion, event) {
      (event.target as IDBDatabase).close();
      onClosed();
    },
    terminated: onClosed,
  });
}
