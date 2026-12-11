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
  type TicketKey,
} from './ticket';

interface TicketCardProps {
  workspaceKind: WorkspaceKind;
  ticket: Ticket;
  rootAgent: Agent;
  activeActor: Actor;
  claiming: boolean;
  onOpenTicket: (ticketKey: TicketKey) => void;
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
  onOpenTicket,
  onClaimTicket,
}: TicketCardProps) {
  const href = formatRoute({ kind: 'ticket', workspace: workspaceKind, ticketKey: ticket.key });

  return (
    <article className="ticket-card">
      <a
        className="ticket-card-link"
        href={href}
        data-ticket-card-id={ticket.key}
        onClick={(event) => {
          if (isPlainLeftClick(event)) {
            event.preventDefault();
            onOpenTicket(ticket.key);
          }
        }}
      >
        <div className="ticket-card-top">
          <span className="ticket-key">{ticket.key}</span>
          <span className="ticket-badge">{formatTicketKind(ticket.kind)}</span>
        </div>
        <p className="ticket-card-summary">{ticket.openingMessage}</p>
        <div className="ticket-card-meta">
          <span>From {formatActorName(ticket.requester, rootAgent)}</span>
          <span>Next: {formatActorName(ticket.nextActor, rootAgent)}</span>
        </div>
      </a>
      {activeActor.kind === 'agent' && ticket.state.status === 'todo' && (
        <div className="ticket-card-actions">
          <button
            type="button"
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
