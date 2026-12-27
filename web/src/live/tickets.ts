import { useCallback, useRef, useState } from 'react';
import type { Ticket, TicketDetail, TicketKey } from '../features/tickets/ticket';
import { z } from 'zod';
import {
  AssistanceRequestSchema,
  DeliveredAnswerSchema,
  ActorSchema,
  TicketRevisionSchema,
  ReviewDecisionInputSchema,
  StartReviewInputSchema,
  TicketActivitySchema,
  TicketBlockerSchema,
  TicketClarificationSchema,
  TicketKeySchema,
  TicketOriginSchema,
  ChildApprovedWorkSchema,
  TicketMessageSchema,
  TicketSchema,
  WorkProgressSchema,
} from '../features/tickets/ticket';
import { ActivityIdSchema } from '../features/tickets/handoffs';
import { request, AccessFailure, unconfirmedWrite } from './api';
import { Readiness } from './start';

const summary = TicketSchema;
const detail = z
  .object({
    ticket: summary,
    replyLocked: z.boolean().exactOptional(),
    progress: WorkProgressSchema.exactOptional(),
    readiness: Readiness.nullish(),
    assistanceRequests: z.array(AssistanceRequestSchema),
    deliveries: z.array(DeliveredAnswerSchema),
    revisions: z.array(TicketRevisionSchema),
    publicReview: z
      .object({
        revisionNumber: z.number(),
        reviewStatus: TicketRevisionSchema.shape.reviewStatus,
        reviewer: ActorSchema,
        submittedAt: z.iso.datetime(),
        queuePosition: z.number().exactOptional(),
      })
      .exactOptional(),
    blockers: z.array(TicketBlockerSchema),
    clarifications: z.array(TicketClarificationSchema),
    parent: TicketSchema.exactOptional(),
    requiredChildKeys: z.array(TicketKeySchema).exactOptional(),
    children: z.array(
      z.object({
        ticket: TicketSchema,
        origin: TicketOriginSchema,
        changesRequested: z.boolean().exactOptional(),
        approvedWork: ChildApprovedWorkSchema.exactOptional(),
      }),
    ),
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
const pendingSchema = z
  .strictObject({
    operationId: z.uuid(),
    ticketKey: TicketKeySchema.nullable(),
    body: z.string().trim().min(1),
    clarificationId: TicketClarificationSchema.shape.id.optional(),
  })
  .refine((input) => !input.clarificationId || input.ticketKey !== null);
export type PendingTicket = z.infer<typeof pendingSchema>;

export async function listTickets(boardId?: string) {
  return (
    await request(
      boardId ? '/api/tickets/board/' + encodeURIComponent(boardId) : '/api/tickets',
      z.object({ tickets: z.array(summary) }),
    )
  ).tickets;
}

export function readTicket(key: string) {
  const valid = TicketKeySchema.parse(key);
  return request(
    '/api/tickets/' + valid,
    detail.refine((d) => d.ticket.key === valid),
  );
}

function submitTicket(input: PendingTicket) {
  const { ticketKey, operationId, body, clarificationId } = input;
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
  if (ticketKey && clarificationId)
    return request(
      '/api/tickets/' + ticketKey + '/clarification_answer',
      result
        .safeExtend({ clarificationId: z.literal(clarificationId) })
        .refine((value) =>
          value.clarifications.some(
            (c) =>
              c.id === clarificationId &&
              c.status === 'resolved' &&
              c.resolution?.sourceMessageId === value.messageId,
          ),
        ),
      { operationId, clarificationId, body },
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
    if (!operationId)
      for (const entry of Object.keys(sessionStorage))
        if (entry.startsWith('hive.review:' + company + ':')) sessionStorage.removeItem(entry);
    sessionStorage.removeItem(key);
  } catch {
    console.warn('Hive could not clear ticket recovery storage.');
  }
}

export function useTicketDelivery(ownerId: string, companyId: string | undefined) {
  const [pending, setPending] = useState(() =>
    companyId ? pendingTicket(ownerId, companyId) : { input: null, temporary: false },
  );
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState('');
  const [tickets, setTickets] = useState<Ticket[]>([]);
  // Board changes remount RootTickets. Keep the return target with the ticket list.
  const [focus, setFocus] = useState<TicketKey | null>(null);
  const savedRevision = useRef(0);
  const [refreshId, setRefreshId] = useState(0);
  const refresh = useCallback(() => {
    setRefreshId((n) => n + 1);
  }, []);
  function refreshAfterSave() {
    savedRevision.current++;
    refresh();
  }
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
      clearPendingTicket(ownerId, companyId, input.operationId);
      setPending({ input: null, temporary });
      setTickets((previous) =>
        [...previous.filter((t) => t.id !== saved.ticket.id), saved.ticket].sort(
          (a, b) => a.number - b.number,
        ),
      );
      refreshAfterSave();
      return saved;
    } catch (error) {
      if (error instanceof AccessFailure && error.code === 'unauthenticated') {
        setSendError('Sign in again to retry the original message. Reload this page to sign in.');
      } else if (error instanceof AccessFailure && !error.unconfirmed) {
        clearPendingTicket(ownerId, companyId, input.operationId);
        setPending({ input: null, temporary });
        setSendError(
          error.code === 'ticket-work-active'
            ? 'Work is in progress. Refresh the ticket to see its status.'
            : error.code === 'operation-id-conflict'
              ? 'The operation was already used. Check the conversation before sending again.'
              : input.clarificationId
                ? 'Hive could not accept that answer. Refresh and check whether the question is still open.'
                : 'Hive rejected this message. Check your access and message size.',
        );
      }
    } finally {
      setSending(false);
    }
  }

  return {
    drafts,
    setDrafts,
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
  };
}

// A retry returns the original operation receipt alongside the latest ticket.
const reviewReceipt = detail.safeExtend({ executionAttemptId: ActivityIdSchema.exactOptional() });
const reviewInput = z.union([StartReviewInputSchema, ReviewDecisionInputSchema]);
type ReviewInput = z.infer<typeof reviewInput>;
export function useReview(
  company: string,
  key: string | null,
  refresh: (saved?: TicketDetail) => void,
) {
  const storage = 'hive.review:' + company + ':' + (key ?? '');
  const [failure, setFailure] = useState<{ storage: string; message: string }>();
  const [running, setRunning] = useState<string[]>([]);
  const busy = running.includes(storage);
  const [startedAttempt, setStartedAttempt] = useState<string>();
  function load() {
    try {
      const raw = sessionStorage.getItem(storage);
      return raw ? reviewInput.parse(JSON.parse(raw) as unknown) : null;
    } catch {
      return null;
    }
  }
  async function save(
    input: ReviewInput | null,
  ): Promise<import('../features/tickets/ReviewControls').LiveResult> {
    function reject(message: string) {
      setFailure({ storage, message });
      return { status: 'error' } as const;
    }
    if (!input || !key) return reject('Open the ticket to review it.');
    if (busy) return reject('Review already in progress.');
    const pending = load();
    if (pending && pending.operationId !== input.operationId)
      return reject('Retry the unconfirmed review first.');
    setRunning((keys) => [...keys, storage]);
    setFailure(undefined);
    function clear() {
      if (load()?.operationId === input?.operationId) sessionStorage.removeItem(storage);
    }
    try {
      sessionStorage.setItem(storage, JSON.stringify(input));
      const { operationId, expectedRevisionId, expectedRevisionNumber } = input;
      const body = {
        operationId: operationId.replace(/^op-/, ''),
        expectedRevisionId,
        expectedRevisionNumber,
        ...('decision' in input
          ? {
              decision: input.decision,
              feedback: input.feedback,
              expectedReviewAttemptId: input.expectedReviewAttemptId,
            }
          : {}),
      };
      const saved = await request(
        '/api/tickets/' + key + ('decision' in input ? '/review_decide' : '/review_start'),
        reviewReceipt.refine((d) => d.ticket.key === key && d.ticket.id === input.ticketId),
        body,
      );
      clear();
      if (!('decision' in input)) setStartedAttempt(saved.executionAttemptId);
      refresh(saved);
      return { status: 'saved' };
    } catch (error) {
      if (error instanceof AccessFailure) {
        if (!error.unconfirmed) {
          clear();
          refresh();
        }
        return reject(
          error.code === 'stale-revision'
            ? 'Another session changed this review (stale-revision). The ticket has been refreshed.'
            : error.code,
        );
      }
      return reject('Review recovery storage unavailable.');
    } finally {
      setRunning((keys) => keys.filter((entry) => entry !== storage));
    }
  }
  return {
    busy,
    startedAttempt,
    pending: busy ? null : load(),
    save,
    error: failure?.storage === storage ? failure.message : null,
  };
}
