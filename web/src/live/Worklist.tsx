import { useEffect, useState } from 'react';
import { z } from 'zod';
import { WorkspaceLink } from '../features/organization/WorkspaceLink';
import { EvidenceList } from '../features/tickets/ReviewControls';
import { TicketSchema, TicketRevisionSchema } from '../features/tickets/ticket';
import { request } from './api';
import type { Route } from '../routing';

const item = TicketSchema.extend({
  actionKind: z.enum(['assignment', 'clarification', 'review', 'dispatch']),
  actionId: z.string(),
  revisions: z.array(TicketRevisionSchema).optional(),
});
const schema = z.object({
  active: z.number().int(),
  target: z.number().int(),
  draining: z.boolean(),
  now: z.array(item),
  queue: z.array(item),
  waiting: z.array(item),
});
export function Worklist({
  agentId,
  navigate,
}: {
  agentId: string;
  navigate: (next: Route) => void;
}) {
  const [work, setWork] = useState<z.infer<typeof schema>>();
  const [failure, setFailure] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let current = true;
    function refresh() {
      setRevision((n) => n + 1);
    }
    window.addEventListener('hive:reconnected', refresh);
    void request('/api/tickets/work/' + encodeURIComponent(agentId), schema)
      .then((value) => {
        if (current) {
          setWork(value);
          setFailure(false);
        }
      })
      .catch(() => {
        if (current) setFailure(true);
      });
    return () => {
      current = false;
      window.removeEventListener('hive:reconnected', refresh);
    };
  }, [agentId, revision]);
  const reviews = agentId === 'owner';
  return (
    <div className="agent-work">
      <button
        className="btn btn-sm"
        onClick={() => {
          setRevision((n) => n + 1);
        }}
      >
        Refresh work
      </button>
      {failure && <p role="alert">Work unavailable. Refresh to retry.</p>}
      {work && !failure && (
        <>
          {!reviews && (
            <p className="agent-work-summary">
              Scale {work.target} · {work.active} active{work.draining ? ' · draining' : ''}
            </p>
          )}
          <div className="agent-work-panels">
            {(
              [
                [reviews ? 'Active reviews' : 'Now', work.now],
                [
                  reviews ? 'Queued reviews' : 'Next',
                  reviews ? work.queue : work.queue.slice(0, 1),
                ],
                ['Waiting', work.waiting],
              ] as const
            ).map(([title, items]) => (
              <section key={title} className="agent-work-panel" aria-label={title}>
                <h2>{title}</h2>
                {items.length === 0 ? (
                  <p className="agent-work-empty">No tickets</p>
                ) : (
                  <ul className="agent-work-list">
                    {items.map((ticket) => (
                      <li key={ticket.actionId}>
                        <WorkspaceLink
                          to={{ kind: 'ticket', workspace: 'owner', ticketKey: ticket.key }}
                          navigate={navigate}
                        >
                          {ticket.key}
                        </WorkspaceLink>{' '}
                        · {ticket.actionKind}
                        <p>{ticket.brief?.title ?? ticket.openingMessage}</p>
                        {ticket.revisions?.slice(-1).map((r) => (
                          <div key={r.id}>
                            <p>{r.result}</p>
                            <EvidenceList evidence={r.evidence} />
                          </div>
                        ))}{' '}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
