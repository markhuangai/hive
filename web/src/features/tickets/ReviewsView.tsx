import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Route } from '../../routing';
import type { WorkspaceKind } from '../../workspace/database';
import type {
  DispatchAssistanceResult,
  StartReviewResult,
  WorkspaceStore,
} from '../../workspace/store';
import type { Organization } from '../organization/reporting';
import { WorkspaceLink } from '../organization/WorkspaceLink';
import { EvidenceList } from './ReviewControls';
import {
  formatActorName,
  formatReviewStatusLabel,
  formatTicketKind,
  newOperationId,
  type Actor,
  type AssistanceRequestId,
  type OperationId,
  type ReviewInbox,
  type ReviewInboxItem,
  type StartReviewInput,
} from './ticket';

interface ReviewsViewProps {
  store: WorkspaceStore;
  workspaceKind: WorkspaceKind;
  organization: Organization;
  activeActor: Actor;
  refreshNonce: number;
  navigate: (route: Route) => void;
  onStartReview: (input: StartReviewInput) => Promise<StartReviewResult>;
  onDispatchAssistance: (
    assistanceRequestId: AssistanceRequestId,
    operationId: OperationId,
  ) => Promise<DispatchAssistanceResult>;
}

function actorIdentity(actor: Actor): string {
  return actor.kind === 'owner' ? 'owner' : `agent:${actor.agentId}`;
}

export function ReviewsView({
  store,
  workspaceKind,
  organization,
  activeActor,
  refreshNonce,
  navigate,
  onStartReview,
  onDispatchAssistance,
}: ReviewsViewProps) {
  const key = `${workspaceKind}:${actorIdentity(activeActor)}`;
  const [loaded, setLoaded] = useState<{
    key: string;
    inbox?: ReviewInbox;
    error?: string;
  } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => {
    const controller = new AbortController();
    void store.listReviews(activeActor).then((result) => {
      if (controller.signal.aborted) return;
      if (result.status === 'loaded') {
        setLoaded({ key, inbox: result.inbox });
      } else if (result.status === 'failed') {
        setLoaded({ key, error: result.failure.errorType });
      } else {
        setLoaded({ key, error: 'workspace-not-set-up' });
      }
    });
    return () => {
      controller.abort();
    };
  }, [store, activeActor, key, refreshNonce, organization.orgRevision]);

  // Synchronously hide previous actor's data while the new actor's inbox loads.
  const current = loaded?.key === key ? loaded : null;
  const inbox = current?.inbox ?? null;
  const actorName = formatActorName(activeActor, organization.agents);

  async function startItem(item: ReviewInboxItem) {
    if (busyIds.has(item.ticket.id)) return;
    setBusyIds((current) => new Set(current).add(item.ticket.id));
    setActionError(null);
    const operationId = newOperationId();
    const res = await onStartReview({
      actor: activeActor,
      operationId,
      ticketId: item.ticket.id,
      expectedRevisionId: item.revision.id,
      expectedRevisionNumber: item.revision.revision,
    });
    setBusyIds((current) => {
      const next = new Set(current);
      next.delete(item.ticket.id);
      return next;
    });
    if (res.status !== 'review-started' && res.status !== 'replayed') {
      if (!mounted.current) {
        store.recordTicketView({
          operationId,
          actor: activeActor,
          ticketId: item.ticket.id,
          reason: 'inbox-feedback-discarded',
        });
        return;
      }
      if (res.status === 'failed') {
        setActionError(`Hive couldn’t start this review (${res.failure.errorType}).`);
      } else if (res.reason === 'not-oldest-eligible-ticket') {
        setActionError(`Handle ${res.eligibleTicketKey} first to keep arrival order.`);
      } else if (res.reason === 'active-slot-occupied') {
        setActionError(`Finish or release ${res.activeTicketKey} before starting another review.`);
      } else {
        setActionError('Hive could not start this review. Reload and try again.');
      }
    }
  }

  async function dispatchItem(requestId: AssistanceRequestId) {
    if (busyIds.has(requestId)) return;
    setBusyIds((current) => new Set(current).add(requestId));
    setActionError(null);
    const operationId = newOperationId();
    const res = await onDispatchAssistance(requestId, operationId);
    setBusyIds((current) => {
      const next = new Set(current);
      next.delete(requestId);
      return next;
    });
    if (res.status !== 'dispatched' && res.status !== 'replayed') {
      if (!mounted.current) {
        store.recordTicketView({
          operationId,
          actor: activeActor,
          assistanceRequestId: requestId,
          reason: 'inbox-feedback-discarded',
        });
        return;
      }
      setActionError(
        res.status === 'failed'
          ? `Hive couldn’t dispatch the request (${res.failure.errorType}).`
          : `Could not dispatch request (${res.reason}).`,
      );
    }
  }

  const renderCard = (item: ReviewInboxItem, canStart: boolean) => {
    const assigneeName = formatActorName(
      { kind: 'agent', agentId: item.ticket.assigneeAgentId },
      organization.agents,
    );
    return (
      <li key={item.ticket.id} className="review-inbox-item">
        <div className="review-inbox-head">
          <div className="review-inbox-title">
            <WorkspaceLink
              className="ticket-key-link"
              to={{ kind: 'ticket', workspace: workspaceKind, ticketKey: item.ticket.key }}
              navigate={navigate}
            >
              {item.ticket.key}
            </WorkspaceLink>
            <span className="chip">{formatTicketKind(item.ticket.kind)}</span>
            <span className={item.revision.reviewStatus === 'active' ? 'chip chip-live' : 'chip'}>
              {formatReviewStatusLabel(item.revision.reviewStatus, item.queuePosition)}
            </span>
          </div>
          {canStart && (
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={busyIds.has(item.ticket.id)}
              onClick={() => {
                void startItem(item);
              }}
            >
              Start review
            </button>
          )}
        </div>
        <p className="review-inbox-meta">
          <span>Revision {item.revision.revision}</span>
          {' · '}Submitted by {assigneeName}
          {item.blockedAheadBy && ` · Behind ${item.blockedAheadBy}`}
        </p>
        <p className="revision-result">{item.revision.result}</p>
        <EvidenceList evidence={item.revision.evidence} />
      </li>
    );
  };

  return (
    <section className="reviews-page" aria-labelledby="reviews-heading">
      <header className="sheet-header">
        <div>
          <h1 id="reviews-heading">Reviews</h1>
          <p className="org-kind">Inbox for {actorName}</p>
        </div>
      </header>

      {actionError && (
        <p className="failure" role="alert">
          {actionError}
        </p>
      )}
      {current?.error && (
        <p className="failure" role="alert">
          Hive couldn’t load reviews ({current.error}).
        </p>
      )}
      {!current && <p className="loading">Loading reviews…</p>}

      {inbox && (
        <div className="reviews-sections">
          <section aria-label="Active reviews">
            <h2>Active review</h2>
            {inbox.active.length ? (
              <ul className="review-inbox-list">
                {inbox.active.map((item) => renderCard(item, false))}
              </ul>
            ) : (
              <p className="empty-slot">No active review</p>
            )}
          </section>

          <section aria-label="Queued reviews">
            <h2>Queued reviews</h2>
            {inbox.queued.length ? (
              <ul className="review-inbox-list">
                {inbox.queued.map((item) => renderCard(item, true))}
              </ul>
            ) : (
              <p className="empty-slot">No queued reviews</p>
            )}
          </section>

          {inbox.paused.length > 0 && (
            <section aria-label="Paused reviews">
              <h2>Paused reviews</h2>
              <ul className="review-inbox-list">
                {inbox.paused.map((item) => renderCard(item, false))}
              </ul>
            </section>
          )}

          {inbox.worklist.length > 0 && (
            <section aria-label="Arrival-ordered worklist">
              <h2>Arrival-ordered worklist</h2>
              <ol className="worklist-order">
                {inbox.worklist.map((entry, index) => (
                  <li key={`${entry.kind}:${entry.ticket.id}`}>
                    <span>#{index + 1}</span>{' '}
                    <WorkspaceLink
                      to={{ kind: 'ticket', workspace: workspaceKind, ticketKey: entry.ticket.key }}
                      navigate={navigate}
                    >
                      {entry.ticket.key} ({entry.kind === 'review' ? 'Review' : 'Assignment'})
                    </WorkspaceLink>
                  </li>
                ))}
              </ol>
            </section>
          )}

          {inbox.pendingDispatches.length > 0 && (
            <section aria-label="Pending Question dispatches">
              <h2>Pending Question dispatches</h2>
              <ul className="review-inbox-list">
                {inbox.pendingDispatches.map((req) => (
                  <li key={req.id} className="review-inbox-item">
                    <div className="review-inbox-head">
                      <div>
                        <WorkspaceLink
                          className="ticket-key-link"
                          to={{
                            kind: 'ticket',
                            workspace: workspaceKind,
                            ticketKey: req.originTicketKey,
                          }}
                          navigate={navigate}
                        >
                          {req.originTicketKey}
                        </WorkspaceLink>{' '}
                        <span>
                          From{' '}
                          {formatActorName(
                            { kind: 'agent', agentId: req.requesterAgentId },
                            organization.agents,
                          )}{' '}
                          for{' '}
                          {formatActorName(
                            { kind: 'agent', agentId: req.targetAgentId },
                            organization.agents,
                          )}{' '}
                          via{' '}
                          {formatActorName(
                            { kind: 'agent', agentId: req.receivingManagerId },
                            organization.agents,
                          )}
                        </span>
                      </div>
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        disabled={busyIds.has(req.id)}
                        onClick={() => {
                          void dispatchItem(req.id);
                        }}
                      >
                        Dispatch Question
                      </button>
                    </div>
                    <p>{req.questionPrompt}</p>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {inbox.pendingClarifications.length > 0 && (
            <section aria-label="Pending clarifications">
              <h2>Pending clarifications</h2>
              <ul className="review-inbox-list">
                {inbox.pendingClarifications.map((clar) => (
                  <li key={clar.id} className="review-inbox-item">
                    <div className="review-inbox-head">
                      <WorkspaceLink
                        className="ticket-key-link"
                        to={{ kind: 'ticket', workspace: workspaceKind, ticketKey: clar.ticketKey }}
                        navigate={navigate}
                      >
                        {clar.ticketKey}
                      </WorkspaceLink>
                      <span className="chip">
                        {clar.routeKind === 'brief' ? 'Brief clarification' : 'Escalation'}
                      </span>
                    </div>
                    <p>{clar.question}</p>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      )}
    </section>
  );
}
