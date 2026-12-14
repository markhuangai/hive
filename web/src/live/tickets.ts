import { useCallback, useRef, useState } from 'react';
import type { Ticket } from '../features/tickets/ticket';
import { z } from 'zod';
import {
  TicketActivitySchema,
  TicketKeySchema,
  TicketMessageSchema,
  TicketSchema,
} from '../features/tickets/ticket';
import { request, AccessFailure, unconfirmedWrite } from './api';

const summary = TicketSchema.refine(
  (ticket) =>
    ticket.kind === 'work' &&
    ticket.requester.kind === 'owner' &&
    (ticket.state.status === 'todo' || ticket.state.status === 'in-progress'),
);
const detail = z
  .object({
    ticket: summary,
    messages: z.array(TicketMessageSchema),
    activities: z.array(TicketActivitySchema),
  })
  .refine(
    ({ ticket, messages, activities }) =>
      messages.length === ticket.messageCount &&
      messages[0]?.id === ticket.openingMessageId &&
      messages.every((m, i) => m.ticketId === ticket.id && m.sequence === i + 1) &&
      activities.length === ticket.activityCount &&
      activities.every((a, i) => a.ticketId === ticket.id && a.sequence === i + 1),
  );
const pendingSchema = z.strictObject({
  operationId: z.uuid(),
  ticketKey: TicketKeySchema.nullable(),
  body: z.string().trim().min(1),
});
export type PendingTicket = z.infer<typeof pendingSchema>;

export async function listTickets() {
  return (await request('/api/tickets', z.object({ tickets: z.array(summary) }))).tickets;
}

export function readTicket(key: string) {
  const valid = TicketKeySchema.parse(key);
  return request(
    '/api/tickets/' + valid,
    detail.refine((d) => d.ticket.key === valid),
  );
}

function submitTicket(input: PendingTicket) {
  const { ticketKey, operationId, body } = input;
  const result = detail
    .safeExtend({ outcome: z.enum(['committed', 'replayed']), messageId: z.string() })
    .refine(
      (d) =>
        (!ticketKey || d.ticket.key === ticketKey) &&
        d.messages.some(
          (m) =>
            m.id === d.messageId &&
            m.operationId === operationId &&
            m.body === body &&
            m.actor.kind === 'owner',
        ),
    );
  return request(ticketKey ? '/api/tickets/' + ticketKey + '/messages' : '/api/tickets', result, {
    operationId,
    body,
  });
}

const inMemory = new Map<string, PendingTicket>();
function pendingKey(owner: string, company: string) {
  return 'hive.pending-ticket:' + owner + ':' + company;
}

function pendingTicket(owner: string, company: string) {
  const key = pendingKey(owner, company);
  const memory = inMemory.get(key);
  if (memory) return { input: memory, temporary: true };
  try {
    const raw = sessionStorage.getItem(key);
    return {
      input: raw === null ? null : pendingSchema.parse(JSON.parse(raw) as unknown),
      temporary: false,
    };
  } catch {
    return { input: null, temporary: true };
  }
}

function savePendingTicket(owner: string, company: string, input: PendingTicket) {
  const key = pendingKey(owner, company);
  try {
    sessionStorage.setItem(key, JSON.stringify(input));
    inMemory.delete(key);
    return false;
  } catch {
    inMemory.set(key, input);
    return true;
  }
}

export function clearPendingTicket(owner: string, company: string, operationId?: string) {
  const key = pendingKey(owner, company);
  if (operationId && pendingTicket(owner, company).input?.operationId !== operationId) return;
  inMemory.delete(key);
  try {
    sessionStorage.removeItem(key);
  } catch {
    console.warn('Hive could not clear ticket recovery storage.');
  }
}

export function useTicketDelivery(ownerId: string, companyId: string | undefined) {
  const [pending, setPending] = useState(() =>
    companyId ? pendingTicket(ownerId, companyId) : { input: null, temporary: false },
  );
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState('');
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const savedRevision = useRef(0);
  const [refreshId, setRefreshId] = useState(0);
  const refresh = useCallback(() => {
    setRefreshId((n) => n + 1);
  }, []);
  async function deliver(input: PendingTicket) {
    if (sending || !companyId) return;
    if (unconfirmedWrite()) {
      setSendError('Reconnect to resolve the earlier operation first.');
      return;
    }
    const temporary = savePendingTicket(ownerId, companyId, input);
    setPending({ input, temporary });
    setSending(true);
    setSendError('');
    try {
      const saved = await submitTicket(input);
      savedRevision.current++;
      clearPendingTicket(ownerId, companyId, input.operationId);
      setPending({ input: null, temporary });
      setTickets((previous) =>
        [...previous.filter((t) => t.id !== saved.ticket.id), saved.ticket].sort(
          (a, b) => a.number - b.number,
        ),
      );
      refresh();
      return saved;
    } catch (error) {
      if (error instanceof AccessFailure && error.code === 'unauthenticated') {
        setSendError('Sign in again to retry the original message. Reload this page to sign in.');
      } else if (error instanceof AccessFailure && !error.unconfirmed) {
        clearPendingTicket(ownerId, companyId, input.operationId);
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

  return {
    pending,
    sending,
    sendError,
    tickets,
    setTickets,
    savedRevision,
    refreshId,
    refresh,
    deliver,
  };
}
