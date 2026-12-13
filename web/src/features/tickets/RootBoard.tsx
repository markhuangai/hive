import { getInitials, type Agent } from '../agents/agent';
import { useEffect, useRef, type RefObject } from 'react';
import type { WorkspaceKind } from '../../workspace/database';
import type { Workspace } from '../../workspace/store';
import {
  summarizeAgentWork,
  type Actor,
  type Ticket,
  type TicketId,
  type TicketKey,
} from './ticket';
import type { BoardContext } from './board';
import { TicketCard } from './TicketCard';

interface RootBoardProps {
  workspaceKind: WorkspaceKind;
  workspace: Workspace;
  selection: BoardContext;
  tickets: readonly Ticket[];
  crossBoardReviews?: readonly Ticket[];
  agents: readonly Agent[];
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
  liveEmpty?: boolean;
}

export function RootBoard({
  workspaceKind,
  workspace,
  selection,
  tickets,
  crossBoardReviews = [],
  agents,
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
  liveEmpty = false,
}: RootBoardProps) {
  const { board, manager } = selection;
  const isRoot = board.id === workspace.board.id;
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

  const worker =
    activeActor.kind === 'agent'
      ? agents.find(
          (agent) =>
            agent.id === activeActor.agentId &&
            (agent.id === manager.id || (agent.kind === 'sme' && agent.managerId === manager.id)),
        )
      : undefined;
  const summary = worker
    ? summarizeAgentWork(worker, [...tickets, ...crossBoardReviews], board.id)
    : null;
  const nextAssignment = summary?.nextItem?.kind === 'assignment' ? summary.nextItem.ticket : null;
  const nextReview = summary?.nextItem?.kind === 'review' ? summary.nextItem.ticket : null;
  const todo = tickets.filter((ticket) => ticket.state.status === 'todo');
  const inProgress = tickets.filter((ticket) => ticket.state.status === 'in-progress');
  const waiting = tickets.filter((ticket) => ticket.state.status === 'waiting');
  const inReview = tickets.filter((ticket) => ticket.state.status === 'in-review');
  const done = tickets.filter((ticket) => ticket.state.status === 'done');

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
      items: waiting,
    },
    {
      title: 'In Review',
      dotClass: 'status-dot is-review',
      items: inReview,
    },
    {
      title: 'Done',
      dotClass: 'status-dot is-done',
      items: done,
    },
  ] as const;

  return (
    <section ref={boardRef} className="board" aria-labelledby="board-title">
      <div className="sheet-header">
        <div className="sheet-title-group">
          <span className="avatar" aria-hidden="true">
            {getInitials(manager.name)}
          </span>
          <div className="sheet-headings">
            <div className="sheet-title-row">
              <h1 className="sheet-company">{isRoot ? workspace.company.name : board.teamName}</h1>
              <span className="prefix-pill" data-testid="ticket-prefix">
                {board.prefix}
              </span>
            </div>
            <h2 id="board-title" className="sheet-board-title">
              {manager.name}’s board
            </h2>
          </div>
        </div>

        <div className="header-actions">
          {worker && nextAssignment && (
            <button
              type="button"
              className="btn"
              disabled={claiming}
              onClick={() => {
                onClaimTicket(nextAssignment.id);
              }}
            >
              Claim oldest ticket
            </button>
          )}
          {worker && !nextAssignment && nextReview && (
            <button
              type="button"
              className="btn"
              onClick={() => {
                onOpenTicket(nextReview.key);
              }}
            >
              Review {nextReview.key} next
            </button>
          )}
          {isRoot && !liveEmpty && (
            <button
              ref={chatTriggerRef}
              type="button"
              className={chatOpen ? 'btn btn-accent-soft' : 'btn btn-primary'}
              aria-expanded={chatOpen}
              onClick={onOpenChatDrawer}
            >
              Talk to {manager.name}
            </button>
          )}
        </div>
      </div>

      {notice && <p className="notice">{notice}</p>}
      {actionError && (
        <div className="failure board-error" role="alert">
          {actionError}
        </div>
      )}

      {tickets.length === 0 && (
        <p className="empty">No tickets yet. Work assigned to {manager.name} will appear here.</p>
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
                    manager={manager}
                    agents={agents}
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
