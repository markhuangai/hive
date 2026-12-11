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

export function rotateDraftOperationId(
  workspace: WorkspaceKind,
  scope: string,
  submitted: ComposerDraft,
): ComposerDraft {
  const next: ComposerDraft = { body: submitted.body, operationId: newOperationId() };
  try {
    const key = draftStorageKey(workspace, scope);
    const raw = window.localStorage.getItem(key);
    if (raw === null) {
      saveDraft(workspace, scope, next);
    } else {
      const parsed = StoredDraftSchema.safeParse(JSON.parse(raw));
      if (
        !parsed.success ||
        (parsed.data.operationId === submitted.operationId && parsed.data.body === submitted.body)
      ) {
        saveDraft(workspace, scope, next);
      }
    }
  } catch {
    // Ignore storage errors and still rotate the in-memory operation ID.
  }
  return next;
}

export function clearDraft(
  workspace: WorkspaceKind,
  scope: string,
  submitted?: ComposerDraft,
): ComposerDraft {
  try {
    const key = draftStorageKey(workspace, scope);
    if (submitted === undefined) {
      window.localStorage.removeItem(key);
    } else {
      const raw = window.localStorage.getItem(key);
      if (raw !== null) {
        const parsed = StoredDraftSchema.safeParse(JSON.parse(raw));
        if (
          parsed.success &&
          parsed.data.operationId === submitted.operationId &&
          parsed.data.body === submitted.body
        ) {
          window.localStorage.removeItem(key);
        }
      }
    }
  } catch {
    // Ignore storage errors and still rotate the in-memory operation ID.
  }
  return { body: '', operationId: newOperationId() };
}
