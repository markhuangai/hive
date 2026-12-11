import { z } from 'zod';
import type { WorkspaceKind } from '../../workspace/database';
import { newOperationId, OperationIdSchema, type OperationId } from './ticket';

export interface ComposerDraft {
  body: string;
  operationId: OperationId;
}

const StoredDraftSchema = z.object({
  body: z.string(),
  operationId: OperationIdSchema,
});

function draftStorageKey(workspace: WorkspaceKind, scope: string): string {
  return `hive-draft:${workspace}:${scope}`;
}

export function loadDraft(workspace: WorkspaceKind, scope: string): ComposerDraft {
  try {
    const raw = window.localStorage.getItem(draftStorageKey(workspace, scope));
    if (raw !== null) {
      const parsed = StoredDraftSchema.safeParse(JSON.parse(raw));
      if (parsed.success) {
        return parsed.data;
      }
    }
  } catch {
    // Fall back to an in-memory draft when browser storage is unavailable or corrupted.
  }
  return { body: '', operationId: newOperationId() };
}

export function saveDraft(workspace: WorkspaceKind, scope: string, draft: ComposerDraft): void {
  try {
    const key = draftStorageKey(workspace, scope);
    if (draft.body.trim() === '') {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, JSON.stringify(draft));
    }
  } catch {
    // Ignore storage quota or privacy-mode errors for non-essential draft persistence.
  }
}

export function clearDraft(workspace: WorkspaceKind, scope: string): ComposerDraft {
  try {
    window.localStorage.removeItem(draftStorageKey(workspace, scope));
  } catch {
    // Ignore storage errors and still rotate the in-memory operation ID.
  }
  return { body: '', operationId: newOperationId() };
}
