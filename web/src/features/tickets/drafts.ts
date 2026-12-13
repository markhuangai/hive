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

type DraftStorageKey =
  | `hive-draft:${WorkspaceKind}:${CompanyId}:${TicketId | 'new'}`
  | `hive-draft:${WorkspaceKind}:${CompanyId}:${TicketId}:child:${string}`;

export function childDraftStorageKey(
  workspace: WorkspaceKind,
  companyId: CompanyId,
  ticketId: TicketId,
  actorId: string,
): DraftStorageKey {
  return `hive-draft:${workspace}:${companyId}:${ticketId}:child:${actorId}`;
}

export function draftStorageKey(
  workspace: WorkspaceKind,
  companyId: CompanyId,
  ticketId?: TicketId,
): DraftStorageKey {
  return `hive-draft:${workspace}:${companyId}:${ticketId ?? 'new'}`;
}

// A failed write belongs to this tab. Remember what it replaced so a later send
// can clear an older saved version without removing a different tab's newer edit.
const memoryDrafts = new Map<
  DraftStorageKey,
  { draft: ComposerDraft | null; previous: ComposerDraft | undefined }
>();

function parseDraft(raw: string | null): ComposerDraft | null {
  if (raw === null) return null;
  try {
    const parsed = StoredDraftSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function sameDraft(draft: ComposerDraft | null | undefined, submitted: ComposerDraft): boolean {
  return draft?.operationId === submitted.operationId && draft.body === submitted.body;
}

function emptyDraft(): ComposerDraft {
  return { body: '', operationId: newOperationId() };
}

export function loadDraft(key: DraftStorageKey): ComposerDraft {
  const pending = memoryDrafts.get(key);
  if (pending) return pending.draft ?? emptyDraft();
  try {
    return parseDraft(window.localStorage.getItem(key)) ?? emptyDraft();
  } catch {
    return emptyDraft();
  }
}

function writeDraft(
  key: DraftStorageKey,
  draft: ComposerDraft | null,
  previous: ComposerDraft | undefined,
  mode: 'edit' | 'if-unchanged' | 'replace-if-unchanged',
): boolean {
  const pending = memoryDrafts.get(key);
  const fallback = { draft, previous: pending ? pending.previous : previous };
  try {
    if (mode !== 'edit' && previous) {
      if (pending && !sameDraft(pending.draft, previous)) return false;
      const stored = parseDraft(window.localStorage.getItem(key));
      if (
        (stored && !sameDraft(stored, previous) && !sameDraft(pending?.previous, stored)) ||
        (mode === 'replace-if-unchanged' && !stored && !pending)
      ) {
        if (mode === 'if-unchanged') {
          if (draft) memoryDrafts.set(key, fallback);
          else memoryDrafts.delete(key);
        }
        return false;
      }
    }
    if (draft && draft.body.trim() !== '') {
      window.localStorage.setItem(key, JSON.stringify(draft));
    } else {
      window.localStorage.removeItem(key);
    }
    memoryDrafts.delete(key);
  } catch {
    memoryDrafts.set(key, fallback);
  }
  return true;
}

export function saveDraftBody(
  key: DraftStorageKey,
  previous: ComposerDraft,
  body: string,
): ComposerDraft {
  const draft = { body, operationId: previous.operationId };
  writeDraft(key, draft, previous, 'edit');
  return draft;
}

export function rotateDraftOperationId(
  key: DraftStorageKey,
  submitted: ComposerDraft,
): ComposerDraft {
  const next = { body: submitted.body, operationId: newOperationId() };
  writeDraft(key, next, submitted, 'if-unchanged');
  return next;
}

export function replaceDraftIfUnchanged(
  key: DraftStorageKey,
  previous: ComposerDraft,
  body: string,
): ComposerDraft {
  const next = { body, operationId: newOperationId() };
  return writeDraft(key, next, previous, 'replace-if-unchanged') ? next : loadDraft(key);
}

export function clearDraft(key: DraftStorageKey, submitted?: ComposerDraft): ComposerDraft {
  writeDraft(key, null, submitted, 'if-unchanged');
  return emptyDraft();
}

export interface WorkSubmissionDraft {
  resultText: string;
  evidenceUrl: string;
  linkLabel: string;
  evidenceNote: string;
}

export const EMPTY_SUBMISSION_DRAFT: WorkSubmissionDraft = {
  resultText: '',
  evidenceUrl: '',
  linkLabel: '',
  evidenceNote: '',
};
