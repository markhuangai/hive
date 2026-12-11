import type { MouseEvent } from 'react';
import { formatRoute } from '../../routing';
import type { WorkspaceKind } from '../../workspace/database';
import type { Agent } from '../agents/agent';
import {
  formatActorName,
  formatTicketKind,
  type Actor,
  type Ticket,
  type TicketId,
} from './ticket';

interface TicketCardProps {
  workspaceKind: WorkspaceKind;
  ticket: Ticket;
  rootAgent: Agent;
  activeActor: Actor;
  claiming: boolean;
  selected: boolean;
  onSelectTicket: (ticketId: TicketId) => void;
  onClaimTicket: (ticketId: TicketId) => void;
}

function isPlainLeftClick(event: MouseEvent<HTMLAnchorElement>): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

export function TicketCard({
  workspaceKind,
  ticket,
  rootAgent,
  activeActor,
  claiming,
  selected,
  onSelectTicket,
  onClaimTicket,
}: TicketCardProps) {
  const href = formatRoute({ kind: 'ticket', workspace: workspaceKind, ticketKey: ticket.key });
  const isInProgress = ticket.state.status === 'in-progress';

  return (
    <article className={selected ? 'ticket-card is-selected' : 'ticket-card'}>
      <a
        className="ticket-card-link"
        href={href}
        data-ticket-card-id={ticket.key}
        aria-expanded={selected}
        onClick={(event) => {
          if (isPlainLeftClick(event)) {
            event.preventDefault();
            onSelectTicket(ticket.id);
          }
        }}
      >
        <div className="ticket-card-top">
          <span className="ticket-key">{ticket.key}</span>
          <span className={isInProgress ? 'chip chip-live' : 'chip'}>
            {formatTicketKind(ticket.kind)}
          </span>
        </div>
        <p className="ticket-card-summary">{ticket.openingMessage}</p>
        <div className="ticket-card-meta">
          <span>Next: {formatActorName(ticket.nextActor, rootAgent)}</span>
          <span className="ticket-card-msgs">
            {ticket.messageCount} {ticket.messageCount === 1 ? 'msg' : 'msgs'}
          </span>
        </div>
      </a>
      {activeActor.kind === 'agent' && ticket.state.status === 'todo' && (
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
