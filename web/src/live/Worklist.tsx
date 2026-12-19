import { useState } from 'react';
import { z } from 'zod';
import { WorkspaceLink } from '../features/organization/WorkspaceLink';
import { EvidenceList } from '../features/tickets/ReviewControls';
import { TicketSchema, TicketRevisionSchema } from '../features/tickets/ticket';
import { AgentIdSchema } from '../features/agents/agent';
import { useOwnerRead, useOwnerWrite } from './ownerControls';
import { WorkReadiness } from './WorkReadiness';
import {
  Readiness,
  selectStart,
  StartInput,
  StartMode,
  StartSelector,
  WorkActionKind,
} from './start';
import type { Route } from '../routing';

const item = TicketSchema.extend({
  actionKind: WorkActionKind,
  actionId: z.string(),
  revisions: z.array(TicketRevisionSchema).optional(),
  readiness: Readiness.nullish(),
});
const schema = z.object({
  active: z.int().nonnegative(),
  target: z.int().nonnegative(),
  draining: z.boolean(),
  now: z.array(item),
  next: item.nullish(),
  queue: z.array(item),
  waiting: z.array(item),
  startMode: StartMode.optional(),
  startModeRevision: z.int().nonnegative().optional(),
  readiness: Readiness.nullish(),
  manual: z.array(item.extend({ start: StartSelector.optional() })).optional(),
});
type WorkItem = z.infer<typeof item> & { start?: z.infer<typeof StartSelector> | undefined };

export function Worklist({
  agentId,
  navigate,
}: {
  agentId: string;
  navigate: (next: Route) => void;
}) {
  const path = '/api/tickets/work/' + encodeURIComponent(agentId);
  const { data: work, failed, refresh } = useOwnerRead(path, schema, true);
  const [receipt, setReceipt] = useState<{ occurrence: string; previous: typeof work }>();
  const justSelected = receipt && receipt.previous === work ? receipt.occurrence : undefined;
  const write = useOwnerWrite(path, StartInput, selectStart, (response) => {
    setReceipt({ occurrence: response.occurrence, previous: work });
    refresh();
  });
  const reviews = agentId === 'owner';
  function select(ticket: WorkItem) {
    const start = ticket.start;
    if (
      reviews ||
      !start?.selectable ||
      ticket.readiness?.status === 'paused' ||
      start.selected ||
      start.occurrence === justSelected ||
      write.locked
    )
      return;
    void write.save(
      StartInput.parse({
        ticketKey: ticket.key,
        operationId: crypto.randomUUID(),
        agentId: AgentIdSchema.parse(agentId),
        actionId: ticket.actionId,
        actionKind: ticket.actionKind,
        occurrence: start.occurrence,
        expectedClaimId: start.expectedClaimId,
        expectedGeneration: start.expectedGeneration,
        expectedModeRevision: start.expectedModeRevision,
      }),
    );
  }
  const projectedManual = reviews ? [] : (work?.manual ?? []);
  const next = reviews ? null : work?.next;
  const selection =
    next &&
    projectedManual.find(
      (row) =>
        row.key === next.key &&
        row.actionId === next.actionId &&
        row.actionKind === next.actionKind,
    );
  const nextRow = next && { ...next, start: selection ? selection.start : undefined };
  const manual = projectedManual.filter((row) => row !== selection);
  const manualIds = new Set(projectedManual.map((ticket) => ticket.actionId));
  const outsideManual = (items: WorkItem[]) =>
    items.filter((ticket) => !manualIds.has(ticket.actionId));
  const panels: readonly (readonly [string, WorkItem[]])[] = work
    ? [
        [reviews ? 'Active reviews' : 'Now', work.now],
        [reviews ? 'Queued reviews' : 'Next', reviews ? work.queue : nextRow ? [nextRow] : []],
        ...(work.startMode === 'manual' && !reviews ? [['Manual starts', manual] as const] : []),
        ['Waiting', outsideManual(work.waiting)],
      ]
    : [];

  return (
    <div className="agent-work">
      <div className="agent-work-toolbar">
        {!failed && (
          <p className="agent-work-summary">
            {work
              ? reviews
                ? `${String(work.now.length)} active · ${String(work.queue.length)} queued · ${String(work.waiting.length)} waiting`
                : `Scale ${String(work.target)} · ${String(work.active)} active${work.draining ? ' · draining' : ''}`
              : reviews
                ? 'Loading reviews…'
                : 'Loading work…'}
          </p>
        )}
        <button type="button" className="btn btn-sm" onClick={refresh}>
          Refresh work
        </button>
      </div>
      {!reviews && work?.readiness && <WorkReadiness readiness={work.readiness} />}
      {failed && (
        <p role="alert" className="failure">
          Work unavailable. Refresh to retry.
        </p>
      )}
      {!reviews && write.failure && (
        <p role="alert" className="failure">
          {write.failure}
        </p>
      )}
      {!reviews && write.pending && (
        <button
          type="button"
          className="btn btn-sm"
          disabled={write.busy}
          onClick={() => void write.retry()}
        >
          Check original Start selection
        </button>
      )}
      {work && (
        <div className="agent-work-panels">
          {panels.map(([title, items]) => (
            <section key={title} className="agent-work-panel" aria-label={title}>
              <div className="agent-work-heading">
                <h2>{title}</h2>
                <span className="col-count">{items.length}</span>
              </div>
              {title === 'Manual starts' && (
                <p className="muted-note">
                  Start selects one action. Running it still requires an eligible, authorized runner
                  and provider; provider charges can apply. This does not approve a result.
                </p>
              )}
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
                      {!reviews && ticket.readiness && (
                        <WorkReadiness readiness={ticket.readiness} />
                      )}
                      {!reviews &&
                        ticket.start &&
                        (ticket.start.selected || ticket.start.occurrence === justSelected ? (
                          <p className="muted-note">Selected · queued for an eligible runner</p>
                        ) : (
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={
                              !ticket.start.selectable ||
                              ticket.readiness?.status === 'paused' ||
                              write.locked
                            }
                            onClick={() => {
                              select(ticket);
                            }}
                          >
                            Start {ticket.key}
                          </button>
                        ))}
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
