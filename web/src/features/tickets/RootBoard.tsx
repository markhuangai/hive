import { useEffect, useRef } from 'react';
import type { WorkspaceKind } from '../../workspace/database';
import type { Workspace } from '../../workspace/store';
import type { Actor, Ticket, TicketId, TicketKey } from './ticket';
import { TicketCard } from './TicketCard';

interface RootBoardProps {
  workspaceKind: WorkspaceKind;
  workspace: Workspace;
  tickets: readonly Ticket[];
  activeActor: Actor;
  notice: string | null;
  actionError: string | null;
  claiming: boolean;
  restoreFocusTicketKey: string | null;
  onFocusRestored: () => void;
  onOpenTicket: (ticketKey: TicketKey) => void;
  onClaimTicket: (ticketId?: TicketId) => void;
}

export function RootBoard({
  workspaceKind,
  workspace,
  tickets,
  activeActor,
  notice,
  actionError,
  claiming,
  restoreFocusTicketKey,
  onFocusRestored,
  onOpenTicket,
  onClaimTicket,
}: RootBoardProps) {
  const { company, rootAgent, board } = workspace;
  const boardRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (restoreFocusTicketKey === null) {
      return;
    }
    const selector = `[data-ticket-card-id="${CSS.escape(restoreFocusTicketKey)}"]`;
    const cardLink = boardRef.current?.querySelector<HTMLAnchorElement>(selector);
    if (cardLink) {
      cardLink.focus();
    }
    onFocusRestored();
  }, [restoreFocusTicketKey, onFocusRestored, tickets]);

  const inProgress = tickets.filter((ticket) => ticket.state.status === 'in-progress');
  const todo = tickets.filter((ticket) => ticket.state.status === 'todo');

  const lanes = [
    {
      title: 'In Progress',
      caption: `The one ticket ${rootAgent.name} is working on`,
      items: inProgress,
    },
    {
      title: 'To Do',
      caption: 'Ready to pick up, in order',
      items: todo,
    },
    {
      title: 'Waiting',
      caption: 'Needs an answer or a review',
      items: [] as readonly Ticket[],
    },
  ] as const;

  return (
    <section ref={boardRef} className="board" aria-labelledby="board-title">
      <div className="board-head">
        <div>
          <h1>{company.name}</h1>
          <p className="root-manager">
            Root manager <strong>{rootAgent.name}</strong>
          </p>
        </div>
        <div className="prefix-stamp">
          <span className="stamp-label">Ticket prefix</span>
          <span className="stamp-value" data-testid="ticket-prefix">
            {board.prefix}
          </span>
          <span className="stamp-hint">
            Tickets here are numbered {board.prefix}-1, {board.prefix}-2, and so on.
          </span>
        </div>
      </div>

      {notice && <p className="notice">{notice}</p>}
      {actionError && (
        <div className="failure board-error" role="alert">
          {actionError}
        </div>
      )}

      <div className="board-section-head">
        <h2 id="board-title">{rootAgent.name}’s board</h2>
        {activeActor.kind === 'agent' && todo.length > 0 && (
          <button
            type="button"
            className="primary"
            disabled={claiming}
            onClick={() => {
              onClaimTicket();
            }}
          >
            Claim oldest ticket
          </button>
        )}
      </div>

      {tickets.length === 0 && (
        <p className="empty">No tickets yet. Work assigned to {rootAgent.name} will appear here.</p>
      )}

      <div className="lanes">
        {lanes.map((lane) => (
          <section className="lane" key={lane.title} aria-label={lane.title}>
            <div className="lane-head">
              <h3>{lane.title}</h3>
              <span className="lane-count">{lane.items.length}</span>
            </div>
            <p className="lane-caption">{lane.caption}</p>
            {lane.items.length > 0 && (
              <div className="lane-cards">
                {lane.items.map((ticket) => (
                  <TicketCard
                    key={ticket.id}
                    workspaceKind={workspaceKind}
                    ticket={ticket}
                    rootAgent={rootAgent}
                    activeActor={activeActor}
                    claiming={claiming}
                    onOpenTicket={onOpenTicket}
                    onClaimTicket={(ticketId) => {
                      onClaimTicket(ticketId);
                    }}
                  />
                ))}
              </div>
            )}
          </section>
        ))}
      </div>
    </section>
  );
}
