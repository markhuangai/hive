import type { MouseEvent } from 'react';
import { formatRoute } from '../../routing';
import type { WorkspaceKind } from '../../workspace/database';
import type { Agent } from '../agents/agent';
import {
  formatActorName,
  formatTicketKind,
  canClaimTicket,
  type Actor,
  type Ticket,
  type TicketId,
  type TicketKey,
} from './ticket';

interface TicketCardProps {
  workspaceKind: WorkspaceKind;
  ticket: Ticket;
  manager: Agent;
  agents: readonly Agent[];
  activeActor: Actor;
  claiming: boolean;
  selected: boolean;
  onOpenTicket: (ticketKey: TicketKey) => void;
  onSelectTicket: (ticketId: TicketId) => void;
  onClaimTicket: (ticketId: TicketId) => void;
}

function isPlainLeftClick(event: MouseEvent<HTMLAnchorElement>): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

export function TicketCard({
  workspaceKind,
  ticket,
  manager,
  agents,
  activeActor,
  claiming,
  selected,
  onOpenTicket,
  onSelectTicket,
  onClaimTicket,
}: TicketCardProps) {
  const href = formatRoute({ kind: 'ticket', workspace: workspaceKind, ticketKey: ticket.key });
  const isInProgress = ticket.state.status === 'in-progress';
  const reviewBadge =
    ticket.state.status === 'in-review'
      ? ticket.state.reviewPhase === 'active'
        ? 'Active review'
        : 'Queued review'
      : ticket.state.status === 'waiting'
        ? 'Waiting'
        : ticket.state.status === 'done'
          ? 'Done'
          : null;

  return (
    <article className={selected ? 'ticket-card is-selected' : 'ticket-card'}>
      <div className="ticket-card-content">
        <div className="ticket-card-top">
          <a
            className="ticket-key-link"
            href={href}
            onClick={(event) => {
              if (isPlainLeftClick(event)) {
                event.preventDefault();
                onOpenTicket(ticket.key);
              }
            }}
          >
            {ticket.key}
          </a>
          <div className="ticket-card-badges">
            <span className={isInProgress ? 'chip chip-live' : 'chip'}>
              {formatTicketKind(ticket.kind)}
            </span>
            {reviewBadge && (
              <span
                className={
                  ticket.state.status === 'in-review' && ticket.state.reviewPhase === 'active'
                    ? 'chip chip-live'
                    : 'chip'
                }
              >
                {reviewBadge}
              </span>
            )}
          </div>
        </div>
        <a
          className="ticket-card-link"
          href={href}
          data-ticket-card-id={ticket.key}
          aria-label={`Preview ${ticket.key} — ${ticket.openingMessage}`}
          aria-expanded={selected}
          onClick={(event) => {
            if (isPlainLeftClick(event)) {
              event.preventDefault();
              onSelectTicket(ticket.id);
            }
          }}
        >
          <p className="ticket-card-summary">{ticket.openingMessage}</p>
          <div className="ticket-card-meta">
            <span>
              {ticket.state.status === 'done'
                ? 'Approved'
                : `Next: ${formatActorName(ticket.nextActor, agents)}`}
            </span>
            <span className="ticket-card-msgs">
              {ticket.messageCount} {ticket.messageCount === 1 ? 'msg' : 'msgs'}
            </span>
          </div>
        </a>
      </div>
      {canClaimTicket(activeActor, manager, agents, ticket) && ticket.state.status === 'todo' && (
        <div className="ticket-card-actions">
          <button
            type="button"
            className="btn btn-sm"
            disabled={claiming}
            onClick={() => {
              onClaimTicket(ticket.id);
            }}
          >
            Claim {ticket.key}
          </button>
        </div>
      )}
    </article>
  );
}
