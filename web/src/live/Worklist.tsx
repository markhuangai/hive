import { WorkspaceLink } from '../features/organization/WorkspaceLink';
import { EvidenceList } from '../features/tickets/ReviewControls';
import type { Route } from '../routing';
import { useOwnerReviews, type WorkItem } from './agentWork';

export function OwnerReviews({ navigate }: { navigate: (next: Route) => void }) {
  const { data: work, failed, refresh } = useOwnerReviews();
  const panels: readonly (readonly [string, WorkItem[]])[] = work
    ? [
        ['Active reviews', work.now],
        ['Queued reviews', work.queue],
        ['Waiting', work.waiting],
      ]
    : [];
  return (
    <div className="agent-work">
      <div className="agent-work-toolbar">
        {!failed && (
          <p className="agent-work-summary">
            {work
              ? [
                  String(work.now.length) + ' active',
                  String(work.queue.length) + ' queued',
                  String(work.waiting.length) + ' waiting',
                ].join(' · ')
              : 'Loading reviews…'}
          </p>
        )}
        <button type="button" className="btn btn-sm" onClick={refresh}>
          Refresh work
        </button>
      </div>
      {failed && (
        <p role="alert" className="failure">
          Work unavailable. Refresh to retry.
        </p>
      )}
      {work && (
        <div className="agent-work-panels">
          {panels.map(([title, items]) => (
            <section key={title} className="agent-work-panel" aria-label={title}>
              <div className="agent-work-heading">
                <h2>{title}</h2>
                <span className="col-count">{items.length}</span>
              </div>
              {items.length === 0 ? (
                <p className="agent-work-empty">No tickets</p>
              ) : (
                <ul className="agent-work-list">
                  {items.map((ticket) => (
                    <li key={ticket.actionId} className="worklist-row">
                      <div className="worklist-row-head">
                        <WorkspaceLink
                          className="ticket-key-link"
                          to={{ kind: 'ticket', workspace: 'owner', ticketKey: ticket.key }}
                          navigate={navigate}
                        >
                          {ticket.key}
                        </WorkspaceLink>
                        <span className="chip">{ticket.actionKind}</span>
                      </div>
                      <p className="worklist-row-title">
                        {ticket.brief?.title ?? ticket.openingMessage}
                      </p>
                      {ticket.revisions?.slice(-1).map((r) => (
                        <div key={r.id} className="worklist-row-revision">
                          <p className="revision-result">{r.result}</p>
                          <EvidenceList evidence={r.evidence} />
                        </div>
                      ))}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
