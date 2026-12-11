import { useEffect, useState } from 'react';
import type { WorkspaceKind } from '../../workspace/database';
import type {
  AppendMessageResult,
  CreateTicketResult,
  Workspace,
  WorkspaceStore,
} from '../../workspace/store';
import { RootBoard } from './RootBoard';
import { RootChatPanel } from './RootChatPanel';
import type { Actor, OperationId, Ticket, TicketDetail, TicketId, TicketKey } from './ticket';

interface RootWorkspaceProps {
  store: WorkspaceStore;
  workspaceKind: WorkspaceKind;
  workspace: Workspace;
  tickets: readonly Ticket[];
  activeActor: Actor;
  notice: string | null;
  actionError: string | null;
  claiming: boolean;
  restoreFocusTicketKey: string | null;
  onFocusRestored: () => void;
  onOpenTicket: (ticketKey: TicketKey) => void;
  onCreateRequest: (body: string, operationId: OperationId) => Promise<CreateTicketResult>;
  onAppendMessage: (
    ticketId: TicketId,
    body: string,
    operationId: OperationId,
  ) => Promise<AppendMessageResult>;
  onClaimTicket: (ticketId?: TicketId) => void;
}

type DetailLoadState =
  | { status: 'loaded'; ticketId: TicketId; detail: TicketDetail }
  | { status: 'failed'; ticketId: TicketId; message: string };

export function RootWorkspace({
  store,
  workspaceKind,
  workspace,
  tickets,
  activeActor,
  notice,
  actionError,
  claiming,
  restoreFocusTicketKey,
  onFocusRestored,
  onOpenTicket,
  onCreateRequest,
  onAppendMessage,
  onClaimTicket,
}: RootWorkspaceProps) {
  const [selectedTicketId, setSelectedTicketId] = useState<TicketId | null>(null);
  const [detailState, setDetailState] = useState<DetailLoadState | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);

  const selectedTicket = tickets.find((ticket) => ticket.id === selectedTicketId) ?? null;
  const selectedUpdatedAt = selectedTicket?.updatedAt ?? null;
  const matchingState =
    selectedTicket !== null && detailState?.ticketId === selectedTicket.id ? detailState : null;
  const activeDetail = matchingState?.status === 'loaded' ? matchingState.detail : null;
  const detailError = matchingState?.status === 'failed' ? matchingState.message : null;
  const detailLoading = selectedTicket !== null && matchingState === null;

  useEffect(() => {
    if (selectedTicketId === null) {
      return;
    }
    const effect = new AbortController();
    const isCurrent = () => !effect.signal.aborted;
    void (async () => {
      const result = await store.loadTicketDetail(selectedTicketId);
      if (!isCurrent()) return;
      if (result.status === 'loaded') {
        setDetailState({ status: 'loaded', ticketId: selectedTicketId, detail: result.detail });
      } else if (result.status === 'not-found') {
        setDetailState({
          status: 'failed',
          ticketId: selectedTicketId,
          message: 'This thread could not be found in browser storage.',
        });
      } else {
        setDetailState({
          status: 'failed',
          ticketId: selectedTicketId,
          message: `Hive couldn’t read this thread because browser storage reported ${result.failure.errorType}.`,
        });
      }
    })();
    return () => {
      effect.abort();
    };
  }, [store, selectedTicketId, selectedUpdatedAt, retryNonce]);

  return (
    <div className="workspace-grid">
      <RootBoard
        workspaceKind={workspaceKind}
        workspace={workspace}
        tickets={tickets}
        activeActor={activeActor}
        notice={notice}
        actionError={actionError}
        claiming={claiming}
        restoreFocusTicketKey={restoreFocusTicketKey}
        onFocusRestored={onFocusRestored}
        onOpenTicket={onOpenTicket}
        onClaimTicket={onClaimTicket}
      />
      <RootChatPanel
        workspaceKind={workspaceKind}
        workspace={workspace}
        tickets={tickets}
        selectedTicketId={selectedTicket?.id ?? null}
        selectedDetail={activeDetail}
        detailLoading={detailLoading}
        detailError={detailError}
        activeActor={activeActor}
        claiming={claiming}
        onSelectThread={setSelectedTicketId}
        onRetryDetail={() => {
          setDetailState(null);
          setRetryNonce((current) => current + 1);
        }}
        onOpenTicket={onOpenTicket}
        onCreateRequest={onCreateRequest}
        onAppendMessage={onAppendMessage}
        onClaimTicket={(ticketId) => {
          onClaimTicket(ticketId);
        }}
      />
    </div>
  );
}
