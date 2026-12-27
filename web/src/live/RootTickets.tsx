import { v4 as randomUUID } from 'uuid';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Organization } from '../features/organization/reporting';
import { useAgentWork } from './agentWork';
import { RootBoard } from '../features/tickets/RootBoard';
import { RootChatPanel } from '../features/tickets/RootChatPanel';
import { TicketDetail } from '../features/tickets/TicketDetail';
import { RunHistory } from '../features/tickets/RunHistory';
import { WorkspaceLink } from '../features/organization/WorkspaceLink';
import {
  compareTicketOrder,
  type TicketDetail as Detail,
  type TicketKey,
} from '../features/tickets/ticket';
import type { AttemptTarget, Route } from '../routing';
import type { Workspace } from '../workspace/store';
import { AccessFailure } from './api';
import {
  useReview,
  listTickets,
  type useTicketDelivery,
  readTicket,
  type PendingTicket,
} from './tickets';

type Drawer = { kind: 'chat'; key: TicketKey | null } | { kind: 'preview'; key: TicketKey };
interface Props {
  hostedRoot?: boolean;
  refreshOrganization?: () => void;
  selectedBoard: Workspace['board'];
  delivery: ReturnType<typeof useTicketDelivery>;
  workspace: Workspace;
  organization: Organization;
  route: Route;
  navigate: (route: Route, focus?: TicketKey) => void;
}

const owner = { kind: 'owner' } as const;
function showDrawer(dialog: HTMLDialogElement | null) {
  dialog?.showModal();
}

export function RootTickets({
  hostedRoot = false,
  refreshOrganization,
  selectedBoard,
  delivery,
  workspace,
  organization,
  route,
  navigate,
}: Props) {
  const { rootAgent, board } = workspace;
  const rootView = board.id === selectedBoard.id;
  const filter = route.kind === 'board' ? route.agentId : undefined;
  const agent = filter ? organization.agents.find((a) => a.id === filter) : undefined;
  const work = useAgentWork(agent?.id);
  const {
    pending,
    sending,
    sendError,
    tickets,
    setTickets,
    focus,
    setFocus,
    savedRevision,
    refreshId,
    refresh,
    refreshAfterSave,
    deliver,
  } = delivery;
  const [detail, setDetail] = useState<Detail | null>(null);
  const [drawer, setDrawer] = useState<Drawer | null>(null);
  const [failure, setFailure] = useState('');
  const trigger = useRef<HTMLButtonElement>(null);
  const restoreChatFocus = useRef(false);
  const view = useRef(0);
  const { drafts, setDrafts } = delivery;
  const page = route.kind === 'ticket';
  const key = page ? route.ticketKey : (drawer?.key ?? null);
  const active = detail?.ticket.key === key ? detail : null;
  const selected = active?.ticket ?? tickets.find((t) => t.key === key) ?? null;
  const currentBoard = active
    ? organization.boards.find((b) => b.id === active.ticket.boardId)
    : selectedBoard;
  const currentManager = organization.agents.find((a) => a.id === currentBoard?.ownerAgentId);
  const selectedManager = organization.agents.find((a) => a.id === selectedBoard.ownerAgentId);
  // Another tab can commission work on a board created after this tab opened.
  // A later ticket read retries a failed directory refresh.
  useEffect(() => {
    if (hostedRoot && active && !currentBoard) refreshOrganization?.();
  }, [active, currentBoard, hostedRoot, refreshOrganization]);
  const review = useReview(organization.companyId, key, (saved) => {
    if (!saved) {
      refresh();
      return;
    }
    setDetail((current) =>
      current?.ticket.id === saved.ticket.id &&
      current.ticket.activityCount <= saved.ticket.activityCount &&
      current.ticket.messageCount <= saved.ticket.messageCount
        ? saved
        : current,
    );
    refreshAfterSave();
  });
  const [rootItems, setRootItems] = useState<Detail['ticket'][]>([]);
  const close = useCallback(() => {
    view.current++;
    if (filter) setFailure('');
    if (drawer?.kind === 'preview') setFocus(drawer.key);
    else restoreChatFocus.current = true;
    setDrawer(null);
  }, [drawer, filter, setFocus]);

  useEffect(() => {
    if (!drawer && restoreChatFocus.current) {
      restoreChatFocus.current = false;
      trigger.current?.focus();
    }
    function escape(event: KeyboardEvent) {
      if (drawer && event.key === 'Escape') close();
    }
    window.addEventListener('keydown', escape);
    window.addEventListener('hive:reconnected', refresh);
    return () => {
      window.removeEventListener('keydown', escape);
      window.removeEventListener('hive:reconnected', refresh);
    };
  }, [drawer, close, refresh]);

  useEffect(() => {
    const revision = savedRevision.current;
    let current = true;
    let timer = 0;
    async function pollDetail(ticketKey: string) {
      try {
        const record = await readTicket(ticketKey);
        if (current && revision === savedRevision.current) {
          setDetail(record);
          if (filter) setFailure('');
        }
      } catch (error) {
        if (!current || revision !== savedRevision.current) return;
        if (
          error instanceof AccessFailure &&
          (error.code === 'unauthenticated' ||
            error.code === 'owner-required' ||
            error.code === 'not-found')
        ) {
          setDetail(null);
          setFailure('Ticket access could not be verified. Reconnect and try again.');
        } else if (filter) {
          setFailure('Could not refresh this ticket. Previously loaded data may be stale.');
        }
      } finally {
        if (current) timer = window.setTimeout(() => void pollDetail(ticketKey), 4_000);
      }
    }
    const load = async () => {
      try {
        const [list, record, rootBoard] = await Promise.all([
          listTickets(rootView ? undefined : selectedBoard.id),
          key !== null ? readTicket(key) : null,
          rootView ? listTickets(selectedBoard.id) : [],
        ]);
        if (!current || revision !== savedRevision.current) return;
        setTickets(list);
        setRootItems(rootBoard.filter((t) => !list.some((item) => item.id === t.id)));
        setDetail(record);
        setFailure('');
      } catch (error) {
        if (current && revision === savedRevision.current)
          setFailure(
            error instanceof AccessFailure && error.code === 'unauthenticated'
              ? 'Sign in again to see tickets. Use Reconnect to continue.'
              : 'Could not refresh tickets. Previously loaded data may be stale.',
          );
      } finally {
        if (current && key) timer = window.setTimeout(() => void pollDetail(key), 4_000);
      }
    };
    if (filter) {
      if (key) void pollDetail(key);
    } else void load();
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [
    filter,
    rootView,
    selectedBoard.id,
    key,
    refreshId,
    route,
    drawer,
    savedRevision,
    setTickets,
  ]);

  function openTicket(ticketKey: TicketKey, attempt?: AttemptTarget) {
    view.current++;
    setDrawer(null);
    navigate({ kind: 'ticket', workspace: 'owner', ticketKey, ...(attempt ? { attempt } : {}) });
  }
  function back(ticketKey?: TicketKey) {
    view.current++;
    navigate(
      currentBoard && currentBoard.id !== board.id
        ? { kind: 'team', workspace: 'owner', boardId: currentBoard.id }
        : { kind: 'board', workspace: 'owner' },
      ticketKey,
    );
  }
  function select(next: Drawer) {
    view.current++;
    setDrawer(next);
  }

  async function send(input: PendingTicket) {
    const session = view.current;
    const saved = await deliver(input);
    if (!saved) return;
    const draftKey = input.clarificationId
      ? 'answer:' + input.clarificationId
      : (input.ticketKey ?? 'new');
    setDrafts((previous) =>
      previous[draftKey]?.trim() === input.body ? { ...previous, [draftKey]: '' } : previous,
    );
    if (session === view.current && key === input.ticketKey) {
      setDetail(saved);
      if (!input.ticketKey && drawer?.kind === 'chat')
        select({ kind: 'chat', key: saved.ticket.key });
    }
  }

  const draftKey = key ?? 'new';
  const draft = drafts[draftKey] ?? '';
  const replyLocked = active?.replyLocked === true;
  const composer = (
    <form
      className="composer"
      onSubmit={(event) => {
        event.preventDefault();
        if (!replyLocked && !pending.input && draft.trim())
          void send({
            body: draft.trim(),
            operationId: randomUUID(),
            ticketKey: selected?.key ?? null,
          });
      }}
    >
      <div className="field">
        <label htmlFor="live-message">
          {selected ? 'Reply as Owner' : 'Message to ' + rootAgent.name}
        </label>
        <textarea
          id="live-message"
          disabled={replyLocked}
          rows={3}
          value={draft}
          onChange={(event) => {
            const body = event.target.value;
            setDrafts((previous) => ({ ...previous, [draftKey]: body }));
          }}
        />
      </div>
      <div className="composer-actions">
        <span className="composer-actor">
          {replyLocked ? 'Replies are paused while work is in progress.' : 'Sending as Owner'}
        </span>
        <button
          className="btn btn-primary"
          type="submit"
          disabled={replyLocked || sending || !!pending.input || !draft.trim()}
        >
          {selected ? 'Send reply' : 'Send request'}
        </button>
      </div>
    </form>
  );
  const answers = active
    ? active.clarifications
        ?.filter(
          (c) =>
            !failure &&
            c.ticketId === active.ticket.id &&
            c.ticketKey === active.ticket.key &&
            c.routeKind === 'brief' &&
            c.status === 'open' &&
            c.canAnswer === true &&
            !c.ownerThreadTicketKey &&
            c.currentRespondent.kind === 'owner' &&
            active.messages.some(
              (message) => message.id === c.questionMessageId && message.actor.kind === 'agent',
            ),
        )
        .map((c) => {
          const draftKey = 'answer:' + c.id;
          const answer = drafts[draftKey] ?? '';
          return (
            <form
              key={c.id}
              className="composer"
              aria-label={'Answer: ' + c.question}
              onSubmit={(event) => {
                event.preventDefault();
                if (!pending.input && !sending && answer.trim())
                  void send({
                    ticketKey: c.ticketKey,
                    clarificationId: c.id,
                    operationId: randomUUID(),
                    body: answer.trim(),
                  });
              }}
            >
              <label className="field">
                Answer
                <textarea
                  rows={3}
                  required
                  value={answer}
                  onChange={(event) => {
                    const body = event.target.value;
                    setDrafts((previous) => ({ ...previous, [draftKey]: body }));
                  }}
                />
              </label>
              <p className="muted-note">Answering: {c.question}</p>
              <div className="composer-actions">
                <span className="composer-actor">Sending as Owner</span>
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={sending || !!pending.input || !answer.trim()}
                >
                  Send answer
                </button>
              </div>
            </form>
          );
        })
    : null;
  const boardTickets = filter ? work.tickets : rootView ? [...tickets, ...rootItems] : tickets;
  const refreshButton = (
    <button
      aria-label="Refresh tickets"
      type="button"
      className="btn btn-sm"
      onClick={() => {
        if (filter) work.refresh();
        refresh();
      }}
    >
      <span>
        Refresh<span className="refresh-qualifier"> tickets</span>
      </span>
    </button>
  );
  const hasAlerts = Boolean(
    review.error ||
    review.pending ||
    failure ||
    sendError ||
    pending.temporary ||
    (pending.input && !sending),
  );
  const alerts = hasAlerts ? (
    <div className="live-feedback">
      {review.error && (
        <p role="alert" className="failure">
          {review.error}
        </p>
      )}
      {review.pending && (
        <div className="failure live-alert-row">
          <span>Unconfirmed review decision. Retry to settle it.</span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              void review.save(review.pending);
            }}
          >
            Retry unconfirmed review
          </button>
        </div>
      )}
      {failure && (
        <p role="alert" className="failure">
          {failure}
        </p>
      )}
      {sendError && (
        <p role="alert" className="failure">
          {sendError}
        </p>
      )}
      {pending.temporary && (
        <p role="alert" className="failure">
          Recovery storage unavailable. Keep this tab open until the send is confirmed.
        </p>
      )}
      {pending.input && !sending && (
        <div role="alert" className="failure live-alert-row">
          <span>
            Unconfirmed{' '}
            {pending.input.clarificationId
              ? 'answer to ' + (pending.input.ticketKey ?? '')
              : pending.input.ticketKey
                ? 'reply to ' + pending.input.ticketKey
                : 'request'}
            . Retry the original message.
          </span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              if (pending.input) void send(pending.input);
            }}
          >
            Retry send
          </button>
        </div>
      )}
    </div>
  ) : null;
  if (filter && !agent)
    return (
      <section className="unavailable">
        <h1>Agent not found</h1>
        <WorkspaceLink to={{ kind: 'board', workspace: 'owner' }} navigate={navigate}>
          {hostedRoot ? 'Show tickets' : 'Show board'}
        </WorkspaceLink>
      </section>
    );
  if (hostedRoot && active && !currentBoard && refreshOrganization)
    return <p role="status">Loading the ticket’s board… Reconnect if it stays unavailable.</p>;
  if (!currentBoard || !currentManager || !selectedManager)
    return (
      <section className="unavailable">
        <h1>Board not found</h1>
        <p role="alert" className="failure">
          Board unavailable. Reconnect to refresh the organization.
        </p>
      </section>
    );
  const shared = {
    workspace,
    selection: { board: selectedBoard, manager: selectedManager },
    workspaceKind: 'owner' as const,
    activeActor: owner,
    actionError: null,
  };
  const detailProps = {
    ...shared,
    hostedRoot,
    selection: { board: currentBoard, manager: currentManager },
    reviewBusy: review.busy,
    startedAttempt: review.startedAttempt,
    onStartReview: review.save,
    onDecideReview: review.save,
    organization,
    composer:
      active?.ticket.state.status !== 'done' &&
      (active?.ticket.requester.kind === 'owner' || active?.ticket.escalationLink) ? (
        <>
          {answers}
          {composer}
        </>
      ) : (
        <>{answers}</>
      ),
    onOpenLinkedTicket: openTicket,
  };
  if (page && route.attempt !== undefined && active)
    return (
      <section className="live-tickets">
        <header className="sheet-header">
          <h1>Run for {active.ticket.key}</h1>
          <WorkspaceLink
            to={{ kind: 'ticket', workspace: 'owner', ticketKey: active.ticket.key }}
            navigate={navigate}
            className="btn"
          >
            Open ticket {active.ticket.key}
          </WorkspaceLink>
        </header>
        <RunHistory
          ticketKey={active.ticket.key}
          organization={organization}
          attempt={route.attempt}
        />
      </section>
    );
  if (page)
    return (
      <section className="live-tickets">
        {active ? (
          <TicketDetail
            key={active.ticket.key}
            {...detailProps}
            headerAction={refreshButton}
            alerts={alerts}
            variant="page"
            detail={active}
            onBackToBoard={back}
          />
        ) : (
          <div className="unavailable">
            <h1>{failure ? `Ticket ${route.ticketKey}` : `Loading ${route.ticketKey}`}</h1>
            {alerts}
            <p>{failure ? 'This ticket is unavailable.' : 'Loading ticket…'}</p>
            <div className="header-actions">
              <button
                type="button"
                className="btn"
                onClick={() => {
                  back();
                }}
              >
                {hostedRoot ? 'Back to Tickets' : `Back to ${rootAgent.name}’s board`}
              </button>
              {refreshButton}
            </div>
          </div>
        )}
      </section>
    );
  return (
    <section className="live-tickets workspace-sheet-body">
      <div className="board-layer" inert={!!drawer}>
        <RootBoard
          {...shared}
          headerAction={
            drawer ? null : (
              <>
                <label className="board-filter field">
                  <span>Filter by agent</span>
                  <select
                    value={agent?.id ?? ''}
                    onChange={(event) => {
                      const agentId = event.target.value;
                      navigate({
                        kind: 'board',
                        workspace: 'owner',
                        ...(agentId ? { agentId } : {}),
                      });
                    }}
                  >
                    <option value="">
                      {rootView && hostedRoot
                        ? 'All agents'
                        : rootView
                          ? 'Root board'
                          : 'Team board'}
                    </option>
                    {organization.agents
                      .toSorted((a, b) => a.name.localeCompare(b.name))
                      .map(({ id, name }, index, agents) => {
                        const duplicate =
                          agents[index - 1]?.name === name || agents[index + 1]?.name === name;
                        return (
                          <option key={id} value={id}>
                            {duplicate ? name + ' · ' + id : name}
                          </option>
                        );
                      })}
                  </select>
                </label>
                {refreshButton}
              </>
            )
          }
          alerts={
            drawer ? null : (
              <>
                {alerts}
                {work.summary}
              </>
            )
          }
          notice={null}
          {...(agent ? { filteredAgent: agent, actions: work.actions, loading: !work.loaded } : {})}
          tickets={
            filter
              ? boardTickets
              : boardTickets
                  .filter((t) => (rootView && hostedRoot) || t.boardId === selectedBoard.id)
                  .sort(compareTicketOrder)
          }
          agents={organization.agents}
          selectedDrawerTicketId={drawer?.kind === 'preview' ? (selected?.id ?? null) : null}
          hostedRoot={hostedRoot}
          chatOpen={drawer?.kind === 'chat'}
          chatTriggerRef={trigger}
          restoreFocusTicketKey={boardTickets.some((t) => t.key === focus) ? focus : null}
          onFocusRestored={() => {
            setFocus(null);
          }}
          onOpenTicket={openTicket}
          onSelectTicketDrawer={(id) => {
            const ticket = boardTickets.find((t) => t.id === id);
            if (ticket) select({ kind: 'preview', key: ticket.key });
          }}
          onOpenChatDrawer={() => {
            select({ kind: 'chat', key: null });
          }}
        />
      </div>
      {drawer && (
        <dialog
          className="live-drawer"
          ref={showDrawer}
          aria-label={drawer.kind === 'chat' ? 'Root conversation' : 'Ticket preview'}
          onCancel={close}
        >
          <div className="drawer-backdrop" aria-hidden="true" onClick={close} />
          <aside className="right-drawer is-open">
            <div className="live-ticket-tools">
              {refreshButton}
              {alerts}
            </div>
            {drawer.kind === 'chat' ? (
              <RootChatPanel
                {...shared}
                composer={
                  selected?.state.status === 'done' ? (
                    <></>
                  ) : (
                    <>
                      {answers}
                      {composer}
                    </>
                  )
                }
                tickets={tickets}
                threadError={null}
                selectedTicket={selected}
                selectedDetail={active}
                detailLoading={!!key && !active}
                detailError={failure && !active ? failure : null}
                onSelectThread={(id) => {
                  select({ kind: 'chat', key: tickets.find((t) => t.id === id)?.key ?? null });
                }}
                onRetryDetail={refresh}
                onCloseDrawer={close}
                onOpenTicket={openTicket}
              />
            ) : active ? (
              <TicketDetail
                key={active.ticket.key}
                {...detailProps}
                variant="drawer"
                detail={active}
                onOpenFullPage={openTicket}
                onCloseDrawer={close}
              />
            ) : (
              <div className="drawer-panel drawer-empty-state">
                <p className="muted-note">
                  {failure ? 'This ticket is unavailable.' : 'Loading ticket…'}
                </p>
                <button type="button" className="btn btn-sm" onClick={close}>
                  Close preview
                </button>
              </div>
            )}
          </aside>
        </dialog>
      )}
    </section>
  );
}
