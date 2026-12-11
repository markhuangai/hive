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
  const [selectedDetail, setSelectedDetail] = useState<TicketDetail | null>(null);

  const selectedTicket = tickets.find((ticket) => ticket.id === selectedTicketId) ?? null;
  const selectedUpdatedAt = selectedTicket?.updatedAt ?? null;
  const activeDetail =
    selectedTicket !== null && selectedDetail?.ticket.id === selectedTicket.id
      ? selectedDetail
      : null;
  const detailLoading = selectedTicket !== null && activeDetail === null;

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
        setSelectedDetail(result.detail);
      } else {
        setSelectedDetail(null);
      }
    })();
    return () => {
      effect.abort();
    };
  }, [store, selectedTicketId, selectedUpdatedAt]);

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
        activeActor={activeActor}
        claiming={claiming}
        onSelectThread={setSelectedTicketId}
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
