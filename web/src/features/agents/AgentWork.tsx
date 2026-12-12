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
  refresh?: unknown;
}

export function AgentWork({
  agent,
  store,
  workspace,
  navigate,
  revision,
  compact = false,
  refresh,
}: Props) {
  const [loaded, setLoaded] = useState<{
    identity: string;
    summary?: AgentWorkSummary;
    error?: string;
  } | null>(null);
  const identity = `${workspace}:${agent.id}:${String(revision)}`;
  useEffect(() => {
    const controller = new AbortController();
    void store.loadAgentWork(agent.id).then((result) => {
      if (controller.signal.aborted) return;
      setLoaded(
        result.status === 'loaded'
          ? { identity, summary: result.summary }
          : { identity, error: result.failure.errorType },
      );
    });
    return () => {
      controller.abort();
    };
  }, [agent.id, store, identity, refresh]);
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
  return (
    <div className="agent-work">
      <p role={current?.error ? 'alert' : undefined}>{caption}</p>
      <section aria-label="Now">
        <h2>Now</h2>
        {summary ? (
          summary.now.length ? (
            <ul>
              {summary.now.map((ticket) => (
                <li key={ticket.id}>{ticketLink(ticket)}</li>
              ))}
            </ul>
          ) : (
            <p>No active tickets</p>
          )
        ) : (
          <p>Work unavailable</p>
        )}
      </section>
      <section aria-label="Next">
        <h2>Next</h2>
        {summary ? (
          summary.next ? (
            ticketLink(summary.next)
          ) : (
            <p>No ready tickets</p>
          )
        ) : (
          <p>Work unavailable</p>
        )}
      </section>
    </div>
  );
}
