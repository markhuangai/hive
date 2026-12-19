import { useEffect, useRef, type ReactElement, type MouseEvent } from 'react';
import { formatRoute } from '../../routing';
import type { AttemptTarget, WorkspaceKind } from '../../routing';
import { LinkedHandoff } from './LinkedHandoff';
import { WorkReadiness } from '../../live/WorkReadiness';
import type { Workspace } from '../../workspace/store';
import {
  formatActorName,
  formatTicketStatus,
  type Ticket,
  type TicketDetail,
  type TicketId,
  type TicketKey,
} from './ticket';

interface RootChatPanelProps {
  workspaceKind: WorkspaceKind;
  workspace: Workspace;
  tickets: readonly Ticket[];
  threadError: string | null;
  selectedTicket: Ticket | null;
  selectedDetail: TicketDetail | null;
  detailLoading: boolean;
  detailError: string | null;
  onSelectThread: (ticketId: TicketId | null) => void;
  onRetryDetail: () => void;
  onCloseDrawer: () => void;
  onOpenTicket: (ticketKey: TicketKey, attempt?: AttemptTarget) => void;
  composer: ReactElement;
}
function isPlainLeftClick(event: MouseEvent<HTMLAnchorElement>): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

function formatMessageTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
}

export function RootChatPanel({
  composer,
  workspaceKind,
  workspace,
  tickets,
  threadError,
  selectedTicket,
  selectedDetail,
  detailLoading,
  detailError,
  onSelectThread,
  onRetryDetail,
  onCloseDrawer,
  onOpenTicket,
}: RootChatPanelProps) {
  const { rootAgent } = workspace;
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  return (
    <section className="chat-panel" aria-labelledby="root-chat-title">
      <div className="drawer-bar">
        <div className="drawer-bar-left">
          <h2 id="root-chat-title" ref={headingRef} tabIndex={-1} className="drawer-bar-title">
            Talk to {rootAgent.name}
          </h2>
        </div>
        <div className="drawer-bar-right">
          <button
            type="button"
            className={selectedTicket === null ? 'btn btn-sm btn-primary' : 'btn btn-sm'}
            onClick={() => {
              onSelectThread(null);
            }}
          >
            New request
          </button>
          <button
            type="button"
            className="btn btn-sm btn-icon"
            aria-label="Close chat drawer"
            onClick={onCloseDrawer}
          >
            ✕
          </button>
        </div>
      </div>

      <div className="drawer-scroll">
        {threadError && (
          <p className="failure" role="alert">
            {threadError}
          </p>
        )}
        {tickets.length > 0 && (
          <ul className="thread-list" aria-label={`Threads with ${rootAgent.name}`}>
            {tickets.map((boardTicket) => {
              const isSelected = selectedTicket?.id === boardTicket.id;
              const ticket = isSelected ? selectedTicket : boardTicket;
              const href = formatRoute({
                kind: 'ticket',
                workspace: workspaceKind,
                ticketKey: ticket.key,
              });
              return (
                <li key={ticket.id} className={isSelected ? 'thread-item selected' : 'thread-item'}>
                  <button
                    type="button"
                    className="thread-select"
                    aria-current={isSelected ? 'true' : undefined}
                    onClick={() => {
                      onSelectThread(ticket.id);
                    }}
                  >
                    <span className="thread-item-head">
                      <span className="ticket-key">{ticket.key}</span>
                      <span
                        className={
                          ticket.state.status === 'in-progress' ? 'chip chip-live' : 'chip'
                        }
                      >
                        {formatTicketStatus(ticket.state.status)}
                      </span>
                    </span>
                    <span className="thread-item-preview">{ticket.openingMessage}</span>
                  </button>
                  <a
                    className="thread-open-link"
                    href={href}
                    onClick={(event) => {
                      if (isPlainLeftClick(event)) {
                        event.preventDefault();
                        onOpenTicket(ticket.key);
                      }
                    }}
                  >
                    Open {ticket.key}
                  </a>
                </li>
              );
            })}
          </ul>
        )}

        {selectedTicket === null ? (
          <div className="chat-body">{composer}</div>
        ) : (
          <div className="chat-body">
            <div className="thread-active-bar">
              <div className="drawer-bar-left">
                <span className="ticket-key">{selectedTicket.key}</span>
                <span
                  className={
                    selectedTicket.state.status === 'in-progress' ? 'chip chip-live' : 'chip'
                  }
                >
                  {formatTicketStatus(selectedTicket.state.status)}
                </span>
                {selectedTicket.escalationLink && (
                  <a
                    className="ticket-key-link"
                    href={formatRoute({
                      kind: 'ticket',
                      workspace: workspaceKind,
                      ticketKey: selectedTicket.escalationLink.ticketKey,
                    })}
                    onClick={(event) => {
                      if (selectedTicket.escalationLink && isPlainLeftClick(event)) {
                        event.preventDefault();
                        onOpenTicket(selectedTicket.escalationLink.ticketKey);
                      }
                    }}
                  >
                    {selectedTicket.escalationLink.ticketKey}
                  </a>
                )}
              </div>
            </div>
            {detailError !== null ? (
              <div className="failure" role="alert">
                <p>{detailError}</p>
                <button type="button" className="btn btn-sm" onClick={onRetryDetail}>
                  Retry loading thread
                </button>
              </div>
            ) : detailLoading && !selectedDetail ? (
              <p className="loading">Loading thread…</p>
            ) : (
              <ol className="message-list">
                {(selectedDetail?.ticket.id === selectedTicket.id
                  ? selectedDetail.messages
                  : []
                ).map((message) => (
                  <li
                    key={message.id}
                    className={
                      message.actor.kind === 'owner'
                        ? 'message-item message-owner'
                        : 'message-item message-agent'
                    }
                  >
                    <div className="message-meta">
                      <strong>{formatActorName(message.actor, [rootAgent])}</strong>
                      <time dateTime={message.createdAt}>
                        {formatMessageTime(message.createdAt)}
                      </time>
                    </div>
                    <p className="message-body">{message.body}</p>
                  </li>
                ))}
              </ol>
            )}

            {selectedDetail?.ticket.id === selectedTicket.id && selectedDetail.readiness && (
              <WorkReadiness readiness={selectedDetail.readiness} />
            )}
            {selectedDetail?.ticket.id === selectedTicket.id &&
              selectedDetail.ticket.escalationLink && (
                <LinkedHandoff link={selectedDetail.ticket.escalationLink} open={onOpenTicket} />
              )}
            {composer}
          </div>
        )}
      </div>
    </section>
  );
}
