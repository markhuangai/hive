import {
  useEffect,
  useRef,
  useState,
  type ReactElement,
  type MouseEvent,
  type SubmitEvent,
} from 'react';
import { formatRoute } from '../../routing';
import type { WorkspaceKind } from '../../workspace/database';
import type {
  AppendMessageResult,
  ClarificationActionResult,
  CreateTicketResult,
  Workspace,
} from '../../workspace/store';
import {
  clearDraft,
  draftStorageKey,
  loadDraft,
  rotateDraftOperationId,
  saveDraftBody,
  type ComposerDraft,
} from './drafts';
import {
  formatActorName,
  formatTicketStatus,
  isAssignedManager,
  newOperationId,
  type Actor,
  type OperationId,
  type ResolveClarificationInput,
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
  claimError: string | null;
  activeActor: Actor;
  claiming: boolean;
  onSelectThread: (ticketId: TicketId | null) => void;
  onRetryDetail: () => void;
  onCloseDrawer: () => void;
  onOpenTicket: (ticketKey: TicketKey) => void;
}
type ChatActions =
  | {
      mode: 'live';
      composer: ReactElement;
      onCreateRequest?: never;
      onAppendMessage?: never;
      onClaimTicket?: never;
      onResolveClarification?: never;
    }
  | {
      mode?: 'prototype';
      composer?: never;
      onCreateRequest: (body: string, operationId: OperationId) => Promise<CreateTicketResult>;
      onAppendMessage: (
        ticketId: TicketId,
        body: string,
        operationId: OperationId,
      ) => Promise<AppendMessageResult>;
      onClaimTicket: (ticketId: TicketId) => void;
      onResolveClarification?: (
        input: ResolveClarificationInput,
      ) => Promise<ClarificationActionResult>;
    };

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

function describeCreateError(
  result: Exclude<CreateTicketResult, { status: 'created' | 'replayed' }>,
): string {
  if (result.status === 'failed') {
    return `Hive couldn’t send your request because browser storage reported ${result.failure.errorType}.`;
  }
  switch (result.reason) {
    case 'message-empty':
      return 'Enter a request before sending.';
    case 'workspace-not-set-up':
      return 'Set up a company before sending requests.';
    case 'operation-id-conflict':
      return 'This draft conflicted with a previous operation. Try sending again.';
  }
}

function describeAppendError(
  result: Exclude<AppendMessageResult, { status: 'appended' | 'replayed' }>,
  rootName: string,
): string {
  if (result.status === 'failed') {
    return `Hive couldn’t send your message because browser storage reported ${result.failure.errorType}.`;
  }
  switch (result.reason) {
    case 'message-empty':
      return 'Enter a message before sending.';
    case 'ticket-not-in-progress':
      return `${rootName} must claim this ticket into In Progress before asking a follow-up.`;
    case 'actor-not-assignee':
      return 'Only the assigned manager can post an agent follow-up on this ticket.';
    case 'actor-not-requester':
      return 'Only the requester can post an owner reply on this ticket.';
    case 'ticket-not-found':
      return 'This ticket could not be found in browser storage.';
    case 'workspace-not-set-up':
      return 'Set up a company before posting messages.';
    case 'operation-id-conflict':
      return 'This draft conflicted with a previous operation. Try sending again.';
  }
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
  claimError,
  activeActor,
  claiming,
  onSelectThread,
  onRetryDetail,
  onCloseDrawer,
  onOpenTicket,
  onCreateRequest,
  onAppendMessage,
  onClaimTicket,
  onResolveClarification,
}: RootChatPanelProps & ChatActions) {
  const { rootAgent } = workspace;
  const headingRef = useRef<HTMLHeadingElement>(null);
  const composerKey = draftStorageKey(workspaceKind, workspace.company.id, selectedTicket?.id);

  const [composerState, setComposerState] = useState<{
    key: string;
    draft: ComposerDraft;
    error: string | null;
  }>(() => ({
    key: composerKey,
    draft: composer ? { body: '', operationId: newOperationId() } : loadDraft(composerKey),
    error: null,
  }));
  const [sending, setSending] = useState(false);
  const [linkingReply, setLinkingReply] = useState(false);
  const [linkError, setLinkError] = useState<string | null>(null);

  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  const activeDraft =
    composer || composerState.key === composerKey ? composerState.draft : loadDraft(composerKey);
  const composerError = composerState.key === composerKey ? composerState.error : null;

  function updateDraftBody(body: string) {
    const next = saveDraftBody(composerKey, activeDraft, body);
    setComposerState({ key: composerKey, draft: next, error: null });
  }

  async function handleNewRequestSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!onCreateRequest || sending) return;
    const submitted = activeDraft;
    setSending(true);
    setComposerState({ key: composerKey, draft: submitted, error: null });
    const result = await onCreateRequest(submitted.body, submitted.operationId);
    setSending(false);
    if (result.status === 'created' || result.status === 'replayed') {
      setComposerState({
        key: composerKey,
        draft: clearDraft(composerKey, submitted),
        error: null,
      });
      onSelectThread(result.ticket.id);
      return;
    }
    const nextDraft =
      result.status === 'rejected' && result.reason === 'operation-id-conflict'
        ? rotateDraftOperationId(composerKey, submitted)
        : submitted;
    setComposerState({
      key: composerKey,
      draft: nextDraft,
      error: describeCreateError(result),
    });
  }

  async function handleReplySubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!onAppendMessage || sending || !selectedTicket) return;
    const submitted = activeDraft;
    setSending(true);
    setComposerState({ key: composerKey, draft: submitted, error: null });
    const result = await onAppendMessage(selectedTicket.id, submitted.body, submitted.operationId);
    setSending(false);
    if (result.status === 'appended' || result.status === 'replayed') {
      setComposerState({
        key: composerKey,
        draft: clearDraft(composerKey, submitted),
        error: null,
      });
      return;
    }
    const nextDraft =
      result.status === 'rejected' && result.reason === 'operation-id-conflict'
        ? rotateDraftOperationId(composerKey, submitted)
        : submitted;
    setComposerState({
      key: composerKey,
      draft: nextDraft,
      error: describeAppendError(result, rootAgent.name),
    });
  }

  const actorLabel = formatActorName(activeActor, [rootAgent]);
  const canReply =
    selectedTicket?.boardId === workspace.board.id &&
    (activeActor.kind === 'owner' || activeActor.agentId === rootAgent.id);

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
          <div className="chat-body">
            {composer ??
              (activeActor.kind === 'owner' ? (
                <form
                  className="composer"
                  onSubmit={(event) => {
                    void handleNewRequestSubmit(event);
                  }}
                >
                  <div className="field">
                    <label htmlFor="root-new-request">Message to {rootAgent.name}</label>
                    <textarea
                      id="root-new-request"
                      rows={3}
                      disabled={sending}
                      value={activeDraft.body}
                      placeholder={`Ask ${rootAgent.name} to take on a piece of work…`}
                      onChange={(event) => {
                        updateDraftBody(event.target.value);
                      }}
                    />
                  </div>
                  {composerError && (
                    <div className="failure" role="alert">
                      {composerError}
                    </div>
                  )}
                  <div className="composer-actions">
                    <span className="composer-actor">Sending as {actorLabel}</span>
                    <button className="btn btn-primary" type="submit" disabled={sending}>
                      {sending ? 'Sending…' : 'Send request'}
                    </button>
                  </div>
                </form>
              ) : (
                <p className="muted-note">
                  Switch <strong>Acting as</strong> to <strong>Owner</strong> to start a new request
                  thread, or select an existing thread above.
                </p>
              ))}
          </div>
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
              {onClaimTicket &&
                selectedDetail?.ticket.state.status === 'todo' &&
                selectedDetail.ticket.boardId === workspace.board.id &&
                isAssignedManager(activeActor, rootAgent, selectedDetail.ticket) && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={claiming}
                    onClick={() => {
                      onClaimTicket(selectedTicket.id);
                    }}
                  >
                    Claim {selectedTicket.key}
                  </button>
                )}
              {selectedTicket.escalationLink &&
                selectedDetail?.escalationSource?.clarification.status === 'open' &&
                activeActor.kind === 'agent' &&
                activeActor.agentId === rootAgent.id &&
                selectedDetail.messages.some((msg) => msg.actor.kind === 'owner') &&
                onResolveClarification && (
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={linkingReply}
                    onClick={() => {
                      const linkInfo = selectedTicket.escalationLink;
                      if (!linkInfo) return;
                      setLinkingReply(true);
                      setLinkError(null);
                      void onResolveClarification({
                        actor: activeActor,
                        operationId: newOperationId(),
                        ticketId: linkInfo.ticketId,
                        clarificationId: linkInfo.clarificationId,
                        decision: '',
                        ownerThreadTicketId: selectedTicket.id,
                      }).then((res) => {
                        setLinkingReply(false);
                        if (res.status === 'failed') {
                          setLinkError(
                            `Hive couldn’t link the owner reply (${res.failure.errorType}).`,
                          );
                        } else if (res.status === 'rejected') {
                          setLinkError(`Could not link owner reply (${res.reason}).`);
                        }
                      });
                    }}
                  >
                    Link owner reply to {selectedTicket.escalationLink.ticketKey}
                  </button>
                )}
            </div>
            {linkError && (
              <div className="failure" role="alert">
                {linkError}
              </div>
            )}

            {claimError && (
              <div className="failure" role="alert">
                {claimError}
              </div>
            )}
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

            {composer ??
              (canReply && (
                <form
                  className="composer"
                  onSubmit={(event) => {
                    void handleReplySubmit(event);
                  }}
                >
                  <div className="field">
                    <label htmlFor={`chat-reply-${selectedTicket.key}`}>
                      {activeActor.kind === 'agent'
                        ? `Follow-up as ${rootAgent.name}`
                        : 'Reply as Owner'}
                    </label>
                    <textarea
                      id={`chat-reply-${selectedTicket.key}`}
                      rows={3}
                      disabled={sending}
                      value={activeDraft.body}
                      placeholder={
                        activeActor.kind === 'agent'
                          ? `Ask the owner a follow-up on ${selectedTicket.key}…`
                          : `Reply to ${rootAgent.name} on ${selectedTicket.key}…`
                      }
                      onChange={(event) => {
                        updateDraftBody(event.target.value);
                      }}
                    />
                  </div>
                  {composerError && (
                    <div className="failure" role="alert">
                      {composerError}
                    </div>
                  )}
                  <div className="composer-actions">
                    <span className="composer-actor">Sending as {actorLabel}</span>
                    <button className="btn btn-primary" type="submit" disabled={sending}>
                      {sending ? 'Sending…' : 'Send reply'}
                    </button>
                  </div>
                </form>
              ))}
          </div>
        )}
      </div>
    </section>
  );
}
