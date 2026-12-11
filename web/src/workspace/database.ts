import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { Agent, AgentId } from '../features/agents/agent';
import type { Company, CompanyId } from '../features/organization/company';
import type { Board, BoardId, IssuedPrefix, TicketPrefix } from '../features/tickets/board';
import type { DiagnosticCounters, DiagnosticEventInput } from './diagnostics';

export const SCHEMA_VERSION = 1;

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
}

export type HiveDb = IDBPDatabase<HiveDatabase>;

export const SETUP_STORES = ['workspace', 'companies', 'agents', 'boards', 'prefixes'] as const;

export function openHiveDatabase(kind: WorkspaceKind, onClosed: () => void): Promise<HiveDb> {
  return openDB<HiveDatabase>(DATABASE_NAMES[kind], SCHEMA_VERSION, {
    upgrade(db) {
      db.createObjectStore('workspace');
      db.createObjectStore('companies', { keyPath: 'id' });
      db.createObjectStore('agents', { keyPath: 'id' });
      db.createObjectStore('boards', { keyPath: 'id' });
      db.createObjectStore('prefixes', { keyPath: 'prefix' });
      db.createObjectStore('diagnostics', { keyPath: 'sequence', autoIncrement: true });
      db.createObjectStore('diagnosticCounters');
    },
    // Another tab is deleting or upgrading this database; closing lets it proceed.
    blocking(_currentVersion, _blockedVersion, event) {
      (event.target as IDBDatabase).close();
      onClosed();
    },
    terminated: onClosed,
  });
}
