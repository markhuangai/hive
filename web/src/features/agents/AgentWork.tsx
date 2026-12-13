import { useEffect, useState } from 'react';
import type { Route } from '../../routing';
import type { WorkspaceKind } from '../../workspace/database';
import type { WorkspaceStore } from '../../workspace/store';
import { WorkspaceLink } from '../organization/WorkspaceLink';
import type { AgentWorkSummary } from '../tickets/ticket';
import type { Agent } from './agent';

interface Props {
  agent: Agent;
  store: WorkspaceStore;
  workspace: WorkspaceKind;
  navigate: (route: Route) => void;
  revision: number;
  compact?: boolean;
  live?: boolean;
  refresh?: unknown;
}

export function AgentWork({
  agent,
  store,
  workspace,
  navigate,
  revision,
  compact = false,
  live = !compact,
  refresh,
}: Props) {
  const [loaded, setLoaded] = useState<{
    identity: string;
    summary?: AgentWorkSummary;
    error?: string;
  } | null>(null);
  const [offline, setOffline] = useState(false);
  const identity = `${workspace}:${agent.id}:${String(revision)}`;
  useEffect(() => {
    let generation = 0;
    function read(source?: string | null) {
      if (source === null) {
        setOffline(true);
        return;
      }
      const request = ++generation;
      void store.loadAgentWork(agent.id).then((result) => {
        if (request !== generation) return;
        setLoaded(
          result.status === 'loaded'
            ? { identity, summary: result.summary }
            : { identity, error: result.failure.errorType },
        );
      });
    }
    const unsubscribe = live ? store.onWorkChanged(read) : undefined;
    read();
    return () => {
      generation++;
      unsubscribe?.();
    };
  }, [agent.id, store, identity, refresh, live]);
  const current = loaded?.identity === identity ? loaded : null;
  const summary = current?.summary;
  const target = agent.kind === 'sme' ? agent.scale : 1;
  const capacity = summary
    ? `${String(summary.active)} / ${String(summary.target)}`
    : `? / ${String(target)}`;
  const caption = summary
    ? `${agent.name} · Scale ${String(summary.target)} · ${String(summary.active)} active${summary.draining ? ' · draining' : ''}`
    : current?.error
      ? `Work unavailable (${current.error}). Reload to try again.`
      : 'Loading work…';
  if (compact)
    return (
      <div className="slot-card agent-slot" aria-label="Active work slot">
        <div className="slot-head">
          <span>Active slots</span>
          <strong>{capacity}</strong>
        </div>
        <span className="slot-caption">{caption}</span>
      </div>
    );
  const ticketLink = (ticket: NonNullable<AgentWorkSummary['next']>) => (
    <WorkspaceLink to={{ kind: 'ticket', workspace, ticketKey: ticket.key }} navigate={navigate}>
      {ticket.key}
    </WorkspaceLink>
  );
  const ticketRow = (
    ticket: NonNullable<AgentWorkSummary['next']>,
    working: boolean,
    label?: string,
  ) => (
    <div className="agent-work-ticket" key={ticket.id}>
      <svg
        className={working ? 'agent-work-indicator is-working' : 'agent-work-indicator'}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        aria-hidden="true"
      >
        {working ? (
          <>
            <circle className="agent-work-orbit" cx="12" cy="12" r="8" />
            <circle cx="12" cy="12" r="3.5" fill="currentColor" stroke="none" />
          </>
        ) : (
          <path d="M5 12h14m-5-5 5 5-5 5" strokeLinecap="round" strokeLinejoin="round" />
        )}
      </svg>
      <div className="agent-work-ticket-copy">
        <div className="agent-work-ticket-meta">
          {ticketLink(ticket)}
          <span>
            {label ??
              (working
                ? ticket.state.status === 'in-review'
                  ? 'Active review'
                  : 'In progress'
                : 'Queued')}
          </span>
        </div>
        <p className="agent-work-ticket-title">{ticket.brief?.title ?? ticket.openingMessage}</p>
      </div>
      <span className="agent-work-open" aria-hidden="true">
        ↗
      </span>
    </div>
  );
  const unavailable = current?.error ? 'Work unavailable' : 'Loading work…';
  return (
    <div className="agent-work" aria-busy={!current}>
      <p className="agent-work-summary" role={current?.error ? 'alert' : undefined}>
        {caption}
        {summary && ` · ${summary.status}`}
      </p>
      {offline && <p role="status">Live updates are off. Reload to refresh.</p>}
      <div className="agent-work-panels">
        <section className="agent-work-panel agent-work-now" aria-label="Now">
          <header className="agent-work-heading">
            <h2>Now</h2>
            {summary && <span>{summary.active} active</span>}
          </header>
          <p className="agent-work-description">Tickets currently in progress or under review</p>
          {summary ? (
            summary.now.length ? (
              <ul className="agent-work-list">
                {summary.now.map((ticket) => (
                  <li key={ticket.id}>{ticketRow(ticket, true)}</li>
                ))}
              </ul>
            ) : (
              <p className="agent-work-empty">No active tickets</p>
            )
          ) : (
            <p className="agent-work-empty">{unavailable}</p>
          )}
        </section>
        <section className="agent-work-panel agent-work-next" aria-label="Next">
          <header className="agent-work-heading">
            <h2>Next</h2>
            <span>Oldest ready</span>
          </header>
          <p className="agent-work-description">The next item in this agent’s worklist</p>
          {summary ? (
            summary.nextItem ? (
              <>
                {ticketRow(
                  summary.nextItem.ticket,
                  false,
                  summary.nextItem.kind === 'review' ? 'Queued review' : 'Queued',
                )}
                <p
                  className={
                    summary.draining ? 'agent-work-queue-note is-draining' : 'agent-work-queue-note'
                  }
                >
                  {summary.draining
                    ? 'Pickup is paused while replicas drain.'
                    : summary.active >= summary.target
                      ? 'Ready when a replica becomes free.'
                      : 'Ready to claim.'}
                </p>
              </>
            ) : (
              <p className="agent-work-empty">No ready tickets</p>
            )
          ) : (
            <p className="agent-work-empty">{unavailable}</p>
          )}
        </section>
        {summary && summary.waiting.length > 0 && (
          <section className="agent-work-panel agent-work-waiting" aria-label="Waiting">
            <header className="agent-work-heading">
              <h2>Waiting</h2>
              <span>{summary.waiting.length} waiting</span>
            </header>
            <p className="agent-work-description">
              Tickets waiting for a review, answer or clarification
            </p>
            <ul className="agent-work-list">
              {summary.waiting.map((ticket) => (
                <li key={ticket.id}>
                  {ticketRow(
                    ticket,
                    false,
                    ticket.state.status === 'in-review' ? 'Awaiting review' : 'Waiting',
                  )}
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </div>
  );
}
