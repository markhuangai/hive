import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type SubmitEvent,
} from 'react';
import { formatRoute } from '../../routing';
import type { WorkspaceKind } from '../../workspace/database';
import type { AppendMessageResult, Workspace } from '../../workspace/store';
import {
  clearDraft,
  loadDraft,
  rotateDraftOperationId,
  saveDraft,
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

interface TicketDetailProps {
  workspaceKind: WorkspaceKind;
  workspace: Workspace;
  detail: TicketDetailRecord;
  activeActor: Actor;
  actionError: string | null;
  claiming: boolean;
  onBackToBoard: (ticketKey: TicketKey) => void;
  onClaimTicket: (ticketId: TicketId) => void;
  onAppendMessage: (
    ticketId: TicketId,
    body: string,
    operationId: OperationId,
  ) => Promise<AppendMessageResult>;
}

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
  workspace: Workspace,
): string {
  const actor = formatActorName(activity.actor, workspace.rootAgent);
  switch (activity.kind) {
    case 'ticket-created':
      return `${actor} opened ${ticketKey} in To Do`;
    case 'ticket-claimed':
      return `${actor} claimed ${ticketKey} into In Progress`;
  }
}

export function TicketDetail({
  workspaceKind,
  workspace,
  detail,
  activeActor,
  actionError,
  claiming,
  onBackToBoard,
  onClaimTicket,
  onAppendMessage,
}: TicketDetailProps) {
  const { ticket, messages, activities } = detail;
  const { rootAgent } = workspace;
  const draftScope = `ticket:${ticket.key}`;
  const boardHref = formatRoute({ kind: 'board', workspace: workspaceKind });

  const headingRef = useRef<HTMLHeadingElement>(null);
  const tabRefs = useRef<Partial<Record<DetailTab, HTMLButtonElement | null>>>({});

  const [activeTab, setActiveTab] = useState<DetailTab>('overview');
  const [draft, setDraft] = useState<ComposerDraft>(() => loadDraft(workspaceKind, draftScope));
  const [sending, setSending] = useState(false);
  const [composerError, setComposerError] = useState<string | null>(null);

  useEffect(() => {
    headingRef.current?.focus();
  }, [ticket.key]);

  function updateDraftBody(body: string) {
    const next: ComposerDraft = { body, operationId: draft.operationId };
    setDraft(next);
    saveDraft(workspaceKind, draftScope, next);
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
      setDraft(clearDraft(workspaceKind, draftScope, submitted));
      return;
    }
    if (result.status === 'rejected' && result.reason === 'operation-id-conflict') {
      setDraft(rotateDraftOperationId(workspaceKind, draftScope, submitted.body));
    }
    setComposerError(describeAppendError(result, rootAgent.name));
  }

  const actorLabel = formatActorName(activeActor, rootAgent);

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
          <span aria-hidden="true">← </span>Back to {rootAgent.name}’s board
        </a>
      </div>

      <header className="ticket-header" data-testid="ticket-header">
        <div className="ticket-header-top">
          <div>
            <h1 id="ticket-detail-heading" ref={headingRef} tabIndex={-1} data-testid="ticket-id">
              {ticket.key}
            </h1>
            <p className="ticket-opening-title">{ticket.openingMessage}</p>
          </div>
          {activeActor.kind === 'agent' && ticket.state.status === 'todo' && (
            <button
              type="button"
              className="primary"
              disabled={claiming}
              onClick={() => {
                onClaimTicket(ticket.id);
              }}
            >
              Claim {ticket.key}
            </button>
          )}
        </div>

        <dl className="ticket-meta-grid">
          <div>
            <dt>Kind</dt>
            <dd data-testid="ticket-kind">{formatTicketKind(ticket.kind)}</dd>
          </div>
          <div>
            <dt>State</dt>
            <dd data-testid="ticket-state">{formatTicketStatus(ticket.state.status)}</dd>
          </div>
          <div>
            <dt>Requester</dt>
            <dd data-testid="ticket-requester">{formatActorName(ticket.requester, rootAgent)}</dd>
          </div>
          <div>
            <dt>Assignee</dt>
            <dd data-testid="ticket-assignee">{rootAgent.name}</dd>
          </div>
          <div>
            <dt>Current board</dt>
            <dd data-testid="ticket-board">{rootAgent.name}’s board</dd>
          </div>
          <div>
            <dt>Next actor</dt>
            <dd data-testid="ticket-next-actor">{formatActorName(ticket.nextActor, rootAgent)}</dd>
          </div>
        </dl>
      </header>

      {actionError && (
        <div className="failure" role="alert">
          {actionError}
        </div>
      )}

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
              id={`tab-${tab.id}`}
              aria-selected={selected}
              aria-controls={`panel-${tab.id}`}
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

      {activeTab === 'overview' && (
        <div
          id="panel-overview"
          role="tabpanel"
          aria-labelledby="tab-overview"
          className="detail-panel"
        >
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
      )}

      {activeTab === 'conversation' && (
        <div
          id="panel-conversation"
          role="tabpanel"
          aria-labelledby="tab-conversation"
          className="detail-panel"
        >
          <h2>Conversation</h2>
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
                  <strong>{formatActorName(message.actor, rootAgent)}</strong>
                  <time dateTime={message.createdAt}>{formatDateTime(message.createdAt)}</time>
                </div>
                <p className="message-body">{message.body}</p>
              </li>
            ))}
          </ol>

          <form
            className="composer"
            onSubmit={(event) => {
              void handleReplySubmit(event);
            }}
          >
            <div className="field">
              <label htmlFor={`detail-reply-${ticket.key}`}>
                {activeActor.kind === 'agent' ? `Follow-up as ${rootAgent.name}` : 'Reply as Owner'}
              </label>
              <textarea
                id={`detail-reply-${ticket.key}`}
                rows={3}
                disabled={sending}
                value={draft.body}
                placeholder={
                  activeActor.kind === 'agent'
                    ? `Ask the owner a follow-up on ${ticket.key}…`
                    : `Reply to ${rootAgent.name} on ${ticket.key}…`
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
              <button className="primary" type="submit" disabled={sending}>
                {sending ? 'Sending…' : 'Send reply'}
              </button>
            </div>
          </form>
        </div>
      )}

      {activeTab === 'history' && (
        <div
          id="panel-history"
          role="tabpanel"
          aria-labelledby="tab-history"
          className="detail-panel"
        >
          <h2>History</h2>
          <ol className="history-list">
            {activities.map((activity) => (
              <li key={activity.id} className="history-item">
                <span>{describeActivity(activity, ticket.key, workspace)}</span>
                <time dateTime={activity.at}>{formatDateTime(activity.at)}</time>
              </li>
            ))}
          </ol>
        </div>
      )}
    </section>
  );
}
