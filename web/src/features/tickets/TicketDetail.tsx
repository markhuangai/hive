import {
  useEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
  type KeyboardEvent,
  type MouseEvent,
} from 'react';
import type { Organization } from '../organization/reporting';
import type { BoardContext } from './board';
import { formatRoute } from '../../routing';
import type { AttemptTarget, WorkspaceKind } from '../../routing';
import { LinkedHandoff } from './LinkedHandoff';
import type { Workspace } from '../../workspace/store';
import {
  formatActorName,
  formatTicketKind,
  formatTicketStatus,
  type Actor,
  type TicketActivity,
  type TicketDetail as TicketDetailRecord,
  type TicketKey,
} from './ticket';
import { TicketPermission } from '../agents/ToolPermissions';
import { RunHistory } from './RunHistory';
import { WorkReadiness } from '../../live/WorkReadiness';
import { HandoffFiles } from './HandoffFiles';
import { EvidenceList, ReviewControls, type ReviewControlsProps } from './ReviewControls';

type DetailTab = 'overview' | 'conversation' | 'history' | 'runs';

const TABS: readonly { id: DetailTab; label: string }[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'conversation', label: 'Conversation' },
  { id: 'history', label: 'History' },
  { id: 'runs', label: 'Run history' },
];

interface TicketDetailBaseProps {
  workspaceKind: WorkspaceKind;
  workspace: Workspace;
  selection: BoardContext;
  organization: Organization;
  onOpenLinkedTicket: (ticketKey: TicketKey, attempt?: AttemptTarget) => void;
  detail: TicketDetailRecord;
  activeActor: Actor;
  actionError: string | null;
  headerAction?: ReactNode;
  alerts?: ReactNode;
  composer: ReactElement;
}
type DetailContent = TicketDetailBaseProps &
  Pick<ReviewControlsProps, 'onStartReview' | 'onDecideReview'>;
type TicketDetailProps =
  | (DetailContent & {
      variant: 'page';
      onBackToBoard: (ticketKey: TicketKey) => void;
    })
  | (DetailContent & {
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

function describeActivity(
  activity: TicketActivity,
  ticketKey: TicketKey,
  organization: Organization,
): string {
  const actor = formatActorName(activity.actor, organization.agents);
  switch (activity.kind) {
    case 'ticket-created':
      return `${actor} opened ${ticketKey} in ${formatTicketStatus(activity.toStatus)}`;
    case 'ticket-delegated':
      return `${actor} delegated ${ticketKey} to ${formatActorName({ kind: 'agent', agentId: activity.recipientId }, organization.agents)} — ${activity.context}`;
    case 'ticket-claimed':
      return `${actor} claimed ${ticketKey} into In Progress`;
    case 'ticket-submitted':
      return `${actor} submitted revision ${String(activity.revisionNumber)} for review by ${formatActorName(activity.reviewer, organization.agents)}`;
    case 'ticket-review-started':
      return `${actor} started reviewing revision ${String(activity.revisionNumber)}`;
    case 'ticket-changes-requested':
      return `${actor} requested changes on revision ${String(activity.revisionNumber)} and returned ${ticketKey} to To Do`;
    case 'ticket-approved':
      return `${actor} approved revision ${String(activity.revisionNumber)} — ${ticketKey} is Done`;
    case 'ticket-review-rerouted':
      return `${actor} rerouted revision ${String(activity.revisionNumber)} review from ${formatActorName(activity.previousReviewer, organization.agents)} to ${formatActorName(activity.newReviewer, organization.agents)}`;
    case 'ticket-assistance-requested':
      return `${actor} requested help from ${formatActorName({ kind: 'agent', agentId: activity.targetAgentId }, organization.agents)} via ${formatActorName({ kind: 'agent', agentId: activity.routingManagerId }, organization.agents)}${activity.questionTicketKey ? ` (${activity.questionTicketKey})` : ''}`;
    case 'ticket-question-dispatched':
      return `${actor} dispatched Question ${activity.questionTicketKey} to ${formatActorName({ kind: 'agent', agentId: activity.receivingManagerId }, organization.agents)}`;
    case 'ticket-answer-delivered':
      return `${actor} delivered approved answer from ${activity.questionTicketKey} (${String(activity.remainingBlockers)} blockers remaining)`;
    case 'ticket-clarification-opened':
      return `${actor} opened a ${activity.routeKind} clarification for ${formatActorName(activity.respondent, organization.agents)}`;
    case 'ticket-clarification-advanced':
      return `${actor} routed clarification to ${formatActorName(activity.toRespondent, organization.agents)}${activity.ownerThreadTicketKey ? ` (${activity.ownerThreadTicketKey})` : ''}`;
    case 'ticket-clarification-resolved':
      return `${actor} recorded clarification direction (${String(activity.remainingBlockers)} blockers remaining)`;
  }
}

export function TicketDetail(props: TicketDetailProps) {
  const {
    variant,
    workspaceKind,
    workspace,
    selection,
    organization,
    detail,
    activeActor,
    actionError,
  } = props;
  const { ticket, messages, activities } = detail;
  const origin = activities[0]?.kind === 'ticket-created' ? activities[0].origin : undefined;
  const { manager, board } = selection;
  const isRoot = board.id === workspace.board.id;
  const openBlockers = (detail.blockers ?? []).filter((b) => b.status === 'open');
  const pendingRequests = (detail.assistanceRequests ?? []).filter(
    (req) => req.status === 'pending-dispatch',
  );
  const assignee = organization.agents.find((agent) => agent.id === ticket.assigneeAgentId);
  const reviewer = organization.agents.find((agent) => agent.id === assignee?.managerId);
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
  function selectTab(tab: DetailTab) {
    setActiveTab(tab);
  }

  useEffect(() => {
    if (variant === 'drawer') {
      drawerKeyLinkRef.current?.focus();
    } else {
      headingRef.current?.focus();
    }
  }, [ticket.key, variant]);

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
      selectTab(nextTab.id);
      tabRefs.current[nextTab.id]?.focus();
    }
  }

  const statusChipClass =
    ticket.state.status === 'in-progress' ||
    (ticket.state.status === 'in-review' && ticket.state.reviewPhase === 'active')
      ? 'chip chip-live'
      : 'chip';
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
              selectTab(tab.id);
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
            {activeActor.kind === 'owner' && detail.readiness && (
              <WorkReadiness readiness={detail.readiness} />
            )}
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
              {reviewer && (
                <div>
                  <dt>Direct reviewer</dt>
                  <dd>{reviewer.name}</dd>
                </div>
              )}
            </dl>
            {ticket.kind === 'work' && detail.progress && (
              <section className="detail-subsection" aria-label="Work progress">
                <h3>Work progress</h3>
                <small className="detail-meta-note">
                  {organization.agents.find((a) => a.id === detail.progress?.agentId)?.name} ·{' '}
                  {formatDateTime(detail.progress.at)}
                </small>
                <p className="overview-body">{detail.progress.completed}</p>
                <h4 className="detail-subheading">Next step or blocker</h4>
                <p className="overview-body">{detail.progress.next}</p>
              </section>
            )}
            <TicketPermission
              key={'permissions-' + ticket.key}
              companyId={organization.companyId}
              ticketKey={ticket.key}
            />
            {ticket.kind === 'work' && <HandoffFiles key={ticket.key} ticketKey={ticket.key} />}
            {ticket.escalationLink && activeActor.kind === 'owner' && (
              <LinkedHandoff
                link={ticket.escalationLink}
                open={(key, attempt) => {
                  props.onOpenLinkedTicket(key, attempt);
                }}
              />
            )}
            {ticket.brief && (
              <dl className="overview-facts">
                <div>
                  <dt>Work title</dt>
                  <dd>{ticket.brief.title}</dd>
                </div>
                <div>
                  <dt>Desired outcome</dt>
                  <dd>{ticket.brief.outcome}</dd>
                </div>
                {ticket.brief.requiredFiles?.length ? (
                  <div>
                    <dt>Required files</dt>
                    <dd>{ticket.brief.requiredFiles.join(', ')}</dd>
                  </div>
                ) : null}
                {ticket.brief.criteria && (
                  <div>
                    <dt>Acceptance criteria</dt>
                    <dd>{ticket.brief.criteria}</dd>
                  </div>
                )}
              </dl>
            )}
            {(detail.parent || detail.children?.length) && (
              <section className="detail-subsection" aria-label="Related tickets">
                {detail.parent && (
                  <>
                    <h2>Parent</h2>
                    <a
                      className="ticket-key-link"
                      href={formatRoute({
                        kind: 'ticket',
                        workspace: workspaceKind,
                        ticketKey: detail.parent.key,
                      })}
                      onClick={(event) => {
                        if (detail.parent && isPlainLeftClick(event)) {
                          event.preventDefault();
                          props.onOpenLinkedTicket(detail.parent.key);
                        }
                      }}
                    >
                      Parent {detail.parent.key}
                    </a>
                  </>
                )}
                {detail.children && (
                  <>
                    <h2>Child tickets</h2>
                    <ul className="related-ticket-list">
                      {detail.children.map(({ ticket: child, origin: childOrigin }) => (
                        <li key={child.id} className="related-ticket-item">
                          <a
                            className="ticket-key-link"
                            href={formatRoute({
                              kind: 'ticket',
                              workspace: workspaceKind,
                              ticketKey: child.key,
                            })}
                            onClick={(event) => {
                              if (isPlainLeftClick(event)) {
                                event.preventDefault();
                                props.onOpenLinkedTicket(child.key);
                              }
                            }}
                          >
                            {child.kind === 'question'
                              ? `Question ${child.key}`
                              : `Child deliverable ${child.key}`}
                          </a>
                          <span className="muted-note">
                            {' '}
                            · {child.brief?.title} · First recipient{' '}
                            {formatActorName(
                              { kind: 'agent', agentId: childOrigin.firstManagerId },
                              organization.agents,
                            )}
                            {childOrigin.requestedTargetAgentId &&
                              ` (for ${formatActorName({ kind: 'agent', agentId: childOrigin.requestedTargetAgentId }, organization.agents)})`}{' '}
                            · Now{' '}
                            {formatActorName(
                              { kind: 'agent', agentId: child.assigneeAgentId },
                              organization.agents,
                            )}{' '}
                            on{' '}
                            {
                              organization.boards.find((item) => item.id === child.boardId)
                                ?.teamName
                            }
                          </span>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </section>
            )}
            {origin && (
              <p className="muted-note">
                First recipient ·{' '}
                {formatActorName(
                  { kind: 'agent', agentId: origin.firstManagerId },
                  organization.agents,
                )}{' '}
                ·{' '}
                {organization.boards.find((item) => item.id === origin.receivingBoardId)?.teamName}
              </p>
            )}
            {ticket.escalationLink && (
              <button
                className="btn"
                onClick={() => {
                  if (ticket.escalationLink)
                    props.onOpenLinkedTicket(ticket.escalationLink.ticketKey);
                }}
              >
                Return to {ticket.escalationLink.ticketKey}
              </button>
            )}
            {detail.clarifications?.map((c) => (
              <section key={c.id} className="handoff-section">
                <h2>{c.question}</h2>
                {c.status === 'open' && (
                  <p>Awaiting {formatActorName(c.currentRespondent, organization.agents)}</p>
                )}
                {c.status === 'cancelled' && <p>Cancelled after a reporting change</p>}
                {c.hops.map((hop, i) => (
                  <p key={i}>
                    {formatActorName(hop.actor, organization.agents)} · {hop.action} · {hop.at}
                  </p>
                ))}
                {c.ownerThreadTicketKey && (
                  <button
                    className="btn"
                    onClick={() => {
                      if (c.ownerThreadTicketKey) props.onOpenLinkedTicket(c.ownerThreadTicketKey);
                    }}
                  >
                    Owner thread {c.ownerThreadTicketKey}
                  </button>
                )}
                {c.resolution && (
                  <>
                    <p>{c.resolution.decision}</p>
                    <small>
                      {formatActorName(c.resolution.decidedBy, organization.agents)} ·{' '}
                      {c.resolution.sourceDecision} · {c.resolution.decidedAt}
                    </small>
                  </>
                )}
              </section>
            ))}
            {openBlockers.length > 0 && (
              <section className="handoff-section" aria-label="Waiting on blockers">
                <h2>Waiting on ({openBlockers.length})</h2>
                <ul className="blocker-list">
                  {openBlockers.map((blocker) => {
                    if (blocker.kind === 'question') {
                      const req = (detail.assistanceRequests ?? []).find(
                        (item) => item.id === blocker.assistanceRequestId,
                      );
                      return (
                        <li key={blocker.id} className="blocker-card">
                          <div className="review-inbox-head">
                            <strong>
                              {blocker.questionTicketKey ? (
                                <a
                                  href={formatRoute({
                                    kind: 'ticket',
                                    workspace: workspaceKind,
                                    ticketKey: blocker.questionTicketKey,
                                  })}
                                  onClick={(event) => {
                                    if (blocker.questionTicketKey && isPlainLeftClick(event)) {
                                      event.preventDefault();
                                      props.onOpenLinkedTicket(blocker.questionTicketKey);
                                    }
                                  }}
                                >
                                  Blocking Question {blocker.questionTicketKey}
                                </a>
                              ) : (
                                `Pending Question request for ${formatActorName({ kind: 'agent', agentId: blocker.targetAgentId }, organization.agents)}`
                              )}
                            </strong>
                          </div>
                          {req && <p className="revision-result">{req.questionPrompt}</p>}
                          <p className="review-inbox-meta">
                            Routing manager:{' '}
                            {formatActorName(
                              { kind: 'agent', agentId: blocker.routingManagerId },
                              organization.agents,
                            )}{' '}
                            → Receiving manager:{' '}
                            {formatActorName(
                              { kind: 'agent', agentId: blocker.receivingManagerId },
                              organization.agents,
                            )}
                          </p>
                        </li>
                      );
                    }
                    const clar = (detail.clarifications ?? []).find(
                      (item) => item.id === blocker.clarificationId,
                    );
                    return (
                      <li key={blocker.id} className="blocker-card">
                        <strong>
                          Blocking{' '}
                          {clar?.routeKind === 'escalation' ? 'escalation' : 'clarification'}
                        </strong>
                        {clar && <p className="revision-result">{clar.question}</p>}
                        {clar && (
                          <p className="review-inbox-meta">
                            Awaiting {formatActorName(clar.currentRespondent, organization.agents)}
                            {clar.ownerThreadTicketKey && (
                              <>
                                {' · '}
                                <a
                                  href={formatRoute({
                                    kind: 'ticket',
                                    workspace: workspaceKind,
                                    ticketKey: clar.ownerThreadTicketKey,
                                  })}
                                  onClick={(event) => {
                                    if (clar.ownerThreadTicketKey && isPlainLeftClick(event)) {
                                      event.preventDefault();
                                      props.onOpenLinkedTicket(clar.ownerThreadTicketKey);
                                    }
                                  }}
                                >
                                  Owner thread {clar.ownerThreadTicketKey}
                                </a>
                              </>
                            )}
                          </p>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </section>
            )}
            {pendingRequests.some((req) => !req.blocking) && (
              <section className="handoff-section" aria-label="Pending Question requests">
                <h2>Pending Question requests</h2>
                <ul className="blocker-list">
                  {pendingRequests
                    .filter((req) => !req.blocking)
                    .map((req) => (
                      <li key={req.id} className="blocker-card">
                        <div className="review-inbox-head">
                          <strong>
                            Nonblocking request for{' '}
                            {formatActorName(
                              { kind: 'agent', agentId: req.targetAgentId },
                              organization.agents,
                            )}
                          </strong>
                        </div>
                        <p className="revision-result">{req.questionPrompt}</p>
                      </li>
                    ))}
                </ul>
              </section>
            )}
            {detail.deliveries && detail.deliveries.length > 0 && (
              <section className="handoff-section" aria-label="Delivered answers">
                <h2>Delivered answers</h2>
                <ul className="delivery-list">
                  {detail.deliveries.map((delivery) => (
                    <li key={delivery.id} className="delivery-card">
                      <div className="review-inbox-head">
                        <a
                          href={formatRoute({
                            kind: 'ticket',
                            workspace: workspaceKind,
                            ticketKey: delivery.questionTicketKey,
                          })}
                          onClick={(event) => {
                            if (isPlainLeftClick(event)) {
                              event.preventDefault();
                              props.onOpenLinkedTicket(delivery.questionTicketKey);
                            }
                          }}
                        >
                          Answer from {delivery.questionTicketKey}
                        </a>
                        <span className="chip">
                          Approved by {formatActorName(delivery.approvedBy, organization.agents)}
                        </span>
                      </div>
                      <p className="revision-result">{delivery.answer}</p>
                      <EvidenceList evidence={delivery.evidence} />
                    </li>
                  ))}
                </ul>
              </section>
            )}
            <ReviewControls
              ticket={ticket}
              {...(detail.revisions ? { revisions: detail.revisions } : {})}
              {...(detail.publicReview ? { publicReview: detail.publicReview } : {})}
              organization={organization}
              activeActor={activeActor}
              idPrefix={idPrefix}
              onStartReview={props.onStartReview}
              onDecideReview={props.onDecideReview}
            />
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
                    <span>{describeActivity(activity, ticket.key, organization)}</span>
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
                  <strong>{formatActorName(message.actor, organization.agents)}</strong>
                  <time dateTime={message.createdAt}>{formatDateTime(message.createdAt)}</time>
                </div>
                <p className="message-body">{message.body}</p>
              </li>
            ))}
          </ol>

          {props.composer}
        </div>
      )}

      {activeTab === 'runs' && (
        <div
          id={`${idPrefix}-panel-runs`}
          role="tabpanel"
          aria-labelledby={`${idPrefix}-tab-runs`}
          className={variant === 'drawer' ? 'drawer-panel' : 'detail-panel'}
        >
          <RunHistory ticketKey={ticket.key} organization={organization} />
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
                <span>{describeActivity(activity, ticket.key, organization)}</span>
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
            </div>

            <dl className="compact-meta">
              <div className="meta-cell">
                <dt>Kind</dt>
                <dd data-testid="ticket-kind">{formatTicketKind(ticket.kind)}</dd>
              </div>
              <div className="meta-cell">
                <dt>Requester</dt>
                <dd data-testid="ticket-requester">
                  {formatActorName(ticket.requester, organization.agents)}
                </dd>
              </div>
              <div className="meta-cell">
                <dt>Assignee</dt>
                <dd data-testid="ticket-assignee">{assignee?.name ?? 'Unknown agent'}</dd>
              </div>
              <div className="meta-cell">
                <dt>Current board</dt>
                <dd data-testid="ticket-board">{manager.name}’s board</dd>
              </div>
              <div className="meta-cell meta-cell-span">
                <dt>Next actor</dt>
                <dd data-testid="ticket-next-actor">
                  {ticket.state.status === 'done'
                    ? 'Complete'
                    : formatActorName(ticket.nextActor, organization.agents)}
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
          <span aria-hidden="true">←</span>Back to {manager.name}’s board
        </a>
        <div className="header-actions">
          <span className={statusChipClass}>{formatTicketStatus(ticket.state.status)}</span>
          {props.headerAction}
        </div>
      </div>

      {props.alerts}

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
            <dd data-testid="ticket-requester">
              {formatActorName(ticket.requester, organization.agents)}
            </dd>
          </div>
          <div className="meta-cell">
            <dt>Assignee</dt>
            <dd data-testid="ticket-assignee">{assignee?.name ?? 'Unknown agent'}</dd>
          </div>
          <div className="meta-cell">
            <dt>Current board</dt>
            <dd data-testid="ticket-board">{manager.name}’s board</dd>
          </div>
          <div className="meta-cell">
            <dt>Next actor</dt>
            <dd data-testid="ticket-next-actor">
              {formatActorName(ticket.nextActor, organization.agents)}
            </dd>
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
