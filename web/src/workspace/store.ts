import type { IDBPTransaction } from 'idb';
import { z } from 'zod';
import { AgentSchema, newAgentId, type Agent } from '../features/agents/agent';
import { CompanySchema, newCompanyId, type Company } from '../features/organization/company';
import {
  BoardSchema,
  deriveTicketPrefix,
  newBoardId,
  type Board,
  type IssuedPrefix,
} from '../features/tickets/board';
import {
  SETUP_STORES,
  WORKSPACE_KEY,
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

export interface WorkspaceStore {
  readonly kind: WorkspaceKind;
  setUp(input: SetupInput): Promise<SetupResult>;
  reopen(): Promise<ReopenResult>;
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

const StoredWorkspaceSchema = z
  .object({ company: CompanySchema, rootAgent: AgentSchema, board: BoardSchema })
  .refine(
    ({ company, rootAgent, board }) =>
      rootAgent.companyId === company.id &&
      rootAgent.managerId === null &&
      board.companyId === company.id &&
      board.ownerAgentId === rootAgent.id,
  );

type SetupTransaction<Mode extends IDBTransactionMode> = IDBPTransaction<
  HiveDatabase,
  typeof SETUP_STORES,
  Mode
>;

async function loadWorkspace<Mode extends IDBTransactionMode>(
  transaction: SetupTransaction<Mode>,
): Promise<Workspace | null> {
  const pointer = await transaction.objectStore('workspace').get(WORKSPACE_KEY);
  if (!pointer) {
    return null;
  }
  const [company, rootAgent, board] = await Promise.all([
    transaction.objectStore('companies').get(pointer.companyId),
    transaction.objectStore('agents').get(pointer.rootAgentId),
    transaction.objectStore('boards').get(pointer.boardId),
  ]);
  const parsed = StoredWorkspaceSchema.safeParse({ company, rootAgent, board });
  if (!parsed.success || parsed.data.company.id !== pointer.companyId) {
    throw new InvalidStoredDataError('Stored workspace records are missing or inconsistent');
  }
  return parsed.data;
}

function workspaceFields(workspace: Workspace) {
  return {
    companyId: workspace.company.id,
    rootAgentId: workspace.rootAgent.id,
    boardId: workspace.board.id,
    prefix: workspace.board.prefix,
  };
}

function createWorkspaceStore(
  kind: WorkspaceKind,
  db: HiveDb,
  log: DiagnosticLog,
  listeners: Set<() => void>,
): WorkspaceStore {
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
        managerId: null,
        createdAt,
      };
      const board: Board = {
        id: newBoardId(),
        companyId: company.id,
        ownerAgentId: rootAgent.id,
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
