import { useState, type SubmitEvent } from 'react';
import { formatRoute } from '../../routing';
import type { WorkspaceKind } from '../../workspace/database';
import type { ClarificationActionResult } from '../../workspace/store';
import type { Organization } from '../organization/reporting';
import {
  formatActorName,
  newOperationId,
  type Actor,
  type AdvanceClarificationInput,
  type ClarificationRouteKind,
  type CreateClarificationInput,
  type ResolveClarificationInput,
  type Ticket,
  type TicketActivity,
  type TicketClarification,
  type TicketKey,
} from './ticket';

interface ClarificationPanelProps {
  workspaceKind: WorkspaceKind;
  ticket: Ticket;
  activities: readonly TicketActivity[];
  clarifications?: readonly TicketClarification[];
  organization: Organization;
  activeActor: Actor;
  idPrefix: string;
  onOpenLinkedTicket: (ticketKey: TicketKey, sourceKey: TicketKey) => void;
  onCreateClarification: (input: CreateClarificationInput) => Promise<ClarificationActionResult>;
  onAdvanceClarification: (input: AdvanceClarificationInput) => Promise<ClarificationActionResult>;
  onResolveClarification: (input: ResolveClarificationInput) => Promise<ClarificationActionResult>;
}

function sameActor(left: Actor, right: Actor): boolean {
  if (left.kind !== right.kind) return false;
  return left.kind === 'owner' || (right.kind === 'agent' && left.agentId === right.agentId);
}

function findUpstreamBriefTarget(
  ticket: Ticket,
  activities: readonly TicketActivity[],
  forAgentId: string,
): Actor | null {
  const delegated = activities.findLast(
    (entry) => entry.kind === 'ticket-delegated' && entry.recipientId === forAgentId,
  );
  if (delegated && delegated.kind === 'ticket-delegated') return delegated.actor;
  if (ticket.requester.kind === 'owner' || ticket.requester.agentId !== forAgentId) {
    return ticket.requester;
  }
  return null;
}

function describeClarificationError(
  result: Exclude<
    ClarificationActionResult,
    { status: 'created' | 'forwarded' | 'escalated' | 'resolved' | 'replayed' }
  >,
): string {
  if (result.status === 'failed') {
    return `Hive couldn’t save the clarification (${result.failure.errorType}).`;
  }
  switch (result.reason) {
    case 'question-empty':
      return 'Enter your clarification question before sending.';
    case 'decision-empty':
      return 'Enter direction before recording the clarification response.';
    case 'wrong-respondent':
      return 'Only the current named respondent can answer or forward this clarification.';
    case 'skip-to-owner-not-allowed':
      return 'Only the root manager can escalate an unresolved issue to the human owner.';
    case 'owner-reply-required':
      return 'Wait for the owner to reply in Root chat before linking the decision.';
    case 'claim-required':
      return 'Only the active assignee or active reviewer can raise a clarification.';
    case 'no-respondent':
      return 'No upstream respondent is available for that clarification route.';
    case 'already-resolved':
      return 'This clarification has already been resolved.';
    default:
      return 'Hive could not complete that clarification action.';
  }
}

export function ClarificationPanel({
  workspaceKind,
  ticket,
  activities,
  clarifications = [],
  organization,
  activeActor,
  idPrefix,
  onOpenLinkedTicket,
  onCreateClarification,
  onAdvanceClarification,
  onResolveClarification,
}: ClarificationPanelProps) {
  const [routeKind, setRouteKind] = useState<ClarificationRouteKind>('brief');
  const [blocking, setBlocking] = useState(true);
  const [question, setQuestion] = useState('');
  const [directions, setDirections] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isAssigneeEligible =
    activeActor.kind === 'agent' &&
    activeActor.agentId === ticket.assigneeAgentId &&
    ((ticket.state.status === 'in-progress' &&
      ticket.state.claimedByAgentId === activeActor.agentId) ||
      (ticket.state.status === 'waiting' && ticket.state.resumeTo === 'todo'));
  const isReviewerEligible =
    activeActor.kind === 'agent' &&
    ticket.state.status === 'in-review' &&
    ticket.state.reviewPhase === 'active' &&
    sameActor(ticket.state.reviewClaimedBy ?? { kind: 'owner' }, activeActor);
  const canOpen = isAssigneeEligible || isReviewerEligible;

  async function handleCreate(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    const res = await onCreateClarification({
      actor: activeActor,
      operationId: newOperationId(),
      ticketId: ticket.id,
      routeKind: isAssigneeEligible ? routeKind : 'escalation',
      blocking,
      question: question.trim(),
    });
    setBusy(false);
    if (res.status === 'created' || res.status === 'replayed') {
      setQuestion('');
      return;
    }
    if (res.status === 'rejected' || res.status === 'failed') {
      setError(describeClarificationError(res));
    }
  }

  async function handleAdvance(
    clar: TicketClarification,
    action: AdvanceClarificationInput['action'],
  ) {
    if (busy) return;
    setBusy(true);
    setError(null);
    const res = await onAdvanceClarification({
      actor: activeActor,
      operationId: newOperationId(),
      ticketId: ticket.id,
      clarificationId: clar.id,
      action,
      note: '',
    });
    setBusy(false);
    if (res.status === 'forwarded' || res.status === 'escalated' || res.status === 'replayed') {
      setDirections((current) => ({ ...current, [clar.id]: '' }));
      return;
    }
    if (res.status === 'rejected' || res.status === 'failed') {
      setError(describeClarificationError(res));
    }
  }

  async function handleResolve(clar: TicketClarification) {
    if (busy) return;
    setBusy(true);
    setError(null);
    const decision = clar.ownerThreadTicketId ? '' : (directions[clar.id] ?? '').trim();
    const res = await onResolveClarification({
      actor: activeActor,
      operationId: newOperationId(),
      ticketId: ticket.id,
      clarificationId: clar.id,
      decision,
      ...(clar.ownerThreadTicketId ? { ownerThreadTicketId: clar.ownerThreadTicketId } : {}),
    });
    setBusy(false);
    if (res.status === 'resolved' || res.status === 'replayed') {
      setDirections((current) => ({ ...current, [clar.id]: '' }));
      return;
    }
    if (res.status === 'rejected' || res.status === 'failed') {
      setError(describeClarificationError(res));
    }
  }

  if (!canOpen && clarifications.length === 0) return null;

  const actorAgent =
    activeActor.kind === 'agent'
      ? organization.agents.find((a) => a.id === activeActor.agentId)
      : undefined;

  return (
    <section className="handoff-section" aria-label="Clarifications and escalations">
      <h2>Clarifications &amp; escalations</h2>

      {clarifications.length > 0 && (
        <ul className="clarification-list">
          {clarifications.map((clar) => {
            const isRespondent =
              clar.status === 'open' &&
              !clar.ownerThreadTicketId &&
              sameActor(activeActor, clar.currentRespondent);
            const canLinkOwnerReply =
              clar.status === 'open' &&
              clar.ownerThreadTicketId !== undefined &&
              activeActor.kind === 'agent' &&
              activeActor.agentId === organization.rootAgentId;
            const upstreamBrief =
              isRespondent && clar.routeKind === 'brief' && actorAgent
                ? findUpstreamBriefTarget(ticket, activities, actorAgent.id)
                : null;
            const nextManager =
              isRespondent && clar.routeKind === 'escalation' && actorAgent?.managerId
                ? organization.agents.find((a) => a.id === actorAgent.managerId)
                : null;
            const canEscalateOwner =
              isRespondent &&
              clar.routeKind === 'escalation' &&
              actorAgent?.id === organization.rootAgentId &&
              actorAgent.managerId === null;

            return (
              <li key={clar.id} className="clarification-card">
                <div className="review-inbox-head">
                  <strong>
                    {clar.routeKind === 'brief' ? 'Brief clarification' : 'Authority escalation'}
                  </strong>
                  <div className="ticket-card-badges">
                    <span className="chip">{clar.blocking ? 'Blocking' : 'Nonblocking'}</span>
                    <span className={clar.status === 'open' ? 'chip chip-live' : 'chip'}>
                      {clar.status === 'open' ? 'Open' : 'Resolved'}
                    </span>
                  </div>
                </div>
                <p className="revision-result">{clar.question}</p>
                <p className="review-inbox-meta">
                  Asked by {formatActorName(clar.requester, organization.agents)} · Respondent:{' '}
                  {formatActorName(clar.currentRespondent, organization.agents)}
                  {clar.ownerThreadTicketKey && (
                    <>
                      {' · '}
                      <a
                        href={formatRoute({
                          kind: 'ticket',
                          workspace: workspaceKind,
                          ticketKey: clar.ownerThreadTicketKey,
                        })}
                        onClick={(event) => {
                          if (
                            clar.ownerThreadTicketKey &&
                            event.button === 0 &&
                            !event.metaKey &&
                            !event.ctrlKey &&
                            !event.shiftKey &&
                            !event.altKey
                          ) {
                            event.preventDefault();
                            onOpenLinkedTicket(clar.ownerThreadTicketKey, ticket.key);
                          }
                        }}
                      >
                        Owner thread {clar.ownerThreadTicketKey}
                      </a>
                    </>
                  )}
                </p>

                {clar.resolution && (
                  <p className="revision-feedback">
                    <strong>Direction ({clar.resolution.sourceDecision}): </strong>
                    {clar.resolution.decision}
                  </p>
                )}

                {isRespondent && (
                  <div className="composer">
                    <div className="field">
                      <label htmlFor={`${idPrefix}-clar-dir-${clar.id}`}>
                        Clarification direction
                      </label>
                      <textarea
                        id={`${idPrefix}-clar-dir-${clar.id}`}
                        rows={2}
                        disabled={busy}
                        value={directions[clar.id] ?? ''}
                        placeholder="Record clear direction on this ticket…"
                        onChange={(event) => {
                          const val = event.target.value;
                          setDirections((current) => ({ ...current, [clar.id]: val }));
                        }}
                      />
                    </div>
                    <div className="review-decision-actions">
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={busy}
                        onClick={() => {
                          void handleResolve(clar);
                        }}
                      >
                        Record direction
                      </button>
                      {upstreamBrief && (
                        <button
                          type="button"
                          className="btn"
                          disabled={busy}
                          onClick={() => {
                            void handleAdvance(clar, 'forward-brief');
                          }}
                        >
                          Forward to {formatActorName(upstreamBrief, organization.agents)}
                        </button>
                      )}
                      {nextManager && (
                        <button
                          type="button"
                          className="btn"
                          disabled={busy}
                          onClick={() => {
                            void handleAdvance(clar, 'escalate-manager');
                          }}
                        >
                          Escalate to {nextManager.name}
                        </button>
                      )}
                      {canEscalateOwner && (
                        <button
                          type="button"
                          className="btn"
                          disabled={busy}
                          onClick={() => {
                            void handleAdvance(clar, 'escalate-owner');
                          }}
                        >
                          Escalate to Owner
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {canLinkOwnerReply && (
                  <div className="review-action-bar">
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={busy}
                      onClick={() => {
                        void handleResolve(clar);
                      }}
                    >
                      Link owner reply to {ticket.key}
                    </button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {error && (
        <p className="failure" role="alert">
          {error}
        </p>
      )}

      {canOpen && (
        <form
          className="composer handoff"
          aria-label="Clarify assignment"
          noValidate
          onSubmit={(event) => {
            void handleCreate(event);
          }}
        >
          <h3>Clarify assignment</h3>
          <div className="field">
            <label htmlFor={`${idPrefix}-clar-route`}>Clarification route</label>
            <select
              id={`${idPrefix}-clar-route`}
              disabled={busy || !isAssigneeEligible}
              value={isAssigneeEligible ? routeKind : 'escalation'}
              onChange={(event) => {
                setRouteKind(event.target.value === 'escalation' ? 'escalation' : 'brief');
              }}
            >
              {isAssigneeEligible && (
                <option value="brief">Brief clarification (to requester / delegator)</option>
              )}
              <option value="escalation">
                Authority / conflict escalation (up reporting line)
              </option>
            </select>
          </div>
          <div className="field">
            <label htmlFor={`${idPrefix}-clar-question`}>Clarification question</label>
            <textarea
              id={`${idPrefix}-clar-question`}
              rows={2}
              disabled={busy}
              value={question}
              placeholder="Ask for direction without transferring ownership…"
              onChange={(event) => {
                setQuestion(event.target.value);
              }}
            />
          </div>
          <label className="checkbox-field">
            <input
              type="checkbox"
              checked={blocking}
              disabled={busy}
              onChange={(event) => {
                setBlocking(event.target.checked);
              }}
            />{' '}
            Blocking (wait for direction)
          </label>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? 'Sending…' : 'Ask for clarification'}
          </button>
        </form>
      )}
    </section>
  );
}
