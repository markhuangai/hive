import { useCallback, useEffect, useRef, useState } from 'react';
import type { WorkspaceKind } from '../../workspace/database';
import type {
  AppendMessageResult,
  ClarificationActionResult,
  CreateTicketResult,
  DelegationResult,
  DispatchAssistanceResult,
  ChildDeliverableResult,
  QuestionRequestResult,
  ReviewDecisionResult,
  StartReviewResult,
  SubmitTicketResult,
  Workspace,
  WorkspaceStore,
} from '../../workspace/store';
import type { Organization } from '../organization/reporting';
import type { BoardContext } from './board';
import { RootBoard } from './RootBoard';
import { RootChatPanel } from './RootChatPanel';
import { TicketDetail } from './TicketDetail';
import type {
  Actor,
  AdvanceClarificationInput,
  AssistanceRequestId,
  CreateClarificationInput,
  DelegationInput,
  ChildDeliverableInput,
  OperationId,
  QuestionRequestInput,
  ResolveClarificationInput,
  ReviewDecisionInput,
  StartReviewInput,
  SubmitTicketInput,
  Ticket,
  TicketDetail as TicketDetailRecord,
  TicketId,
  TicketKey,
} from './ticket';

export type RightDrawerMode = 'closed' | 'chat' | 'ticket';

interface RootWorkspaceProps {
  store: WorkspaceStore;
  workspaceKind: WorkspaceKind;
  workspace: Workspace;
  selection: BoardContext;
  tickets: readonly Ticket[];
  crossBoardReviews?: readonly Ticket[];
  threads: readonly Ticket[];
  threadError: string | null;
  organization: Organization;
  onDelegate: (input: DelegationInput, isCurrent?: () => boolean) => Promise<DelegationResult>;
  onCreateChild: (
    input: ChildDeliverableInput,
    parentKey: TicketKey,
  ) => Promise<ChildDeliverableResult>;
  onOpenLinkedTicket: (ticketKey: TicketKey, sourceKey: TicketKey) => void;
  activeActor: Actor;
  notice: string | null;
  actionError: string | null;
  claiming: boolean;
  initialDrawerMode: 'closed' | 'chat';
  drawerCommand: { seq: number; mode: 'closed' | 'chat' } | null;
  restoreFocusTicketKey: string | null;
  onFocusRestored: () => void;
  onDrawerSelectionChange: (mode: RightDrawerMode) => void;
  onOpenTicket: (ticketKey: TicketKey) => void;
  onCreateRequest: (body: string, operationId: OperationId) => Promise<CreateTicketResult>;
  onAppendMessage: (
    ticketId: TicketId,
    body: string,
    operationId: OperationId,
  ) => Promise<AppendMessageResult>;
  onClaimTicket: (ticketId?: TicketId) => Promise<void>;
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

type DrawerState = { kind: 'closed' } | { kind: 'chat' } | { kind: 'ticket'; ticketId: TicketId };

type DetailLoadState =
  | { status: 'loaded'; ticketId: TicketId; actorKey: string; detail: TicketDetailRecord }
  | { status: 'failed'; ticketId: TicketId; actorKey: string; message: string };

function actorKeyOf(actor: Actor): string {
  return actor.kind === 'owner' ? 'owner' : `agent:${actor.agentId}`;
}

export function RootWorkspace({
  store,
  workspaceKind,
  workspace,
  selection,
  tickets,
  crossBoardReviews = [],
  threads,
  threadError,
  organization,
  onDelegate,
  onCreateChild,
  onOpenLinkedTicket,
  activeActor,
  notice,
  actionError,
  claiming,
  initialDrawerMode,
  drawerCommand,
  restoreFocusTicketKey,
  onFocusRestored,
  onDrawerSelectionChange,
  onOpenTicket,
  onCreateRequest,
  onAppendMessage,
  onClaimTicket,
  onSubmitTicket,
  onStartReview,
  onDecideReview,
  onRequestQuestion,
  onDispatchAssistance,
  onCreateClarification,
  onAdvanceClarification,
  onResolveClarification,
}: RootWorkspaceProps) {
  const isRoot = selection.board.id === workspace.board.id;
  const [drawer, setDrawer] = useState<DrawerState>(() =>
    isRoot && initialDrawerMode === 'chat' ? { kind: 'chat' } : { kind: 'closed' },
  );
  const [chatTicketId, setChatTicketId] = useState<TicketId | null>(null);
  const [detailState, setDetailState] = useState<DetailLoadState | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [localFocusTicketKey, setLocalFocusTicketKey] = useState<string | null>(null);

  const chatTriggerRef = useRef<HTMLButtonElement | null>(null);
  const lastCommandSeqRef = useRef<number>(drawerCommand?.seq ?? 0);
  const drawerSessionRef = useRef(0);
  const changeDrawer = useCallback(
    (next: DrawerState | ((current: DrawerState) => DrawerState)) => {
      drawerSessionRef.current += 1;
      setDrawer(next);
    },
    [],
  );

  useEffect(() => {
    if (!isRoot || drawerCommand === null || drawerCommand.seq === lastCommandSeqRef.current) {
      return;
    }
    lastCommandSeqRef.current = drawerCommand.seq;
    // Sync external sidebar navigation commands cleanly via microtask callback state transition.
    const next: DrawerState = drawerCommand.mode === 'chat' ? { kind: 'chat' } : { kind: 'closed' };
    queueMicrotask(() => {
      changeDrawer(next);
    });
  }, [drawerCommand, isRoot, changeDrawer]);

  const activeTicketId: TicketId | null =
    drawer.kind === 'ticket' ? drawer.ticketId : drawer.kind === 'chat' ? chatTicketId : null;
  useEffect(() => {
    onDrawerSelectionChange(drawer.kind);
  }, [drawer.kind, activeTicketId, onDrawerSelectionChange]);

  const activeTicket =
    activeTicketId !== null
      ? ((drawer.kind === 'chat' ? threads : tickets).find(
          (ticket) => ticket.id === activeTicketId,
        ) ?? null)
      : null;
  const activeUpdatedAt = activeTicket?.updatedAt ?? null;

  useEffect(() => {
    if (drawer.kind !== 'ticket' || activeTicket !== null) return;
    const session = drawerSessionRef.current;
    const effect = new AbortController();
    queueMicrotask(() => {
      // Reconcile removed cards without canceling the active handoff’s navigation.
      if (!effect.signal.aborted && drawerSessionRef.current === session)
        setDrawer({ kind: 'closed' });
    });
    return () => {
      effect.abort();
    };
  }, [drawer, activeTicket]);

  const currentActorKey = actorKeyOf(activeActor);
  const matchingState =
    activeTicket !== null &&
    detailState?.ticketId === activeTicket.id &&
    detailState.actorKey === currentActorKey
      ? detailState
      : null;
  const activeDetail = matchingState?.status === 'loaded' ? matchingState.detail : null;
  const detailError = matchingState?.status === 'failed' ? matchingState.message : null;
  const detailLoading = activeTicket !== null && matchingState === null;

  useEffect(() => {
    if (activeTicketId === null) {
      return;
    }
    const effect = new AbortController();
    const isCurrent = () => !effect.signal.aborted;
    void (async () => {
      const result = await store.loadTicketDetail(activeTicketId, activeActor);
      if (!isCurrent()) return;
      if (result.status === 'loaded') {
        setDetailState({
          status: 'loaded',
          ticketId: activeTicketId,
          actorKey: currentActorKey,
          detail: result.detail,
        });
      } else if (result.status === 'not-found') {
        setDetailState({
          status: 'failed',
          ticketId: activeTicketId,
          actorKey: currentActorKey,
          message: 'This ticket could not be found in browser storage.',
        });
      } else {
        setDetailState({
          status: 'failed',
          ticketId: activeTicketId,
          actorKey: currentActorKey,
          message: `Hive couldn’t read this ticket because browser storage reported ${result.failure.errorType}.`,
        });
      }
    })();
    return () => {
      effect.abort();
    };
  }, [store, activeTicketId, activeUpdatedAt, reloadNonce, activeActor, currentActorKey]);

  const closeTicketDrawer = useCallback(
    (ticketKey: TicketKey) => {
      changeDrawer({ kind: 'closed' });
      setLocalFocusTicketKey(ticketKey);
    },
    [changeDrawer],
  );

  const closeChatDrawer = useCallback(() => {
    changeDrawer({ kind: 'closed' });
    queueMicrotask(() => {
      chatTriggerRef.current?.focus();
    });
  }, [changeDrawer]);

  useEffect(() => {
    if (drawer.kind === 'closed') {
      return;
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape') {
        return;
      }
      if (drawer.kind === 'ticket') {
        const current = tickets.find((item) => item.id === drawer.ticketId);
        changeDrawer({ kind: 'closed' });
        if (current) {
          setLocalFocusTicketKey(current.key);
        }
      } else if (drawer.kind === 'chat') {
        closeChatDrawer();
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [drawer, tickets, closeChatDrawer, changeDrawer]);

  const handleBoardFocusRestored = useCallback(() => {
    setLocalFocusTicketKey(null);
    onFocusRestored();
  }, [onFocusRestored]);

  async function handleDrawerAppendMessage(
    ticketId: TicketId,
    body: string,
    operationId: OperationId,
  ): Promise<AppendMessageResult> {
    const result = await onAppendMessage(ticketId, body, operationId);
    if (result.status === 'appended' || result.status === 'replayed') {
      setReloadNonce((current) => current + 1);
    }
    return result;
  }

  async function handleDrawerClaimTicket(ticketId?: TicketId): Promise<void> {
    await onClaimTicket(ticketId);
    setReloadNonce((current) => current + 1);
  }

  const effectiveRestoreFocusKey = localFocusTicketKey ?? restoreFocusTicketKey;
  const drawerTicket =
    drawer.kind === 'ticket'
      ? (tickets.find((ticket) => ticket.id === drawer.ticketId) ?? null)
      : null;

  return (
    <div className="workspace-sheet-body">
      <div className="board-layer" inert={drawer.kind !== 'closed'}>
        <RootBoard
          agents={organization.agents}
          selection={selection}
          workspaceKind={workspaceKind}
          workspace={workspace}
          tickets={tickets}
          crossBoardReviews={crossBoardReviews}
          activeActor={activeActor}
          notice={notice}
          actionError={drawer.kind === 'closed' ? actionError : null}
          claiming={claiming}
          selectedDrawerTicketId={drawerTicket?.id ?? null}
          chatOpen={drawer.kind === 'chat'}
          chatTriggerRef={chatTriggerRef}
          restoreFocusTicketKey={effectiveRestoreFocusKey}
          onFocusRestored={handleBoardFocusRestored}
          onOpenTicket={onOpenTicket}
          onSelectTicketDrawer={(ticketId) => {
            changeDrawer({ kind: 'ticket', ticketId });
          }}
          onOpenChatDrawer={() => {
            changeDrawer((current) =>
              current.kind === 'chat' ? { kind: 'closed' } : { kind: 'chat' },
            );
          }}
          onClaimTicket={(ticketId) => {
            void handleDrawerClaimTicket(ticketId);
          }}
        />
      </div>

      {drawer.kind !== 'closed' && (
        <div
          className="drawer-backdrop"
          aria-hidden="true"
          onClick={() => {
            if (drawerTicket) {
              closeTicketDrawer(drawerTicket.key);
            } else {
              closeChatDrawer();
            }
          }}
        />
      )}

      <aside
        className={drawer.kind !== 'closed' ? 'right-drawer is-open' : 'right-drawer'}
        aria-hidden={drawer.kind === 'closed'}
      >
        {drawer.kind === 'chat' && (
          <RootChatPanel
            workspaceKind={workspaceKind}
            workspace={workspace}
            tickets={threads}
            threadError={threadError}
            selectedTicket={activeDetail?.ticket ?? activeTicket}
            selectedDetail={activeDetail}
            detailLoading={detailLoading}
            detailError={detailError}
            claimError={actionError}
            activeActor={activeActor}
            claiming={claiming}
            onSelectThread={setChatTicketId}
            onRetryDetail={() => {
              setDetailState(null);
              setReloadNonce((current) => current + 1);
            }}
            onCloseDrawer={closeChatDrawer}
            onOpenTicket={onOpenTicket}
            onCreateRequest={onCreateRequest}
            onAppendMessage={handleDrawerAppendMessage}
            onClaimTicket={(ticketId) => {
              void handleDrawerClaimTicket(ticketId);
            }}
            onResolveClarification={async (input) => {
              const res = await onResolveClarification(input);
              if (res.status === 'resolved' || res.status === 'replayed') {
                setReloadNonce((current) => current + 1);
              }
              return res;
            }}
          />
        )}

        {drawer.kind === 'ticket' && drawerTicket !== null && (
          <>
            {detailError !== null ? (
              <section className="ticket-drawer-state" role="alert">
                <div className="drawer-bar">
                  <span className="ticket-key">{drawerTicket.key}</span>
                  <button
                    type="button"
                    className="btn btn-sm btn-icon"
                    aria-label="Close ticket drawer"
                    onClick={() => {
                      closeTicketDrawer(drawerTicket.key);
                    }}
                  >
                    ×
                  </button>
                </div>
                <div className="drawer-scroll">
                  <div className="failure">
                    <p>{detailError}</p>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => {
                        setDetailState(null);
                        setReloadNonce((current) => current + 1);
                      }}
                    >
                      Retry loading ticket
                    </button>
                  </div>
                </div>
              </section>
            ) : detailLoading || !activeDetail || activeDetail.ticket.id !== drawerTicket.id ? (
              <section className="ticket-drawer-state" aria-label={`Loading ${drawerTicket.key}`}>
                <div className="drawer-bar">
                  <span className="ticket-key">{drawerTicket.key}</span>
                  <button
                    type="button"
                    className="btn btn-sm btn-icon"
                    aria-label="Close ticket drawer"
                    onClick={() => {
                      closeTicketDrawer(drawerTicket.key);
                    }}
                  >
                    ×
                  </button>
                </div>
                <div className="drawer-scroll">
                  <p className="loading">Loading {drawerTicket.key}…</p>
                </div>
              </section>
            ) : (
              <TicketDetail
                recordTicketView={store.recordTicketView}
                organization={organization}
                onOpenLinkedTicket={onOpenLinkedTicket}
                onCreateChild={async (input, parentKey) => {
                  const result = await onCreateChild(input, parentKey);
                  if (result.status === 'created' || result.status === 'replayed')
                    setReloadNonce((current) => current + 1);
                  return result;
                }}
                onDelegate={async (input) => {
                  const session = drawerSessionRef.current;
                  const isCurrent = () => drawerSessionRef.current === session;
                  const result = await onDelegate(input, isCurrent);
                  if (
                    isCurrent() &&
                    (result.status === 'delegated' || result.status === 'replayed') &&
                    result.ticket.boardId === selection.board.id
                  )
                    closeTicketDrawer(result.ticket.key);
                  return result;
                }}
                selection={selection}
                key={`${workspaceKind}:drawer:${activeDetail.ticket.key}`}
                variant="drawer"
                workspaceKind={workspaceKind}
                workspace={workspace}
                detail={activeDetail}
                activeActor={activeActor}
                actionError={actionError}
                claiming={claiming}
                onOpenFullPage={onOpenTicket}
                onCloseDrawer={closeTicketDrawer}
                onClaimTicket={(ticketId) => {
                  void handleDrawerClaimTicket(ticketId);
                }}
                onAppendMessage={handleDrawerAppendMessage}
                onSubmitTicket={async (input) => {
                  const res = await onSubmitTicket(input);
                  if (res.status === 'submitted' || res.status === 'replayed') {
                    setReloadNonce((current) => current + 1);
                  }
                  return res;
                }}
                onStartReview={async (input) => {
                  const res = await onStartReview(input);
                  if (res.status === 'review-started' || res.status === 'replayed') {
                    setReloadNonce((current) => current + 1);
                  }
                  return res;
                }}
                onDecideReview={async (input) => {
                  const res = await onDecideReview(input);
                  if (
                    res.status === 'approved' ||
                    res.status === 'changes-requested' ||
                    res.status === 'replayed'
                  ) {
                    setReloadNonce((current) => current + 1);
                  }
                  return res;
                }}
                onRequestQuestion={async (input) => {
                  const res = await onRequestQuestion(input);
                  if (
                    res.status === 'requested' ||
                    res.status === 'dispatched' ||
                    res.status === 'replayed'
                  ) {
                    setReloadNonce((current) => current + 1);
                  }
                  return res;
                }}
                onDispatchAssistance={async (requestId) => {
                  const res = await onDispatchAssistance(requestId);
                  if (res.status === 'dispatched' || res.status === 'replayed') {
                    setReloadNonce((current) => current + 1);
                  }
                  return res;
                }}
                onCreateClarification={async (input) => {
                  const res = await onCreateClarification(input);
                  if (res.status === 'created' || res.status === 'replayed') {
                    setReloadNonce((current) => current + 1);
                  }
                  return res;
                }}
                onAdvanceClarification={async (input) => {
                  const res = await onAdvanceClarification(input);
                  if (
                    res.status === 'forwarded' ||
                    res.status === 'escalated' ||
                    res.status === 'replayed'
                  ) {
                    setReloadNonce((current) => current + 1);
                  }
                  return res;
                }}
                onResolveClarification={async (input) => {
                  const res = await onResolveClarification(input);
                  if (res.status === 'resolved' || res.status === 'replayed') {
                    setReloadNonce((current) => current + 1);
                  }
                  return res;
                }}
              />
            )}
          </>
        )}
      </aside>
    </div>
  );
}
