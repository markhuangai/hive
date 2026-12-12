import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type SubmitEvent,
} from 'react';
import type { BoardContext } from './board';
import { formatRoute } from '../../routing';
import type { WorkspaceKind } from '../../workspace/database';
import type { AppendMessageResult, Workspace } from '../../workspace/store';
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
  formatTicketKind,
  formatTicketStatus,
  type Actor,
  type OperationId,
  type TicketActivity,
  type TicketDetail as TicketDetailRecord,
  type TicketId,
  type TicketKey,
} from './ticket';

type DetailTab = 'overview' | 'conversation' | 'history';

const TABS: readonly { id: DetailTab; label: string }[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'conversation', label: 'Conversation' },
  { id: 'history', label: 'History' },
];

interface TicketDetailBaseProps {
  workspaceKind: WorkspaceKind;
  workspace: Workspace;
  selection: BoardContext;
  detail: TicketDetailRecord;
  activeActor: Actor;
  actionError: string | null;
  claiming: boolean;
  onClaimTicket: (ticketId: TicketId) => void;
  onAppendMessage: (
    ticketId: TicketId,
    body: string,
    operationId: OperationId,
  ) => Promise<AppendMessageResult>;
}

type TicketDetailProps =
  | (TicketDetailBaseProps & {
      variant: 'page';
      onBackToBoard: (ticketKey: TicketKey) => void;
    })
  | (TicketDetailBaseProps & {
      variant: 'drawer';
      onOpenFullPage: (ticketKey: TicketKey) => void;
      onCloseDrawer: (ticketKey: TicketKey) => void;
    });

function isPlainLeftClick(event: MouseEvent<HTMLAnchorElement>): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

function formatDateTime(iso: string): string {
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

function describeActivity(
  activity: TicketActivity,
  ticketKey: TicketKey,
  selection: BoardContext,
): string {
  const actor = formatActorName(activity.actor, selection.manager);
  switch (activity.kind) {
    case 'ticket-created':
      return `${actor} opened ${ticketKey} in To Do`;
    case 'ticket-claimed':
      return `${actor} claimed ${ticketKey} into In Progress`;
  }
}

export function TicketDetail(props: TicketDetailProps) {
  const {
    variant,
    workspaceKind,
    workspace,
    selection,
    detail,
    activeActor,
    actionError,
    claiming,
    onClaimTicket,
    onAppendMessage,
  } = props;
  const { ticket, messages, activities } = detail;
  const { manager, board } = selection;
  const isRoot = board.id === workspace.board.id;
  const draftKey = draftStorageKey(workspaceKind, workspace.company.id, ticket.id);
  const boardHref = formatRoute(
    isRoot
      ? { kind: 'board', workspace: workspaceKind }
      : { kind: 'team', workspace: workspaceKind, boardId: board.id },
  );
  const ticketHref = formatRoute({
    kind: 'ticket',
    workspace: workspaceKind,
    ticketKey: ticket.key,
  });

  const headingRef = useRef<HTMLHeadingElement>(null);
  const drawerKeyLinkRef = useRef<HTMLAnchorElement>(null);
  const tabRefs = useRef<Partial<Record<DetailTab, HTMLButtonElement | null>>>({});

  const [activeTab, setActiveTab] = useState<DetailTab>(
    variant === 'drawer' ? 'conversation' : 'overview',
  );
  const [draft, setDraft] = useState<ComposerDraft>(() => loadDraft(draftKey));
  const [sending, setSending] = useState(false);
  const [composerError, setComposerError] = useState<string | null>(null);

  useEffect(() => {
    if (variant === 'drawer') {
      drawerKeyLinkRef.current?.focus();
    } else {
      headingRef.current?.focus();
    }
  }, [ticket.key, variant]);

  function updateDraftBody(body: string) {
    const next = saveDraftBody(draftKey, draft, body);
    setDraft(next);
    if (composerError !== null) {
      setComposerError(null);
    }
  }

  function handleTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight') {
      nextIndex = (index + 1) % TABS.length;
    } else if (event.key === 'ArrowLeft') {
      nextIndex = (index - 1 + TABS.length) % TABS.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = TABS.length - 1;
    }
    if (nextIndex === null) {
      return;
    }
    event.preventDefault();
    const nextTab = TABS[nextIndex];
    if (nextTab) {
      setActiveTab(nextTab.id);
      tabRefs.current[nextTab.id]?.focus();
    }
  }

  async function handleReplySubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (sending) return;
    const submitted = draft;
    setSending(true);
    setComposerError(null);
    const result = await onAppendMessage(ticket.id, submitted.body, submitted.operationId);
    setSending(false);
    if (result.status === 'appended' || result.status === 'replayed') {
      setDraft(clearDraft(draftKey, submitted));
      return;
    }
    if (result.status === 'rejected' && result.reason === 'operation-id-conflict') {
      setDraft(rotateDraftOperationId(draftKey, submitted));
    }
    setComposerError(describeAppendError(result, manager.name));
  }

  const actorLabel = formatActorName(activeActor, manager);
  const statusChipClass = ticket.state.status === 'in-progress' ? 'chip chip-live' : 'chip';
  const idPrefix = variant === 'drawer' ? 'drawer' : 'detail';

  const tabBar = (
    <div className="detail-tabs" role="tablist" aria-label="Ticket views">
      {TABS.map((tab, index) => {
        const selected = activeTab === tab.id;
        return (
          <button
            key={tab.id}
            ref={(node) => {
              tabRefs.current[tab.id] = node;
            }}
            type="button"
            role="tab"
            id={`${idPrefix}-tab-${tab.id}`}
            aria-selected={selected}
            aria-controls={`${idPrefix}-panel-${tab.id}`}
            tabIndex={selected ? 0 : -1}
            className={selected ? 'detail-tab active' : 'detail-tab'}
            onClick={() => {
              setActiveTab(tab.id);
            }}
            onKeyDown={(event) => {
              handleTabKeyDown(event, index);
            }}
          >
            {tab.label}
          </button>
        );
      })}
    </div>
  );

  const tabContent = (
    <>
      {activeTab === 'overview' && (
        <div
          id={`${idPrefix}-panel-overview`}
          role="tabpanel"
          aria-labelledby={`${idPrefix}-tab-overview`}
          className={variant === 'drawer' ? 'drawer-panel' : 'detail-panel detail-overview-grid'}
        >
          <div className="overview-main">
            <h2>Original request</h2>
            <p className="overview-body">{ticket.openingMessage}</p>
            <dl className="overview-facts">
              <div>
                <dt>Opened</dt>
                <dd>
                  <time dateTime={ticket.createdAt}>{formatDateTime(ticket.createdAt)}</time>
                </dd>
              </div>
              <div>
                <dt>Last updated</dt>
                <dd>
                  <time dateTime={ticket.updatedAt}>{formatDateTime(ticket.updatedAt)}</time>
                </dd>
              </div>
              <div>
                <dt>Messages</dt>
                <dd>{messages.length}</dd>
              </div>
            </dl>
          </div>
          {variant === 'page' && (
            <aside className="overview-side" aria-label="Activity summary">
              <h3>Activity &amp; route</h3>
              <p className="route-address">
                Address <code>{ticketHref}</code>
              </p>
              <ol className="history-list compact">
                {activities.map((activity) => (
                  <li key={activity.id} className="history-item">
                    <span>{describeActivity(activity, ticket.key, selection)}</span>
                    <time dateTime={activity.at}>{formatDateTime(activity.at)}</time>
                  </li>
                ))}
              </ol>
            </aside>
          )}
        </div>
      )}

      {activeTab === 'conversation' && (
        <div
          id={`${idPrefix}-panel-conversation`}
          role="tabpanel"
          aria-labelledby={`${idPrefix}-tab-conversation`}
          className={variant === 'drawer' ? 'drawer-panel' : 'detail-panel'}
        >
          {variant === 'page' && <h2>Conversation</h2>}
          <ol className="message-list">
            {messages.map((message) => (
              <li
                key={message.id}
                className={
                  message.actor.kind === 'owner'
                    ? 'message-item message-owner'
                    : 'message-item message-agent'
                }
              >
                <div className="message-meta">
                  <strong>{formatActorName(message.actor, manager)}</strong>
                  <time dateTime={message.createdAt}>{formatDateTime(message.createdAt)}</time>
                </div>
                <p className="message-body">{message.body}</p>
              </li>
            ))}
          </ol>

          {isRoot && (
            <form
              className="composer"
              onSubmit={(event) => {
                void handleReplySubmit(event);
              }}
            >
              <div className="field">
                <label htmlFor={`${idPrefix}-reply-${ticket.key}`}>
                  {activeActor.kind === 'agent' ? `Follow-up as ${manager.name}` : 'Reply as Owner'}
                </label>
                <textarea
                  id={`${idPrefix}-reply-${ticket.key}`}
                  rows={variant === 'drawer' ? 2 : 3}
                  disabled={sending}
                  value={draft.body}
                  placeholder={
                    activeActor.kind === 'agent'
                      ? `Ask the owner a follow-up on ${ticket.key}…`
                      : `Reply to ${manager.name} on ${ticket.key}…`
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
          )}
        </div>
      )}

      {activeTab === 'history' && (
        <div
          id={`${idPrefix}-panel-history`}
          role="tabpanel"
          aria-labelledby={`${idPrefix}-tab-history`}
          className={variant === 'drawer' ? 'drawer-panel' : 'detail-panel'}
        >
          {variant === 'page' && <h2>History</h2>}
          <ol className="history-list">
            {activities.map((activity) => (
              <li key={activity.id} className="history-item">
                <span>{describeActivity(activity, ticket.key, selection)}</span>
                <time dateTime={activity.at}>{formatDateTime(activity.at)}</time>
              </li>
            ))}
          </ol>
        </div>
      )}
    </>
  );

  if (variant === 'drawer') {
    const { onOpenFullPage, onCloseDrawer } = props;
    return (
      <section className="ticket-drawer" aria-label={`Ticket ${ticket.key}`}>
        <header className="ticket-drawer-header" data-testid="ticket-header">
          <div className="drawer-bar">
            <div className="drawer-bar-left">
              <a
                ref={drawerKeyLinkRef}
                className="ticket-key-link"
                href={ticketHref}
                data-testid="ticket-id"
                onClick={(event) => {
                  if (isPlainLeftClick(event)) {
                    event.preventDefault();
                    onOpenFullPage(ticket.key);
                  }
                }}
              >
                {ticket.key}
              </a>
              <span className={statusChipClass} data-testid="ticket-state">
                {formatTicketStatus(ticket.state.status)}
              </span>
            </div>
            <div className="drawer-bar-right">
              <a
                className="btn btn-sm"
                href={ticketHref}
                onClick={(event) => {
                  if (isPlainLeftClick(event)) {
                    event.preventDefault();
                    onOpenFullPage(ticket.key);
                  }
                }}
              >
                Full page ↗
              </a>
              <button
                type="button"
                className="btn btn-sm btn-icon"
                aria-label="Close ticket drawer"
                onClick={() => {
                  onCloseDrawer(ticket.key);
                }}
              >
                ×
              </button>
            </div>
          </div>

          <div className="drawer-title-block">
            <div className="drawer-title-row">
              <h2 className="drawer-title">{ticket.openingMessage}</h2>
              {isRoot && activeActor.kind === 'agent' && ticket.state.status === 'todo' && (
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={claiming}
                  onClick={() => {
                    onClaimTicket(ticket.id);
                  }}
                >
                  Claim {ticket.key}
                </button>
              )}
            </div>

            <dl className="compact-meta">
              <div className="meta-cell">
                <dt>Kind</dt>
                <dd data-testid="ticket-kind">{formatTicketKind(ticket.kind)}</dd>
              </div>
              <div className="meta-cell">
                <dt>Requester</dt>
                <dd data-testid="ticket-requester">{formatActorName(ticket.requester, manager)}</dd>
              </div>
              <div className="meta-cell">
                <dt>Assignee</dt>
                <dd data-testid="ticket-assignee">{manager.name}</dd>
              </div>
              <div className="meta-cell">
                <dt>Current board</dt>
                <dd data-testid="ticket-board">{manager.name}’s board</dd>
              </div>
              <div className="meta-cell meta-cell-span">
                <dt>Next actor</dt>
                <dd data-testid="ticket-next-actor">
                  {formatActorName(ticket.nextActor, manager)}
                </dd>
              </div>
            </dl>
          </div>
        </header>

        {actionError && (
          <div className="failure drawer-alert" role="alert">
            {actionError}
          </div>
        )}

        {tabBar}

        <div className="drawer-scroll">{tabContent}</div>
      </section>
    );
  }

  const { onBackToBoard } = props;

  return (
    <section className="ticket-detail" aria-labelledby="ticket-detail-heading">
      <div className="ticket-detail-nav">
        <a
          className="back-link"
          href={boardHref}
          onClick={(event) => {
            if (isPlainLeftClick(event)) {
              event.preventDefault();
              onBackToBoard(ticket.key);
            }
          }}
        >
          <span aria-hidden="true">← </span>Back to {manager.name}’s board
        </a>
        <div className="header-actions">
          <span className={statusChipClass}>{formatTicketStatus(ticket.state.status)}</span>
          {isRoot && activeActor.kind === 'agent' && ticket.state.status === 'todo' && (
            <button
              type="button"
              className="btn btn-primary"
              disabled={claiming}
              onClick={() => {
                onClaimTicket(ticket.id);
              }}
            >
              Claim {ticket.key}
            </button>
          )}
        </div>
      </div>

      <header className="ticket-header" data-testid="ticket-header">
        <div className="ticket-header-top">
          <div>
            <h1 id="ticket-detail-heading" ref={headingRef} tabIndex={-1} data-testid="ticket-id">
              {ticket.key}
            </h1>
            <p className="ticket-opening-title">{ticket.openingMessage}</p>
          </div>
        </div>

        <dl className="ticket-meta-grid">
          <div className="meta-cell">
            <dt>Kind</dt>
            <dd data-testid="ticket-kind">{formatTicketKind(ticket.kind)}</dd>
          </div>
          <div className="meta-cell">
            <dt>State</dt>
            <dd data-testid="ticket-state">{formatTicketStatus(ticket.state.status)}</dd>
          </div>
          <div className="meta-cell">
            <dt>Requester</dt>
            <dd data-testid="ticket-requester">{formatActorName(ticket.requester, manager)}</dd>
          </div>
          <div className="meta-cell">
            <dt>Assignee</dt>
            <dd data-testid="ticket-assignee">{manager.name}</dd>
          </div>
          <div className="meta-cell">
            <dt>Current board</dt>
            <dd data-testid="ticket-board">{manager.name}’s board</dd>
          </div>
          <div className="meta-cell">
            <dt>Next actor</dt>
            <dd data-testid="ticket-next-actor">{formatActorName(ticket.nextActor, manager)}</dd>
          </div>
        </dl>
      </header>

      {actionError && (
        <div className="failure" role="alert">
          {actionError}
        </div>
      )}

      {tabBar}
      {tabContent}
    </section>
  );
}
