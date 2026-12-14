import { useCallback, useEffect, useRef, useState } from 'react';
import type { Organization } from '../features/organization/reporting';
import { RootBoard } from '../features/tickets/RootBoard';
import { RootChatPanel } from '../features/tickets/RootChatPanel';
import { TicketDetail } from '../features/tickets/TicketDetail';
import {
  compareTicketOrder,
  type Ticket,
  type TicketDetail as Detail,
  type TicketKey,
} from '../features/tickets/ticket';
import type { Route } from '../routing';
import type { Workspace } from '../workspace/store';
import { AccessFailure, unconfirmedWrite } from './api';
import {
  clearPendingTicket,
  listTickets,
  pendingTicket,
  readTicket,
  savePendingTicket,
  submitTicket,
  type PendingTicket,
} from './tickets';

type Drawer = { kind: 'chat'; key: TicketKey | null } | { kind: 'preview'; key: TicketKey };
interface Props {
  workspace: Workspace;
  ownerId: string;
  organization: Organization;
  route: Route;
  navigate: (route: Route) => void;
}

const owner = { kind: 'owner' } as const;
export function RootTickets({ workspace, ownerId, organization, route, navigate }: Props) {
  const { company, rootAgent, board } = workspace;
  const selection = { board, manager: rootAgent };
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [drawer, setDrawer] = useState<Drawer | null>(null);
  const [failure, setFailure] = useState('');
  const [refreshId, setRefreshId] = useState(0);
  const [focus, setFocus] = useState<TicketKey | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const restoreChatFocus = useRef(false);
  const view = useRef(0);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [pending, setPending] = useState(() => pendingTicket(ownerId, company.id));
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState('');
  const page = route.kind === 'ticket';
  const key = page ? route.ticketKey : (drawer?.key ?? null);
  const active = detail?.ticket.key === key ? detail : null;
  const selected = active?.ticket ?? tickets.find((t) => t.key === key) ?? null;
  const refresh = useCallback(() => {
    setRefreshId((n) => n + 1);
  }, []);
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
    let current = true;
    const load = async () => {
      try {
        const [list, record] = await Promise.all([
          listTickets(),
          key !== null ? readTicket(key) : null,
        ]);
        if (!current) return;
        setTickets(list);
        setDetail(record);
        setFailure('');
      } catch (error) {
        if (current)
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
  }, [key, refreshId, route, drawer]);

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
    if (sending) return;
    if (unconfirmedWrite()) {
      setSendError('Reconnect to resolve the earlier operation first.');
      return;
    }
    const session = view.current;
    const temporary = savePendingTicket(ownerId, company.id, input);
    setPending({ input, temporary });
    setSending(true);
    setSendError('');
    try {
      const saved = await submitTicket(input);
      clearPendingTicket(ownerId, company.id, input.operationId);
      setPending({ input: null, temporary });
      const draftKey = input.ticketKey ?? 'new';
      setDrafts((previous) =>
        previous[draftKey]?.trim() === input.body ? { ...previous, [draftKey]: '' } : previous,
      );
      setTickets((previous) =>
        [...previous.filter((t) => t.id !== saved.ticket.id), saved.ticket].sort(
          (a, b) => a.number - b.number,
        ),
      );
      if (session === view.current) {
        setDetail(saved);
        if (!input.ticketKey && drawer?.kind === 'chat')
          select({ kind: 'chat', key: saved.ticket.key });
      }
      refresh();
    } catch (error) {
      if (error instanceof AccessFailure && !error.unconfirmed) {
        clearPendingTicket(ownerId, company.id, input.operationId);
        setPending({ input: null, temporary });
        setSendError(
          error.code === 'operation-id-conflict'
            ? 'The operation was already used. Check the conversation before sending again.'
            : 'Hive rejected this message. Check your access and message size.',
        );
      }
    } finally {
      setSending(false);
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
        <>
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
        </>
      )}
    </section>
  );
}
