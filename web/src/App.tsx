import { useCallback, useEffect, useRef, useState } from 'react';
import { AgentWork } from './features/agents/AgentWork';
import { OrganizationView } from './features/organization/OrganizationView';
import { WorkspaceLink } from './features/organization/WorkspaceLink';
import type { Organization } from './features/organization/reporting';
import type { BoardContext, BoardId } from './features/tickets/board';
import { SetupForm } from './features/organization/SetupForm';
import { ActorSwitcher } from './features/tickets/ActorSwitcher';
import { ReviewsView } from './features/tickets/ReviewsView';
import { RootWorkspace, type RightDrawerMode } from './features/tickets/RootWorkspace';
import { TicketDetail } from './features/tickets/TicketDetail';
import {
  compareTicketOrder,
  summarizeAgentWork,
  newOperationId,
  type Actor,
  type AdvanceClarificationInput,
  type AssistanceRequestId,
  type CreateClarificationInput,
  type DelegationInput,
  type ChildDeliverableInput,
  type OperationId,
  type QuestionRequestInput,
  type ResolveClarificationInput,
  type ReviewDecisionInput,
  type StartReviewInput,
  type SubmitTicketInput,
  type Ticket,
  type TicketDetail as TicketDetailRecord,
  type TicketId,
  type TicketKey,
} from './features/tickets/ticket';
import { formatRoute, parseRoute, type Route } from './routing';
import { loadTheme, saveTheme, type HiveTheme } from './theme';
import type { WorkspaceKind } from './workspace/database';
import { ensureSampleTickets } from './workspace/sample';
import type {
  AppendMessageResult,
  ClaimTicketResult,
  ClarificationActionResult,
  DelegationResult,
  DispatchAssistanceResult,
  ChildDeliverableResult,
  ListTicketsResult,
  CreateTicketResult,
  OpenResult,
  QuestionRequestResult,
  ReviewDecisionResult,
  SetupField,
  SetupInput,
  StartReviewResult,
  StorageFailure,
  SubmitTicketResult,
  Workspace,
  WorkspaceStore,
} from './workspace/store';

const SAMPLE_SETUP: SetupInput = {
  companyName: 'Northstar Studio',
  rootManagerName: 'Mira Chen',
};

type WorkspaceView =
  | { kind: 'loading' }
  | {
      kind: 'setup';
      store: WorkspaceStore;
      fieldErrors: readonly SetupField[];
      failure: StorageFailure | null;
      saving: boolean;
    }
  | {
      kind: 'ready';
      store: WorkspaceStore;
      workspace: Workspace;
      organization: Organization;
      tickets: Ticket[];
      threads: Ticket[];
      activeCrossBoardReviews?: Ticket[];
      notice: string | null;
    }
  | { kind: 'unavailable'; store: WorkspaceStore | null; failure: StorageFailure };

type TicketViewState =
  | { kind: 'idle' }
  | {
      kind: 'loaded';
      workspaceKind: WorkspaceKind;
      actorKey: string;
      key: string;
      detail: TicketDetailRecord;
    }
  | { kind: 'not-found'; workspaceKind: WorkspaceKind; actorKey: string; key: string }
  | {
      kind: 'failed';
      workspaceKind: WorkspaceKind;
      actorKey: string;
      key: string;
      failure: StorageFailure;
    };

function actorKeyOf(actor: Actor): string {
  return actor.kind === 'owner' ? 'owner' : `agent:${actor.agentId}`;
}

interface HistoryState {
  restoreFocusTicketKey?: string | null;
}

interface BoardRefresh {
  store: WorkspaceStore;
  boardId: BoardId;
  ticket: Ticket;
  operationId: OperationId;
  workspaceGen: number;
  routeGen: number;
  attempt: number;
  failure: StorageFailure;
  loading: boolean;
  saved: boolean;
}

interface AppProps {
  openWorkspace: (kind: WorkspaceKind) => Promise<OpenResult>;
}

const OPERATION_LABELS: Readonly<Record<StorageFailure['operation'], string>> = {
  open: 'opening browser storage',
  setup: 'saving the company',
  reopen: 'reading the saved company',
  export: 'exporting diagnostics',
  'org-read': 'reading the organization',
  'org-save': 'saving the organization',
  'ticket-create': 'saving the request',
  'ticket-claim': 'claiming the ticket',
  'ticket-delegate': 'delegating the ticket',
  'ticket-message-append': 'saving the message',
  'ticket-list': 'reading board tickets',
  'ticket-detail': 'reading the ticket',
  'ticket-submit': 'submitting the revision',
  'ticket-review': 'recording the review',
  'ticket-question': 'saving the question',
  'ticket-clarification': 'saving the clarification',
};

async function loadInitialTickets(
  store: WorkspaceStore,
  workspace: Workspace,
): Promise<
  | { status: 'loaded'; tickets: Ticket[]; threads: Ticket[]; activeCrossBoardReviews?: Ticket[] }
  | { status: 'failed'; failure: StorageFailure }
> {
  if (store.kind === 'sample') {
    const seeded = await ensureSampleTickets(store, workspace);
    return seeded.status === 'ready'
      ? {
          status: 'loaded',
          tickets: seeded.tickets,
          threads: seeded.threads,
          ...(seeded.activeCrossBoardReviews
            ? { activeCrossBoardReviews: seeded.activeCrossBoardReviews }
            : {}),
        }
      : { status: 'failed', failure: seeded.failure };
  }
  const listed = await store.listBoardTickets();
  if (listed.status === 'loaded') {
    if (listed.threadFailure) return { status: 'failed', failure: listed.threadFailure };
    return listed;
  }
  if (listed.status === 'failed') {
    return listed;
  }
  return {
    status: 'failed',
    failure: { operation: 'ticket-list', errorType: 'InvalidStoredData' },
  };
}

async function enterWorkspace(store: WorkspaceStore): Promise<WorkspaceView> {
  const reopened = await store.reopen();
  if (reopened.status === 'failed') {
    return { kind: 'unavailable', store, failure: reopened.failure };
  }
  let workspace: Workspace;
  if (reopened.status === 'reopened') {
    workspace = reopened.workspace;
  } else if (store.kind === 'owner') {
    return { kind: 'setup', store, fieldErrors: [], failure: null, saving: false };
  } else {
    const seeded = await store.setUp(SAMPLE_SETUP);
    switch (seeded.status) {
      case 'created':
      case 'existing':
        workspace = seeded.workspace;
        break;
      case 'failed':
        return { kind: 'unavailable', store, failure: seeded.failure };
      case 'rejected':
        throw new Error('The built-in sample names were rejected');
    }
  }

  return loadWorkspaceView(store, workspace, null);
}

async function loadWorkspaceView(
  store: WorkspaceStore,
  workspace: Workspace,
  notice: string | null,
): Promise<WorkspaceView> {
  const ticketsResult = await loadInitialTickets(store, workspace);
  if (ticketsResult.status === 'failed') {
    return { kind: 'unavailable', store, failure: ticketsResult.failure };
  }
  const result = await store.loadOrganization();
  if (result.status === 'failed') return { kind: 'unavailable', store, failure: result.failure };
  return {
    kind: 'ready',
    store,
    workspace,
    organization: result.organization,
    tickets: ticketsResult.tickets,
    threads: ticketsResult.threads,
    ...(ticketsResult.activeCrossBoardReviews
      ? { activeCrossBoardReviews: ticketsResult.activeCrossBoardReviews }
      : {}),
    notice,
  };
}

function boardContext(organization: Organization, boardId: string): BoardContext | null {
  const board = organization.boards.find((item) => item.id === boardId);
  const manager = organization.agents.find((agent) => agent.id === board?.ownerAgentId);
  return board && manager ? { board, manager } : null;
}

function downloadJson(fileName: string, value: unknown): void {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }),
  );
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.click();
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 0);
}

function describeClaimError(
  result: Exclude<ClaimTicketResult, { status: 'claimed' | 'replayed' }>,
  rootName: string,
): string {
  if (result.status === 'failed') {
    return `Hive couldn’t claim the ticket because browser storage reported ${result.failure.errorType}.`;
  }
  switch (result.reason) {
    case 'invalid-input':
    case 'manager-required':
    case 'wrong-agent':
      return 'Only the named assignee on this team can claim this ticket.';
    case 'ticket-already-claimed':
      return 'Another attempt already claimed this ticket.';
    case 'active-slot-occupied':
      if (result.activeCapacity !== undefined)
        return `${rootName} has ${String(result.activeCapacity)} of ${String(result.targetCapacity)} slots occupied. Let active work finish before claiming another ticket.`;
      return `${rootName} is already working on ${result.activeTicketKey}. Only one ticket can be In Progress at a time.`;
    case 'not-oldest-eligible-ticket':
      return `${rootName} must claim the oldest eligible ticket (${result.eligibleTicketKey}) first.`;
    case 'no-eligible-ticket':
      return `There are no To Do tickets ready for ${rootName} to claim.`;
    case 'ticket-not-found':
      return 'That ticket could not be found in browser storage.';
    case 'workspace-not-set-up':
      return 'Set up a company before claiming tickets.';
    case 'operation-id-conflict':
      return 'That claim request conflicted with a previous operation. Try again.';
  }
}

export function App({ openWorkspace }: AppProps) {
  const [route, setRoute] = useState<Route>(() => parseRoute(window.location.pathname));
  const [theme, setTheme] = useState<HiveTheme>(() => loadTheme());
  const [view, setView] = useState<WorkspaceView>({ kind: 'loading' });
  const [teams, setTeams] = useState<Record<string, ListTicketsResult>>({});
  const [ticketView, setTicketView] = useState<TicketViewState>({ kind: 'idle' });
  const [activeActor, setActiveActor] = useState<Actor>({ kind: 'owner' });
  const [closedKinds, setClosedKinds] = useState<ReadonlySet<WorkspaceKind>>(new Set());
  const [exportFailure, setExportFailure] = useState<StorageFailure | null>(null);
  const [boardRefreshes, setBoardRefreshes] = useState<Record<string, BoardRefresh>>({});
  const [threadFailure, setThreadFailure] = useState<StorageFailure | null>(null);
  const [claimFeedback, setClaimFeedback] = useState<{
    operationId: OperationId;
    error?: string;
    reload?: boolean;
  } | null>(null);
  const actionError = claimFeedback?.reload ? null : (claimFeedback?.error ?? null);
  const [claiming, setClaiming] = useState(false);
  const [restoreFocusTicketKey, setRestoreFocusTicketKey] = useState<string | null>(null);
  const [boardDrawerMode, setBoardDrawerMode] = useState<RightDrawerMode>('closed');
  const [pendingBoardDrawer, setPendingBoardDrawer] = useState<'closed' | 'chat'>('closed');
  const [reviewsRefreshNonce, setReviewsRefreshNonce] = useState(0);
  const [drawerCommand, setDrawerCommand] = useState<{
    seq: number;
    mode: 'closed' | 'chat';
  } | null>(null);

  const activeKind = route.workspace;
  const activeActorKey = actorKeyOf(activeActor);
  const activeActorRef = useRef<Actor>(activeActor);
  const activeRouteRef = useRef<Route>(route);
  useEffect(() => {
    activeActorRef.current = activeActor;
  }, [activeActor]);
  const workspaceGenRef = useRef(0);
  const routeGenRef = useRef(0);
  const boardReadsRef = useRef(new Map<BoardId, number>());
  const readSequenceRef = useRef(0);
  const threadReadRef = useRef(0);
  const drawerSeqRef = useRef(0);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  function toggleTheme() {
    setTheme((current) => {
      const next: HiveTheme = current === 'light' ? 'dark' : 'light';
      saveTheme(next);
      return next;
    });
  }

  const navigate = useCallback(
    (
      nextRoute: Route,
      options?: {
        replace?: boolean;
        restoreFocusTicketKey?: string | null;
        openChatOnBoard?: boolean;
        sourceKey?: TicketKey;
      },
    ) => {
      const currentRoute = activeRouteRef.current;
      const nextUrl = formatRoute(nextRoute);
      const historyState: HistoryState = {
        restoreFocusTicketKey: options?.restoreFocusTicketKey ?? null,
      };
      if (options?.replace === true) {
        window.history.replaceState(historyState, '', nextUrl);
      } else {
        if (
          (currentRoute.kind === 'board' || currentRoute.kind === 'team') &&
          nextRoute.kind === 'ticket' &&
          nextRoute.workspace === currentRoute.workspace
        ) {
          window.history.replaceState(
            { restoreFocusTicketKey: options?.sourceKey ?? nextRoute.ticketKey },
            '',
            window.location.pathname,
          );
        }
        window.history.pushState(historyState, '', nextUrl);
      }
      routeGenRef.current += 1;
      setClaimFeedback(null);
      setPendingBoardDrawer(options?.openChatOnBoard === true ? 'chat' : 'closed');
      if (
        nextRoute.kind !== 'ticket' ||
        nextRoute.ticketKey !== (currentRoute.kind === 'ticket' ? currentRoute.ticketKey : null)
      ) {
        setTicketView({ kind: 'idle' });
      }
      if (nextRoute.workspace !== currentRoute.workspace) {
        workspaceGenRef.current += 1;
        setClaiming(false);
        setExportFailure(null);
        setBoardRefreshes({});
        setTeams({});
        setThreadFailure(null);
        setActiveActor({ kind: 'owner' });
        setView({ kind: 'loading' });
        setTicketView({ kind: 'idle' });
        setBoardDrawerMode('closed');
      }
      activeRouteRef.current = nextRoute;
      setRestoreFocusTicketKey(options?.restoreFocusTicketKey ?? null);
      setRoute(nextRoute);
    },
    [],
  );

  useEffect(() => {
    function handlePopState(event: PopStateEvent) {
      const currentRoute = activeRouteRef.current;
      const nextRoute = parseRoute(window.location.pathname);
      const state = event.state as HistoryState | null;
      routeGenRef.current += 1;
      setClaimFeedback(null);
      setPendingBoardDrawer('closed');
      if (
        nextRoute.kind !== 'ticket' ||
        nextRoute.ticketKey !== (currentRoute.kind === 'ticket' ? currentRoute.ticketKey : null)
      ) {
        setTicketView({ kind: 'idle' });
      }
      if (nextRoute.workspace !== currentRoute.workspace) {
        workspaceGenRef.current += 1;
        setClaiming(false);
        setExportFailure(null);
        setBoardRefreshes({});
        setTeams({});
        setThreadFailure(null);
        setActiveActor({ kind: 'owner' });
        setView({ kind: 'loading' });
        setTicketView({ kind: 'idle' });
        setBoardDrawerMode('closed');
      }
      activeRouteRef.current = nextRoute;
      setRestoreFocusTicketKey(state?.restoreFocusTicketKey ?? null);
      setRoute(nextRoute);
    }
    window.addEventListener('popstate', handlePopState);
    return () => {
      window.removeEventListener('popstate', handlePopState);
    };
  }, []);

  useEffect(() => {
    const effect = new AbortController();
    const isCurrent = () => !effect.signal.aborted;
    let unsubscribe: (() => void) | undefined;
    void (async () => {
      const opened = await openWorkspace(activeKind);
      if (!isCurrent()) return;
      if (opened.status === 'failed') {
        setView({ kind: 'unavailable', store: null, failure: opened.failure });
        return;
      }
      unsubscribe = opened.store.onStorageClosed(() => {
        setClosedKinds((current) => new Set(current).add(activeKind));
      });
      const next = await enterWorkspace(opened.store);
      if (!isCurrent()) return;
      if (next.kind === 'setup' && window.location.pathname !== '/') {
        const boardRoute: Route = { kind: 'board', workspace: 'owner' };
        window.history.replaceState({ restoreFocusTicketKey: null }, '', '/');
        activeRouteRef.current = boardRoute;
        routeGenRef.current += 1;
        setRoute(boardRoute);
      }
      setView(next);
    })();
    return () => {
      effect.abort();
      unsubscribe?.();
    };
  }, [activeKind, openWorkspace]);

  const ticketViewMatches =
    route.kind === 'ticket' &&
    ticketView.kind !== 'idle' &&
    ticketView.workspaceKind === activeKind &&
    ticketView.key === route.ticketKey &&
    (ticketView.actorKey === activeActorKey ||
      (ticketView.kind === 'loaded' && ticketView.detail.ticket.kind === 'work'));
  const detailTicket =
    ticketViewMatches && ticketView.kind === 'loaded' ? ticketView.detail.ticket : null;
  const readyStore = view.kind === 'ready' ? view.store : null;
  const teamBoardId =
    route.kind === 'team' && view.kind === 'ready'
      ? boardContext(view.organization, route.boardId)?.board.id
      : route.kind === 'ticket' &&
          view.kind === 'ready' &&
          detailTicket?.boardId !== view.workspace.board.id
        ? detailTicket?.boardId
        : undefined;
  const teamResult = teamBoardId ? (teams[teamBoardId] ?? null) : null;
  useEffect(() => {
    if (!readyStore || !teamBoardId) return;
    const effect = new AbortController();
    const readSequence = ++readSequenceRef.current;
    boardReadsRef.current.set(teamBoardId, readSequence);
    void readyStore.listBoardTickets(teamBoardId).then((result) => {
      if (effect.signal.aborted || boardReadsRef.current.get(teamBoardId) !== readSequence) return;
      setTeams((current) => ({ ...current, [teamBoardId]: result }));
      if (result.status === 'loaded') {
        if (threadReadRef.current <= readSequence) {
          threadReadRef.current = readSequence;
          setThreadFailure(result.threadFailure ?? null);
          if (!result.threadFailure)
            setView((current) =>
              current.kind === 'ready' &&
              current.store === readyStore &&
              threadReadRef.current === readSequence
                ? { ...current, threads: result.threads }
                : current,
            );
        }
        setBoardRefreshes((current) => {
          if (current[teamBoardId]?.store !== readyStore) return current;
          return Object.fromEntries(Object.entries(current).filter(([id]) => id !== teamBoardId));
        });
      }
    });
    return () => {
      effect.abort();
    };
  }, [readyStore, route, teamBoardId]);

  const actorReloadKey =
    ticketView.kind === 'loaded' && ticketView.detail.ticket.kind === 'work'
      ? 'work'
      : activeActorKey;

  useEffect(() => {
    if (!readyStore || route.kind !== 'ticket') {
      return;
    }
    const requestedKey = route.ticketKey;
    const requestedWorkspace = route.workspace;
    const effect = new AbortController();
    const isCurrent = () => !effect.signal.aborted;
    const requestedActor = activeActorRef.current;
    const requestedActorKey = actorKeyOf(requestedActor);
    void (async () => {
      const result = await readyStore.loadTicketDetailByKey(requestedKey, requestedActor);
      if (!isCurrent()) return;
      if (result.status === 'loaded') {
        setTicketView({
          kind: 'loaded',
          workspaceKind: requestedWorkspace,
          actorKey: requestedActorKey,
          key: requestedKey,
          detail: result.detail,
        });
      } else if (result.status === 'not-found') {
        setTicketView({
          kind: 'not-found',
          workspaceKind: requestedWorkspace,
          actorKey: requestedActorKey,
          key: requestedKey,
        });
      } else {
        setTicketView({
          kind: 'failed',
          workspaceKind: requestedWorkspace,
          actorKey: requestedActorKey,
          key: requestedKey,
          failure: result.failure,
        });
      }
    })();
    return () => {
      effect.abort();
    };
  }, [readyStore, route, actorReloadKey]);

  const clearRestoreFocus = useCallback(() => {
    setRestoreFocusTicketKey(null);
  }, []);

  const handleDrawerSelectionChange = useCallback((mode: RightDrawerMode) => {
    setBoardDrawerMode(mode);
    setClaimFeedback(null);
  }, []);

  function switchWorkspace(kind: WorkspaceKind) {
    navigate({ kind: 'board', workspace: kind });
  }

  function openBoardFromSidebar() {
    if (route.kind !== 'board') {
      navigate({ kind: 'board', workspace: activeKind });
      return;
    }
    drawerSeqRef.current += 1;
    setDrawerCommand({ seq: drawerSeqRef.current, mode: 'closed' });
  }

  function openChatFromSidebar() {
    if (route.kind !== 'board') {
      navigate({ kind: 'board', workspace: activeKind }, { openChatOnBoard: true });
      return;
    }
    drawerSeqRef.current += 1;
    setDrawerCommand({
      seq: drawerSeqRef.current,
      mode: boardDrawerMode === 'chat' ? 'closed' : 'chat',
    });
  }

  async function refreshTickets(
    store: WorkspaceStore,
    ticket: Ticket,
    operationId: OperationId,
    workspaceGen: number,
    routeGen: number,
    {
      attempt = 1,
      boardId = ticket.boardId,
      saved = true,
    }: { attempt?: number; boardId?: BoardId; saved?: boolean } = {},
  ) {
    if (workspaceGenRef.current !== workspaceGen) return;
    const readSequence = ++readSequenceRef.current;
    boardReadsRef.current.set(boardId, readSequence);
    const sameWorkspace = () => workspaceGenRef.current === workspaceGen;
    const isCurrent = () => sameWorkspace() && boardReadsRef.current.get(boardId) === readSequence;
    if (attempt === 1) {
      setView((current) => {
        if (!sameWorkspace() || current.kind !== 'ready' || current.store !== store) return current;
        const known = [...current.tickets, ...current.threads].find(
          (item) => item.id === ticket.id,
        );
        if (
          known &&
          (known.activityCount > ticket.activityCount || known.messageCount > ticket.messageCount)
        )
          return current;
        const tickets = current.tickets.filter((item) => item.id !== ticket.id);
        if (ticket.boardId === current.workspace.board.id) tickets.push(ticket);
        const threads = current.threads.filter((item) => item.id !== ticket.id);
        if (
          ticket.key.startsWith(`${current.workspace.board.prefix}-`) &&
          ticket.requester.kind === 'owner'
        )
          threads.push(ticket);
        return {
          ...current,
          tickets: tickets.sort(compareTicketOrder),
          threads: threads.sort((left, right) => left.number - right.number),
        };
      });
      setTeams((current) => {
        if (!sameWorkspace()) return current;
        const next = { ...current };
        for (const [id, result] of Object.entries(current)) {
          if (result.status !== 'loaded') continue;
          const known = result.tickets.find((item) => item.id === ticket.id);
          if (
            known &&
            (known.activityCount > ticket.activityCount || known.messageCount > ticket.messageCount)
          )
            continue;
          const tickets = result.tickets.filter((item) => item.id !== ticket.id);
          if (id === ticket.boardId) tickets.push(ticket);
          next[id] = { ...result, tickets: tickets.sort(compareTicketOrder) };
        }
        return next;
      });
    }
    const listed = await store.listBoardTickets(boardId, {
      operationId,
      ticketId: ticket.id,
      attempt,
    });
    if (!isCurrent()) {
      if (sameWorkspace())
        setBoardRefreshes((current) => {
          const pending = current[boardId];
          return pending?.operationId === operationId && pending.attempt === attempt
            ? { ...current, [boardId]: { ...pending, loading: false } }
            : current;
        });
      return;
    }
    if (listed.status === 'loaded') {
      if (threadReadRef.current <= readSequence) {
        threadReadRef.current = readSequence;
        setThreadFailure(listed.threadFailure ?? null);
      }
      setView((current) =>
        isCurrent() && current.kind === 'ready' && current.store === store
          ? {
              ...current,
              tickets: boardId === current.workspace.board.id ? listed.tickets : current.tickets,
              activeCrossBoardReviews:
                boardId === current.workspace.board.id
                  ? (listed.activeCrossBoardReviews ?? [])
                  : (current.activeCrossBoardReviews ?? []),
              threads:
                threadReadRef.current !== readSequence || listed.threadFailure
                  ? current.threads
                  : listed.threads,
            }
          : current,
      );
      setTeams((current) => (isCurrent() ? { ...current, [boardId]: listed } : current));
      setBoardRefreshes((current) => {
        if (!isCurrent()) return current;
        return Object.fromEntries(Object.entries(current).filter(([id]) => id !== boardId));
      });
    } else {
      const failure =
        listed.status === 'failed'
          ? listed.failure
          : { operation: 'ticket-list' as const, errorType: 'InvalidStoredData' };
      setBoardRefreshes((current) =>
        isCurrent()
          ? {
              ...current,
              [boardId]: {
                store,
                boardId,
                ticket,
                operationId,
                workspaceGen,
                routeGen,
                attempt,
                failure,
                loading: false,
                saved,
              },
            }
          : current,
      );
    }
  }

  async function retryBoardRefresh(refresh: BoardRefresh) {
    setBoardRefreshes((current) =>
      current[refresh.boardId] === refresh
        ? {
            ...current,
            [refresh.boardId]: { ...refresh, attempt: refresh.attempt + 1, loading: true },
          }
        : current,
    );
    await refreshTickets(
      refresh.store,
      refresh.ticket,
      refresh.operationId,
      workspaceGenRef.current,
      routeGenRef.current,
      { attempt: refresh.attempt + 1, boardId: refresh.boardId, saved: refresh.saved },
    );
  }

  async function refreshCurrentTicket(
    store: WorkspaceStore,
    ticketId: TicketId,
    key: string,
    expectedWorkspaceGen: number,
    expectedRouteGen: number,
  ) {
    const actor = activeActorRef.current;
    const actorKey = actorKeyOf(actor);
    const loaded = await store.loadTicketDetail(ticketId, actor);
    if (
      workspaceGenRef.current !== expectedWorkspaceGen ||
      routeGenRef.current !== expectedRouteGen
    ) {
      return;
    }
    const currentActorKey = actorKeyOf(activeActorRef.current);
    if (
      currentActorKey !== actorKey &&
      !(loaded.status === 'loaded' && loaded.detail.ticket.kind === 'work')
    ) {
      return;
    }
    if (loaded.status === 'loaded') {
      setTicketView({
        kind: 'loaded',
        workspaceKind: store.kind,
        actorKey: currentActorKey,
        key,
        detail: loaded.detail,
      });
    } else if (loaded.status === 'failed') {
      setTicketView({
        kind: 'failed',
        workspaceKind: store.kind,
        actorKey: currentActorKey,
        key,
        failure: loaded.failure,
      });
    }
  }

  async function refreshCrossBoardParents(
    store: WorkspaceStore,
    ticket: Ticket,
    operationId: OperationId,
    workspaceGen: number,
    routeGen: number,
    forceRootRefresh = false,
  ) {
    if (workspaceGenRef.current !== workspaceGen) return;
    if (ticket.kind !== 'question' && !forceRootRefresh) return;
    const currentRoute = activeRouteRef.current;
    const openTeamBoardId =
      currentRoute.kind === 'team' && view.kind === 'ready'
        ? view.organization.boards.find((b) => b.id === currentRoute.boardId)?.id
        : undefined;
    setTeams((current) => {
      const next: Record<string, ListTicketsResult> = {};
      const keptTicket = current[ticket.boardId];
      if (keptTicket) next[ticket.boardId] = keptTicket;
      const keptOpen = openTeamBoardId ? current[openTeamBoardId] : undefined;
      if (openTeamBoardId && keptOpen) {
        next[openTeamBoardId] = keptOpen;
      }
      return next;
    });
    if (openTeamBoardId && openTeamBoardId !== ticket.boardId) {
      await refreshTickets(store, ticket, operationId, workspaceGen, routeGen, {
        boardId: openTeamBoardId,
        saved: false,
      });
    }
    if (
      view.kind === 'ready' &&
      view.store === store &&
      view.workspace.board.id !== ticket.boardId
    ) {
      await refreshTickets(store, ticket, operationId, workspaceGen, routeGen, {
        boardId: view.workspace.board.id,
        saved: false,
      });
    }
  }

  async function submitSetup(store: WorkspaceStore, input: SetupInput) {
    const expectedWorkspaceGen = workspaceGenRef.current;
    setView({ kind: 'setup', store, fieldErrors: [], failure: null, saving: true });
    const result = await store.setUp(input);
    if (workspaceGenRef.current !== expectedWorkspaceGen) {
      return;
    }
    switch (result.status) {
      case 'created':
      case 'existing': {
        const ready = await loadWorkspaceView(
          store,
          result.workspace,
          result.status === 'existing'
            ? 'A company was already set up in this browser, so Hive opened its board.'
            : null,
        );
        if (workspaceGenRef.current === expectedWorkspaceGen) setView(ready);
        break;
      }
      case 'rejected':
        setView({ kind: 'setup', store, fieldErrors: result.fields, failure: null, saving: false });
        break;
      case 'failed':
        setView({ kind: 'setup', store, fieldErrors: [], failure: result.failure, saving: false });
        break;
    }
  }

  async function handleCreateRequest(
    store: WorkspaceStore,
    body: string,
    operationId: OperationId,
  ): Promise<CreateTicketResult> {
    const expectedWorkspaceGen = workspaceGenRef.current;
    const expectedRouteGen = routeGenRef.current;
    setClaimFeedback(null);
    const result = await store.createRootRequest({ body, operationId });
    if (result.status === 'created' || result.status === 'replayed') {
      await refreshTickets(
        store,
        result.ticket,
        operationId,
        expectedWorkspaceGen,
        expectedRouteGen,
      );
    }
    return result;
  }

  async function handleAppendMessage(
    store: WorkspaceStore,
    ticketId: TicketId,
    body: string,
    operationId: OperationId,
  ): Promise<AppendMessageResult> {
    const expectedWorkspaceGen = workspaceGenRef.current;
    const expectedRouteGen = routeGenRef.current;
    setClaimFeedback(null);
    const result = await store.appendTicketMessage({
      ticketId,
      actor: activeActor,
      body,
      operationId,
    });
    if (result.status === 'appended' || result.status === 'replayed') {
      if (result.ticket.escalationLink) {
        setReviewsRefreshNonce((current) => current + 1);
        await refreshCrossBoardParents(
          store,
          result.ticket,
          operationId,
          expectedWorkspaceGen,
          expectedRouteGen,
          true,
        );
      }
      await refreshTickets(
        store,
        result.ticket,
        operationId,
        expectedWorkspaceGen,
        expectedRouteGen,
      );
      const currentRoute = activeRouteRef.current;
      if (
        workspaceGenRef.current === expectedWorkspaceGen &&
        routeGenRef.current === expectedRouteGen &&
        currentRoute.kind === 'ticket' &&
        result.ticket.key === currentRoute.ticketKey
      ) {
        await refreshCurrentTicket(
          store,
          result.ticket.id,
          result.ticket.key,
          expectedWorkspaceGen,
          expectedRouteGen,
        );
      }
    }
    return result;
  }

  async function handleClaimTicket(
    store: WorkspaceStore,
    board: BoardContext,
    ticketId?: TicketId,
  ): Promise<void> {
    if (claiming) return;
    const expectedWorkspaceGen = workspaceGenRef.current;
    const expectedRouteGen = routeGenRef.current;
    setClaiming(true);
    const operationId = newOperationId();
    setClaimFeedback({ operationId });
    const result = await store.claimTicket({
      operationId,
      ticketId,
      actor: activeActor,
      boardId: board.board.id,
    });
    if (workspaceGenRef.current !== expectedWorkspaceGen) {
      return;
    }
    setClaiming(false);
    if (result.status === 'claimed' || result.status === 'replayed') {
      await refreshTickets(
        store,
        result.ticket,
        operationId,
        expectedWorkspaceGen,
        expectedRouteGen,
      );
      const currentRoute = activeRouteRef.current;
      if (
        workspaceGenRef.current === expectedWorkspaceGen &&
        routeGenRef.current === expectedRouteGen &&
        currentRoute.kind === 'ticket' &&
        result.ticket.key === currentRoute.ticketKey
      ) {
        await refreshCurrentTicket(
          store,
          result.ticket.id,
          result.ticket.key,
          expectedWorkspaceGen,
          expectedRouteGen,
        );
      }
      return;
    }
    if (
      ticketId !== undefined &&
      result.status === 'rejected' &&
      (result.reason === 'ticket-already-claimed' ||
        result.reason === 'not-oldest-eligible-ticket' ||
        result.reason === 'active-slot-occupied')
    ) {
      const latest = await store.loadTicketDetail(ticketId, activeActorRef.current);
      if (
        workspaceGenRef.current !== expectedWorkspaceGen ||
        routeGenRef.current !== expectedRouteGen
      )
        return;
      if (latest.status !== 'loaded') {
        const reason = latest.status === 'failed' ? latest.failure.errorType : 'ticket not found';
        setClaimFeedback((current) =>
          current?.operationId === operationId
            ? {
                operationId,
                error: `Hive couldn’t refresh this ticket after the claim was rejected (${reason}). Reload to read the latest state.`,
                reload: true,
              }
            : current,
        );
        return;
      }
      await refreshTickets(
        store,
        latest.detail.ticket,
        operationId,
        expectedWorkspaceGen,
        expectedRouteGen,
        { saved: false },
      );
      const currentRoute = activeRouteRef.current;
      if (
        workspaceGenRef.current === expectedWorkspaceGen &&
        routeGenRef.current === expectedRouteGen &&
        currentRoute.kind === 'ticket' &&
        currentRoute.ticketKey === latest.detail.ticket.key
      )
        await refreshCurrentTicket(
          store,
          ticketId,
          latest.detail.ticket.key,
          expectedWorkspaceGen,
          expectedRouteGen,
        );
    }
    const actingAgent =
      activeActor.kind === 'agent'
        ? view.kind === 'ready'
          ? view.organization.agents.find((agent) => agent.id === activeActor.agentId)
          : undefined
        : undefined;
    const error = describeClaimError(result, actingAgent?.name ?? board.manager.name);
    setClaimFeedback((current) =>
      current?.operationId === operationId ? { operationId, error } : current,
    );
  }

  async function handleDelegate(
    store: WorkspaceStore,
    input: DelegationInput,
    isCurrent: () => boolean = () => true,
  ): Promise<DelegationResult> {
    const workspaceGen = workspaceGenRef.current;
    const routeGen = routeGenRef.current;
    const result = await store.delegateTicket(input);
    if (
      (result.status === 'delegated' || result.status === 'replayed') &&
      workspaceGenRef.current === workspaceGen
    ) {
      const { ticket } = result;
      if (input.boardId !== ticket.boardId)
        boardReadsRef.current.set(input.boardId, ++readSequenceRef.current);
      await refreshTickets(store, ticket, input.operationId, workspaceGen, routeGen);
      if (input.boardId !== ticket.boardId)
        await refreshTickets(store, ticket, input.operationId, workspaceGen, routeGen, {
          boardId: input.boardId,
        });
      if (
        isCurrent() &&
        workspaceGenRef.current === workspaceGen &&
        routeGenRef.current === routeGen
      ) {
        if (route.kind === 'ticket')
          await refreshCurrentTicket(store, ticket.id, ticket.key, workspaceGen, routeGen);
        else if (input.boardId !== ticket.boardId)
          navigate(
            { kind: 'team', workspace: store.kind, boardId: ticket.boardId },
            { restoreFocusTicketKey: ticket.key },
          );
      }
    }
    return result;
  }

  async function handleCreateChild(
    store: WorkspaceStore,
    input: ChildDeliverableInput,
    parentKey: TicketKey,
  ): Promise<ChildDeliverableResult> {
    const workspaceGen = workspaceGenRef.current;
    const routeGen = routeGenRef.current;
    const result = await store.createChildDeliverable(input);
    if (result.status === 'created' || result.status === 'replayed') {
      await refreshTickets(store, result.ticket, input.operationId, workspaceGen, routeGen);
      const currentRoute = activeRouteRef.current;
      if (
        workspaceGenRef.current === workspaceGen &&
        currentRoute.workspace === store.kind &&
        currentRoute.kind === 'ticket' &&
        currentRoute.ticketKey === parentKey
      )
        await refreshCurrentTicket(
          store,
          input.ticketId,
          parentKey,
          workspaceGen,
          routeGenRef.current,
        );
    }
    return result;
  }

  async function handleSubmitTicket(
    store: WorkspaceStore,
    input: SubmitTicketInput,
  ): Promise<SubmitTicketResult> {
    const workspaceGen = workspaceGenRef.current;
    const routeGen = routeGenRef.current;
    const result = await store.submitTicketForReview(input);
    if (
      (result.status === 'submitted' || result.status === 'replayed') &&
      workspaceGenRef.current === workspaceGen
    ) {
      setReviewsRefreshNonce((current) => current + 1);
      await refreshTickets(store, result.ticket, input.operationId, workspaceGen, routeGen);
      await refreshCrossBoardParents(
        store,
        result.ticket,
        input.operationId,
        workspaceGen,
        routeGen,
      );
      const currentRoute = activeRouteRef.current;
      if (
        workspaceGenRef.current === workspaceGen &&
        routeGenRef.current === routeGen &&
        currentRoute.kind === 'ticket' &&
        currentRoute.ticketKey === result.ticket.key
      ) {
        await refreshCurrentTicket(
          store,
          result.ticket.id,
          result.ticket.key,
          workspaceGen,
          routeGen,
        );
      }
    }
    return result;
  }

  async function handleStartReview(
    store: WorkspaceStore,
    input: StartReviewInput,
  ): Promise<StartReviewResult> {
    const workspaceGen = workspaceGenRef.current;
    const routeGen = routeGenRef.current;
    const result = await store.startTicketReview(input);
    if (
      (result.status === 'review-started' || result.status === 'replayed') &&
      workspaceGenRef.current === workspaceGen
    ) {
      setReviewsRefreshNonce((current) => current + 1);
      await refreshTickets(store, result.ticket, input.operationId, workspaceGen, routeGen);
      await refreshCrossBoardParents(
        store,
        result.ticket,
        input.operationId,
        workspaceGen,
        routeGen,
      );
      const currentRoute = activeRouteRef.current;
      if (
        workspaceGenRef.current === workspaceGen &&
        routeGenRef.current === routeGen &&
        currentRoute.kind === 'ticket' &&
        currentRoute.ticketKey === result.ticket.key
      ) {
        await refreshCurrentTicket(
          store,
          result.ticket.id,
          result.ticket.key,
          workspaceGen,
          routeGen,
        );
      }
    }
    return result;
  }

  async function handleDecideReview(
    store: WorkspaceStore,
    input: ReviewDecisionInput,
  ): Promise<ReviewDecisionResult> {
    const workspaceGen = workspaceGenRef.current;
    const routeGen = routeGenRef.current;
    const result = await store.decideTicketReview(input);
    if (
      (result.status === 'approved' ||
        result.status === 'changes-requested' ||
        result.status === 'replayed') &&
      workspaceGenRef.current === workspaceGen
    ) {
      setReviewsRefreshNonce((current) => current + 1);
      await refreshTickets(store, result.ticket, input.operationId, workspaceGen, routeGen);
      if (result.originTicket) {
        await refreshTickets(store, result.originTicket, input.operationId, workspaceGen, routeGen);
      }
      await refreshCrossBoardParents(
        store,
        result.ticket,
        input.operationId,
        workspaceGen,
        routeGen,
        true,
      );
      const currentRoute = activeRouteRef.current;
      if (
        workspaceGenRef.current === workspaceGen &&
        routeGenRef.current === routeGen &&
        currentRoute.kind === 'ticket' &&
        currentRoute.ticketKey === result.ticket.key
      ) {
        await refreshCurrentTicket(
          store,
          result.ticket.id,
          result.ticket.key,
          workspaceGen,
          routeGen,
        );
      }
    }
    return result;
  }

  async function handleRequestQuestion(
    store: WorkspaceStore,
    input: QuestionRequestInput,
  ): Promise<QuestionRequestResult> {
    const workspaceGen = workspaceGenRef.current;
    const routeGen = routeGenRef.current;
    const result = await store.requestQuestionAssistance(input);
    if (
      (result.status === 'requested' ||
        result.status === 'dispatched' ||
        result.status === 'replayed') &&
      workspaceGenRef.current === workspaceGen
    ) {
      setReviewsRefreshNonce((current) => current + 1);
      await refreshTickets(store, result.originTicket, input.operationId, workspaceGen, routeGen);
      if (result.questionTicket) {
        await refreshTickets(
          store,
          result.questionTicket,
          input.operationId,
          workspaceGen,
          routeGen,
        );
      }
      const currentRoute = activeRouteRef.current;
      if (
        workspaceGenRef.current === workspaceGen &&
        routeGenRef.current === routeGen &&
        currentRoute.kind === 'ticket' &&
        currentRoute.ticketKey === result.originTicket.key
      ) {
        await refreshCurrentTicket(
          store,
          result.originTicket.id,
          result.originTicket.key,
          workspaceGen,
          routeGen,
        );
      }
    }
    return result;
  }

  async function handleDispatchAssistance(
    store: WorkspaceStore,
    assistanceRequestId: AssistanceRequestId,
    operationId = newOperationId(),
  ): Promise<DispatchAssistanceResult> {
    const workspaceGen = workspaceGenRef.current;
    const routeGen = routeGenRef.current;
    const result = await store.dispatchAssistanceRequest({
      actor: activeActorRef.current,
      operationId,
      assistanceRequestId,
    });
    if (
      (result.status === 'dispatched' || result.status === 'replayed') &&
      workspaceGenRef.current === workspaceGen
    ) {
      setReviewsRefreshNonce((current) => current + 1);
      await refreshTickets(store, result.questionTicket, operationId, workspaceGen, routeGen);
      await refreshTickets(store, result.originTicket, operationId, workspaceGen, routeGen);
      const currentRoute = activeRouteRef.current;
      if (
        workspaceGenRef.current === workspaceGen &&
        routeGenRef.current === routeGen &&
        currentRoute.kind === 'ticket' &&
        currentRoute.ticketKey === result.originTicket.key
      ) {
        await refreshCurrentTicket(
          store,
          result.originTicket.id,
          result.originTicket.key,
          workspaceGen,
          routeGen,
        );
      }
    }
    return result;
  }

  async function handleClarificationResult(
    store: WorkspaceStore,
    operationId: OperationId,
    workspaceGen: number,
    routeGen: number,
    result: ClarificationActionResult,
  ): Promise<ClarificationActionResult> {
    if (
      (result.status === 'created' ||
        result.status === 'forwarded' ||
        result.status === 'escalated' ||
        result.status === 'resolved' ||
        result.status === 'replayed') &&
      workspaceGenRef.current === workspaceGen
    ) {
      setReviewsRefreshNonce((current) => current + 1);
      await refreshTickets(store, result.ticket, operationId, workspaceGen, routeGen);
      if (result.ownerThread) {
        await refreshTickets(store, result.ownerThread, operationId, workspaceGen, routeGen);
      }
      const currentRoute = activeRouteRef.current;
      if (
        workspaceGenRef.current === workspaceGen &&
        routeGenRef.current === routeGen &&
        currentRoute.kind === 'ticket' &&
        currentRoute.ticketKey === result.ticket.key
      ) {
        await refreshCurrentTicket(
          store,
          result.ticket.id,
          result.ticket.key,
          workspaceGen,
          routeGen,
        );
      }
    }
    return result;
  }

  async function handleCreateClarification(
    store: WorkspaceStore,
    input: CreateClarificationInput,
  ): Promise<ClarificationActionResult> {
    const workspaceGen = workspaceGenRef.current;
    const routeGen = routeGenRef.current;
    const result = await store.createClarification(input);
    return handleClarificationResult(store, input.operationId, workspaceGen, routeGen, result);
  }

  async function handleAdvanceClarification(
    store: WorkspaceStore,
    input: AdvanceClarificationInput,
  ): Promise<ClarificationActionResult> {
    const workspaceGen = workspaceGenRef.current;
    const routeGen = routeGenRef.current;
    const result = await store.advanceClarification(input);
    return handleClarificationResult(store, input.operationId, workspaceGen, routeGen, result);
  }

  async function handleResolveClarification(
    store: WorkspaceStore,
    input: ResolveClarificationInput,
  ): Promise<ClarificationActionResult> {
    const workspaceGen = workspaceGenRef.current;
    const routeGen = routeGenRef.current;
    const result = await store.resolveClarification(input);
    return handleClarificationResult(store, input.operationId, workspaceGen, routeGen, result);
  }

  async function exportDiagnostics(store: WorkspaceStore) {
    const expectedWorkspaceGen = workspaceGenRef.current;
    const result = await store.exportDiagnostics();
    if (workspaceGenRef.current !== expectedWorkspaceGen) return;
    if (result.status === 'failed') {
      setExportFailure(result.failure);
      return;
    }
    setExportFailure(null);
    const stamp = result.diagnostics.exportedAt.replace(/[:.]/g, '-');
    downloadJson(`hive-diagnostics-${store.kind}-${stamp}.json`, result.diagnostics);
  }

  const selection =
    view.kind === 'ready'
      ? boardContext(
          view.organization,
          route.kind === 'team'
            ? route.boardId
            : (detailTicket?.boardId ?? view.workspace.board.id),
        )
      : null;
  const boardRefresh = selection ? boardRefreshes[selection.board.id] : undefined;
  const section =
    route.kind === 'reviews'
      ? 'Reviews'
      : route.kind === 'teams' || route.kind === 'team'
        ? 'Teams'
        : route.kind === 'agents' || route.kind === 'agent'
          ? 'Agents'
          : null;
  const store = view.kind === 'loading' ? null : view.store;
  const busy = view.kind === 'setup' && view.saving;
  const hasSidebar = view.kind === 'ready';
  const boardTickets =
    route.kind === 'ticket' && detailTicket === null
      ? null
      : route.kind === 'team' || (route.kind === 'ticket' && teamBoardId !== undefined)
        ? teamResult?.status === 'loaded'
          ? teamResult.tickets
          : null
        : view.kind === 'ready'
          ? view.tickets
          : null;
  const slotManager =
    route.kind === 'team' || route.kind === 'ticket'
      ? selection?.manager
      : view.kind === 'ready'
        ? view.workspace.rootAgent
        : null;
  const profileAgent =
    view.kind === 'ready' && route.kind === 'agent'
      ? view.organization.agents.find((agent) => agent.id === route.agentId)
      : undefined;
  const slotSme =
    view.kind === 'ready' &&
    activeActor.kind === 'agent' &&
    !(route.kind === 'ticket' && detailTicket === null) &&
    (route.kind === 'team' || route.kind === 'ticket' || route.kind === 'board')
      ? view.organization.agents.find(
          (agent) =>
            agent.kind === 'sme' &&
            agent.id === activeActor.agentId &&
            agent.managerId === selection?.manager.id,
        )
      : undefined;
  const workAgent = profileAgent ?? slotSme;
  const crossBoardReviews =
    route.kind === 'ticket' && detailTicket === null
      ? []
      : route.kind === 'team' || (route.kind === 'ticket' && teamBoardId !== undefined)
        ? teamResult?.status === 'loaded'
          ? (teamResult.activeCrossBoardReviews ?? [])
          : []
        : view.kind === 'ready'
          ? (view.activeCrossBoardReviews ?? [])
          : [];
  const slotSummary =
    slotManager && boardTickets && selection
      ? summarizeAgentWork(slotManager, [...boardTickets, ...crossBoardReviews], selection.board.id)
      : null;
  const activeInProgress = slotSummary?.now[0];

  return (
    <div className={hasSidebar ? 'app has-sidebar' : 'app'} data-theme={theme}>
      <header className="topbar">
        <span className="brand">
          <svg className="brand-mark" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path
              d="M12 2.5L20 7.2V16.8L12 21.5L4 16.8V7.2L12 2.5Z"
              stroke="currentColor"
              strokeWidth="1.8"
            />
            <path d="M12 7.5L16 9.8V14.2L12 16.5L8 14.2V9.8L12 7.5Z" fill="var(--accent)" />
          </svg>
          <span className="wordmark">Hive</span>
        </span>

        {view.kind === 'ready' && (
          <span className="topbar-breadcrumb">
            <span>{view.workspace.company.name}</span>
            <span aria-hidden="true">/</span>
            {route.kind === 'ticket' ? (
              <>
                {detailTicket && selection && <span>{selection.manager.name}’s board</span>}
                <span aria-hidden="true">/</span>
                <strong>{route.ticketKey}</strong>
              </>
            ) : (
              <strong>{section ?? `${view.workspace.rootAgent.name}’s board`}</strong>
            )}
          </span>
        )}

        <div className="topbar-controls">
          {view.kind === 'ready' && (
            <ActorSwitcher
              organization={view.organization}
              rootAgent={view.workspace.rootAgent}
              activeActor={activeActor}
              onChange={(nextActor) => {
                activeActorRef.current = nextActor;
                setTicketView((current) =>
                  current.kind === 'loaded' && current.detail.ticket.kind === 'work'
                    ? current
                    : { kind: 'idle' },
                );
                setActiveActor(nextActor);
                setClaimFeedback(null);
              }}
            />
          )}

          {activeKind === 'sample' ? (
            <div className="sample-banner">
              <p>
                You are viewing the Northstar Studio sample. Your own records are kept separately.
              </p>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  switchWorkspace('owner');
                }}
              >
                Leave sample
              </button>
            </div>
          ) : (
            store && (
              <button
                type="button"
                className="btn btn-sm"
                disabled={busy}
                onClick={() => {
                  switchWorkspace('sample');
                }}
              >
                Explore the Northstar Studio sample
              </button>
            )
          )}

          {store && (
            <button
              type="button"
              className="btn btn-sm btn-quiet"
              onClick={() => {
                void exportDiagnostics(store);
              }}
            >
              Export diagnostics
            </button>
          )}

          <button
            type="button"
            className="btn btn-sm theme-toggle"
            aria-pressed={theme === 'dark'}
            onClick={toggleTheme}
          >
            {theme === 'light' ? 'Dark mode' : 'Light mode'}
          </button>
        </div>
      </header>

      <div className={hasSidebar ? 'app-body has-sidebar' : 'app-body'}>
        {view.kind === 'ready' && (
          <aside className="sidebar" aria-label="Workspace navigation">
            <nav className="nav-group" aria-label="Primary">
              <span className="nav-label">Workspace</span>
              <button
                type="button"
                className={
                  route.kind === 'board' && boardDrawerMode !== 'chat'
                    ? 'nav-item is-active'
                    : 'nav-item'
                }
                title={`${view.workspace.rootAgent.name}’s board`}
                onClick={openBoardFromSidebar}
              >
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <rect
                    x="2"
                    y="2.5"
                    width="3.5"
                    height="11"
                    rx="1"
                    stroke="currentColor"
                    strokeWidth="1.3"
                  />
                  <rect
                    x="6.5"
                    y="2.5"
                    width="3.5"
                    height="7.5"
                    rx="1"
                    stroke="currentColor"
                    strokeWidth="1.3"
                  />
                  <rect
                    x="11"
                    y="2.5"
                    width="3"
                    height="9.5"
                    rx="1"
                    stroke="currentColor"
                    strokeWidth="1.3"
                  />
                </svg>
                <span className="nav-text">Board</span>
                <span className="nav-count" aria-hidden="true">
                  {view.tickets.length}
                </span>
              </button>

              <button
                type="button"
                className={
                  route.kind === 'board' && boardDrawerMode === 'chat'
                    ? 'nav-item is-active'
                    : 'nav-item'
                }
                title={`Talk to ${view.workspace.rootAgent.name}`}
                onClick={openChatFromSidebar}
              >
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path
                    d="M2.5 3.5h11v7.5h-6l-3 2.5V11h-2V3.5Z"
                    stroke="currentColor"
                    strokeWidth="1.3"
                    strokeLinejoin="round"
                  />
                </svg>
                <span className="nav-text">Root chat</span>
                <span className="nav-count" aria-hidden="true">
                  {view.threads.length}
                </span>
              </button>
              <WorkspaceLink
                className={section === 'Reviews' ? 'nav-item is-active' : 'nav-item'}
                to={{ kind: 'reviews', workspace: activeKind }}
                current={section === 'Reviews'}
                title="Reviews"
                navigate={navigate}
              >
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.3"
                  aria-hidden="true"
                >
                  <rect x="2.2" y="2.2" width="11.6" height="11.6" rx="2" />
                  <path d="M5 8.2l2 2 4-4.2" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                <span className="nav-text">Reviews</span>
              </WorkspaceLink>
              <WorkspaceLink
                className={section === 'Teams' ? 'nav-item is-active' : 'nav-item'}
                to={{ kind: 'teams', workspace: activeKind }}
                current={section === 'Teams'}
                title="Teams"
                navigate={navigate}
              >
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.3"
                  aria-hidden="true"
                >
                  <rect x="6" y="1.5" width="4" height="4" rx="1" />
                  <path d="M8 5.5v3M3.5 11V8.5h9V11" />
                  <rect x="1.5" y="11" width="4" height="3.5" rx="1" />
                  <rect x="10.5" y="11" width="4" height="3.5" rx="1" />
                </svg>
                <span className="nav-text">Teams</span>
              </WorkspaceLink>
              <WorkspaceLink
                className={section === 'Agents' ? 'nav-item is-active' : 'nav-item'}
                to={{ kind: 'agents', workspace: activeKind }}
                current={section === 'Agents'}
                title="Agents"
                navigate={navigate}
              >
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.3"
                  aria-hidden="true"
                >
                  <circle cx="6" cy="5" r="2.7" />
                  <path d="M1.5 14v-1a4.5 3.5 0 0 1 9 0v1M10 2.5a2.7 2.7 0 0 1 0 5.1M11 9.5a4 3 0 0 1 3.5 3.5v1" />
                </svg>
                <span className="nav-text">Agents</span>
              </WorkspaceLink>
            </nav>

            {workAgent ? (
              <AgentWork
                key={workAgent.id}
                agent={workAgent}
                store={view.store}
                workspace={activeKind}
                navigate={navigate}
                compact
                live={route.kind === 'agent'}
                revision={view.organization.orgRevision}
                refresh={boardTickets}
              />
            ) : (
              <div className="slot-card agent-slot" aria-label="Active work slot">
                <div className="slot-head">
                  <span>Active slot</span>
                  <strong>
                    {slotSummary === null ? '? / 1' : activeInProgress ? '1 / 1' : '0 / 1'}
                  </strong>
                </div>
                <div className="slot-track">
                  <div
                    className={activeInProgress ? 'slot-fill is-occupied' : 'slot-fill'}
                    aria-hidden="true"
                  />
                </div>
                <span className="slot-caption">
                  {activeInProgress
                    ? activeInProgress.state.status === 'in-review'
                      ? `Reviewing ${activeInProgress.key}`
                      : `Working on ${activeInProgress.key}`
                    : slotManager && slotSummary !== null
                      ? `${slotManager.name} is ready`
                      : 'Board slot unavailable'}
                </span>
              </div>
            )}
          </aside>
        )}

        <div className="sheet-wrap">
          {closedKinds.has(activeKind) && (
            <div className="storage-notice" role="status">
              Browser storage was cleared or changed in another tab. Reload this page to continue.
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  window.location.reload();
                }}
              >
                Reload
              </button>
            </div>
          )}

          {exportFailure && (
            <div className="failure sheet-banner-error" role="alert">
              Hive couldn’t export diagnostics because browser storage reported{' '}
              <code>{exportFailure.errorType}</code>.
            </div>
          )}

          {boardRefresh &&
            view.kind === 'ready' &&
            boardRefresh.store === view.store &&
            (route.kind === 'board' ||
              route.kind === 'team' ||
              (route.kind === 'ticket' && detailTicket !== null)) &&
            selection?.board.id === boardRefresh.boardId && (
              <div className="failure sheet-banner-error" role="alert">
                <p>
                  {boardRefresh.saved && 'Saved. '}Hive couldn’t refresh {selection.manager.name}’s
                  board ({boardRefresh.failure.errorType}).
                </p>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={boardRefresh.loading}
                  onClick={() => {
                    void retryBoardRefresh(boardRefresh);
                  }}
                >
                  Retry board refresh
                </button>
              </div>
            )}

          <main className={route.kind === 'ticket' ? 'sheet main-detail' : 'sheet'}>
            {claimFeedback?.reload && (
              <div className="failure" role="alert">
                <p>{claimFeedback.error}</p>
                <button
                  type="button"
                  onClick={() => {
                    window.location.reload();
                  }}
                >
                  Reload
                </button>
              </div>
            )}
            {threadFailure && view.kind === 'ready' && (
              <p className="failure" role="alert">
                Root chat couldn’t load owner conversations ({threadFailure.errorType}). Previously
                loaded conversations may be stale.
              </p>
            )}
            {view.kind === 'loading' && <p className="loading">Opening your workspace…</p>}
            {view.kind === 'setup' && (
              <SetupForm
                fieldErrors={view.fieldErrors}
                failure={view.failure}
                saving={view.saving}
                onSubmit={(input) => {
                  void submitSetup(view.store, input);
                }}
              />
            )}
            {view.kind === 'ready' && route.kind === 'reviews' && (
              <ReviewsView
                key={`${activeKind}:${activeActorKey}`}
                store={view.store}
                workspaceKind={activeKind}
                organization={view.organization}
                activeActor={activeActor}
                refreshNonce={reviewsRefreshNonce}
                navigate={navigate}
                onStartReview={(input) => handleStartReview(view.store, input)}
                onDispatchAssistance={(requestId, operationId) =>
                  handleDispatchAssistance(view.store, requestId, operationId)
                }
              />
            )}
            {view.kind === 'ready' &&
              (route.kind === 'teams' || route.kind === 'agents' || route.kind === 'agent') && (
                <OrganizationView
                  key={formatRoute(route)}
                  store={view.store}
                  route={route}
                  actor={activeActor}
                  organization={view.organization}
                  workRefresh={view.tickets}
                  navigate={navigate}
                  onSaved={(organization) => {
                    setView((current) =>
                      current.kind === 'ready' &&
                      current.store === view.store &&
                      current.organization.orgRevision < organization.orgRevision
                        ? { ...current, organization }
                        : current,
                    );
                    setReviewsRefreshNonce((current) => current + 1);
                    setTeams({});
                  }}
                />
              )}
            {view.kind === 'ready' && !selection && (route.kind === 'team' || detailTicket) && (
              <p role="alert">Team board not found.</p>
            )}
            {teamBoardId &&
              !boardTickets &&
              (teamResult?.status === 'failed' || teamResult?.status === 'setup-required' ? (
                <p className="failure" role="alert">
                  Hive couldn’t load this board (
                  {teamResult.status === 'failed'
                    ? teamResult.failure.errorType
                    : 'workspace unavailable'}
                  ). Reload to try again.
                </p>
              ) : (
                <p className="loading">Opening team board…</p>
              ))}
            {view.kind === 'ready' &&
              (route.kind === 'board' || route.kind === 'team') &&
              selection &&
              boardTickets && (
                <RootWorkspace
                  key={selection.board.id}
                  selection={selection}
                  store={view.store}
                  workspaceKind={activeKind}
                  workspace={view.workspace}
                  tickets={boardTickets}
                  crossBoardReviews={crossBoardReviews}
                  threads={view.threads}
                  threadError={
                    threadFailure
                      ? `Root chat couldn’t load owner conversations (${threadFailure.errorType}). Previously loaded conversations may be stale.`
                      : null
                  }
                  organization={view.organization}
                  onDelegate={(input, isCurrent) => handleDelegate(view.store, input, isCurrent)}
                  onCreateChild={(input, parentKey) =>
                    handleCreateChild(view.store, input, parentKey)
                  }
                  onOpenLinkedTicket={(ticketKey, sourceKey) => {
                    navigate({ kind: 'ticket', workspace: activeKind, ticketKey }, { sourceKey });
                  }}
                  activeActor={activeActor}
                  notice={view.notice}
                  actionError={actionError}
                  claiming={claiming}
                  initialDrawerMode={pendingBoardDrawer}
                  drawerCommand={drawerCommand}
                  restoreFocusTicketKey={restoreFocusTicketKey}
                  onFocusRestored={clearRestoreFocus}
                  onDrawerSelectionChange={handleDrawerSelectionChange}
                  onOpenTicket={(ticketKey: TicketKey) => {
                    navigate({ kind: 'ticket', workspace: activeKind, ticketKey });
                  }}
                  onCreateRequest={(body, operationId) =>
                    handleCreateRequest(view.store, body, operationId)
                  }
                  onAppendMessage={(ticketId, body, operationId) =>
                    handleAppendMessage(view.store, ticketId, body, operationId)
                  }
                  onClaimTicket={(ticketId) => handleClaimTicket(view.store, selection, ticketId)}
                  onSubmitTicket={(input) => handleSubmitTicket(view.store, input)}
                  onStartReview={(input) => handleStartReview(view.store, input)}
                  onDecideReview={(input) => handleDecideReview(view.store, input)}
                  onRequestQuestion={(input) => handleRequestQuestion(view.store, input)}
                  onDispatchAssistance={(requestId) =>
                    handleDispatchAssistance(view.store, requestId)
                  }
                  onCreateClarification={(input) => handleCreateClarification(view.store, input)}
                  onAdvanceClarification={(input) => handleAdvanceClarification(view.store, input)}
                  onResolveClarification={(input) => handleResolveClarification(view.store, input)}
                />
              )}
            {view.kind === 'ready' && route.kind === 'ticket' && (
              <>
                {!ticketViewMatches && <p className="loading">Opening ticket {route.ticketKey}…</p>}
                {ticketViewMatches && ticketView.kind === 'loaded' && selection && (
                  <TicketDetail
                    recordTicketView={view.store.recordTicketView}
                    organization={view.organization}
                    onDelegate={(input) => handleDelegate(view.store, input)}
                    onCreateChild={(input, parentKey) =>
                      handleCreateChild(view.store, input, parentKey)
                    }
                    onOpenLinkedTicket={(ticketKey, sourceKey) => {
                      navigate({ kind: 'ticket', workspace: activeKind, ticketKey }, { sourceKey });
                    }}
                    selection={selection}
                    key={`${activeKind}:${ticketView.detail.ticket.key}`}
                    variant="page"
                    workspaceKind={activeKind}
                    workspace={view.workspace}
                    detail={ticketView.detail}
                    activeActor={activeActor}
                    actionError={actionError}
                    claiming={claiming}
                    onBackToBoard={(ticketKey) => {
                      navigate(
                        selection.board.id === view.workspace.board.id
                          ? { kind: 'board', workspace: activeKind }
                          : { kind: 'team', workspace: activeKind, boardId: selection.board.id },
                        { restoreFocusTicketKey: ticketKey },
                      );
                    }}
                    onClaimTicket={(ticketId) => {
                      void handleClaimTicket(view.store, selection, ticketId);
                    }}
                    onAppendMessage={(ticketId, body, operationId) =>
                      handleAppendMessage(view.store, ticketId, body, operationId)
                    }
                    onSubmitTicket={(input) => handleSubmitTicket(view.store, input)}
                    onStartReview={(input) => handleStartReview(view.store, input)}
                    onDecideReview={(input) => handleDecideReview(view.store, input)}
                    onRequestQuestion={(input) => handleRequestQuestion(view.store, input)}
                    onDispatchAssistance={(requestId) =>
                      handleDispatchAssistance(view.store, requestId)
                    }
                    onCreateClarification={(input) => handleCreateClarification(view.store, input)}
                    onAdvanceClarification={(input) =>
                      handleAdvanceClarification(view.store, input)
                    }
                    onResolveClarification={(input) =>
                      handleResolveClarification(view.store, input)
                    }
                  />
                )}
                {ticketViewMatches && ticketView.kind === 'not-found' && (
                  <section className="unavailable" role="status">
                    <h1>Ticket not found</h1>
                    <p>
                      Hive could not find ticket <code>{ticketView.key}</code> in this workspace.
                    </p>
                    <a
                      className="back-link"
                      href={formatRoute({ kind: 'board', workspace: activeKind })}
                      onClick={(event) => {
                        if (
                          event.button === 0 &&
                          !event.metaKey &&
                          !event.ctrlKey &&
                          !event.shiftKey &&
                          !event.altKey
                        ) {
                          event.preventDefault();
                          navigate({ kind: 'board', workspace: activeKind });
                        }
                      }}
                    >
                      <span aria-hidden="true">← </span>Back to {view.workspace.rootAgent.name}’s
                      board
                    </a>
                  </section>
                )}
                {ticketViewMatches && ticketView.kind === 'failed' && (
                  <section className="unavailable" role="alert">
                    <h1>Hive can’t read this ticket</h1>
                    <p>
                      The browser reported <code>{ticketView.failure.errorType}</code> while{' '}
                      {OPERATION_LABELS[ticketView.failure.operation]}.
                    </p>
                    <a
                      className="back-link"
                      href={formatRoute({ kind: 'board', workspace: activeKind })}
                      onClick={(event) => {
                        if (
                          event.button === 0 &&
                          !event.metaKey &&
                          !event.ctrlKey &&
                          !event.shiftKey &&
                          !event.altKey
                        ) {
                          event.preventDefault();
                          navigate({ kind: 'board', workspace: activeKind });
                        }
                      }}
                    >
                      <span aria-hidden="true">← </span>Back to {view.workspace.rootAgent.name}’s
                      board
                    </a>
                  </section>
                )}
              </>
            )}
            {view.kind === 'unavailable' && (
              <section className="unavailable" role="alert">
                <h1>Hive can’t use browser storage</h1>
                <p>
                  The browser reported <code>{view.failure.errorType}</code> while{' '}
                  {OPERATION_LABELS[view.failure.operation]}. Your records stay in this browser
                  until its site data is cleared. Reload to try again.
                </p>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => {
                    window.location.reload();
                  }}
                >
                  Reload
                </button>
              </section>
            )}
          </main>
        </div>
      </div>
    </div>
  );
}
