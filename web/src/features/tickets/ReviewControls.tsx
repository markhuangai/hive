import { useState } from 'react';
import type { Organization } from '../organization/reporting';
import type { ReviewDecisionResult, StartReviewResult } from '../../workspace/store';
import {
  formatActorName,
  formatReviewStatusLabel,
  newOperationId,
  type Actor,
  type EvidenceItem,
  type PublicReviewSummary,
  type ReviewDecisionInput,
  type StartReviewInput,
  type Ticket,
  type TicketRevision,
} from './ticket';

export type LiveResult = { status: 'saved' } | { status: 'error'; message: string };
export interface ReviewControlsProps {
  ticket: Ticket;
  revisions?: readonly TicketRevision[];
  publicReview?: PublicReviewSummary;
  organization: Organization;
  activeActor: Actor;
  idPrefix: string;
  onStartReview: (input: StartReviewInput) => Promise<StartReviewResult | LiveResult>;
  onDecideReview: (input: ReviewDecisionInput) => Promise<ReviewDecisionResult | LiveResult>;
}

function sameActor(left: Actor, right: Actor): boolean {
  if (left.kind !== right.kind) return false;
  return left.kind === 'owner' || (right.kind === 'agent' && left.agentId === right.agentId);
}

function describeStartError(
  result: Exclude<StartReviewResult, { status: 'review-started' | 'replayed' }>,
): string {
  if (result.status === 'failed') {
    return `Hive couldn’t start the review (${result.failure.errorType}).`;
  }
  switch (result.reason) {
    case 'active-slot-occupied':
      return `Finish or release ${result.activeTicketKey} before starting another review.`;
    case 'not-oldest-eligible-ticket':
      return `Handle ${result.eligibleTicketKey} first to keep arrival order.`;
    case 'wrong-reviewer':
      return 'Only the assignee’s current direct reviewer can start this review.';
    case 'stale-revision':
      return 'A newer revision was submitted. Reload to review the latest revision.';
    case 'review-already-active':
      return 'This review is already active.';
    default:
      return 'Hive could not start this review. Reload and try again.';
  }
}

function describeDecisionError(
  result: Exclude<ReviewDecisionResult, { status: 'approved' | 'changes-requested' | 'replayed' }>,
): string {
  if (result.status === 'failed') {
    return `Hive couldn’t record the review decision (${result.failure.errorType}).`;
  }
  switch (result.reason) {
    case 'feedback-required':
      return 'Enter alignment feedback before requesting changes.';
    case 'wrong-reviewer':
      return 'Only the assignee’s current direct reviewer can decide this revision.';
    case 'review-claim-required':
      return 'Start this review before recording a decision.';
    case 'stale-revision':
      return 'That decision targeted an older revision. Reload to review the latest revision.';
    case 'already-decided':
      return 'This ticket has already been approved and is final.';
    default:
      return 'Hive could not record this decision. Reload and try again.';
  }
}

export function EvidenceList({ evidence }: { evidence: readonly EvidenceItem[] }) {
  if (!evidence.length) return null;
  return (
    <ul className="evidence-list">
      {evidence.map((item) => (
        <li key={item.id} className="evidence-item">
          {item.kind === 'link' ? (
            <a href={item.url} target="_blank" rel="noopener noreferrer">
              {item.label}
            </a>
          ) : (
            <pre className="evidence-note-body">{item.body}</pre>
          )}
        </li>
      ))}
    </ul>
  );
}

export function ReviewControls({
  ticket,
  revisions,
  publicReview,
  organization,
  activeActor,
  idPrefix,
  onStartReview,
  onDecideReview,
}: ReviewControlsProps) {
  const [feedback, setFeedback] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const inReview = ticket.state.status === 'in-review' ? ticket.state : null;
  const isAuthorizedReviewer = inReview !== null && sameActor(activeActor, inReview.reviewer);

  async function handleStart() {
    if (!inReview || busy) return;
    setBusy(true);
    setError(null);
    const result = await onStartReview({
      actor: activeActor,
      operationId: newOperationId(),
      ticketId: ticket.id,
      expectedRevisionId: inReview.revisionId,
      expectedRevisionNumber: inReview.revisionNumber,
    });
    setBusy(false);
    if (result.status === 'error') {
      setError(result.message);
      return;
    }
    if (result.status === 'saved') return;
    if (result.status !== 'review-started' && result.status !== 'replayed') {
      setError(describeStartError(result));
    }
  }

  async function handleDecision(decision: 'approve' | 'request-changes') {
    if (!inReview || !inReview.reviewAttemptId || busy) return;
    setBusy(true);
    setError(null);
    const result = await onDecideReview({
      actor: activeActor,
      operationId: newOperationId(),
      ticketId: ticket.id,
      expectedRevisionId: inReview.revisionId,
      expectedRevisionNumber: inReview.revisionNumber,
      expectedReviewAttemptId: inReview.reviewAttemptId,
      decision,
      feedback: feedback.trim(),
    });
    setBusy(false);
    if (
      result.status === 'saved' ||
      result.status === 'approved' ||
      result.status === 'changes-requested' ||
      result.status === 'replayed'
    ) {
      setFeedback('');
      return;
    }
    setError(result.status === 'error' ? result.message : describeDecisionError(result));
  }

  if (!publicReview && (!revisions || revisions.length === 0)) {
    return null;
  }

  return (
    <section className="review-section" aria-label="Submissions and review">
      <h2>Submissions &amp; review</h2>
      {publicReview && (
        <p className="review-summary-line" data-testid="review-summary">
          <strong>
            {formatReviewStatusLabel(publicReview.reviewStatus, publicReview.queuePosition)}
          </strong>
          {' · '}Reviewer {formatActorName(publicReview.reviewer, organization.agents)}
          {' · '}Revision {publicReview.revisionNumber}
        </p>
      )}

      {isAuthorizedReviewer && inReview.reviewPhase === 'queued' && (
        <div className="review-action-bar">
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy}
            onClick={() => {
              void handleStart();
            }}
          >
            Start review
          </button>
        </div>
      )}

      {isAuthorizedReviewer && inReview.reviewPhase === 'active' && (
        <div className="composer review-decision-box">
          <div className="field">
            <label htmlFor={`${idPrefix}-review-feedback`}>Alignment feedback</label>
            <textarea
              id={`${idPrefix}-review-feedback`}
              rows={2}
              disabled={busy}
              value={feedback}
              placeholder="Required when requesting changes so the assignee can align…"
              onChange={(event) => {
                setFeedback(event.target.value);
              }}
            />
          </div>
          <div className="review-decision-actions">
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              onClick={() => {
                void handleDecision('approve');
              }}
            >
              Approve
            </button>
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => {
                void handleDecision('request-changes');
              }}
            >
              Request changes
            </button>
          </div>
        </div>
      )}

      {error && (
        <p className="failure" role="alert">
          {error}
        </p>
      )}

      {revisions && revisions.length > 0 ? (
        <ol className="revision-list">
          {revisions.toReversed().map((rev) => (
            <li key={rev.id} className="revision-card">
              <div className="revision-card-head">
                <strong>Revision {rev.revision}</strong>
                <span className={rev.reviewStatus === 'active' ? 'chip chip-live' : 'chip'}>
                  {formatReviewStatusLabel(
                    rev.reviewStatus,
                    rev.revision === publicReview?.revisionNumber
                      ? publicReview.queuePosition
                      : undefined,
                  )}
                </span>
              </div>
              <p className="revision-result">{rev.result}</p>
              <EvidenceList evidence={rev.evidence} />
              {rev.decision?.feedback && (
                <p className="revision-feedback">
                  <strong>
                    {rev.kind === 'question' ? 'Private review feedback: ' : 'Alignment guidance: '}
                  </strong>
                  {rev.decision.feedback}
                </p>
              )}
            </li>
          ))}
        </ol>
      ) : (
        ticket.kind === 'question' &&
        publicReview &&
        publicReview.reviewStatus !== 'approved' && (
          <p className="muted-note" data-testid="draft-isolated-note">
            Unapproved answer drafts stay private between the respondent and direct reviewer until
            approved.
          </p>
        )
      )}
    </section>
  );
}
