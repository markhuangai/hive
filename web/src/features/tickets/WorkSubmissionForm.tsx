import { useState, type SubmitEvent } from 'react';
import type { SubmitField, SubmitTicketResult } from '../../workspace/store';
import {
  newOperationId,
  type Actor,
  type EvidenceInputItem,
  type SubmitTicketInput,
  type Ticket,
} from './ticket';

import { EMPTY_SUBMISSION_DRAFT, type WorkSubmissionDraft } from './drafts';

interface WorkSubmissionFormProps {
  ticket: Ticket;
  activeActor: Actor;
  idPrefix: string;
  draft: WorkSubmissionDraft;
  onDraftChange: (next: WorkSubmissionDraft) => void;
  onSubmit: (input: SubmitTicketInput) => Promise<SubmitTicketResult>;
}

function describeSubmitError(
  result: Exclude<SubmitTicketResult, { status: 'submitted' | 'replayed' }>,
  kind: Ticket['kind'],
): string {
  if (result.status === 'failed') {
    return `Hive couldn’t submit this ticket because browser storage reported ${result.failure.errorType}.`;
  }
  if (result.reason === 'missing-fields') {
    const messages: string[] = [];
    if (result.fields.includes('result')) {
      messages.push(
        kind === 'question'
          ? 'Enter a written answer before submitting.'
          : 'Enter a written result before submitting.',
      );
    }
    if (result.fields.includes('evidence')) {
      messages.push('Add at least one supporting evidence link or note.');
    }
    if (result.fields.includes('evidence-url')) {
      messages.push('Evidence URL must be a valid http(s) link without embedded credentials.');
    }
    if (result.fields.includes('evidence-label')) {
      messages.push('Provide a label for the evidence link.');
    }
    return messages.join(' ');
  }
  switch (result.reason) {
    case 'claim-required':
      return 'Only the active assignee can submit this ticket for review.';
    case 'stale-ticket':
      return 'This ticket changed since it was loaded. Reload before submitting.';
    case 'operation-id-conflict':
      return 'That submission conflicted with a previous operation. Try again.';
    default:
      return 'Hive could not submit this revision. Reload and try again.';
  }
}

export function WorkSubmissionForm({
  ticket,
  activeActor,
  idPrefix,
  draft,
  onDraftChange,
  onSubmit,
}: WorkSubmissionFormProps) {
  const { resultText, evidenceUrl, linkLabel, evidenceNote } = draft;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [missing, setMissing] = useState<SubmitField[]>([]);

  function updateDraft(patch: Partial<WorkSubmissionDraft>, clearFields: readonly SubmitField[]) {
    onDraftChange({ ...draft, ...patch });
    if (error !== null) setError(null);
    if (missing.length > 0) {
      setMissing((current) => current.filter((field) => !clearFields.includes(field)));
    }
  }

  if (ticket.state.status !== 'in-progress') return null;
  const executionAttemptId = ticket.state.executionAttemptId;
  const isQuestion = ticket.kind === 'question';

  async function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setError(null);
    setMissing([]);

    const evidence: EvidenceInputItem[] = [];
    if (evidenceUrl.trim() || linkLabel.trim()) {
      evidence.push({ kind: 'link', url: evidenceUrl.trim(), label: linkLabel.trim() });
    }
    if (evidenceNote.trim()) {
      evidence.push({ kind: 'note', body: evidenceNote.trim() });
    }

    const res = await onSubmit({
      actor: activeActor,
      operationId: newOperationId(),
      ticketId: ticket.id,
      expectedExecutionAttemptId: executionAttemptId,
      expectedActivityCount: ticket.activityCount,
      result: resultText.trim(),
      evidence,
    });
    setSaving(false);
    if (res.status === 'submitted' || res.status === 'replayed') {
      onDraftChange(EMPTY_SUBMISSION_DRAFT);
      return;
    }
    if (res.status === 'rejected' && res.reason === 'missing-fields') {
      setMissing(res.fields);
    }
    setError(describeSubmitError(res, ticket.kind));
  }

  return (
    <form
      className="composer handoff"
      aria-label={isQuestion ? 'Submit answer for review' : 'Submit work for review'}
      noValidate
      onSubmit={(event) => {
        void handleSubmit(event);
      }}
    >
      <h2>{isQuestion ? 'Submit answer for review' : 'Submit work for review'}</h2>
      <div className="field">
        <label htmlFor={`${idPrefix}-submit-result`}>
          {isQuestion ? 'Written answer' : 'Written result'}
        </label>
        <textarea
          id={`${idPrefix}-submit-result`}
          rows={3}
          disabled={saving}
          value={resultText}
          aria-invalid={missing.includes('result')}
          placeholder={
            isQuestion
              ? 'Write the answer for your direct manager to review…'
              : 'Summarize the completed work result…'
          }
          onChange={(event) => {
            updateDraft({ resultText: event.target.value }, ['result']);
          }}
        />
      </div>

      <fieldset className="evidence-fieldset">
        <legend>{isQuestion ? 'Supporting evidence (optional)' : 'Supporting evidence'}</legend>
        <div className="field">
          <label htmlFor={`${idPrefix}-evidence-url`}>Evidence URL</label>
          <input
            id={`${idPrefix}-evidence-url`}
            type="url"
            disabled={saving}
            value={evidenceUrl}
            aria-invalid={missing.includes('evidence-url')}
            placeholder="https://example.org/ledger"
            onChange={(event) => {
              updateDraft({ evidenceUrl: event.target.value }, ['evidence', 'evidence-url']);
            }}
          />
        </div>
        <div className="field">
          <label htmlFor={`${idPrefix}-evidence-label`}>Link label</label>
          <input
            id={`${idPrefix}-evidence-label`}
            type="text"
            disabled={saving}
            value={linkLabel}
            aria-invalid={missing.includes('evidence-label')}
            placeholder="Describe this link"
            onChange={(event) => {
              updateDraft({ linkLabel: event.target.value }, ['evidence', 'evidence-label']);
            }}
          />
        </div>
        <div className="field">
          <label htmlFor={`${idPrefix}-evidence-note`}>Evidence note</label>
          <textarea
            id={`${idPrefix}-evidence-note`}
            rows={2}
            disabled={saving}
            value={evidenceNote}
            aria-invalid={missing.includes('evidence')}
            placeholder="Paste calculation notes or Markdown source…"
            onChange={(event) => {
              updateDraft({ evidenceNote: event.target.value }, ['evidence']);
            }}
          />
        </div>
      </fieldset>

      {error && (
        <p className="failure" role="alert">
          {error}
        </p>
      )}
      <button type="submit" className="btn btn-primary" disabled={saving}>
        {saving ? 'Submitting…' : 'Submit for review'}
      </button>
    </form>
  );
}
