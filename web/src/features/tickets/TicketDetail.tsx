import {
  useEffect,
  useRef,
  useState,
  type ReactElement,
  type KeyboardEvent,
  type MouseEvent,
  type SubmitEvent,
} from 'react';
import type { Organization } from '../organization/reporting';
import type { BoardContext } from './board';
import { formatRoute } from '../../routing';
import type { WorkspaceKind } from '../../workspace/database';
import type {
  AppendMessageResult,
  ClarificationActionResult,
  DispatchAssistanceResult,
  QuestionRequestResult,
  ReviewDecisionResult,
  StartReviewResult,
  SubmitField,
  SubmitTicketResult,
  Workspace,
  WorkspaceStore,
  DelegationField,
  DelegationResult,
  ChildDeliverableResult,
} from '../../workspace/store';
import {
  clearDraft,
  draftStorageKey,
  EMPTY_SUBMISSION_DRAFT,
  type WorkSubmissionDraft,
  loadDraft,
  rotateDraftOperationId,
  saveDraftBody,
  type ComposerDraft,
} from './drafts';
import {
  formatActorName,
  formatTicketKind,
  newOperationId,
  isAssignedManager,
  canClaimTicket,
  type AdvanceClarificationInput,
  type AssistanceRequestId,
  type CreateClarificationInput,
  type DelegationInput,
  type ChildDeliverableInput,
  type QuestionRequestInput,
  type ResolveClarificationInput,
  type ReviewDecisionInput,
  type StartReviewInput,
  type SubmitTicketInput,
  formatTicketStatus,
  type Actor,
  type OperationId,
  type TicketActivity,
  type TicketDetail as TicketDetailRecord,
  type TicketId,
  type TicketKey,
} from './ticket';
import { ChildDeliverableForm } from './ChildDeliverableForm';
import { ClarificationPanel } from './ClarificationPanel';
import { QuestionAssistanceForm } from './QuestionAssistanceForm';
import { EvidenceList, ReviewControls, type ReviewControlsProps } from './ReviewControls';
import { WorkSubmissionForm } from './WorkSubmissionForm';

type DetailTab = 'overview' | 'conversation' | 'history';

const TABS: readonly { id: DetailTab; label: string }[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'conversation', label: 'Conversation' },
  { id: 'history', label: 'History' },
];

interface TicketDetailBaseProps {
  mode?: 'prototype';
  workspaceKind: WorkspaceKind;
  workspace: Workspace;
  selection: BoardContext;
  organization: Organization;
  onDelegate: (input: DelegationInput) => Promise<DelegationResult>;
  onCreateChild: (
    input: ChildDeliverableInput,
    parentKey: TicketKey,
  ) => Promise<ChildDeliverableResult>;
  onOpenLinkedTicket: (ticketKey: TicketKey, sourceKey: TicketKey) => void;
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
  recordTicketView: WorkspaceStore['recordTicketView'];
  onSubmitTicket: (input: SubmitTicketInput) => Promise<SubmitTicketResult>;
  onStartReview: (input: StartReviewInput) => Promise<StartReviewResult>;
  onDecideReview: (input: ReviewDecisionInput) => Promise<ReviewDecisionResult>;
  onRequestQuestion: (input: QuestionRequestInput) => Promise<QuestionRequestResult>;
  onDispatchAssistance: (
    assistanceRequestId: AssistanceRequestId,
  ) => Promise<DispatchAssistanceResult>;
  onCreateClarification: (input: CreateClarificationInput) => Promise<ClarificationActionResult>;
  onAdvanceClarification: (input: AdvanceClarificationInput) => Promise<ClarificationActionResult>;
  onResolveClarification: (input: ResolveClarificationInput) => Promise<ClarificationActionResult>;
}

type DetailContent =
  | TicketDetailBaseProps
  | (Pick<
      TicketDetailBaseProps,
      | 'workspaceKind'
      | 'workspace'
      | 'selection'
      | 'organization'
      | 'detail'
      | 'activeActor'
      | 'onOpenLinkedTicket'
      | 'actionError'
      | 'claiming'
    > & { mode: 'live'; composer: ReactElement } & Pick<
        ReviewControlsProps,
        'onStartReview' | 'onDecideReview'
      >);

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

function DelegationForm({ detail, organization, activeActor, onDelegate }: TicketDetailBaseProps) {
  const { ticket } = detail;
  const reports = organization.agents.filter(
    (agent) =>
      agent.managerId === ticket.assigneeAgentId &&
      !(
        ticket.kind === 'question' &&
        ticket.requester.kind === 'agent' &&
        agent.id === ticket.requester.agentId
      ),
  );
  const form = useRef<HTMLFormElement>(null);
  const [saving, setSaving] = useState(false);
  const [missing, setMissing] = useState<DelegationField[]>([]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const [first] = missing;
    if (first) form.current?.querySelector<HTMLInputElement>(`[name="${first}"]`)?.focus();
  }, [missing]);
  if (!reports.length) return <p className="muted-note">No direct reports to delegate to.</p>;

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    const data = new FormData(event.currentTarget);
    const text = (name: string) => {
      const value = data.get(name);
      return typeof value === 'string' ? value : '';
    };
    const recipient = reports.find((agent) => agent.id === data.get('recipientId'));
    setSaving(true);
    setError(null);
    const result = await onDelegate({
      actor: activeActor,
      operationId: newOperationId(),
      ticketId: ticket.id,
      boardId: ticket.boardId,
      expectedRevision: organization.orgRevision,
      expectedAssigneeId: ticket.assigneeAgentId,
      expectedMessageCount: ticket.messageCount,
      expectedActivityCount: ticket.activityCount,
      recipientId: recipient?.id ?? null,
      title: ticket.brief?.title ?? text('title'),
      outcome: ticket.brief?.outcome ?? text('outcome'),
      criteria: ticket.brief?.criteria ?? text('criteria'),
      context: text('context'),
    });
    setSaving(false);
    if (result.status === 'failed')
      setError(`Hive couldn’t delegate the ticket (${result.failure.errorType}). Try again.`);
    if (result.status === 'rejected') {
      if (result.reason === 'missing-fields') setMissing(result.fields);
      else
        setError(
          result.reason === 'stale-organization'
            ? 'The reporting line changed. Reload before delegating.'
            : result.reason === 'requester-cannot-answer'
              ? 'A Question cannot be delegated back to its requester.'
              : 'The ticket changed or this handoff is no longer allowed. Reload to see the current assignment.',
        );
    }
  }
  const field = (name: 'title' | 'outcome', label: string, message: string) => {
    const invalid = missing.includes(name);
    return (
      <div className="field">
        <label htmlFor={`handoff-${name}`}>{label}</label>
        <input
          id={`handoff-${name}`}
          name={name}
          required
          aria-invalid={invalid}
          aria-describedby={invalid ? `missing-${name}` : undefined}
        />
        {invalid && (
          <p id={`missing-${name}`} className="field-error">
            {message}
          </p>
        )}
      </div>
    );
  };
  return (
    <form
      ref={form}
      className="composer handoff"
      noValidate
      onSubmit={(event) => {
        void submit(event);
      }}
    >
      <h2>Delegate work</h2>
      {!ticket.brief && (
        <>
          {field('title', 'Work title', 'Enter a work title.')}
          {field('outcome', 'Desired outcome', 'Describe the desired outcome.')}
          <div className="field">
            <label htmlFor="handoff-criteria">Acceptance criteria (optional)</label>
            <textarea id="handoff-criteria" name="criteria" rows={2} />
          </div>
        </>
      )}
      <fieldset className="handoff-reports">
        <legend>Assign to a direct report</legend>
        {reports.map((report) => (
          <label key={report.id}>
            <input
              type="radio"
              name="recipientId"
              required
              value={report.id}
              aria-invalid={missing.includes('recipientId')}
              aria-describedby={missing.includes('recipientId') ? 'missing-recipient' : undefined}
            />
            <span>
              <strong>{report.name}</strong>
              {report.kind === 'manager' &&
                organization.boards
                  .filter((b) => b.ownerAgentId === report.id)
                  .map((b) => ` · ${b.teamName}`)}
              <span>{report.responsibilities || 'No responsibilities listed'}</span>
            </span>
          </label>
        ))}
        {missing.includes('recipientId') && (
          <p className="field-error" id="missing-recipient">
            Choose a direct report.
          </p>
        )}
      </fieldset>
      <div className="field">
        <label htmlFor="handoff-context">Choice context (optional)</label>
        <input id="handoff-context" name="context" placeholder="Why this person?" />
      </div>
      {error && (
        <p role="alert" className="failure">
          {error}
        </p>
      )}
      <button className="btn btn-primary" type="submit" disabled={saving}>
        Delegate ticket
      </button>
    </form>
  );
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
    claiming,
  } = props;
  const { ticket, messages, activities } = detail;
  const origin = activities[0]?.kind === 'ticket-created' ? activities[0].origin : undefined;
  const { manager, board } = selection;
  const isRoot = board.id === workspace.board.id;
  const assigned = isAssignedManager(activeActor, manager, ticket) && ticket.boardId === board.id;
  const activeAssignee =
    activeActor.kind === 'agent' &&
    activeActor.agentId === ticket.assigneeAgentId &&
    ticket.state.status === 'in-progress' &&
    ticket.state.claimedByAgentId === activeActor.agentId;
  const activeReviewer =
    activeActor.kind === 'agent' &&
    ticket.state.status === 'in-review' &&
    ticket.state.reviewPhase === 'active' &&
    ticket.state.reviewClaimedBy?.kind === 'agent' &&
    ticket.state.reviewClaimedBy.agentId === activeActor.agentId;
  const canAskQuestion = activeAssignee || activeReviewer;
  const openBlockers = (detail.blockers ?? []).filter((b) => b.status === 'open');
  const pendingRequests = (detail.assistanceRequests ?? []).filter(
    (req) => req.status === 'pending-dispatch',
  );
  const assignee = organization.agents.find((agent) => agent.id === ticket.assigneeAgentId);
  const reviewer = organization.agents.find((agent) => agent.id === assignee?.managerId);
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
  const [draft, setDraft] = useState<ComposerDraft>(() =>
    props.mode === 'live' ? { body: '', operationId: newOperationId() } : loadDraft(draftKey),
  );
  const [sending, setSending] = useState(false);
  const [composerError, setComposerError] = useState<string | null>(null);
  const [submissionDraft, setSubmissionDraft] = useState(EMPTY_SUBMISSION_DRAFT);
  const [pending, setPending] = useState<Pick<
    SubmitTicketInput,
    'actor' | 'operationId' | 'ticketId'
  > | null>(null);
  const [submissionFailure, setSubmissionFailure] = useState<Exclude<
    SubmitTicketResult,
    { status: 'submitted' | 'replayed' }
  > | null>(null);
  const [missing, setMissing] = useState<SubmitField[]>([]);
  const [dispatchingIds, setDispatchingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [dispatchError, setDispatchError] = useState<string | null>(null);

  function updateSubmissionDraft(
    patch: Partial<WorkSubmissionDraft>,
    clearFields: readonly SubmitField[],
  ) {
    if (props.mode === 'live' || pending) return;
    setSubmissionDraft((current) => ({ ...current, ...patch }));
    setSubmissionFailure(null);
    if (missing.length)
      setMissing((current) => current.filter((field) => !clearFields.includes(field)));
  }

  async function submitWork(input: SubmitTicketInput) {
    if (props.mode === 'live' || pending) return;
    const { actor, operationId, ticketId } = input;
    setPending({ actor, operationId, ticketId });
    setSubmissionFailure(null);
    setMissing([]);
    const result = await props.onSubmitTicket(input);
    setPending(null);
    if (result.status === 'submitted' || result.status === 'replayed') {
      setSubmissionDraft(EMPTY_SUBMISSION_DRAFT);
      return;
    }
    if (result.status === 'rejected' && result.reason === 'missing-fields')
      setMissing(result.fields);
    setSubmissionFailure(result);
  }

  function selectTab(tab: DetailTab) {
    if (props.mode !== 'live' && tab === 'overview' && activeTab !== tab && pending) {
      props.recordTicketView({ ...pending, reason: 'submission-pending-retained' });
    }
    setActiveTab(tab);
  }

  async function handleDispatchRequest(requestId: AssistanceRequestId) {
    if (props.mode === 'live' || dispatchingIds.has(requestId)) return;
    setDispatchingIds((current) => new Set(current).add(requestId));
    setDispatchError(null);
    const res = await props.onDispatchAssistance(requestId);
    setDispatchingIds((current) => {
      const next = new Set(current);
      next.delete(requestId);
      return next;
    });
    if (res.status === 'failed') {
      setDispatchError(`Hive couldn’t dispatch the request (${res.failure.errorType}).`);
    } else if (res.status === 'rejected') {
      setDispatchError(`Could not dispatch request (${res.reason}).`);
    }
  }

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
      selectTab(nextTab.id);
      tabRefs.current[nextTab.id]?.focus();
    }
  }

  async function handleReplySubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (props.mode === 'live' || sending) return;
    const submitted = draft;
    setSending(true);
    setComposerError(null);
    const result = await props.onAppendMessage(ticket.id, submitted.body, submitted.operationId);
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

  const actorLabel = formatActorName(activeActor, organization.agents);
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
                {ticket.brief.criteria && (
                  <div>
                    <dt>Acceptance criteria</dt>
                    <dd>{ticket.brief.criteria}</dd>
                  </div>
                )}
              </dl>
            )}
            {(detail.parent || detail.children?.length) && (
              <section aria-label="Related tickets">
                {detail.parent && (
                  <>
                    <h2>Parent</h2>
                    <a
                      href={formatRoute({
                        kind: 'ticket',
                        workspace: workspaceKind,
                        ticketKey: detail.parent.key,
                      })}
                      onClick={(event) => {
                        if (detail.parent && isPlainLeftClick(event)) {
                          event.preventDefault();
                          props.onOpenLinkedTicket(detail.parent.key, ticket.key);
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
                    <ul>
                      {detail.children.map(({ ticket: child, origin: childOrigin }) => (
                        <li key={child.id}>
                          <a
                            href={formatRoute({
                              kind: 'ticket',
                              workspace: workspaceKind,
                              ticketKey: child.key,
                            })}
                            onClick={(event) => {
                              if (isPlainLeftClick(event)) {
                                event.preventDefault();
                                props.onOpenLinkedTicket(child.key, ticket.key);
                              }
                            }}
                          >
                            {child.kind === 'question'
                              ? `Question ${child.key}`
                              : `Child deliverable ${child.key}`}
                          </a>
                          <span>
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
              <p>
                First recipient ·{' '}
                {formatActorName(
                  { kind: 'agent', agentId: origin.firstManagerId },
                  organization.agents,
                )}{' '}
                ·{' '}
                {organization.boards.find((item) => item.id === origin.receivingBoardId)?.teamName}
              </p>
            )}
            {props.mode === 'live' && (
              <>
                {ticket.escalationLink && (
                  <button
                    className="btn"
                    onClick={() => {
                      if (ticket.escalationLink)
                        props.onOpenLinkedTicket(ticket.escalationLink.ticketKey, ticket.key);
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
                          if (c.ownerThreadTicketKey)
                            props.onOpenLinkedTicket(c.ownerThreadTicketKey, ticket.key);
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
              </>
            )}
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
                                      props.onOpenLinkedTicket(
                                        blocker.questionTicketKey,
                                        ticket.key,
                                      );
                                    }
                                  }}
                                >
                                  Blocking Question {blocker.questionTicketKey}
                                </a>
                              ) : (
                                `Pending Question request for ${formatActorName({ kind: 'agent', agentId: blocker.targetAgentId }, organization.agents)}`
                              )}
                            </strong>
                            {!blocker.questionTicketKey &&
                              activeActor.kind === 'agent' &&
                              activeActor.agentId === blocker.routingManagerId && (
                                <button
                                  type="button"
                                  className="btn btn-sm btn-primary"
                                  disabled={dispatchingIds.has(blocker.assistanceRequestId)}
                                  onClick={() => {
                                    void handleDispatchRequest(blocker.assistanceRequestId);
                                  }}
                                >
                                  Dispatch Question
                                </button>
                              )}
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
                                      props.onOpenLinkedTicket(
                                        clar.ownerThreadTicketKey,
                                        ticket.key,
                                      );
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
                {dispatchError && (
                  <p className="failure" role="alert">
                    {dispatchError}
                  </p>
                )}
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
                          {activeActor.kind === 'agent' &&
                            activeActor.agentId === req.routingManagerId && (
                              <button
                                type="button"
                                className="btn btn-sm btn-primary"
                                disabled={dispatchingIds.has(req.id)}
                                onClick={() => {
                                  void handleDispatchRequest(req.id);
                                }}
                              >
                                Dispatch Question
                              </button>
                            )}
                        </div>
                        <p className="revision-result">{req.questionPrompt}</p>
                      </li>
                    ))}
                </ul>
                {dispatchError && openBlockers.length === 0 && (
                  <p className="failure" role="alert">
                    {dispatchError}
                  </p>
                )}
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
                              props.onOpenLinkedTicket(delivery.questionTicketKey, ticket.key);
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
            {props.mode !== 'live' && (
              <>
                {activeAssignee && (
                  <WorkSubmissionForm
                    ticket={ticket}
                    idPrefix={idPrefix}
                    activeActor={activeActor}
                    draft={submissionDraft}
                    saving={pending !== null}
                    failure={submissionFailure}
                    missing={missing}
                    updateDraft={updateSubmissionDraft}
                    onSubmit={submitWork}
                  />
                )}
                {canAskQuestion && (
                  <QuestionAssistanceForm
                    key={`${ticket.id}:ask`}
                    ticket={ticket}
                    organization={organization}
                    activeActor={activeActor}
                    idPrefix={idPrefix}
                    onRequestQuestion={props.onRequestQuestion}
                  />
                )}
                <ClarificationPanel
                  workspaceKind={workspaceKind}
                  ticket={ticket}
                  activities={activities}
                  {...(detail.clarifications ? { clarifications: detail.clarifications } : {})}
                  organization={organization}
                  activeActor={activeActor}
                  idPrefix={idPrefix}
                  onOpenLinkedTicket={props.onOpenLinkedTicket}
                  onCreateClarification={props.onCreateClarification}
                  onAdvanceClarification={props.onAdvanceClarification}
                  onResolveClarification={props.onResolveClarification}
                />
                {assigned &&
                  ticket.kind === 'work' &&
                  ticket.state.status === 'in-progress' &&
                  ticket.state.claimedByAgentId === manager.id && (
                    <ChildDeliverableForm
                      key={`${ticket.id}:${manager.id}`}
                      workspaceKind={workspaceKind}
                      workspace={workspace}
                      organization={organization}
                      ticket={ticket}
                      actor={activeActor}
                      onCreate={(input) => props.onCreateChild(input, ticket.key)}
                    />
                  )}
                {assigned &&
                  ticket.state.status === 'in-progress' &&
                  ticket.state.claimedByAgentId === manager.id && <DelegationForm {...props} />}
              </>
            )}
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

          {props.mode === 'live'
            ? props.composer
            : isRoot &&
              ticket.boardId === board.id &&
              (activeActor.kind === 'owner' || assigned) && (
                <form
                  className="composer"
                  onSubmit={(event) => {
                    void handleReplySubmit(event);
                  }}
                >
                  <div className="field">
                    <label htmlFor={`${idPrefix}-reply-${ticket.key}`}>
                      {activeActor.kind === 'agent'
                        ? `Follow-up as ${manager.name}`
                        : 'Reply as Owner'}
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
              {props.mode !== 'live' &&
                canClaimTicket(activeActor, manager, organization.agents, ticket) &&
                ticket.state.status === 'todo' && (
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={claiming}
                    onClick={() => {
                      props.onClaimTicket(ticket.id);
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
          <span aria-hidden="true">← </span>Back to {manager.name}’s board
        </a>
        <div className="header-actions">
          <span className={statusChipClass}>{formatTicketStatus(ticket.state.status)}</span>
          {props.mode !== 'live' &&
            canClaimTicket(activeActor, manager, organization.agents, ticket) &&
            ticket.state.status === 'todo' && (
              <button
                type="button"
                className="btn btn-primary"
                disabled={claiming}
                onClick={() => {
                  props.onClaimTicket(ticket.id);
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
