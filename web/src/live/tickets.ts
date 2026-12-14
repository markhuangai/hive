import { z } from 'zod';
import {
  TicketActivitySchema,
  TicketKeySchema,
  TicketMessageSchema,
  TicketSchema,
} from '../features/tickets/ticket';
import { request } from './api';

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

export function submitTicket(input: PendingTicket) {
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

export function pendingTicket(owner: string, company: string) {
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

export function savePendingTicket(owner: string, company: string, input: PendingTicket) {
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
