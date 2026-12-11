import { z } from 'zod';
import type { WorkspaceKind } from '../../workspace/database';
import type { CompanyId } from '../organization/company';
import { newOperationId, OperationIdSchema, type OperationId, type TicketId } from './ticket';

export interface ComposerDraft {
  body: string;
  operationId: OperationId;
}

const StoredDraftSchema = z.object({
  body: z.string(),
  operationId: OperationIdSchema,
});

type DraftStorageKey = `hive-draft:${WorkspaceKind}:${CompanyId}:${TicketId | 'new'}`;

export function draftStorageKey(
  workspace: WorkspaceKind,
  companyId: CompanyId,
  ticketId?: TicketId,
): DraftStorageKey {
  return `hive-draft:${workspace}:${companyId}:${ticketId ?? 'new'}`;
}

export function loadDraft(key: DraftStorageKey): ComposerDraft {
  try {
    const raw = window.localStorage.getItem(key);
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

export function saveDraft(key: DraftStorageKey, draft: ComposerDraft): void {
  try {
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
  key: DraftStorageKey,
  submitted: ComposerDraft,
): ComposerDraft {
  const next: ComposerDraft = { body: submitted.body, operationId: newOperationId() };
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === null) {
      saveDraft(key, next);
    } else {
      const parsed = StoredDraftSchema.safeParse(JSON.parse(raw));
      if (
        !parsed.success ||
        (parsed.data.operationId === submitted.operationId && parsed.data.body === submitted.body)
      ) {
        saveDraft(key, next);
      }
    }
  } catch {
    // Ignore storage errors and still rotate the in-memory operation ID.
  }
  return next;
}

export function clearDraft(key: DraftStorageKey, submitted?: ComposerDraft): ComposerDraft {
  try {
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
