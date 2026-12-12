import { useEffect, useRef, type RefObject } from 'react';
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
  selectedDrawerTicketId: TicketId | null;
  chatOpen: boolean;
  chatTriggerRef: RefObject<HTMLButtonElement | null>;
  restoreFocusTicketKey: string | null;
  onFocusRestored: () => void;
  onOpenTicket: (ticketKey: TicketKey) => void;
  onSelectTicketDrawer: (ticketId: TicketId) => void;
  onOpenChatDrawer: () => void;
  onClaimTicket: (ticketId?: TicketId) => void;
}

function getInitials(name: string): string {
  const parts = name
    .trim()
    .split(/\s+/)
    .filter((part) => part.length > 0);
  if (parts.length === 0) {
    return 'H';
  }
  const first = parts[0]?.[0] ?? '';
  const last = parts.length > 1 ? (parts[parts.length - 1]?.[0] ?? '') : '';
  return `${first}${last}`.toUpperCase();
}

export function RootBoard({
  workspaceKind,
  workspace,
  tickets,
  activeActor,
  notice,
  actionError,
  claiming,
  selectedDrawerTicketId,
  chatOpen,
  chatTriggerRef,
  restoreFocusTicketKey,
  onFocusRestored,
  onOpenTicket,
  onSelectTicketDrawer,
  onOpenChatDrawer,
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

  const todo = tickets.filter((ticket) => ticket.state.status === 'todo');
  const inProgress = tickets.filter((ticket) => ticket.state.status === 'in-progress');

  const lanes = [
    {
      title: 'To Do',
      dotClass: 'status-dot',
      items: todo,
    },
    {
      title: 'In Progress',
      dotClass: inProgress.length > 0 ? 'status-dot is-live' : 'status-dot is-live-idle',
      items: inProgress,
    },
    {
      title: 'Waiting',
      dotClass: 'status-dot is-wait',
      items: [] as readonly Ticket[],
    },
    {
      title: 'In Review',
      dotClass: 'status-dot is-review',
      items: [] as readonly Ticket[],
    },
    {
      title: 'Done',
      dotClass: 'status-dot is-done',
      items: [] as readonly Ticket[],
    },
  ] as const;

  return (
    <section ref={boardRef} className="board" aria-labelledby="board-title">
      <div className="sheet-header">
        <div className="sheet-title-group">
          <span className="avatar" aria-hidden="true">
            {getInitials(rootAgent.name)}
          </span>
          <div className="sheet-headings">
            <div className="sheet-title-row">
              <h1 className="sheet-company">{company.name}</h1>
              <span className="prefix-pill" data-testid="ticket-prefix">
                {board.prefix}
              </span>
            </div>
            <h2 id="board-title" className="sheet-board-title">
              {rootAgent.name}’s board
            </h2>
          </div>
        </div>

        <div className="header-actions">
          {activeActor.kind === 'agent' && todo.length > 0 && (
            <button
              type="button"
              className="btn"
              disabled={claiming}
              onClick={() => {
                onClaimTicket();
              }}
            >
              Claim oldest ticket
            </button>
          )}
          <button
            ref={chatTriggerRef}
            type="button"
            className={chatOpen ? 'btn btn-accent-soft' : 'btn btn-primary'}
            aria-expanded={chatOpen}
            onClick={onOpenChatDrawer}
          >
            Talk to {rootAgent.name}
          </button>
        </div>
      </div>

      {notice && <p className="notice">{notice}</p>}
      {actionError && (
        <div className="failure board-error" role="alert">
          {actionError}
        </div>
      )}

      {tickets.length === 0 && (
        <p className="empty">No tickets yet. Work assigned to {rootAgent.name} will appear here.</p>
      )}

      <div className="kanban-5col">
        {lanes.map((lane) => (
          <section className="kanban-col" key={lane.title} aria-label={lane.title}>
            <div className="col-head">
              <h3 className="col-title">
                <span className={lane.dotClass} aria-hidden="true" />
                {lane.title}
              </h3>
              <span className="col-count">{lane.items.length}</span>
            </div>
            <div className="col-cards">
              {lane.items.length === 0 ? (
                <p className="empty-slot">No tickets</p>
              ) : (
                lane.items.map((ticket) => (
                  <TicketCard
                    key={ticket.id}
                    workspaceKind={workspaceKind}
                    ticket={ticket}
                    rootAgent={rootAgent}
                    activeActor={activeActor}
                    claiming={claiming}
                    selected={selectedDrawerTicketId === ticket.id}
                    onOpenTicket={onOpenTicket}
                    onSelectTicket={onSelectTicketDrawer}
                    onClaimTicket={(ticketId) => {
                      onClaimTicket(ticketId);
                    }}
                  />
                ))
              )}
            </div>
          </section>
        ))}
      </div>
    </section>
  );
}
