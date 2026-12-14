import { useCallback, useEffect, useRef, useState } from 'react';
import type { Organization } from '../features/organization/reporting';
import { RootBoard } from '../features/tickets/RootBoard';
import { RootChatPanel } from '../features/tickets/RootChatPanel';
import { TicketDetail } from '../features/tickets/TicketDetail';
import {
  compareTicketOrder,
  type TicketDetail as Detail,
  type TicketKey,
} from '../features/tickets/ticket';
import type { Route } from '../routing';
import type { Workspace } from '../workspace/store';
import { AccessFailure } from './api';
import { listTickets, type useTicketDelivery, readTicket, type PendingTicket } from './tickets';

type Drawer = { kind: 'chat'; key: TicketKey | null } | { kind: 'preview'; key: TicketKey };
interface Props {
  delivery: ReturnType<typeof useTicketDelivery>;
  workspace: Workspace;
  organization: Organization;
  route: Route;
  navigate: (route: Route) => void;
}

const owner = { kind: 'owner' } as const;
function showDrawer(dialog: HTMLDialogElement | null) {
  dialog?.showModal();
}

export function RootTickets({ delivery, workspace, organization, route, navigate }: Props) {
  const { rootAgent, board } = workspace;
  const selection = { board, manager: rootAgent };
  const {
    pending,
    sending,
    sendError,
    tickets,
    setTickets,
    savedRevision,
    refreshId,
    refresh,
    deliver,
  } = delivery;
  const [detail, setDetail] = useState<Detail | null>(null);
  const [drawer, setDrawer] = useState<Drawer | null>(null);
  const [failure, setFailure] = useState('');
  const [focus, setFocus] = useState<TicketKey | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const restoreChatFocus = useRef(false);
  const view = useRef(0);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const page = route.kind === 'ticket';
  const key = page ? route.ticketKey : (drawer?.key ?? null);
  const active = detail?.ticket.key === key ? detail : null;
  const selected = active?.ticket ?? tickets.find((t) => t.key === key) ?? null;
  const close = useCallback(() => {
    view.current++;
    if (drawer?.kind === 'preview') setFocus(drawer.key);
    else restoreChatFocus.current = true;
    setDrawer(null);
  }, [drawer]);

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
    const load = async () => {
      try {
        const [list, record] = await Promise.all([
          listTickets(),
          key !== null ? readTicket(key) : null,
        ]);
        if (!current || revision !== savedRevision.current) return;
        setTickets(list);
        setDetail(record);
        setFailure('');
      } catch (error) {
        if (current && revision === savedRevision.current)
          setFailure(
            error instanceof AccessFailure && error.code === 'unauthenticated'
              ? 'Sign in again to see tickets. Use Reconnect to continue.'
              : 'Could not refresh tickets. Previously loaded data may be stale.',
          );
      }
    };
    void load();
    return () => {
      current = false;
    };
  }, [key, refreshId, route, drawer, savedRevision, setTickets]);

  function openTicket(ticketKey: TicketKey) {
    view.current++;
    setDrawer(null);
    navigate({ kind: 'ticket', workspace: 'owner', ticketKey });
  }
  function back(ticketKey?: TicketKey) {
    view.current++;
    setFocus(ticketKey ?? null);
    navigate({ kind: 'board', workspace: 'owner' });
  }
  function select(next: Drawer) {
    view.current++;
    setDrawer(next);
  }

  async function send(input: PendingTicket) {
    const session = view.current;
    const saved = await deliver(input);
    if (!saved) return;
    const draftKey = input.ticketKey ?? 'new';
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
  const composer = (
    <form
      className="composer"
      onSubmit={(event) => {
        event.preventDefault();
        if (!pending.input && draft.trim())
          void send({
            body: draft.trim(),
            operationId: crypto.randomUUID(),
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
          rows={3}
          value={draft}
          onChange={(event) => {
            const body = event.target.value;
            setDrafts((previous) => ({ ...previous, [draftKey]: body }));
          }}
        />
      </div>
      <div className="composer-actions">
        <span className="composer-actor">Sending as Owner</span>
        <button
          className="btn btn-primary"
          type="submit"
          disabled={sending || !!pending.input || !draft.trim()}
        >
          {selected ? 'Send reply' : 'Send request'}
        </button>
      </div>
    </form>
  );
  const feedback = (
    <>
      <button type="button" className="btn btn-sm" onClick={refresh}>
        Refresh tickets
      </button>
      {failure && <p role="alert">{failure}</p>}
      {sendError && <p role="alert">{sendError}</p>}
      {pending.temporary && (
        <p role="alert">
          Recovery storage unavailable. Keep this tab open until the send is confirmed.
        </p>
      )}
      {pending.input && !sending && (
        <div role="alert" className="failure">
          Unconfirmed {pending.input.ticketKey ? 'reply to ' + pending.input.ticketKey : 'request'}.
          Retry the original message.
          <button
            type="button"
            className="btn"
            onClick={() => {
              if (pending.input) void send(pending.input);
            }}
          >
            Retry send
          </button>
        </div>
      )}
    </>
  );
  const shared = {
    workspace,
    selection,
    workspaceKind: 'owner' as const,
    activeActor: owner,
    actionError: null,
    claiming: false,
  };
  const detailProps = {
    ...shared,
    organization,
    mode: 'live' as const,
    composer,
    onOpenLinkedTicket: openTicket,
  };
  if (page)
    return (
      <section className="live-tickets">
        {feedback}
        {active ? (
          <TicketDetail
            key={active.ticket.key}
            {...detailProps}
            variant="page"
            detail={active}
            onBackToBoard={back}
          />
        ) : (
          <>
            <p>{failure ? 'This ticket is unavailable.' : 'Loading ticket…'}</p>
            <button
              className="btn"
              onClick={() => {
                back();
              }}
            >
              Back to {rootAgent.name}’s board
            </button>
          </>
        )}
      </section>
    );
  return (
    <section className="live-tickets workspace-sheet-body">
      <div className="board-layer" inert={!!drawer}>
        {!drawer && <div>{feedback}</div>}
        <RootBoard
          {...shared}
          notice={null}
          tickets={[...tickets].sort(compareTicketOrder)}
          agents={organization.agents}
          selectedDrawerTicketId={drawer?.kind === 'preview' ? (selected?.id ?? null) : null}
          chatOpen={drawer?.kind === 'chat'}
          chatTriggerRef={trigger}
          restoreFocusTicketKey={tickets.some((t) => t.key === focus) ? focus : null}
          onFocusRestored={() => {
            setFocus(null);
          }}
          onOpenTicket={openTicket}
          onSelectTicketDrawer={(id) => {
            const ticket = tickets.find((t) => t.id === id);
            if (ticket) select({ kind: 'preview', key: ticket.key });
          }}
          onOpenChatDrawer={() => {
            select({ kind: 'chat', key: null });
          }}
          onClaimTicket={() => {}}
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
            <div className="live-ticket-tools">{feedback}</div>
            {drawer.kind === 'chat' ? (
              <RootChatPanel
                {...shared}
                mode="live"
                composer={composer}
                tickets={tickets}
                threadError={null}
                selectedTicket={selected}
                selectedDetail={active}
                detailLoading={!!key && !active}
                detailError={failure && !active ? failure : null}
                claimError={null}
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
              <button type="button" onClick={close}>
                Close preview
              </button>
            )}
          </aside>
        </dialog>
      )}
    </section>
  );
}
