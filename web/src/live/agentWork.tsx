import { v4 as randomUUID } from 'uuid';
import { useState } from 'react';
import { z } from 'zod';
import { TicketSchema, TicketRevisionSchema, type Ticket } from '../features/tickets/ticket';
import type { AgentId } from '../features/agents/agent';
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

const item = TicketSchema.extend({
  actionKind: WorkActionKind,
  actionId: z.string(),
  actionNumber: z.int().positive().optional(),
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
export type WorkItem = z.infer<typeof item> & { start?: z.infer<typeof StartSelector> | undefined };

const sharedStatuses = new Set<Readiness['status']>([
  'unconfigured',
  'stopped',
  'paused',
  'invalid-binding',
  'configuration-pending',
  'runner-missing',
  'runner-incompatible',
  'runner-busy',
  'runner-affinity',
  'authorization-required',
  'relay-unavailable',
  'agent-busy',
  'waiting-for-start',
  'queued',
]);

export function useOwnerReviews() {
  return useOwnerRead('/api/tickets/work/owner', schema, true);
}

export function useAgentWork(agentId: AgentId | undefined) {
  const path = agentId ? '/api/tickets/work/' + encodeURIComponent(agentId) : null;
  const { data: work, failed, refresh } = useOwnerRead(path, schema, true);
  const [receipt, setReceipt] = useState<{ occurrence: string; previous: typeof work }>();
  const justSelected = receipt && receipt.previous === work ? receipt.occurrence : undefined;
  const write = useOwnerWrite(path, StartInput, selectStart, (response) => {
    setReceipt({ occurrence: response.occurrence, previous: work });
    refresh();
  });
  function select(ticket: WorkItem) {
    const start = ticket.start;
    if (
      !agentId ||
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
        operationId: randomUUID(),
        agentId,
        actionId: ticket.actionId,
        actionKind: ticket.actionKind,
        occurrence: start.occurrence,
        expectedClaimId: start.expectedClaimId,
        expectedGeneration: start.expectedGeneration,
        expectedModeRevision: start.expectedModeRevision,
      }),
    );
  }
  const cards = new Map<Ticket['id'], { ticket: Ticket; actions: Map<string, WorkItem> }>();
  const shared =
    work?.readiness && sharedStatuses.has(work.readiness.status) ? work.readiness : null;
  if (work) {
    for (const item of [...work.now, ...work.queue, ...work.waiting, ...(work.manual ?? [])]) {
      const card = cards.get(item.id) ?? { ticket: item, actions: new Map<string, WorkItem>() };
      // A selected Manual occurrence can also be Next or hold an existing slot.
      card.actions.set(item.actionId, { ...card.actions.get(item.actionId), ...item });
      cards.set(item.id, card);
    }
  }

  function actions(ticket: Ticket) {
    const card = cards.get(ticket.id);
    if (!card) return null;
    return Array.from(card.actions.values(), (item) => {
      const start = item.start;
      const selected = start && (start.selected || start.occurrence === justSelected);
      const next = work?.next?.actionId === item.actionId;
      const showKind = next || card.actions.size > 1 || item.actionKind !== 'assignment';
      const label = item.actionNumber
        ? item.actionKind + ' #' + String(item.actionNumber)
        : item.actionKind;
      const readiness = item.readiness?.status === shared?.status ? null : item.readiness;
      if (!start && !showKind && !readiness) return null;
      return (
        <div className="board-action" key={item.actionId}>
          {showKind && (!start || selected || next) && (
            <span>
              {next && <strong>Next · </strong>}
              {label}
            </span>
          )}
          {readiness && <WorkReadiness readiness={readiness} />}
          {start &&
            (selected ? (
              <p className="muted-note">Selected · queued for an eligible runner</p>
            ) : (
              <button
                type="button"
                className="btn btn-sm"
                disabled={!start.selectable || item.readiness?.status === 'paused' || write.locked}
                onClick={() => {
                  select(item);
                }}
              >
                Start {item.key}
                {showKind && ' ' + label}
              </button>
            ))}
        </div>
      );
    });
  }

  const summary = agentId && (
    <div className="board-work-summary">
      {failed ? (
        <p role="alert" className="failure">
          Work unavailable. Refresh to retry.
        </p>
      ) : work ? (
        <>
          <p className="agent-work-summary">
            Scale {work.target} · {work.active} occupied {work.active === 1 ? 'slot' : 'slots'}
            {work.draining ? ' · draining' : ''} · {work.waiting.length} waiting
          </p>
          {shared && <p className="muted-note">{shared.message}</p>}
          {work.startMode === 'manual' && (
            <p className="muted-note">
              Start queues one action for an authorized runner. Provider charges can apply. Reviews
              still require a decision.
            </p>
          )}
        </>
      ) : (
        <p role="status">Loading work…</p>
      )}
      {write.failure && (
        <p role="alert" className="failure">
          {write.failure}
        </p>
      )}
      {write.pending && (
        <button
          type="button"
          className="btn btn-sm"
          disabled={write.busy}
          onClick={() => void write.retry()}
        >
          Check original Start selection
        </button>
      )}
    </div>
  );
  return {
    tickets: Array.from(cards.values(), (card) => card.ticket),
    actions,
    summary,
    refresh,
    loaded: !!work,
  };
}
