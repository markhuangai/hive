import { useState } from 'react';
import type { Organization } from '../organization/reporting';
import { TicketMarkdown } from './TicketMarkdown';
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

export type LiveResult = { status: 'saved' } | { status: 'error' };
export interface ReviewControlsProps {
  ticket: Ticket;
  revisions?: readonly TicketRevision[];
  publicReview?: PublicReviewSummary;
  organization: Organization;
  activeActor: Actor;
  idPrefix: string;
  reviewBusy: boolean;
  startAction: React.ReactNode;
  onDecideReview: (input: ReviewDecisionInput) => Promise<LiveResult>;
}

function sameActor(left: Actor, right: Actor): boolean {
  if (left.kind !== right.kind) return false;
  return left.kind === 'owner' || (right.kind === 'agent' && left.agentId === right.agentId);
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

export interface StartReviewProps {
  ticket: Ticket;
  activeActor: Actor;
  reviewBusy: boolean;
  onStartReview: (input: StartReviewInput) => Promise<LiveResult>;
}

export function StartReview({
  ticket,
  activeActor,
  reviewBusy: busy,
  onStartReview,
}: StartReviewProps) {
  const inReview = ticket.state.status === 'in-review' ? ticket.state : null;
  if (inReview?.reviewPhase !== 'queued' || !sameActor(activeActor, inReview.reviewer)) return null;
  async function handleStart() {
    if (!inReview || busy) return;
    await onStartReview({
      actor: activeActor,
      operationId: newOperationId(),
      ticketId: ticket.id,
      expectedRevisionId: inReview.revisionId,
      expectedRevisionNumber: inReview.revisionNumber,
    });
  }

  return (
    <button
      className="btn btn-primary"
      type="button"
      disabled={busy}
      onClick={() => void handleStart()}
    >
      Start review
    </button>
  );
}

export function ReviewControls({
  ticket,
  revisions,
  publicReview,
  organization,
  activeActor,
  idPrefix,
  reviewBusy: busy,
  startAction,
  onDecideReview,
}: ReviewControlsProps) {
  const [feedback, setFeedback] = useState('');

  const inReview = ticket.state.status === 'in-review' ? ticket.state : null;
  const isAuthorizedReviewer = inReview !== null && sameActor(activeActor, inReview.reviewer);

  async function handleDecision(decision: 'approve' | 'request-changes') {
    if (!inReview || !inReview.reviewAttemptId || busy) return;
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
    if (result.status === 'saved') setFeedback('');
  }

  if (!publicReview && (!revisions || revisions.length === 0)) {
    return null;
  }

  return (
    <section className="review-section" aria-label="Submissions and review" aria-busy={busy}>
      <div className="ticket-review-heading">
        <h2>
          {isAuthorizedReviewer && inReview.reviewPhase === 'queued'
            ? 'Revision ' + String(inReview.revisionNumber) + ' awaiting your review'
            : 'Submissions & review'}
        </h2>
        {publicReview && (
          <p className="review-summary-line" data-testid="review-summary">
            <strong>
              {formatReviewStatusLabel(publicReview.reviewStatus, publicReview.queuePosition)}
            </strong>
            {' · '}Reviewer {formatActorName(publicReview.reviewer, organization.agents)}
            {' · '}Revision {publicReview.revisionNumber}
          </p>
        )}
      </div>
      {startAction}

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

      {revisions && revisions.length > 0 ? (
        <ol className="revision-list">
          {revisions.toReversed().map((rev) => (
            <li key={rev.id} className="revision-card">
              <div className="revision-card-head">
                <strong>
                  Submitted by{' '}
                  {formatActorName(
                    { kind: 'agent', agentId: rev.submittedByAgentId },
                    organization.agents,
                  )}{' '}
                  ·{' '}
                  <time dateTime={rev.submittedAt}>
                    {new Date(rev.submittedAt).toLocaleString(undefined, {
                      month: 'short',
                      day: 'numeric',
                      hour: 'numeric',
                      minute: '2-digit',
                    })}
                  </time>
                </strong>
                {rev.revision !== publicReview?.revisionNumber && (
                  <span className="chip">
                    Revision {rev.revision} · {formatReviewStatusLabel(rev.reviewStatus)}
                  </span>
                )}
              </div>
              <TicketMarkdown>{rev.result}</TicketMarkdown>
              {rev.evidence.length > 0 && (
                <div className="ticket-evidence">
                  <h4>Evidence</h4>
                  <EvidenceList evidence={rev.evidence} />
                </div>
              )}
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
