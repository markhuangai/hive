import { useCallback, useEffect, useRef, useState } from 'react';
import { SetupForm } from './features/organization/SetupForm';
import { ActorSwitcher } from './features/tickets/ActorSwitcher';
import { RootWorkspace } from './features/tickets/RootWorkspace';
import { TicketDetail } from './features/tickets/TicketDetail';
import {
  newOperationId,
  type Actor,
  type OperationId,
  type Ticket,
  type TicketDetail as TicketDetailRecord,
  type TicketId,
  type TicketKey,
} from './features/tickets/ticket';
import { formatRoute, parseRoute, type Route } from './routing';
import type { WorkspaceKind } from './workspace/database';
import { ensureSampleTickets } from './workspace/sample';
import type {
  AppendMessageResult,
  ClaimTicketResult,
  CreateTicketResult,
  OpenResult,
  SetupField,
  SetupInput,
  StorageFailure,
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
      tickets: Ticket[];
      notice: string | null;
    }
  | { kind: 'unavailable'; store: WorkspaceStore | null; failure: StorageFailure };

type TicketViewState =
  | { kind: 'idle' }
  | { kind: 'loaded'; workspaceKind: WorkspaceKind; key: string; detail: TicketDetailRecord }
  | { kind: 'not-found'; workspaceKind: WorkspaceKind; key: string }
  | { kind: 'failed'; workspaceKind: WorkspaceKind; key: string; failure: StorageFailure };

interface HistoryState {
  restoreFocusTicketKey?: string | null;
}

interface AppProps {
  openWorkspace: (kind: WorkspaceKind) => Promise<OpenResult>;
}

const OPERATION_LABELS: Readonly<Record<StorageFailure['operation'], string>> = {
  open: 'opening browser storage',
  setup: 'saving the company',
  reopen: 'reading the saved company',
  export: 'exporting diagnostics',
  'ticket-create': 'saving the request',
  'ticket-claim': 'claiming the ticket',
  'ticket-message-append': 'saving the message',
  'ticket-list': 'reading board tickets',
  'ticket-detail': 'reading the ticket',
};

async function loadInitialTickets(
  store: WorkspaceStore,
  workspace: Workspace,
): Promise<
  { status: 'loaded'; tickets: Ticket[] } | { status: 'failed'; failure: StorageFailure }
> {
  if (store.kind === 'sample') {
    const seeded = await ensureSampleTickets(store, workspace);
    return seeded.status === 'ready'
      ? { status: 'loaded', tickets: seeded.tickets }
      : { status: 'failed', failure: seeded.failure };
  }
  const listed = await store.listBoardTickets();
  if (listed.status === 'loaded') {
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

  const ticketsResult = await loadInitialTickets(store, workspace);
  if (ticketsResult.status === 'failed') {
    return { kind: 'unavailable', store, failure: ticketsResult.failure };
  }
  return {
    kind: 'ready',
    store,
    workspace,
    tickets: ticketsResult.tickets,
    notice: null,
  };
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
    case 'active-slot-occupied':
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
  const [view, setView] = useState<WorkspaceView>({ kind: 'loading' });
  const [ticketView, setTicketView] = useState<TicketViewState>({ kind: 'idle' });
  const [activeActor, setActiveActor] = useState<Actor>({ kind: 'owner' });
  const [closedKinds, setClosedKinds] = useState<ReadonlySet<WorkspaceKind>>(new Set());
  const [exportFailure, setExportFailure] = useState<StorageFailure | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [claiming, setClaiming] = useState(false);
  const [restoreFocusTicketKey, setRestoreFocusTicketKey] = useState<string | null>(null);

  const activeKind = route.workspace;
  const activeRouteRef = useRef<Route>(route);
  const workspaceGenRef = useRef(0);
  const routeGenRef = useRef(0);

  const navigate = useCallback(
    (nextRoute: Route, options?: { replace?: boolean; restoreFocusTicketKey?: string | null }) => {
      const currentRoute = activeRouteRef.current;
      const nextUrl = formatRoute(nextRoute);
      const historyState: HistoryState = {
        restoreFocusTicketKey: options?.restoreFocusTicketKey ?? null,
      };
      if (options?.replace === true) {
        window.history.replaceState(historyState, '', nextUrl);
      } else {
        if (
          currentRoute.kind === 'board' &&
          nextRoute.kind === 'ticket' &&
          nextRoute.workspace === currentRoute.workspace
        ) {
          window.history.replaceState(
            { restoreFocusTicketKey: nextRoute.ticketKey },
            '',
            window.location.pathname,
          );
        }
        window.history.pushState(historyState, '', nextUrl);
      }
      routeGenRef.current += 1;
      setActionError(null);
      if (nextRoute.workspace !== currentRoute.workspace) {
        workspaceGenRef.current += 1;
        setClaiming(false);
        setExportFailure(null);
        setActiveActor({ kind: 'owner' });
        setView({ kind: 'loading' });
        setTicketView({ kind: 'idle' });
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
      setActionError(null);
      if (nextRoute.workspace !== currentRoute.workspace) {
        workspaceGenRef.current += 1;
        setClaiming(false);
        setExportFailure(null);
        setActiveActor({ kind: 'owner' });
        setView({ kind: 'loading' });
        setTicketView({ kind: 'idle' });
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

  const readyStore = view.kind === 'ready' ? view.store : null;

  useEffect(() => {
    if (!readyStore || route.kind !== 'ticket') {
      return;
    }
    const effect = new AbortController();
    const isCurrent = () => !effect.signal.aborted;
    const requestedKey = route.ticketKey;
    const requestedWorkspace = route.workspace;
    void (async () => {
      const result = await readyStore.loadTicketDetailByKey(requestedKey);
      if (!isCurrent()) return;
      if (result.status === 'loaded') {
        setTicketView({
          kind: 'loaded',
          workspaceKind: requestedWorkspace,
          key: requestedKey,
          detail: result.detail,
        });
      } else if (result.status === 'not-found') {
        setTicketView({
          kind: 'not-found',
          workspaceKind: requestedWorkspace,
          key: requestedKey,
        });
      } else {
        setTicketView({
          kind: 'failed',
          workspaceKind: requestedWorkspace,
          key: requestedKey,
          failure: result.failure,
        });
      }
    })();
    return () => {
      effect.abort();
    };
  }, [readyStore, route]);

  const clearRestoreFocus = useCallback(() => {
    setRestoreFocusTicketKey(null);
  }, []);

  function switchWorkspace(kind: WorkspaceKind) {
    navigate({ kind: 'board', workspace: kind });
  }

  async function refreshTickets(store: WorkspaceStore) {
    const listed = await store.listBoardTickets();
    if (listed.status === 'loaded') {
      setView((current) =>
        current.kind === 'ready' && current.store === store
          ? { ...current, tickets: listed.tickets }
          : current,
      );
    }
  }

  async function refreshCurrentTicket(
    store: WorkspaceStore,
    ticketId: TicketId,
    key: string,
    expectedWorkspaceGen: number,
    expectedRouteGen: number,
  ) {
    const loaded = await store.loadTicketDetail(ticketId);
    if (
      workspaceGenRef.current !== expectedWorkspaceGen ||
      routeGenRef.current !== expectedRouteGen
    ) {
      return;
    }
    if (loaded.status === 'loaded') {
      setTicketView({
        kind: 'loaded',
        workspaceKind: store.kind,
        key,
        detail: loaded.detail,
      });
    } else if (loaded.status === 'failed') {
      setTicketView({
        kind: 'failed',
        workspaceKind: store.kind,
        key,
        failure: loaded.failure,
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
        setView({
          kind: 'ready',
          store,
          workspace: result.workspace,
          tickets: [],
          notice: null,
        });
        break;
      case 'existing': {
        const listed = await store.listBoardTickets();
        if (workspaceGenRef.current !== expectedWorkspaceGen) {
          return;
        }
        if (listed.status === 'failed') {
          setView({ kind: 'unavailable', store, failure: listed.failure });
          break;
        }
        if (listed.status === 'setup-required') {
          setView({
            kind: 'unavailable',
            store,
            failure: { operation: 'ticket-list', errorType: 'InvalidStoredData' },
          });
          break;
        }
        setView({
          kind: 'ready',
          store,
          workspace: result.workspace,
          tickets: listed.tickets,
          notice: 'A company was already set up in this browser, so Hive opened its board.',
        });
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
    setActionError(null);
    const result = await store.createRootRequest({ body, operationId });
    if (result.status === 'created' || result.status === 'replayed') {
      await refreshTickets(store);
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
    setActionError(null);
    const result = await store.appendTicketMessage({
      ticketId,
      actor: activeActor,
      body,
      operationId,
    });
    if (result.status === 'appended' || result.status === 'replayed') {
      await refreshTickets(store);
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

  async function handleClaimTicket(store: WorkspaceStore, rootName: string, ticketId?: TicketId) {
    if (claiming) return;
    const expectedWorkspaceGen = workspaceGenRef.current;
    const expectedRouteGen = routeGenRef.current;
    setClaiming(true);
    setActionError(null);
    const operationId = newOperationId();
    const result = await store.claimRootTicket(
      ticketId !== undefined ? { operationId, ticketId } : { operationId },
    );
    if (workspaceGenRef.current !== expectedWorkspaceGen) {
      return;
    }
    setClaiming(false);
    if (result.status === 'claimed' || result.status === 'replayed') {
      await refreshTickets(store);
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
    if (routeGenRef.current === expectedRouteGen) {
      setActionError(describeClaimError(result, rootName));
    }
  }

  async function exportDiagnostics(store: WorkspaceStore) {
    const result = await store.exportDiagnostics();
    if (result.status === 'failed') {
      setExportFailure(result.failure);
      return;
    }
    setExportFailure(null);
    const stamp = result.diagnostics.exportedAt.replace(/[:.]/g, '-');
    downloadJson(`hive-diagnostics-${store.kind}-${stamp}.json`, result.diagnostics);
  }

  const store = view.kind === 'loading' ? null : view.store;
  const busy = view.kind === 'setup' && view.saving;

  return (
    <div className="app">
      <header className="topbar">
        <span className="wordmark">Hive</span>
        {view.kind === 'ready' && (
          <ActorSwitcher
            rootAgent={view.workspace.rootAgent}
            activeActor={activeActor}
            onChange={(nextActor) => {
              setActiveActor(nextActor);
              setActionError(null);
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
            className="quiet"
            onClick={() => {
              void exportDiagnostics(store);
            }}
          >
            Export diagnostics
          </button>
        )}
      </header>

      {closedKinds.has(activeKind) && (
        <div className="storage-notice" role="status">
          Browser storage was cleared or changed in another tab. Reload this page to continue.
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

      {exportFailure && (
        <div className="failure" role="alert">
          Hive couldn’t export diagnostics because browser storage reported{' '}
          <code>{exportFailure.errorType}</code>.
        </div>
      )}

      <main className={route.kind === 'ticket' ? 'main-detail' : undefined}>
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
        {view.kind === 'ready' && route.kind === 'board' && (
          <RootWorkspace
            store={view.store}
            workspaceKind={activeKind}
            workspace={view.workspace}
            tickets={view.tickets}
            activeActor={activeActor}
            notice={view.notice}
            actionError={actionError}
            claiming={claiming}
            restoreFocusTicketKey={restoreFocusTicketKey}
            onFocusRestored={clearRestoreFocus}
            onOpenTicket={(ticketKey: TicketKey) => {
              navigate({ kind: 'ticket', workspace: activeKind, ticketKey });
            }}
            onCreateRequest={(body, operationId) =>
              handleCreateRequest(view.store, body, operationId)
            }
            onAppendMessage={(ticketId, body, operationId) =>
              handleAppendMessage(view.store, ticketId, body, operationId)
            }
            onClaimTicket={(ticketId) => {
              void handleClaimTicket(view.store, view.workspace.rootAgent.name, ticketId);
            }}
          />
        )}
        {view.kind === 'ready' && route.kind === 'ticket' && (
          <>
            {(ticketView.kind === 'idle' ||
              ticketView.workspaceKind !== activeKind ||
              ticketView.key !== route.ticketKey) && (
              <p className="loading">Opening ticket {route.ticketKey}…</p>
            )}
            {ticketView.kind === 'loaded' &&
              ticketView.workspaceKind === activeKind &&
              ticketView.key === route.ticketKey && (
                <TicketDetail
                  key={`${activeKind}:${ticketView.detail.ticket.key}`}
                  workspaceKind={activeKind}
                  workspace={view.workspace}
                  detail={ticketView.detail}
                  activeActor={activeActor}
                  actionError={actionError}
                  claiming={claiming}
                  onBackToBoard={(ticketKey) => {
                    navigate(
                      { kind: 'board', workspace: activeKind },
                      { restoreFocusTicketKey: ticketKey },
                    );
                  }}
                  onClaimTicket={(ticketId) => {
                    void handleClaimTicket(view.store, view.workspace.rootAgent.name, ticketId);
                  }}
                  onAppendMessage={(ticketId, body, operationId) =>
                    handleAppendMessage(view.store, ticketId, body, operationId)
                  }
                />
              )}
            {ticketView.kind === 'not-found' &&
              ticketView.workspaceKind === activeKind &&
              ticketView.key === route.ticketKey && (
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
            {ticketView.kind === 'failed' &&
              ticketView.workspaceKind === activeKind &&
              ticketView.key === route.ticketKey && (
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
              {OPERATION_LABELS[view.failure.operation]}. Your records stay in this browser until
              its site data is cleared. Reload to try again.
            </p>
            <button
              type="button"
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
  );
}
