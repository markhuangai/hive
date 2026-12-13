import type { IDBPTransaction } from 'idb';
import { z } from 'zod';
import { type Agent } from '../features/agents/agent';
import type { Organization } from '../features/organization/reporting';
import { type Board } from '../features/tickets/board';
import {
  AdvanceClarificationInputSchema,
  AssistanceRequestSchema,
  buildAgentWorklist,
  compareWorklistOrder,
  CreateClarificationInputSchema,
  DeliveredAnswerSchema,
  directReviewerForAgent,
  DispatchAssistanceInputSchema,
  EvidenceItemSchema,
  findUpstreamBriefRespondent,
  formatTicketKey,
  isValidEvidenceUrl,
  newActivityId,
  newAssistanceRequestId,
  newBlockerId,
  newClarificationId,
  newDeliveryId,
  newEvidenceId,
  newMessageId,
  newRevisionId,
  newTicketId,
  QuestionRequestInputSchema,
  RecordedOperationSchema,
  ResolveClarificationInputSchema,
  resolveQuestionRoute,
  ReviewDecisionInputSchema,
  StartReviewInputSchema,
  SubmitTicketInputSchema,
  TicketActivitySchema,
  TicketBlockerSchema,
  TicketClarificationSchema,
  TicketCounterSchema,
  TicketMessageSchema,
  TicketRevisionSchema,
  TicketSchema,
  type Actor,
  type AdvanceClarificationInput,
  type AssistanceRequest,
  type BlockerId,
  type ClarificationId,
  type CreateClarificationInput,
  type DeliveredAnswer,
  type DeliveryId,
  type DispatchAssistanceInput,
  type EvidenceItem,
  type QuestionRequestInput,
  type RecordedOperation,
  type ResolveClarificationInput,
  type ReviewDecisionInput,
  type ReviewInbox,
  type ReviewInboxItem,
  type StartReviewInput,
  type SubmitTicketInput,
  type Ticket,
  type TicketActivity,
  type TicketBlocker,
  type TicketClarification,
  type TicketId,
  type TicketKey,
  type TicketMessage,
  type TicketRevision,
  type WorklistItem,
} from '../features/tickets/ticket';
import type {
  HiveDatabase,
  ORGANIZATION_EDIT_STORES,
  TICKET_ACTION_STORES,
  TICKET_HANDOFF_STORES,
  TICKET_LIST_STORES,
  TICKET_MESSAGE_STORES,
} from './database';
import type { DiagnosticFields, StorageOperation } from './diagnostics';

export type HandoffTx = IDBPTransaction<HiveDatabase, typeof TICKET_HANDOFF_STORES, 'readwrite'>;
export type OrgEditTx = IDBPTransaction<HiveDatabase, typeof ORGANIZATION_EDIT_STORES, 'readwrite'>;
export type ListReadTx = IDBPTransaction<HiveDatabase, typeof TICKET_LIST_STORES>;

export interface StorageFailureLike {
  operation: StorageOperation;
  errorType: string;
}

export type SubmitField =
  'result' | 'evidence' | 'evidence-url' | 'evidence-label' | 'evidence-note';

export type SubmitTicketResult =
  | { status: 'submitted'; ticket: Ticket; revision: TicketRevision; activity: TicketActivity }
  | { status: 'replayed'; ticket: Ticket; revision: TicketRevision; activity: TicketActivity }
  | { status: 'rejected'; reason: 'missing-fields'; fields: SubmitField[] }
  | {
      status: 'rejected';
      reason:
        | 'invalid-input'
        | 'workspace-not-set-up'
        | 'operation-id-conflict'
        | 'ticket-not-found'
        | 'claim-required'
        | 'stale-ticket';
    }
  | { status: 'failed'; failure: StorageFailureLike };

export type StartReviewResult =
  | { status: 'review-started'; ticket: Ticket; revision: TicketRevision; activity: TicketActivity }
  | { status: 'replayed'; ticket: Ticket; revision: TicketRevision; activity: TicketActivity }
  | {
      status: 'rejected';
      reason: 'active-slot-occupied';
      activeTicketId: TicketId;
      activeTicketKey: TicketKey;
    }
  | {
      status: 'rejected';
      reason: 'not-oldest-eligible-ticket';
      eligibleTicketId: TicketId;
      eligibleTicketKey: TicketKey;
    }
  | {
      status: 'rejected';
      reason:
        | 'invalid-input'
        | 'workspace-not-set-up'
        | 'operation-id-conflict'
        | 'ticket-not-found'
        | 'not-in-review'
        | 'wrong-reviewer'
        | 'stale-revision'
        | 'review-already-active';
    }
  | { status: 'failed'; failure: StorageFailureLike };

export type ReviewDecisionResult =
  | {
      status: 'approved';
      ticket: Ticket;
      revision: TicketRevision;
      activity: TicketActivity;
      delivery?: DeliveredAnswer;
      originTicket?: Ticket;
    }
  | {
      status: 'changes-requested';
      ticket: Ticket;
      revision: TicketRevision;
      activity: TicketActivity;
      delivery?: DeliveredAnswer;
      originTicket?: Ticket;
    }
  | {
      status: 'replayed';
      ticket: Ticket;
      revision: TicketRevision;
      activity: TicketActivity;
      delivery?: DeliveredAnswer;
      originTicket?: Ticket;
    }
  | {
      status: 'rejected';
      reason:
        | 'invalid-input'
        | 'workspace-not-set-up'
        | 'operation-id-conflict'
        | 'ticket-not-found'
        | 'not-in-review'
        | 'wrong-reviewer'
        | 'review-claim-required'
        | 'stale-revision'
        | 'feedback-required'
        | 'already-decided';
    }
  | { status: 'failed'; failure: StorageFailureLike };

export type ListReviewsResult =
  | { status: 'loaded'; inbox: ReviewInbox }
  | { status: 'setup-required' }
  | { status: 'failed'; failure: StorageFailureLike };

export type QuestionRequestResult =
  | {
      status: 'requested';
      originTicket: Ticket;
      assistanceRequest: AssistanceRequest;
      questionTicket?: Ticket;
      blocker?: TicketBlocker;
    }
  | {
      status: 'dispatched';
      originTicket: Ticket;
      assistanceRequest: AssistanceRequest;
      questionTicket?: Ticket;
      blocker?: TicketBlocker;
    }
  | {
      status: 'replayed';
      originTicket: Ticket;
      assistanceRequest: AssistanceRequest;
      questionTicket?: Ticket;
      blocker?: TicketBlocker;
    }
  | {
      status: 'rejected';
      reason:
        | 'invalid-input'
        | 'workspace-not-set-up'
        | 'operation-id-conflict'
        | 'ticket-not-found'
        | 'question-empty'
        | 'claim-required'
        | 'self-target'
        | 'unsupported-route';
    }
  | { status: 'failed'; failure: StorageFailureLike };

export type DispatchAssistanceResult =
  | {
      status: 'dispatched';
      originTicket: Ticket;
      assistanceRequest: AssistanceRequest;
      questionTicket: Ticket;
      blocker?: TicketBlocker;
    }
  | {
      status: 'replayed';
      originTicket: Ticket;
      assistanceRequest: AssistanceRequest;
      questionTicket: Ticket;
      blocker?: TicketBlocker;
    }
  | {
      status: 'rejected';
      reason:
        | 'invalid-input'
        | 'workspace-not-set-up'
        | 'operation-id-conflict'
        | 'request-not-found'
        | 'not-routing-manager'
        | 'reporting-line-changed'
        | 'unsupported-route'
        | 'already-dispatched';
    }
  | { status: 'failed'; failure: StorageFailureLike };

export type ClarificationActionResult =
  | {
      status: 'created';
      ticket: Ticket;
      clarification: TicketClarification;
      blocker?: TicketBlocker;
      ownerThread?: Ticket;
    }
  | {
      status: 'forwarded';
      ticket: Ticket;
      clarification: TicketClarification;
      blocker?: TicketBlocker;
      ownerThread?: Ticket;
    }
  | {
      status: 'escalated';
      ticket: Ticket;
      clarification: TicketClarification;
      blocker?: TicketBlocker;
      ownerThread?: Ticket;
    }
  | {
      status: 'resolved';
      ticket: Ticket;
      clarification: TicketClarification;
      blocker?: TicketBlocker;
      ownerThread?: Ticket;
    }
  | {
      status: 'replayed';
      ticket: Ticket;
      clarification: TicketClarification;
      blocker?: TicketBlocker;
      ownerThread?: Ticket;
    }
  | {
      status: 'rejected';
      reason:
        | 'invalid-input'
        | 'workspace-not-set-up'
        | 'operation-id-conflict'
        | 'ticket-not-found'
        | 'clarification-not-found'
        | 'question-empty'
        | 'decision-empty'
        | 'claim-required'
        | 'no-respondent'
        | 'wrong-respondent'
        | 'invalid-hop'
        | 'skip-to-owner-not-allowed'
        | 'owner-reply-required'
        | 'already-resolved';
    }
  | { status: 'failed'; failure: StorageFailureLike };

export class HandoffStoredDataError extends Error {
  override name = 'InvalidStoredData';
}

export function parseStrict<T>(schema: z.ZodType<T>, value: unknown, label: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new HandoffStoredDataError(`Stored ${label} record is invalid`);
  }
  return parsed.data;
}

export function sameActor(left: Actor | undefined, right: Actor | undefined): boolean {
  if (!left || !right || left.kind !== right.kind) return false;
  return left.kind === 'owner' || (right.kind === 'agent' && left.agentId === right.agentId);
}

export function boardForAgent(organization: Organization, agent: Agent): Board {
  const ownerId = agent.kind === 'manager' ? agent.id : agent.managerId;
  const board = organization.boards.find((item) => item.ownerAgentId === ownerId);
  if (!board) throw new HandoffStoredDataError('Missing board for agent');
  return board;
}

export function canReadPrivateQuestionRevisions(
  actor: Actor | undefined,
  ticket: Ticket,
  organization: Organization,
): boolean {
  if (ticket.kind !== 'question') return true;
  if (!actor) return false;
  const assignee = organization.agents.find((agent) => agent.id === ticket.assigneeAgentId);
  const currentReviewer = assignee ? directReviewerForAgent(assignee) : undefined;
  if (currentReviewer && sameActor(actor, currentReviewer)) return true;
  if (sameActor(actor, ticket.requester)) return false;
  return actor.kind === 'agent' && actor.agentId === ticket.assigneeAgentId;
}

export function computeQueuePositions(
  reviewer: Actor,
  organization: Organization,
  allCompanyTickets: readonly Ticket[],
): Map<TicketId, { position: number; blockedAheadBy?: TicketKey }> {
  const result = new Map<TicketId, { position: number; blockedAheadBy?: TicketKey }>();
  if (reviewer.kind === 'owner') {
    const ownerQueued = allCompanyTickets
      .filter(
        (ticket) =>
          ticket.state.status === 'in-review' &&
          ticket.state.reviewPhase === 'queued' &&
          ticket.state.reviewer.kind === 'owner',
      )
      .map((ticket) => ({
        kind: 'review' as const,
        ticket,
        readyAt:
          ticket.state.status === 'in-review' ? ticket.state.submittedAt : ticket.originalReadyAt,
      }))
      .sort(compareWorklistOrder);
    const first = ownerQueued[0];
    ownerQueued.forEach((item, index) => {
      result.set(item.ticket.id, {
        position: index + 1,
        ...(index > 0 && first ? { blockedAheadBy: first.ticket.key } : {}),
      });
    });
    return result;
  }
  const manager = organization.agents.find((agent) => agent.id === reviewer.agentId);
  if (!manager) return result;
  const board = boardForAgent(organization, manager);
  const worklist = buildAgentWorklist(manager, allCompanyTickets, board.id);
  const first = worklist[0];
  worklist.forEach((item, index) => {
    if (item.kind === 'review') {
      result.set(item.ticket.id, {
        position: index + 1,
        ...(index > 0 && first ? { blockedAheadBy: first.ticket.key } : {}),
      });
    }
  });
  return result;
}

export function computeQueuePosition(
  reviewer: Actor,
  targetTicketId: TicketId,
  organization: Organization,
  allCompanyTickets: readonly Ticket[],
): { position?: number; blockedAheadBy?: TicketKey } {
  return computeQueuePositions(reviewer, organization, allCompanyTickets).get(targetTicketId) ?? {};
}

export function resolveWaitingNextActor(
  ticket: Ticket,
  openBlockers: readonly TicketBlocker[],
  ticketsById: ReadonlyMap<TicketId, Ticket>,
  clarificationsById: ReadonlyMap<ClarificationId, TicketClarification>,
): Actor {
  const ordered = openBlockers.toSorted(
    (left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt),
  );
  const first = ordered[0];
  if (!first) {
    return ticket.escalationLink
      ? { kind: 'owner' }
      : { kind: 'agent', agentId: ticket.assigneeAgentId };
  }
  if (first.kind === 'question') {
    if (first.questionTicketId) {
      const question = ticketsById.get(first.questionTicketId);
      if (question) return question.nextActor;
    }
    return { kind: 'agent', agentId: first.routingManagerId };
  }
  const clarification = clarificationsById.get(first.clarificationId);
  return clarification?.currentRespondent ?? { kind: 'agent', agentId: ticket.assigneeAgentId };
}

export async function syncWaitingParentsForQuestion(
  tx: IDBPTransaction<
    HiveDatabase,
    | typeof TICKET_HANDOFF_STORES
    | typeof ORGANIZATION_EDIT_STORES
    | typeof TICKET_ACTION_STORES
    | typeof TICKET_MESSAGE_STORES,
    'readwrite'
  >,
  questionTicket: Ticket,
  writes: Promise<unknown>[],
) {
  const allBlockers = parseStrict(
    z.array(TicketBlockerSchema),
    await tx.objectStore('ticketBlockers').getAll(),
    'ticket blockers',
  );
  const hasMatching = allBlockers.some(
    (blocker) =>
      blocker.kind === 'question' &&
      blocker.status === 'open' &&
      blocker.questionTicketId === questionTicket.id,
  );
  if (!hasMatching) return;
  const [allTicketsRaw, allClarificationsRaw] = await Promise.all([
    tx.objectStore('tickets').getAll(),
    tx.objectStore('ticketClarifications').getAll(),
  ]);
  const ticketsById = new Map(
    parseStrict(z.array(TicketSchema), allTicketsRaw, 'tickets').map((t) => [t.id, t]),
  );
  ticketsById.set(questionTicket.id, questionTicket);
  const clarificationsById = new Map(
    parseStrict(z.array(TicketClarificationSchema), allClarificationsRaw, 'clarifications').map(
      (c) => [c.id, c],
    ),
  );
  const queue: Ticket[] = [questionTicket];
  const visited = new Set<TicketId>([questionTicket.id]);
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current) break;
    const matching = allBlockers.filter(
      (blocker) =>
        blocker.kind === 'question' &&
        blocker.status === 'open' &&
        blocker.questionTicketId === current.id,
    );
    for (const blocker of matching) {
      const parent = ticketsById.get(blocker.ticketId);
      if (!parent || parent.state.status !== 'waiting' || visited.has(parent.id)) continue;
      visited.add(parent.id);
      const parentOpen = allBlockers.filter(
        (item) => item.ticketId === parent.id && item.status === 'open',
      );
      const nextActor = resolveWaitingNextActor(
        parent,
        parentOpen,
        ticketsById,
        clarificationsById,
      );
      if (!sameActor(parent.nextActor, nextActor)) {
        const updatedParent: Ticket = { ...parent, nextActor, updatedAt: current.updatedAt };
        ticketsById.set(parent.id, updatedParent);
        writes.push(tx.objectStore('tickets').put(updatedParent));
        queue.push(updatedParent);
      }
    }
  }
}

export async function rerouteReviewsOnOrgEdit(
  tx: OrgEditTx,
  previousOrg: Organization,
  nextOrg: Organization,
  editedAgent: Agent,
  actor: Actor,
  operationId: string,
  fields: DiagnosticFields,
): Promise<Promise<unknown>[]> {
  const previousAgent = previousOrg.agents.find((agent) => agent.id === editedAgent.id);
  if (!previousAgent || previousAgent.managerId === editedAgent.managerId) return [];
  const newReviewer = directReviewerForAgent(editedAgent);
  const newBoard = boardForAgent(nextOrg, editedAgent);
  const [allTicketsRaw, allRequestsRaw, allBlockersRaw, allClarificationsRaw] = await Promise.all([
    tx.objectStore('tickets').getAll(),
    tx.objectStore('assistanceRequests').getAll(),
    tx.objectStore('ticketBlockers').getAll(),
    tx.objectStore('ticketClarifications').getAll(),
  ]);
  const allTickets = parseStrict(z.array(TicketSchema), allTicketsRaw, 'tickets');
  const ticketsById = new Map(allTickets.map((t) => [t.id, t]));
  const allRequests = parseStrict(
    z.array(AssistanceRequestSchema),
    allRequestsRaw,
    'assistance requests',
  );
  const allBlockers = parseStrict(z.array(TicketBlockerSchema), allBlockersRaw, 'ticket blockers');
  const blockersById = new Map(allBlockers.map((b) => [b.id, b]));
  const clarificationsById = new Map(
    parseStrict(z.array(TicketClarificationSchema), allClarificationsRaw, 'clarifications').map(
      (c) => [c.id, c],
    ),
  );

  const affectedReviews = allTickets.filter(
    (ticket) =>
      ticket.companyId === nextOrg.companyId &&
      ticket.assigneeAgentId === editedAgent.id &&
      (ticket.state.status === 'in-review' ||
        (ticket.state.status === 'waiting' && ticket.state.resumeTo === 'in-review')),
  );
  const affectedTodoQuestions =
    editedAgent.kind === 'sme'
      ? allTickets.filter(
          (ticket) =>
            ticket.companyId === nextOrg.companyId &&
            ticket.kind === 'question' &&
            ticket.state.status === 'todo' &&
            ticket.assigneeAgentId === editedAgent.id &&
            ticket.boardId !== newBoard.id,
        )
      : [];
  const affectedRequests = allRequests.filter(
    (req) => req.companyId === nextOrg.companyId && req.status === 'pending-dispatch',
  );
  if (!affectedReviews.length && !affectedTodoQuestions.length && !affectedRequests.length)
    return [];

  const writes: Promise<unknown>[] = [];
  const reroutedIds: TicketId[] = [];
  const at = new Date().toISOString();
  const parsedOpId = z.string().trim().min(1).parse(operationId) as TicketActivity['operationId'];

  for (const ticket of affectedTodoQuestions) {
    const movedQuestion: Ticket = {
      ...ticket,
      boardId: newBoard.id,
      updatedAt: at,
    };
    ticketsById.set(movedQuestion.id, movedQuestion);
    writes.push(tx.objectStore('tickets').put(movedQuestion));
  }

  for (const ticket of affectedReviews) {
    const revisionId =
      ticket.state.status === 'in-review'
        ? ticket.state.revisionId
        : ticket.state.status === 'waiting'
          ? ticket.state.pausedRevisionId
          : undefined;
    if (!revisionId) continue;
    const rawRev = await tx.objectStore('ticketRevisions').get(revisionId);
    if (!rawRev) throw new HandoffStoredDataError('Missing open review revision');
    const revision = parseStrict(TicketRevisionSchema, rawRev, 'ticket revision');
    const previousReviewer = revision.reviewer;
    const paused = ticket.state.status === 'waiting';
    const nextRevision: TicketRevision = {
      id: revision.id,
      ticketId: revision.ticketId,
      revision: revision.revision,
      kind: revision.kind,
      submittedByAgentId: revision.submittedByAgentId,
      submittedAt: revision.submittedAt,
      executionAttemptId: revision.executionAttemptId,
      result: revision.result,
      evidence: revision.evidence,
      reviewer: newReviewer,
      reviewStatus: paused ? 'paused' : 'queued',
      operationId: revision.operationId,
      ...(revision.decision ? { decision: revision.decision } : {}),
    };
    const nextTicket: Ticket =
      ticket.state.status === 'in-review'
        ? {
            ...ticket,
            boardId: editedAgent.kind === 'sme' ? newBoard.id : ticket.boardId,
            state: {
              status: 'in-review',
              revisionId: revision.id,
              revisionNumber: revision.revision,
              submittedAt: ticket.state.submittedAt,
              reviewer: newReviewer,
              reviewPhase: 'queued',
            },
            nextActor: newReviewer,
            activityCount: ticket.activityCount + 1,
            updatedAt: at,
          }
        : {
            ...ticket,
            activityCount: ticket.activityCount + 1,
            updatedAt: at,
          };
    const activity: TicketActivity = {
      id: newActivityId(),
      ticketId: ticket.id,
      sequence: nextTicket.activityCount,
      at,
      operationId: parsedOpId,
      kind: 'ticket-review-rerouted',
      actor,
      revisionId: revision.id,
      revisionNumber: revision.revision,
      previousReviewer,
      newReviewer,
      paused,
    };
    reroutedIds.push(ticket.id);
    ticketsById.set(nextTicket.id, nextTicket);
    writes.push(tx.objectStore('ticketRevisions').put(nextRevision));
    writes.push(tx.objectStore('tickets').put(nextTicket));
    writes.push(tx.objectStore('ticketActivities').add(activity));
    if (nextTicket.kind === 'question' && !paused) {
      await syncWaitingParentsForQuestion(tx, nextTicket, writes);
    }
  }

  for (const request of affectedRequests) {
    const requester = nextOrg.agents.find((agent) => agent.id === request.requesterAgentId);
    const target = nextOrg.agents.find((agent) => agent.id === request.targetAgentId);
    const route =
      requester && target
        ? resolveQuestionRoute(nextOrg, requester.id, target.id)
        : ({ supported: false, reason: 'unsupported-route' } as const);
    const originTicket = ticketsById.get(request.originTicketId);
    const existingBlocker = request.blockerId ? blockersById.get(request.blockerId) : undefined;

    if (route.supported && route.routeKind === 'sme-via-manager') {
      const updatedRequest: AssistanceRequest = {
        ...request,
        routingManagerId: route.routingManagerId,
        receivingManagerId: route.receivingManagerId,
        receivingBoardId: route.receivingBoardId,
      };
      writes.push(tx.objectStore('assistanceRequests').put(updatedRequest));
      if (
        existingBlocker &&
        existingBlocker.kind === 'question' &&
        existingBlocker.status === 'open'
      ) {
        const updatedBlocker: TicketBlocker = {
          ...existingBlocker,
          routingManagerId: route.routingManagerId,
          receivingManagerId: route.receivingManagerId,
        };
        blockersById.set(updatedBlocker.id, updatedBlocker);
        writes.push(tx.objectStore('ticketBlockers').put(updatedBlocker));
      }
      if (originTicket && originTicket.state.status === 'waiting') {
        const openBlockers = [...blockersById.values()].filter(
          (b) => b.ticketId === originTicket.id && b.status === 'open',
        );
        const nextActor = resolveWaitingNextActor(
          originTicket,
          openBlockers,
          ticketsById,
          clarificationsById,
        );
        if (!sameActor(originTicket.nextActor, nextActor)) {
          const updatedOrigin: Ticket = { ...originTicket, nextActor, updatedAt: at };
          ticketsById.set(updatedOrigin.id, updatedOrigin);
          writes.push(tx.objectStore('tickets').put(updatedOrigin));
          if (updatedOrigin.kind === 'question') {
            await syncWaitingParentsForQuestion(tx, updatedOrigin, writes);
          }
        }
      }
      continue;
    }

    // Cancel un-dispatched request whose route is no longer valid so the origin ticket cannot be stranded.
    const cancelledRequest: AssistanceRequest = {
      ...request,
      status: 'cancelled',
    };
    writes.push(tx.objectStore('assistanceRequests').put(cancelledRequest));
    if (
      existingBlocker &&
      existingBlocker.kind === 'question' &&
      existingBlocker.status === 'open'
    ) {
      const resolvedBlocker: TicketBlocker = {
        ...existingBlocker,
        status: 'resolved',
        resolvedAt: at,
        resolvedBy: actor,
      };
      blockersById.set(resolvedBlocker.id, resolvedBlocker);
      writes.push(tx.objectStore('ticketBlockers').put(resolvedBlocker));
    }
    if (originTicket && originTicket.state.status === 'waiting') {
      const remainingOpen = [...blockersById.values()].filter(
        (b) => b.ticketId === originTicket.id && b.status === 'open',
      );
      let nextOriginState: Ticket['state'] = originTicket.state;
      let nextOriginBoardId = originTicket.boardId;
      let nextOriginActor = originTicket.nextActor;
      if (remainingOpen.length === 0 && !originTicket.escalationLink) {
        const originAssignee = nextOrg.agents.find(
          (agent) => agent.id === originTicket.assigneeAgentId,
        );
        if (originTicket.state.resumeTo === 'todo') {
          nextOriginState = { status: 'todo' };
          nextOriginActor = { kind: 'agent', agentId: originTicket.assigneeAgentId };
          if (originAssignee && originAssignee.kind === 'sme') {
            nextOriginBoardId = boardForAgent(nextOrg, originAssignee).id;
          }
        } else {
          const pausedId = originTicket.state.pausedRevisionId;
          if (!pausedId) throw new HandoffStoredDataError('Missing paused revision');
          const rawPaused = await tx.objectStore('ticketRevisions').get(pausedId);
          const pausedRev = parseStrict(TicketRevisionSchema, rawPaused, 'paused revision');
          if (!originAssignee) throw new HandoffStoredDataError('Missing origin assignee');
          const originReviewer = directReviewerForAgent(originAssignee);
          const resumedRevision: TicketRevision = {
            id: pausedRev.id,
            ticketId: pausedRev.ticketId,
            revision: pausedRev.revision,
            kind: pausedRev.kind,
            submittedByAgentId: pausedRev.submittedByAgentId,
            submittedAt: pausedRev.submittedAt,
            executionAttemptId: pausedRev.executionAttemptId,
            result: pausedRev.result,
            evidence: pausedRev.evidence,
            reviewer: originReviewer,
            reviewStatus: 'queued',
            operationId: pausedRev.operationId,
            ...(pausedRev.decision ? { decision: pausedRev.decision } : {}),
          };
          writes.push(tx.objectStore('ticketRevisions').put(resumedRevision));
          nextOriginState = {
            status: 'in-review',
            revisionId: pausedRev.id,
            revisionNumber: pausedRev.revision,
            submittedAt: pausedRev.submittedAt,
            reviewer: originReviewer,
            reviewPhase: 'queued',
          };
          nextOriginActor = originReviewer;
        }
      } else if (remainingOpen.length > 0) {
        nextOriginActor = resolveWaitingNextActor(
          originTicket,
          remainingOpen,
          ticketsById,
          clarificationsById,
        );
      }
      const updatedOrigin: Ticket = {
        ...originTicket,
        boardId: nextOriginBoardId,
        state: nextOriginState,
        nextActor: nextOriginActor,
        updatedAt: at,
      };
      ticketsById.set(updatedOrigin.id, updatedOrigin);
      writes.push(tx.objectStore('tickets').put(updatedOrigin));
      if (updatedOrigin.kind === 'question') {
        await syncWaitingParentsForQuestion(tx, updatedOrigin, writes);
      }
    }
  }

  fields.reroutedReviewCount = reroutedIds.length;
  fields.reroutedReviewTicketIds = reroutedIds;
  fields.reviewer = newReviewer;
  fields.previousReviewer = directReviewerForAgent(previousAgent);
  return writes;
}

export async function submitRevisionTx(
  tx: HandoffTx,
  organization: Organization,
  input: SubmitTicketInput,
  fields: DiagnosticFields,
): Promise<SubmitTicketResult> {
  fields.stage = 'read';
  fields.executionAttemptId = input.expectedExecutionAttemptId;
  const previous = await tx.objectStore('operations').get(input.operationId);
  if (previous !== undefined) {
    const receipt = parseStrict(RecordedOperationSchema, previous, 'operation');
    if (
      receipt.kind !== 'ticket.submit' ||
      receipt.ticketId !== input.ticketId ||
      JSON.stringify(receipt.request) !== JSON.stringify(input)
    ) {
      return { status: 'rejected', reason: 'operation-id-conflict' };
    }
    const [rawTicket, rawRev, rawAct] = await Promise.all([
      tx.objectStore('tickets').get(receipt.ticketId),
      tx.objectStore('ticketRevisions').get(receipt.revisionId),
      tx.objectStore('ticketActivities').get(receipt.activityId),
    ]);
    const ticket = parseStrict(TicketSchema, rawTicket, 'ticket');
    const revision = parseStrict(TicketRevisionSchema, rawRev, 'ticket revision');
    const activity = parseStrict(TicketActivitySchema, rawAct, 'activity');
    if (
      ticket.kind === 'question' &&
      !canReadPrivateQuestionRevisions(input.actor, ticket, organization)
    ) {
      return { status: 'rejected', reason: 'claim-required' };
    }
    fields.ticketId = ticket.id;
    fields.ticketKey = ticket.key;
    fields.revisionId = revision.id;
    fields.currentRevisionNumber = revision.revision;
    fields.reviewer = revision.reviewer;
    return { status: 'replayed', ticket, revision, activity };
  }

  const rawTicket = await tx.objectStore('tickets').get(input.ticketId);
  if (!rawTicket) return { status: 'rejected', reason: 'ticket-not-found' };
  const ticket = parseStrict(TicketSchema, rawTicket, 'ticket');
  if (ticket.companyId !== organization.companyId) {
    throw new HandoffStoredDataError('Foreign ticket');
  }
  fields.companyId = organization.companyId;
  fields.observedRevision = organization.orgRevision;
  fields.ticketId = ticket.id;
  fields.ticketKey = ticket.key;
  fields.boardId = ticket.boardId;
  fields.previousState = ticket.state.status;
  fields.previousAssigneeId = ticket.assigneeAgentId;
  fields.observedActivityCount = ticket.activityCount;

  if (
    input.actor.kind !== 'agent' ||
    input.actor.agentId !== ticket.assigneeAgentId ||
    ticket.state.status !== 'in-progress' ||
    ticket.state.claimedByAgentId !== input.actor.agentId
  ) {
    return { status: 'rejected', reason: 'claim-required' };
  }
  fields.observedExecutionAttemptId = ticket.state.executionAttemptId;
  if (
    ticket.state.executionAttemptId !== input.expectedExecutionAttemptId ||
    ticket.activityCount !== input.expectedActivityCount
  ) {
    return { status: 'rejected', reason: 'stale-ticket' };
  }

  const missing: SubmitField[] = [];
  if (!input.result) missing.push('result');
  const evidenceItems: EvidenceItem[] = [];
  let linkCount = 0;
  let noteCount = 0;
  for (const item of input.evidence) {
    if (item.kind === 'link') {
      const hasUrl = item.url.length > 0;
      const hasLabel = item.label.length > 0;
      if (!hasUrl && !hasLabel) continue;
      if (!hasUrl || !isValidEvidenceUrl(item.url)) {
        if (!missing.includes('evidence-url')) missing.push('evidence-url');
      }
      if (!hasLabel) {
        if (!missing.includes('evidence-label')) missing.push('evidence-label');
      }
      if (hasUrl && hasLabel && isValidEvidenceUrl(item.url)) {
        const parsed = EvidenceItemSchema.parse({
          kind: 'link',
          id: newEvidenceId(),
          url: item.url,
          label: item.label,
        });
        evidenceItems.push(parsed);
        linkCount += 1;
      }
    } else {
      if (!item.body) continue;
      const parsed = EvidenceItemSchema.parse({
        kind: 'note',
        id: newEvidenceId(),
        body: item.body,
      });
      evidenceItems.push(parsed);
      noteCount += 1;
    }
  }
  if (
    ticket.kind === 'work' &&
    evidenceItems.length === 0 &&
    !missing.includes('evidence-url') &&
    !missing.includes('evidence-label')
  ) {
    missing.push('evidence');
  }
  fields.evidenceCount = evidenceItems.length;
  fields.evidenceLinkCount = linkCount;
  fields.evidenceNoteCount = noteCount;
  if (missing.length > 0) {
    fields.missingFields = missing;
    return { status: 'rejected', reason: 'missing-fields', fields: missing };
  }

  const assignee = organization.agents.find((agent) => agent.id === ticket.assigneeAgentId);
  if (!assignee) throw new HandoffStoredDataError('Missing assignee');
  const reviewer = directReviewerForAgent(assignee);
  const existingRevisions = parseStrict(
    z.array(TicketRevisionSchema),
    await tx.objectStore('ticketRevisions').index('by-ticket').getAll(ticket.id),
    'ticket revisions',
  );
  const revisionNumber =
    existingRevisions.reduce((max, item) => Math.max(max, item.revision), 0) + 1;
  const at = new Date().toISOString();
  const revisionId = newRevisionId();
  const revision: TicketRevision = {
    id: revisionId,
    ticketId: ticket.id,
    revision: revisionNumber,
    kind: ticket.kind,
    submittedByAgentId: assignee.id,
    submittedAt: at,
    executionAttemptId: ticket.state.executionAttemptId,
    result: input.result,
    evidence: evidenceItems,
    reviewer,
    reviewStatus: 'queued',
    operationId: input.operationId,
  };
  const updatedTicket: Ticket = {
    ...ticket,
    state: {
      status: 'in-review',
      revisionId,
      revisionNumber,
      submittedAt: at,
      reviewer,
      reviewPhase: 'queued',
    },
    nextActor: reviewer,
    activityCount: ticket.activityCount + 1,
    updatedAt: at,
  };
  const activity: TicketActivity = {
    id: newActivityId(),
    ticketId: ticket.id,
    sequence: updatedTicket.activityCount,
    at,
    operationId: input.operationId,
    kind: 'ticket-submitted',
    actor: input.actor,
    revisionId,
    revisionNumber,
    reviewer,
    evidenceCount: evidenceItems.length,
    fromStatus: 'in-progress',
    toStatus: 'in-review',
  };
  const op: RecordedOperation = {
    kind: 'ticket.submit',
    operationId: input.operationId,
    ticketId: ticket.id,
    revisionId,
    activityId: activity.id,
    recordedAt: at,
    request: input,
  };

  const allTickets = parseStrict(
    z.array(TicketSchema),
    await tx.objectStore('tickets').getAll(),
    'tickets',
  ).map((item) => (item.id === updatedTicket.id ? updatedTicket : item));
  const { position } = computeQueuePosition(
    reviewer,
    updatedTicket.id,
    organization,
    allTickets.filter((item) => item.companyId === organization.companyId),
  );
  fields.revisionId = revisionId;
  fields.currentRevisionNumber = revisionNumber;
  fields.attemptedRevisionNumber = revisionNumber;
  fields.reviewer = reviewer;
  fields.state = updatedTicket.state.status;
  fields.activitySequence = activity.sequence;
  if (position !== undefined) fields.queuePosition = position;

  fields.stage = 'write';
  const writes: Promise<unknown>[] = [];
  try {
    writes.push(tx.objectStore('ticketRevisions').add(revision));
    writes.push(tx.objectStore('tickets').put(updatedTicket));
    writes.push(tx.objectStore('ticketActivities').add(activity));
    writes.push(tx.objectStore('operations').add(op));
    if (updatedTicket.kind === 'question') {
      await syncWaitingParentsForQuestion(tx, updatedTicket, writes);
    }
  } catch (error) {
    tx.abort();
    await Promise.allSettled(writes);
    throw error;
  }
  await Promise.all(writes);
  fields.stage = 'commit';
  return { status: 'submitted', ticket: updatedTicket, revision, activity };
}

export async function startReviewTx(
  tx: HandoffTx,
  organization: Organization,
  input: StartReviewInput,
  fields: DiagnosticFields,
): Promise<StartReviewResult> {
  fields.stage = 'read';
  fields.reviewAction = 'start';
  fields.attemptedRevisionNumber = input.expectedRevisionNumber;
  fields.revisionId = input.expectedRevisionId;

  const previous = await tx.objectStore('operations').get(input.operationId);
  if (previous !== undefined) {
    const receipt = parseStrict(RecordedOperationSchema, previous, 'operation');
    if (
      receipt.kind !== 'ticket.review.start' ||
      receipt.ticketId !== input.ticketId ||
      JSON.stringify(receipt.request) !== JSON.stringify(input)
    ) {
      return { status: 'rejected', reason: 'operation-id-conflict' };
    }
    const [rawTicket, rawRev, rawAct] = await Promise.all([
      tx.objectStore('tickets').get(receipt.ticketId),
      tx.objectStore('ticketRevisions').get(receipt.revisionId),
      tx.objectStore('ticketActivities').get(receipt.activityId),
    ]);
    const ticket = parseStrict(TicketSchema, rawTicket, 'ticket');
    const revision = parseStrict(TicketRevisionSchema, rawRev, 'ticket revision');
    const activity = parseStrict(TicketActivitySchema, rawAct, 'activity');
    if (
      ticket.kind === 'question' &&
      !canReadPrivateQuestionRevisions(input.actor, ticket, organization)
    ) {
      return { status: 'rejected', reason: 'wrong-reviewer' };
    }
    fields.ticketId = ticket.id;
    fields.ticketKey = ticket.key;
    fields.currentRevisionNumber = revision.revision;
    fields.reviewer = revision.reviewer;
    return { status: 'replayed', ticket, revision, activity };
  }

  const allTickets = parseStrict(
    z.array(TicketSchema),
    await tx.objectStore('tickets').getAll(),
    'tickets',
  ).filter((item) => item.companyId === organization.companyId);
  const ticket = allTickets.find((item) => item.id === input.ticketId);
  if (!ticket) return { status: 'rejected', reason: 'ticket-not-found' };

  fields.companyId = organization.companyId;
  fields.observedRevision = organization.orgRevision;
  fields.ticketId = ticket.id;
  fields.ticketKey = ticket.key;
  fields.boardId = ticket.boardId;
  fields.previousState = ticket.state.status;
  fields.previousAssigneeId = ticket.assigneeAgentId;

  if (ticket.state.status !== 'in-review') {
    return { status: 'rejected', reason: 'not-in-review' };
  }
  fields.currentRevisionNumber = ticket.state.revisionNumber;
  const assignee = organization.agents.find((agent) => agent.id === ticket.assigneeAgentId);
  if (!assignee) throw new HandoffStoredDataError('Missing assignee');
  const currentReviewer = directReviewerForAgent(assignee);
  fields.reviewer = currentReviewer;
  if (
    !sameActor(input.actor, currentReviewer) ||
    !sameActor(ticket.state.reviewer, currentReviewer)
  ) {
    return { status: 'rejected', reason: 'wrong-reviewer' };
  }
  if (
    ticket.state.revisionId !== input.expectedRevisionId ||
    ticket.state.revisionNumber !== input.expectedRevisionNumber
  ) {
    return { status: 'rejected', reason: 'stale-revision' };
  }
  if (ticket.state.reviewPhase === 'active') {
    return { status: 'rejected', reason: 'review-already-active' };
  }

  if (input.actor.kind === 'agent') {
    const reviewerId = input.actor.agentId;
    const activeAssignments = allTickets.filter(
      (item) => item.assigneeAgentId === reviewerId && item.state.status === 'in-progress',
    );
    const activeReviews = allTickets.filter(
      (item) =>
        item.state.status === 'in-review' &&
        item.state.reviewPhase === 'active' &&
        sameActor(item.state.reviewer, input.actor),
    );
    const activeItems = [...activeAssignments, ...activeReviews];
    fields.activeCapacity = activeItems.length;
    fields.targetCapacity = 1;
    const manager = organization.agents.find((agent) => agent.id === reviewerId);
    if (!manager || manager.kind !== 'manager') {
      return { status: 'rejected', reason: 'wrong-reviewer' };
    }
    const managerBoard = boardForAgent(organization, manager);
    const worklist = buildAgentWorklist(manager, allTickets, managerBoard.id);
    fields.readyOrder = worklist.map((item) => ({
      ticketId: item.ticket.id,
      key: item.ticket.key,
      originalReadyAt: item.readyAt,
      number: item.ticket.number,
      itemKind: item.kind,
    }));
    const position = worklist.findIndex(
      (item) => item.kind === 'review' && item.ticket.id === ticket.id,
    );
    if (position !== -1) fields.queuePosition = position + 1;
    const occupied = activeItems[0];
    fields.stage = 'capacity';
    if (occupied) {
      fields.activeTicketId = occupied.id;
      return {
        status: 'rejected',
        reason: 'active-slot-occupied',
        activeTicketId: occupied.id,
        activeTicketKey: occupied.key,
      };
    }
    fields.stage = 'order';
    const oldest = worklist[0];
    if (!oldest || oldest.kind !== 'review' || oldest.ticket.id !== ticket.id) {
      if (oldest) {
        fields.eligibleTicketId = oldest.ticket.id;
        return {
          status: 'rejected',
          reason: 'not-oldest-eligible-ticket',
          eligibleTicketId: oldest.ticket.id,
          eligibleTicketKey: oldest.ticket.key,
        };
      }
      return { status: 'rejected', reason: 'not-in-review' };
    }
  } else {
    const ownerActive = allTickets.filter(
      (item) =>
        item.state.status === 'in-review' &&
        item.state.reviewPhase === 'active' &&
        item.state.reviewer.kind === 'owner',
    );
    if (ownerActive[0]) {
      fields.activeTicketId = ownerActive[0].id;
      return {
        status: 'rejected',
        reason: 'active-slot-occupied',
        activeTicketId: ownerActive[0].id,
        activeTicketKey: ownerActive[0].key,
      };
    }
    const { position, blockedAheadBy } = computeQueuePosition(
      input.actor,
      ticket.id,
      organization,
      allTickets,
    );
    if (position !== undefined) fields.queuePosition = position;
    if (position !== undefined && position > 1 && blockedAheadBy) {
      const ahead = allTickets.find((item) => item.key === blockedAheadBy);
      if (ahead) {
        fields.eligibleTicketId = ahead.id;
        return {
          status: 'rejected',
          reason: 'not-oldest-eligible-ticket',
          eligibleTicketId: ahead.id,
          eligibleTicketKey: ahead.key,
        };
      }
    }
  }

  const rawRevision = await tx.objectStore('ticketRevisions').get(ticket.state.revisionId);
  if (!rawRevision) throw new HandoffStoredDataError('Missing revision');
  const revision = parseStrict(TicketRevisionSchema, rawRevision, 'ticket revision');
  const at = new Date().toISOString();
  const reviewAttemptId = newActivityId();
  const updatedRevision: TicketRevision = {
    ...revision,
    reviewStatus: 'active',
    reviewClaimedAt: at,
    reviewClaimedBy: input.actor,
    reviewAttemptId,
  };
  const updatedTicket: Ticket = {
    ...ticket,
    state: {
      ...ticket.state,
      reviewPhase: 'active',
      reviewClaimedAt: at,
      reviewClaimedBy: input.actor,
      reviewAttemptId,
    },
    activityCount: ticket.activityCount + 1,
    updatedAt: at,
  };
  const activity: TicketActivity = {
    id: reviewAttemptId,
    ticketId: ticket.id,
    sequence: updatedTicket.activityCount,
    at,
    operationId: input.operationId,
    kind: 'ticket-review-started',
    actor: input.actor,
    revisionId: revision.id,
    revisionNumber: revision.revision,
  };
  const op: RecordedOperation = {
    kind: 'ticket.review.start',
    operationId: input.operationId,
    ticketId: ticket.id,
    revisionId: revision.id,
    activityId: activity.id,
    recordedAt: at,
    request: input,
  };

  fields.reviewAttemptId = reviewAttemptId;
  fields.activitySequence = activity.sequence;
  fields.state = updatedTicket.state.status;
  fields.resultingCapacity = 1;

  fields.stage = 'write';
  const writes: Promise<unknown>[] = [];
  try {
    writes.push(tx.objectStore('ticketRevisions').put(updatedRevision));
    writes.push(tx.objectStore('tickets').put(updatedTicket));
    writes.push(tx.objectStore('ticketActivities').add(activity));
    if (updatedTicket.kind === 'question') {
      await syncWaitingParentsForQuestion(tx, updatedTicket, writes);
    }
    writes.push(tx.objectStore('operations').add(op));
  } catch (error) {
    tx.abort();
    await Promise.allSettled(writes);
    throw error;
  }
  await Promise.all(writes);
  fields.stage = 'commit';
  return { status: 'review-started', ticket: updatedTicket, revision: updatedRevision, activity };
}

export async function decideReviewTx(
  tx: HandoffTx,
  organization: Organization,
  input: ReviewDecisionInput,
  fields: DiagnosticFields,
): Promise<ReviewDecisionResult> {
  fields.stage = 'read';
  fields.reviewAction = input.decision;
  fields.attemptedRevisionNumber = input.expectedRevisionNumber;
  fields.revisionId = input.expectedRevisionId;
  fields.reviewAttemptId = input.expectedReviewAttemptId;

  const previous = await tx.objectStore('operations').get(input.operationId);
  if (previous !== undefined) {
    const receipt = parseStrict(RecordedOperationSchema, previous, 'operation');
    if (
      receipt.kind !== 'ticket.review.decide' ||
      receipt.ticketId !== input.ticketId ||
      JSON.stringify(receipt.request) !== JSON.stringify(input)
    ) {
      return { status: 'rejected', reason: 'operation-id-conflict' };
    }
    const [rawTicket, rawRev, rawAct, rawDelivery] = await Promise.all([
      tx.objectStore('tickets').get(receipt.ticketId),
      tx.objectStore('ticketRevisions').get(receipt.revisionId),
      tx.objectStore('ticketActivities').get(receipt.activityId),
      receipt.deliveryId ? tx.objectStore('ticketDeliveries').get(receipt.deliveryId) : undefined,
    ]);
    const ticket = parseStrict(TicketSchema, rawTicket, 'ticket');
    const revision = parseStrict(TicketRevisionSchema, rawRev, 'ticket revision');
    const activity = parseStrict(TicketActivitySchema, rawAct, 'activity');
    if (
      ticket.kind === 'question' &&
      !canReadPrivateQuestionRevisions(input.actor, ticket, organization)
    ) {
      return { status: 'rejected', reason: 'wrong-reviewer' };
    }
    const delivery = rawDelivery
      ? parseStrict(DeliveredAnswerSchema, rawDelivery, 'delivered answer')
      : undefined;
    fields.ticketId = ticket.id;
    fields.ticketKey = ticket.key;
    fields.currentRevisionNumber = revision.revision;
    fields.reviewer = revision.reviewer;
    if (delivery) {
      fields.deliveryId = delivery.id;
      fields.parentId = delivery.originTicketId;
      if (delivery.blockerId) fields.blockerId = delivery.blockerId;
    }
    return {
      status: 'replayed',
      ticket,
      revision,
      activity,
      ...(delivery ? { delivery } : {}),
    };
  }

  const rawTicket = await tx.objectStore('tickets').get(input.ticketId);
  if (!rawTicket) return { status: 'rejected', reason: 'ticket-not-found' };
  const ticket = parseStrict(TicketSchema, rawTicket, 'ticket');
  if (ticket.companyId !== organization.companyId) {
    throw new HandoffStoredDataError('Foreign ticket');
  }
  fields.companyId = organization.companyId;
  fields.observedRevision = organization.orgRevision;
  fields.ticketId = ticket.id;
  fields.ticketKey = ticket.key;
  fields.boardId = ticket.boardId;
  fields.previousState = ticket.state.status;
  fields.previousAssigneeId = ticket.assigneeAgentId;

  if (ticket.state.status === 'done') {
    if (ticket.state.approvedRevisionNumber !== undefined) {
      fields.currentRevisionNumber = ticket.state.approvedRevisionNumber;
    }
    return { status: 'rejected', reason: 'already-decided' };
  }
  if (ticket.state.status !== 'in-review') {
    return { status: 'rejected', reason: 'not-in-review' };
  }
  fields.currentRevisionNumber = ticket.state.revisionNumber;
  const assignee = organization.agents.find((agent) => agent.id === ticket.assigneeAgentId);
  if (!assignee) throw new HandoffStoredDataError('Missing assignee');
  const currentReviewer = directReviewerForAgent(assignee);
  fields.reviewer = currentReviewer;

  if (
    !sameActor(input.actor, currentReviewer) ||
    !sameActor(ticket.state.reviewer, currentReviewer)
  ) {
    return { status: 'rejected', reason: 'wrong-reviewer' };
  }
  if (
    ticket.state.revisionId !== input.expectedRevisionId ||
    ticket.state.revisionNumber !== input.expectedRevisionNumber
  ) {
    return { status: 'rejected', reason: 'stale-revision' };
  }
  if (
    ticket.state.reviewPhase !== 'active' ||
    !sameActor(ticket.state.reviewClaimedBy, input.actor) ||
    ticket.state.reviewAttemptId !== input.expectedReviewAttemptId
  ) {
    return { status: 'rejected', reason: 'review-claim-required' };
  }

  const rawRevision = await tx.objectStore('ticketRevisions').get(ticket.state.revisionId);
  if (!rawRevision) throw new HandoffStoredDataError('Missing revision');
  const revision = parseStrict(TicketRevisionSchema, rawRevision, 'ticket revision');
  const at = new Date().toISOString();

  if (input.decision === 'request-changes') {
    if (!input.feedback) {
      return { status: 'rejected', reason: 'feedback-required' };
    }
    const targetBoard = boardForAgent(organization, assignee);
    const updatedRevision: TicketRevision = {
      ...revision,
      reviewStatus: 'changes-requested',
      decision: {
        outcome: 'changes-requested',
        decidedAt: at,
        decidedBy: input.actor,
        feedback: input.feedback,
      },
    };
    const appendPublicFeedback = ticket.kind === 'work';
    const feedbackMessage: TicketMessage | null = appendPublicFeedback
      ? {
          id: newMessageId(),
          ticketId: ticket.id,
          sequence: ticket.messageCount + 1,
          actor: input.actor,
          body: `Alignment guidance (Revision ${String(revision.revision)}): ${input.feedback}`,
          createdAt: at,
          operationId: input.operationId,
        }
      : null;
    const updatedTicket: Ticket = {
      ...ticket,
      boardId: targetBoard.id,
      state: { status: 'todo' },
      nextActor: { kind: 'agent', agentId: ticket.assigneeAgentId },
      messageCount: feedbackMessage ? feedbackMessage.sequence : ticket.messageCount,
      activityCount: ticket.activityCount + 1,
      updatedAt: at,
    };
    const activity: TicketActivity = {
      id: newActivityId(),
      ticketId: ticket.id,
      sequence: updatedTicket.activityCount,
      at,
      operationId: input.operationId,
      kind: 'ticket-changes-requested',
      actor: input.actor,
      revisionId: revision.id,
      revisionNumber: revision.revision,
      toBoardId: targetBoard.id,
      toStatus: 'todo',
    };
    const op: RecordedOperation = {
      kind: 'ticket.review.decide',
      operationId: input.operationId,
      ticketId: ticket.id,
      revisionId: revision.id,
      activityId: activity.id,
      recordedAt: at,
      request: input,
    };
    fields.resultingBoardId = updatedTicket.boardId;
    fields.resultingAssigneeId = updatedTicket.assigneeAgentId;
    fields.state = updatedTicket.state.status;
    fields.activitySequence = activity.sequence;
    if (feedbackMessage) {
      fields.messageId = feedbackMessage.id;
      fields.messageSequence = feedbackMessage.sequence;
    }

    fields.stage = 'write';
    const writes: Promise<unknown>[] = [];
    try {
      writes.push(tx.objectStore('ticketRevisions').put(updatedRevision));
      writes.push(tx.objectStore('tickets').put(updatedTicket));
      if (feedbackMessage) writes.push(tx.objectStore('ticketMessages').add(feedbackMessage));
      writes.push(tx.objectStore('ticketActivities').add(activity));
      writes.push(tx.objectStore('operations').add(op));
      if (updatedTicket.kind === 'question') {
        await syncWaitingParentsForQuestion(tx, updatedTicket, writes);
      }
    } catch (error) {
      tx.abort();
      await Promise.allSettled(writes);
      throw error;
    }
    await Promise.all(writes);
    fields.stage = 'commit';
    return {
      status: 'changes-requested',
      ticket: updatedTicket,
      revision: updatedRevision,
      activity,
    };
  }

  // Approve branch
  let delivery: DeliveredAnswer | undefined;
  let updatedOrigin: Ticket | undefined;
  let deliveryMessage: TicketMessage | undefined;
  let originActivity: TicketActivity | undefined;
  let updatedBlocker: TicketBlocker | undefined;
  let resumedRevision: TicketRevision | undefined;
  let deliveryId: DeliveryId | undefined;
  let committedDeliveryFields:
    { deliveryId: DeliveryId; blockerCountAfter: number; blockerIds: BlockerId[] } | undefined;

  if (ticket.kind === 'question') {
    const creationRaw = await tx
      .objectStore('ticketActivities')
      .index('by-ticket-sequence')
      .get([ticket.id, 1]);
    const creation = parseStrict(TicketActivitySchema, creationRaw, 'creation activity');
    if (creation.kind === 'ticket-created' && creation.origin) {
      const originRaw = await tx.objectStore('tickets').get(creation.origin.parentId);
      if (!originRaw) throw new HandoffStoredDataError('Missing Question origin ticket');
      const originTicket = parseStrict(TicketSchema, originRaw, 'origin ticket');
      deliveryId = newDeliveryId();
      const originBlockers = parseStrict(
        z.array(TicketBlockerSchema),
        await tx.objectStore('ticketBlockers').index('by-ticket').getAll(originTicket.id),
        'origin blockers',
      );
      const openBefore = originBlockers.filter((item) => item.status === 'open');
      const matchingBlocker = openBefore.find(
        (item) => item.kind === 'question' && item.questionTicketId === ticket.id,
      );
      if (matchingBlocker && matchingBlocker.kind === 'question') {
        updatedBlocker = {
          ...matchingBlocker,
          status: 'resolved',
          resolvedAt: at,
          resolvedBy: input.actor,
          deliveryId,
        };
      }
      const remainingOpen = openBefore.filter((item) => item.id !== matchingBlocker?.id);
      fields.parentId = originTicket.id;
      fields.blockerCountBefore = openBefore.length;
      if (matchingBlocker) fields.blockerId = matchingBlocker.id;
      committedDeliveryFields = {
        deliveryId,
        blockerCountAfter: remainingOpen.length,
        blockerIds: remainingOpen.map((item) => item.id),
      };

      delivery = {
        id: deliveryId,
        companyId: organization.companyId,
        questionTicketId: ticket.id,
        questionTicketKey: ticket.key,
        originTicketId: originTicket.id,
        originTicketKey: originTicket.key,
        ...(matchingBlocker ? { blockerId: matchingBlocker.id } : {}),
        revisionId: revision.id,
        revisionNumber: revision.revision,
        answer: revision.result,
        evidence: revision.evidence,
        answeredByAgentId: ticket.assigneeAgentId,
        approvedBy: input.actor,
        deliveredAt: at,
        operationId: input.operationId,
      };
      deliveryMessage = {
        id: newMessageId(),
        ticketId: originTicket.id,
        sequence: originTicket.messageCount + 1,
        actor: input.actor,
        body: `Approved answer from ${ticket.key}: ${revision.result}`,
        createdAt: at,
        operationId: input.operationId,
      };

      let nextOriginState = originTicket.state;
      let nextOriginBoardId = originTicket.boardId;
      let nextOriginActor = originTicket.nextActor;
      if (originTicket.state.status === 'waiting') {
        if (remainingOpen.length === 0 && !originTicket.escalationLink) {
          const originAssignee = organization.agents.find(
            (agent) => agent.id === originTicket.assigneeAgentId,
          );
          if (originTicket.state.resumeTo === 'todo') {
            nextOriginState = { status: 'todo' };
            nextOriginActor = { kind: 'agent', agentId: originTicket.assigneeAgentId };
            if (originAssignee && originAssignee.kind === 'sme') {
              nextOriginBoardId = boardForAgent(organization, originAssignee).id;
            }
          } else {
            const pausedId = originTicket.state.pausedRevisionId;
            if (!pausedId) throw new HandoffStoredDataError('Missing paused revision');
            const rawPaused = await tx.objectStore('ticketRevisions').get(pausedId);
            const pausedRev = parseStrict(TicketRevisionSchema, rawPaused, 'paused revision');
            if (!originAssignee) throw new HandoffStoredDataError('Missing origin assignee');
            const originReviewer = directReviewerForAgent(originAssignee);
            resumedRevision = {
              id: pausedRev.id,
              ticketId: pausedRev.ticketId,
              revision: pausedRev.revision,
              kind: pausedRev.kind,
              submittedByAgentId: pausedRev.submittedByAgentId,
              submittedAt: pausedRev.submittedAt,
              executionAttemptId: pausedRev.executionAttemptId,
              result: pausedRev.result,
              evidence: pausedRev.evidence,
              reviewer: originReviewer,
              reviewStatus: 'queued',
              operationId: pausedRev.operationId,
              ...(pausedRev.decision ? { decision: pausedRev.decision } : {}),
            };
            nextOriginState = {
              status: 'in-review',
              revisionId: pausedRev.id,
              revisionNumber: pausedRev.revision,
              submittedAt: pausedRev.submittedAt,
              reviewer: originReviewer,
              reviewPhase: 'queued',
            };
            nextOriginActor = originReviewer;
          }
        } else {
          const [allTicketsRaw, allClarificationsRaw] = await Promise.all([
            tx.objectStore('tickets').getAll(),
            tx.objectStore('ticketClarifications').getAll(),
          ]);
          const ticketsById = new Map(
            parseStrict(z.array(TicketSchema), allTicketsRaw, 'tickets').map((t) => [t.id, t]),
          );
          const clarificationsById = new Map(
            parseStrict(
              z.array(TicketClarificationSchema),
              allClarificationsRaw,
              'clarifications',
            ).map((c) => [c.id, c]),
          );
          nextOriginActor = resolveWaitingNextActor(
            originTicket,
            remainingOpen,
            ticketsById,
            clarificationsById,
          );
        }
      }

      updatedOrigin = {
        ...originTicket,
        boardId: nextOriginBoardId,
        state: nextOriginState,
        nextActor: nextOriginActor,
        messageCount: deliveryMessage.sequence,
        activityCount: originTicket.activityCount + 1,
        updatedAt: at,
      };
      originActivity = {
        id: newActivityId(),
        ticketId: originTicket.id,
        sequence: updatedOrigin.activityCount,
        at,
        operationId: input.operationId,
        kind: 'ticket-answer-delivered',
        actor: input.actor,
        questionTicketId: ticket.id,
        questionTicketKey: ticket.key,
        deliveryId,
        ...(matchingBlocker ? { blockerId: matchingBlocker.id } : {}),
        remainingBlockers: remainingOpen.length,
        toStatus: updatedOrigin.state.status,
        ...(nextOriginBoardId !== originTicket.boardId ? { toBoardId: nextOriginBoardId } : {}),
      };
    }
  }

  const updatedRevision: TicketRevision = {
    ...revision,
    reviewStatus: 'approved',
    decision: {
      outcome: 'approved',
      decidedAt: at,
      decidedBy: input.actor,
      ...(input.feedback ? { feedback: input.feedback } : {}),
      ...(deliveryId ? { deliveryId } : {}),
    },
  };
  const updatedTicket: Ticket = {
    ...ticket,
    state: {
      status: 'done',
      completedAt: at,
      approvedRevisionId: revision.id,
      approvedRevisionNumber: revision.revision,
      approvedBy: input.actor,
      ...(deliveryId ? { deliveryId } : {}),
    },
    nextActor: ticket.requester,
    activityCount: ticket.activityCount + 1,
    updatedAt: at,
  };
  const activity: TicketActivity = {
    id: newActivityId(),
    ticketId: ticket.id,
    sequence: updatedTicket.activityCount,
    at,
    operationId: input.operationId,
    kind: 'ticket-approved',
    actor: input.actor,
    revisionId: revision.id,
    revisionNumber: revision.revision,
    ...(deliveryId ? { deliveryId } : {}),
    toStatus: 'done',
  };
  const op: RecordedOperation = {
    kind: 'ticket.review.decide',
    operationId: input.operationId,
    ticketId: ticket.id,
    revisionId: revision.id,
    activityId: activity.id,
    ...(deliveryId ? { deliveryId } : {}),
    recordedAt: at,
    request: input,
  };

  fields.state = updatedTicket.state.status;
  fields.activitySequence = activity.sequence;

  fields.stage = 'write';
  const writes: Promise<unknown>[] = [];
  try {
    writes.push(tx.objectStore('ticketRevisions').put(updatedRevision));
    writes.push(tx.objectStore('tickets').put(updatedTicket));
    writes.push(tx.objectStore('ticketActivities').add(activity));
    if (delivery) writes.push(tx.objectStore('ticketDeliveries').add(delivery));
    if (updatedBlocker) writes.push(tx.objectStore('ticketBlockers').put(updatedBlocker));
    if (resumedRevision) writes.push(tx.objectStore('ticketRevisions').put(resumedRevision));
    if (updatedOrigin) writes.push(tx.objectStore('tickets').put(updatedOrigin));
    if (deliveryMessage) writes.push(tx.objectStore('ticketMessages').add(deliveryMessage));
    if (originActivity) writes.push(tx.objectStore('ticketActivities').add(originActivity));
    if (updatedOrigin && updatedOrigin.kind === 'question') {
      await syncWaitingParentsForQuestion(tx, updatedOrigin, writes);
    }
    writes.push(tx.objectStore('operations').add(op));
  } catch (error) {
    tx.abort();
    await Promise.allSettled(writes);
    throw error;
  }
  await Promise.all(writes);
  if (committedDeliveryFields) {
    fields.deliveryId = committedDeliveryFields.deliveryId;
    fields.blockerCountAfter = committedDeliveryFields.blockerCountAfter;
    fields.blockerIds = committedDeliveryFields.blockerIds;
  }
  fields.stage = 'commit';
  return {
    status: 'approved',
    ticket: updatedTicket,
    revision: updatedRevision,
    activity,
    ...(delivery ? { delivery } : {}),
    ...(updatedOrigin ? { originTicket: updatedOrigin } : {}),
  };
}

export async function listReviewsTx(
  tx: ListReadTx,
  organization: Organization,
  actor: Actor,
): Promise<ReviewInbox> {
  const [rawTickets, rawRevisions, rawAssistance, rawClarifications] = await Promise.all([
    tx.objectStore('tickets').getAll(),
    tx.objectStore('ticketRevisions').getAll(),
    tx.objectStore('assistanceRequests').getAll(),
    tx.objectStore('ticketClarifications').getAll(),
  ]);
  const allTickets = parseStrict(z.array(TicketSchema), rawTickets, 'tickets').filter(
    (ticket) => ticket.companyId === organization.companyId,
  );
  const revisionsById = new Map(
    parseStrict(z.array(TicketRevisionSchema), rawRevisions, 'ticket revisions').map((rev) => [
      rev.id,
      rev,
    ]),
  );
  const assistance = parseStrict(
    z.array(AssistanceRequestSchema),
    rawAssistance,
    'assistance requests',
  ).filter((item) => item.companyId === organization.companyId);
  const clarifications = parseStrict(
    z.array(TicketClarificationSchema),
    rawClarifications,
    'ticket clarifications',
  ).filter((item) => item.companyId === organization.companyId);

  const active: ReviewInboxItem[] = [];
  const queued: ReviewInboxItem[] = [];
  const paused: ReviewInboxItem[] = [];
  const queuePositions = computeQueuePositions(actor, organization, allTickets);

  for (const ticket of allTickets) {
    if (ticket.state.status === 'in-review' && sameActor(ticket.state.reviewer, actor)) {
      const revision = revisionsById.get(ticket.state.revisionId);
      if (!revision) continue;
      if (ticket.state.reviewPhase === 'active') {
        active.push({ ticket, revision });
      } else {
        const { position, blockedAheadBy } = queuePositions.get(ticket.id) ?? {};
        queued.push({
          ticket,
          revision,
          ...(position !== undefined ? { queuePosition: position } : {}),
          ...(blockedAheadBy !== undefined ? { blockedAheadBy } : {}),
        });
      }
    } else if (
      ticket.state.status === 'waiting' &&
      ticket.state.resumeTo === 'in-review' &&
      ticket.state.pausedRevisionId
    ) {
      const revision = revisionsById.get(ticket.state.pausedRevisionId);
      if (revision && sameActor(revision.reviewer, actor)) {
        paused.push({ ticket, revision });
      }
    }
  }

  queued.sort((left, right) =>
    compareWorklistOrder(
      { kind: 'review', ticket: left.ticket, readyAt: left.revision.submittedAt },
      { kind: 'review', ticket: right.ticket, readyAt: right.revision.submittedAt },
    ),
  );

  let worklist: WorklistItem[] = queued.map((item) => ({
    kind: 'review' as const,
    ticket: item.ticket,
    readyAt: item.revision.submittedAt,
  }));
  if (actor.kind === 'agent') {
    const agent = organization.agents.find((item) => item.id === actor.agentId);
    if (agent?.kind === 'manager') {
      const board = boardForAgent(organization, agent);
      worklist = buildAgentWorklist(agent, allTickets, board.id);
    }
  }

  const pendingDispatches =
    actor.kind === 'agent'
      ? assistance
          .filter(
            (item) => item.status === 'pending-dispatch' && item.routingManagerId === actor.agentId,
          )
          .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
      : [];

  const pendingClarifications = clarifications
    .filter((item) => item.status === 'open' && sameActor(item.currentRespondent, actor))
    .sort(
      (a, b) =>
        Date.parse(a.updatedAt) - Date.parse(b.updatedAt) ||
        Date.parse(a.createdAt) - Date.parse(b.createdAt) ||
        a.id.localeCompare(b.id),
    );

  return {
    actor,
    active,
    queued,
    paused,
    pendingDispatches,
    pendingClarifications,
    worklist,
  };
}

function summarizePrompt(prompt: string): string {
  const firstLine = prompt.split('\n')[0]?.trim() ?? prompt;
  return firstLine.length > 96 ? `${firstLine.slice(0, 93)}...` : firstLine;
}

export async function requestQuestionTx(
  tx: HandoffTx,
  organization: Organization,
  input: QuestionRequestInput,
  fields: DiagnosticFields,
): Promise<QuestionRequestResult> {
  fields.stage = 'read';
  fields.targetAgentId = input.targetAgentId;
  fields.blocking = input.blocking;
  fields.parentId = input.originTicketId;

  const previous = await tx.objectStore('operations').get(input.operationId);
  if (previous !== undefined) {
    const receipt = parseStrict(RecordedOperationSchema, previous, 'operation');
    if (
      receipt.kind !== 'ticket.question.request' ||
      receipt.ticketId !== input.originTicketId ||
      JSON.stringify(receipt.request) !== JSON.stringify(input)
    ) {
      return { status: 'rejected', reason: 'operation-id-conflict' };
    }
    const [rawOrigin, rawReq, rawQ, rawBlocker] = await Promise.all([
      tx.objectStore('tickets').get(receipt.ticketId),
      tx.objectStore('assistanceRequests').get(receipt.assistanceRequestId),
      receipt.questionTicketId
        ? tx.objectStore('tickets').get(receipt.questionTicketId)
        : undefined,
      receipt.blockerId ? tx.objectStore('ticketBlockers').get(receipt.blockerId) : undefined,
    ]);
    const originTicket = parseStrict(TicketSchema, rawOrigin, 'origin ticket');
    const assistanceRequest = parseStrict(AssistanceRequestSchema, rawReq, 'assistance request');
    const questionTicket = rawQ ? parseStrict(TicketSchema, rawQ, 'question ticket') : undefined;
    const blocker = rawBlocker
      ? parseStrict(TicketBlockerSchema, rawBlocker, 'blocker')
      : undefined;
    fields.assistanceRequestId = assistanceRequest.id;
    if (questionTicket) {
      fields.questionTicketId = questionTicket.id;
      fields.questionTicketKey = questionTicket.key;
    }
    if (blocker) fields.blockerId = blocker.id;
    return {
      status: 'replayed',
      originTicket,
      assistanceRequest,
      ...(questionTicket ? { questionTicket } : {}),
      ...(blocker ? { blocker } : {}),
    };
  }

  if (!input.questionPrompt) {
    return { status: 'rejected', reason: 'question-empty' };
  }
  const rawOrigin = await tx.objectStore('tickets').get(input.originTicketId);
  if (!rawOrigin) return { status: 'rejected', reason: 'ticket-not-found' };
  const originTicket = parseStrict(TicketSchema, rawOrigin, 'origin ticket');
  if (originTicket.companyId !== organization.companyId) {
    throw new HandoffStoredDataError('Foreign origin ticket');
  }
  fields.companyId = organization.companyId;
  fields.observedRevision = organization.orgRevision;
  fields.ticketId = originTicket.id;
  fields.ticketKey = originTicket.key;
  fields.boardId = originTicket.boardId;
  fields.previousState = originTicket.state.status;

  if (input.actor.kind !== 'agent') {
    return { status: 'rejected', reason: 'claim-required' };
  }

  const isActiveAssignee =
    originTicket.assigneeAgentId === input.actor.agentId &&
    ((originTicket.state.status === 'in-progress' &&
      originTicket.state.claimedByAgentId === input.actor.agentId) ||
      (originTicket.state.status === 'waiting' && originTicket.state.resumeTo === 'todo'));

  const isActiveReviewer =
    originTicket.state.status === 'in-review' &&
    originTicket.state.reviewPhase === 'active' &&
    sameActor(originTicket.state.reviewClaimedBy, input.actor);

  if (!isActiveAssignee && !isActiveReviewer) {
    return { status: 'rejected', reason: 'claim-required' };
  }

  const route = resolveQuestionRoute(organization, input.actor.agentId, input.targetAgentId);
  if (!route.supported) {
    return { status: 'rejected', reason: route.reason };
  }
  fields.routeKind = route.routeKind;
  fields.routingManagerId = route.routingManagerId;
  fields.receivingManagerId = route.receivingManagerId;
  fields.receivingBoardId = route.receivingBoardId;

  const at = new Date().toISOString();
  const assistanceRequestId = newAssistanceRequestId();
  const existingBlockers = parseStrict(
    z.array(TicketBlockerSchema),
    await tx.objectStore('ticketBlockers').index('by-ticket').getAll(originTicket.id),
    'origin blockers',
  );
  const openBefore = existingBlockers.filter((item) => item.status === 'open');
  fields.blockerCountBefore = openBefore.length;

  let questionTicket: Ticket | undefined;
  let questionMessage: TicketMessage | undefined;
  let questionActivity: TicketActivity | undefined;
  let nextCounter: { boardId: Ticket['boardId']; lastNumber: number } | undefined;

  if (route.mode === 'direct') {
    const receivingBoard = organization.boards.find((b) => b.id === route.receivingBoardId);
    if (!receivingBoard) throw new HandoffStoredDataError('Missing receiving board');
    const savedCounter = await tx.objectStore('ticketCounters').get(receivingBoard.id);
    const counter =
      savedCounter === undefined
        ? null
        : parseStrict(TicketCounterSchema, savedCounter, 'ticket counter');
    const number = (counter?.lastNumber ?? 0) + 1;
    const qId = newTicketId();
    const qMsgId = newMessageId();
    const summary = summarizePrompt(input.questionPrompt);
    questionTicket = {
      id: qId,
      key: formatTicketKey(receivingBoard.prefix, number),
      number,
      boardId: receivingBoard.id,
      companyId: organization.companyId,
      kind: 'question',
      state: { status: 'todo' },
      requester: input.actor,
      assigneeAgentId: route.receivingManagerId,
      nextActor: { kind: 'agent', agentId: route.receivingManagerId },
      brief: {
        title: summary,
        outcome: input.questionPrompt,
      },
      openingMessageId: qMsgId,
      openingMessage: input.questionPrompt,
      messageCount: 1,
      activityCount: 1,
      originalReadyAt: at,
      createdAt: at,
      updatedAt: at,
    };
    questionMessage = {
      id: qMsgId,
      ticketId: qId,
      sequence: 1,
      actor: input.actor,
      body: input.questionPrompt,
      createdAt: at,
      operationId: input.operationId,
    };
    questionActivity = {
      id: newActivityId(),
      ticketId: qId,
      sequence: 1,
      at,
      operationId: input.operationId,
      kind: 'ticket-created',
      actor: input.actor,
      toStatus: 'todo',
      origin: {
        parentId: originTicket.id,
        receivingBoardId: receivingBoard.id,
        firstManagerId: route.receivingManagerId,
        requestedTargetAgentId: input.targetAgentId,
        dispatchedByAgentId: input.actor.agentId,
        assistanceRequestId,
      },
    };
    nextCounter = { boardId: receivingBoard.id, lastNumber: number };
    fields.questionTicketId = questionTicket.id;
    fields.questionTicketKey = questionTicket.key;
  }

  let blocker: TicketBlocker | undefined;
  let pausedRevision: TicketRevision | undefined;
  let nextOriginState = originTicket.state;
  let nextOriginActor = originTicket.nextActor;

  if (input.blocking) {
    const blockerId = newBlockerId();
    blocker = {
      id: blockerId,
      kind: 'question',
      companyId: organization.companyId,
      ticketId: originTicket.id,
      assistanceRequestId,
      ...(questionTicket
        ? { questionTicketId: questionTicket.id, questionTicketKey: questionTicket.key }
        : {}),
      targetAgentId: input.targetAgentId,
      routingManagerId: route.routingManagerId,
      receivingManagerId: route.receivingManagerId,
      status: 'open',
      createdAt: at,
    };
    fields.blockerId = blockerId;
    fields.blockerCountAfter = openBefore.length + 1;
    fields.blockerIds = [...openBefore.map((b) => b.id), blockerId];

    if (originTicket.state.status === 'in-progress') {
      nextOriginState = {
        status: 'waiting',
        waitingSince: at,
        resumeTo: 'todo',
      };
      nextOriginActor = questionTicket
        ? questionTicket.nextActor
        : { kind: 'agent', agentId: route.routingManagerId };
    } else if (originTicket.state.status === 'in-review') {
      const rawRev = await tx.objectStore('ticketRevisions').get(originTicket.state.revisionId);
      const rev = parseStrict(TicketRevisionSchema, rawRev, 'paused revision');
      pausedRevision = {
        id: rev.id,
        ticketId: rev.ticketId,
        revision: rev.revision,
        kind: rev.kind,
        submittedByAgentId: rev.submittedByAgentId,
        submittedAt: rev.submittedAt,
        executionAttemptId: rev.executionAttemptId,
        result: rev.result,
        evidence: rev.evidence,
        reviewer: rev.reviewer,
        reviewStatus: 'paused',
        operationId: rev.operationId,
        ...(rev.decision ? { decision: rev.decision } : {}),
      };
      nextOriginState = {
        status: 'waiting',
        waitingSince: at,
        resumeTo: 'in-review',
        pausedRevisionId: rev.id,
        pausedRevisionNumber: rev.revision,
      };
      nextOriginActor = questionTicket
        ? questionTicket.nextActor
        : { kind: 'agent', agentId: route.routingManagerId };
    }
  } else {
    fields.blockerCountAfter = openBefore.length;
  }

  const assistanceRequest: AssistanceRequest = {
    id: assistanceRequestId,
    companyId: organization.companyId,
    originTicketId: originTicket.id,
    originTicketKey: originTicket.key,
    originBoardId: originTicket.boardId,
    originKind: isActiveReviewer ? 'review' : 'work',
    requesterAgentId: input.actor.agentId,
    routingManagerId: route.routingManagerId,
    targetAgentId: input.targetAgentId,
    receivingBoardId: route.receivingBoardId,
    receivingManagerId: route.receivingManagerId,
    routeKind: route.routeKind,
    blocking: input.blocking,
    ...(blocker ? { blockerId: blocker.id } : {}),
    questionPrompt: input.questionPrompt,
    status: questionTicket ? 'dispatched' : 'pending-dispatch',
    ...(questionTicket
      ? {
          questionTicketId: questionTicket.id,
          questionTicketKey: questionTicket.key,
          dispatchedAt: at,
          dispatchedByAgentId: input.actor.agentId,
        }
      : {}),
    createdAt: at,
    operationId: input.operationId,
  };

  const updatedOrigin: Ticket = {
    ...originTicket,
    state: nextOriginState,
    nextActor: nextOriginActor,
    activityCount: originTicket.activityCount + 1,
    updatedAt: at,
  };
  const originActivity: TicketActivity = {
    id: newActivityId(),
    ticketId: originTicket.id,
    sequence: updatedOrigin.activityCount,
    at,
    operationId: input.operationId,
    kind: 'ticket-assistance-requested',
    actor: input.actor,
    assistanceRequestId,
    targetAgentId: input.targetAgentId,
    routingManagerId: route.routingManagerId,
    receivingManagerId: route.receivingManagerId,
    blocking: input.blocking,
    ...(blocker ? { blockerId: blocker.id } : {}),
    ...(questionTicket
      ? { questionTicketId: questionTicket.id, questionTicketKey: questionTicket.key }
      : {}),
  };
  const op: RecordedOperation = {
    kind: 'ticket.question.request',
    operationId: input.operationId,
    ticketId: originTicket.id,
    assistanceRequestId,
    ...(questionTicket ? { questionTicketId: questionTicket.id } : {}),
    ...(blocker ? { blockerId: blocker.id } : {}),
    activityId: originActivity.id,
    recordedAt: at,
    request: input,
  };

  fields.assistanceRequestId = assistanceRequestId;
  fields.state = updatedOrigin.state.status;
  fields.activitySequence = originActivity.sequence;

  fields.stage = 'write';
  const writes: Promise<unknown>[] = [];
  try {
    writes.push(tx.objectStore('assistanceRequests').add(assistanceRequest));
    writes.push(tx.objectStore('tickets').put(updatedOrigin));
    writes.push(tx.objectStore('ticketActivities').add(originActivity));
    if (blocker) writes.push(tx.objectStore('ticketBlockers').add(blocker));
    if (pausedRevision) writes.push(tx.objectStore('ticketRevisions').put(pausedRevision));
    if (nextCounter) writes.push(tx.objectStore('ticketCounters').put(nextCounter));
    if (questionTicket) writes.push(tx.objectStore('tickets').add(questionTicket));
    if (questionMessage) writes.push(tx.objectStore('ticketMessages').add(questionMessage));
    if (questionActivity) writes.push(tx.objectStore('ticketActivities').add(questionActivity));
    if (updatedOrigin.kind === 'question') {
      await syncWaitingParentsForQuestion(tx, updatedOrigin, writes);
    }
    writes.push(tx.objectStore('operations').add(op));
  } catch (error) {
    tx.abort();
    await Promise.allSettled(writes);
    throw error;
  }
  await Promise.all(writes);
  fields.stage = 'commit';
  return {
    status: questionTicket ? 'dispatched' : 'requested',
    originTicket: updatedOrigin,
    assistanceRequest,
    ...(questionTicket ? { questionTicket } : {}),
    ...(blocker ? { blocker } : {}),
  };
}

export async function dispatchAssistanceTx(
  tx: HandoffTx,
  organization: Organization,
  input: DispatchAssistanceInput,
  fields: DiagnosticFields,
): Promise<DispatchAssistanceResult> {
  fields.stage = 'read';
  fields.assistanceRequestId = input.assistanceRequestId;
  const previous = await tx.objectStore('operations').get(input.operationId);
  if (previous !== undefined) {
    const receipt = parseStrict(RecordedOperationSchema, previous, 'operation');
    if (
      receipt.kind !== 'ticket.question.dispatch' ||
      receipt.assistanceRequestId !== input.assistanceRequestId ||
      JSON.stringify(receipt.request) !== JSON.stringify(input)
    ) {
      return { status: 'rejected', reason: 'operation-id-conflict' };
    }
    const [rawOrigin, rawReq, rawQ] = await Promise.all([
      tx.objectStore('tickets').get(receipt.ticketId),
      tx.objectStore('assistanceRequests').get(receipt.assistanceRequestId),
      tx.objectStore('tickets').get(receipt.questionTicketId),
    ]);
    const originTicket = parseStrict(TicketSchema, rawOrigin, 'origin ticket');
    const assistanceRequest = parseStrict(AssistanceRequestSchema, rawReq, 'assistance request');
    const questionTicket = parseStrict(TicketSchema, rawQ, 'question ticket');
    const rawBlocker = assistanceRequest.blockerId
      ? await tx.objectStore('ticketBlockers').get(assistanceRequest.blockerId)
      : undefined;
    const blocker = rawBlocker
      ? parseStrict(TicketBlockerSchema, rawBlocker, 'blocker')
      : undefined;
    fields.ticketId = originTicket.id;
    fields.ticketKey = originTicket.key;
    fields.questionTicketId = questionTicket.id;
    fields.questionTicketKey = questionTicket.key;
    return {
      status: 'replayed',
      originTicket,
      assistanceRequest,
      questionTicket,
      ...(blocker ? { blocker } : {}),
    };
  }

  const rawReq = await tx.objectStore('assistanceRequests').get(input.assistanceRequestId);
  if (!rawReq) return { status: 'rejected', reason: 'request-not-found' };
  const request = parseStrict(AssistanceRequestSchema, rawReq, 'assistance request');
  if (request.companyId !== organization.companyId) {
    throw new HandoffStoredDataError('Foreign assistance request');
  }
  fields.companyId = organization.companyId;
  fields.observedRevision = organization.orgRevision;
  fields.ticketId = request.originTicketId;
  fields.ticketKey = request.originTicketKey;
  fields.routingManagerId = request.routingManagerId;
  fields.receivingManagerId = request.receivingManagerId;
  fields.targetAgentId = request.targetAgentId;
  fields.routeKind = request.routeKind;

  if (request.status === 'dispatched') {
    return { status: 'rejected', reason: 'already-dispatched' };
  }
  if (request.status === 'cancelled') {
    return { status: 'rejected', reason: 'unsupported-route' };
  }
  if (input.actor.kind !== 'agent' || input.actor.agentId !== request.routingManagerId) {
    return { status: 'rejected', reason: 'not-routing-manager' };
  }
  const actorAgentId = input.actor.agentId;
  const requesterAgent = organization.agents.find((a) => a.id === request.requesterAgentId);
  const routingManager = organization.agents.find((a) => a.id === actorAgentId);
  const targetAgent = organization.agents.find((a) => a.id === request.targetAgentId);
  if (
    !requesterAgent ||
    requesterAgent.managerId !== actorAgentId ||
    !routingManager ||
    routingManager.kind !== 'manager'
  ) {
    return { status: 'rejected', reason: 'reporting-line-changed' };
  }
  const liveRoute = targetAgent
    ? resolveQuestionRoute(organization, requesterAgent.id, targetAgent.id)
    : ({ supported: false, reason: 'unsupported-route' } as const);
  if (
    !liveRoute.supported ||
    liveRoute.routeKind !== 'sme-via-manager' ||
    liveRoute.routingManagerId !== actorAgentId
  ) {
    return { status: 'rejected', reason: 'unsupported-route' };
  }
  const receivingManager = organization.agents.find((a) => a.id === liveRoute.receivingManagerId);
  if (!receivingManager || receivingManager.kind !== 'manager') {
    return { status: 'rejected', reason: 'unsupported-route' };
  }
  const receivingBoard = boardForAgent(organization, receivingManager);
  fields.receivingManagerId = receivingManager.id;
  const rawOrigin = await tx.objectStore('tickets').get(request.originTicketId);
  if (!rawOrigin) throw new HandoffStoredDataError('Missing origin ticket');
  const originTicket = parseStrict(TicketSchema, rawOrigin, 'origin ticket');

  const savedCounter = await tx.objectStore('ticketCounters').get(receivingBoard.id);
  const counter =
    savedCounter === undefined
      ? null
      : parseStrict(TicketCounterSchema, savedCounter, 'ticket counter');
  const number = (counter?.lastNumber ?? 0) + 1;
  const at = new Date().toISOString();
  const qId = newTicketId();
  const qMsgId = newMessageId();
  const summary = summarizePrompt(request.questionPrompt);

  const questionTicket: Ticket = {
    id: qId,
    key: formatTicketKey(receivingBoard.prefix, number),
    number,
    boardId: receivingBoard.id,
    companyId: organization.companyId,
    kind: 'question',
    state: { status: 'todo' },
    requester: { kind: 'agent', agentId: request.requesterAgentId },
    assigneeAgentId: receivingManager.id,
    nextActor: { kind: 'agent', agentId: receivingManager.id },
    brief: {
      title: summary,
      outcome: request.questionPrompt,
    },
    openingMessageId: qMsgId,
    openingMessage: request.questionPrompt,
    messageCount: 1,
    activityCount: 1,
    originalReadyAt: at,
    createdAt: at,
    updatedAt: at,
  };
  const questionMessage: TicketMessage = {
    id: qMsgId,
    ticketId: qId,
    sequence: 1,
    actor: { kind: 'agent', agentId: request.requesterAgentId },
    body: request.questionPrompt,
    createdAt: at,
    operationId: input.operationId,
  };
  const questionActivity: TicketActivity = {
    id: newActivityId(),
    ticketId: qId,
    sequence: 1,
    at,
    operationId: input.operationId,
    kind: 'ticket-created',
    actor: { kind: 'agent', agentId: request.requesterAgentId },
    toStatus: 'todo',
    origin: {
      parentId: originTicket.id,
      receivingBoardId: receivingBoard.id,
      firstManagerId: receivingManager.id,
      requestedTargetAgentId: request.targetAgentId,
      dispatchedByAgentId: input.actor.agentId,
      assistanceRequestId: request.id,
    },
  };
  const updatedRequest: AssistanceRequest = {
    ...request,
    receivingManagerId: receivingManager.id,
    receivingBoardId: receivingBoard.id,
    status: 'dispatched',
    questionTicketId: questionTicket.id,
    questionTicketKey: questionTicket.key,
    dispatchedAt: at,
    dispatchedByAgentId: input.actor.agentId,
  };

  let updatedBlocker: TicketBlocker | undefined;
  if (request.blockerId) {
    const rawBlocker = await tx.objectStore('ticketBlockers').get(request.blockerId);
    if (rawBlocker) {
      const parsedBlocker = parseStrict(TicketBlockerSchema, rawBlocker, 'blocker');
      if (parsedBlocker.kind === 'question') {
        updatedBlocker = {
          ...parsedBlocker,
          receivingManagerId: receivingManager.id,
          questionTicketId: questionTicket.id,
          questionTicketKey: questionTicket.key,
        };
      }
    }
  }

  let nextOriginActor = originTicket.nextActor;
  if (originTicket.state.status === 'waiting') {
    const allBlockers = parseStrict(
      z.array(TicketBlockerSchema),
      await tx.objectStore('ticketBlockers').index('by-ticket').getAll(originTicket.id),
      'origin blockers',
    ).map((b) => (updatedBlocker && b.id === updatedBlocker.id ? updatedBlocker : b));
    const open = allBlockers.filter((b) => b.status === 'open');
    const [allTicketsRaw, allClarRaw] = await Promise.all([
      tx.objectStore('tickets').getAll(),
      tx.objectStore('ticketClarifications').getAll(),
    ]);
    const ticketsById = new Map(
      parseStrict(z.array(TicketSchema), allTicketsRaw, 'tickets').map((t) => [t.id, t]),
    );
    ticketsById.set(questionTicket.id, questionTicket);
    const clarById = new Map(
      parseStrict(z.array(TicketClarificationSchema), allClarRaw, 'clarifications').map((c) => [
        c.id,
        c,
      ]),
    );
    nextOriginActor = resolveWaitingNextActor(originTicket, open, ticketsById, clarById);
  }

  const updatedOrigin: Ticket = {
    ...originTicket,
    nextActor: nextOriginActor,
    activityCount: originTicket.activityCount + 1,
    updatedAt: at,
  };
  const originActivity: TicketActivity = {
    id: newActivityId(),
    ticketId: originTicket.id,
    sequence: updatedOrigin.activityCount,
    at,
    operationId: input.operationId,
    kind: 'ticket-question-dispatched',
    actor: input.actor,
    assistanceRequestId: request.id,
    questionTicketId: questionTicket.id,
    questionTicketKey: questionTicket.key,
    receivingManagerId: receivingManager.id,
  };
  const op: RecordedOperation = {
    kind: 'ticket.question.dispatch',
    operationId: input.operationId,
    ticketId: originTicket.id,
    assistanceRequestId: request.id,
    questionTicketId: questionTicket.id,
    activityId: originActivity.id,
    recordedAt: at,
    request: input,
  };

  fields.questionTicketId = questionTicket.id;
  fields.questionTicketKey = questionTicket.key;
  fields.receivingBoardId = receivingBoard.id;
  fields.state = updatedOrigin.state.status;
  if (updatedBlocker) fields.blockerId = updatedBlocker.id;

  fields.stage = 'write';
  const writes: Promise<unknown>[] = [];
  try {
    writes.push(
      tx.objectStore('ticketCounters').put({ boardId: receivingBoard.id, lastNumber: number }),
    );
    writes.push(tx.objectStore('tickets').add(questionTicket));
    writes.push(tx.objectStore('ticketMessages').add(questionMessage));
    writes.push(tx.objectStore('ticketActivities').add(questionActivity));
    writes.push(tx.objectStore('assistanceRequests').put(updatedRequest));
    if (updatedBlocker) writes.push(tx.objectStore('ticketBlockers').put(updatedBlocker));
    writes.push(tx.objectStore('tickets').put(updatedOrigin));
    writes.push(tx.objectStore('ticketActivities').add(originActivity));
    if (updatedOrigin.kind === 'question') {
      await syncWaitingParentsForQuestion(tx, updatedOrigin, writes);
    }
    writes.push(tx.objectStore('operations').add(op));
  } catch (error) {
    tx.abort();
    await Promise.allSettled(writes);
    throw error;
  }
  await Promise.all(writes);
  fields.stage = 'commit';
  return {
    status: 'dispatched',
    originTicket: updatedOrigin,
    assistanceRequest: updatedRequest,
    questionTicket,
    ...(updatedBlocker ? { blocker: updatedBlocker } : {}),
  };
}

async function openOwnerEscalationThread(
  tx: HandoffTx,
  organization: Organization,
  ticket: Ticket,
  clarificationId: ClarificationId,
  question: string,
  rootActor: Extract<Actor, { kind: 'agent' }>,
  operationId: TicketActivity['operationId'],
  at: string,
  writes: Promise<unknown>[],
): Promise<Ticket> {
  const rootBoard = organization.boards.find((b) => b.id === organization.boardId);
  if (!rootBoard) throw new HandoffStoredDataError('Missing root board');
  const savedCounter = await tx.objectStore('ticketCounters').get(rootBoard.id);
  const counter =
    savedCounter === undefined
      ? null
      : parseStrict(TicketCounterSchema, savedCounter, 'ticket counter');
  const number = (counter?.lastNumber ?? 0) + 1;
  const threadId = newTicketId();
  const msgId = newMessageId();
  const body = `Escalation from ${ticket.key}: ${question}`;
  const ownerThread: Ticket = {
    id: threadId,
    key: formatTicketKey(rootBoard.prefix, number),
    number,
    boardId: rootBoard.id,
    companyId: organization.companyId,
    kind: 'question',
    state: {
      status: 'waiting',
      waitingSince: at,
      resumeTo: 'todo',
    },
    requester: { kind: 'owner' },
    assigneeAgentId: organization.rootAgentId,
    nextActor: { kind: 'owner' },
    escalationLink: {
      ticketId: ticket.id,
      ticketKey: ticket.key,
      clarificationId,
    },
    openingMessageId: msgId,
    openingMessage: body,
    messageCount: 1,
    activityCount: 1,
    originalReadyAt: at,
    createdAt: at,
    updatedAt: at,
  };
  const message: TicketMessage = {
    id: msgId,
    ticketId: threadId,
    sequence: 1,
    actor: rootActor,
    body,
    createdAt: at,
    operationId,
  };
  const activity: TicketActivity = {
    id: newActivityId(),
    ticketId: threadId,
    sequence: 1,
    at,
    operationId,
    kind: 'ticket-created',
    actor: rootActor,
    toStatus: 'waiting',
  };
  writes.push(tx.objectStore('ticketCounters').put({ boardId: rootBoard.id, lastNumber: number }));
  writes.push(tx.objectStore('tickets').add(ownerThread));
  writes.push(tx.objectStore('ticketMessages').add(message));
  writes.push(tx.objectStore('ticketActivities').add(activity));
  return ownerThread;
}

export async function createClarificationTx(
  tx: HandoffTx,
  organization: Organization,
  input: CreateClarificationInput,
  fields: DiagnosticFields,
): Promise<ClarificationActionResult> {
  fields.stage = 'read';
  fields.routeKind = input.routeKind;
  fields.blocking = input.blocking;
  fields.hopAction = 'opened';

  const previous = await tx.objectStore('operations').get(input.operationId);
  if (previous !== undefined) {
    const receipt = parseStrict(RecordedOperationSchema, previous, 'operation');
    if (
      receipt.kind !== 'ticket.clarification.create' ||
      receipt.ticketId !== input.ticketId ||
      JSON.stringify(receipt.request) !== JSON.stringify(input)
    ) {
      return { status: 'rejected', reason: 'operation-id-conflict' };
    }
    const [rawTicket, rawClar, rawBlocker, rawThread] = await Promise.all([
      tx.objectStore('tickets').get(receipt.ticketId),
      tx.objectStore('ticketClarifications').get(receipt.clarificationId),
      receipt.blockerId ? tx.objectStore('ticketBlockers').get(receipt.blockerId) : undefined,
      receipt.ownerThreadTicketId
        ? tx.objectStore('tickets').get(receipt.ownerThreadTicketId)
        : undefined,
    ]);
    const ticket = parseStrict(TicketSchema, rawTicket, 'ticket');
    const clarification = parseStrict(TicketClarificationSchema, rawClar, 'clarification');
    const blocker = rawBlocker
      ? parseStrict(TicketBlockerSchema, rawBlocker, 'blocker')
      : undefined;
    const ownerThread = rawThread
      ? parseStrict(TicketSchema, rawThread, 'owner thread')
      : undefined;
    fields.clarificationId = clarification.id;
    fields.ticketId = ticket.id;
    fields.ticketKey = ticket.key;
    return {
      status: 'replayed',
      ticket,
      clarification,
      ...(blocker ? { blocker } : {}),
      ...(ownerThread ? { ownerThread } : {}),
    };
  }

  if (!input.question) {
    return { status: 'rejected', reason: 'question-empty' };
  }
  const rawTicket = await tx.objectStore('tickets').get(input.ticketId);
  if (!rawTicket) return { status: 'rejected', reason: 'ticket-not-found' };
  const ticket = parseStrict(TicketSchema, rawTicket, 'ticket');
  if (ticket.companyId !== organization.companyId) {
    throw new HandoffStoredDataError('Foreign ticket');
  }
  fields.companyId = organization.companyId;
  fields.observedRevision = organization.orgRevision;
  fields.ticketId = ticket.id;
  fields.ticketKey = ticket.key;
  fields.boardId = ticket.boardId;
  fields.previousState = ticket.state.status;

  if (input.actor.kind !== 'agent') {
    return { status: 'rejected', reason: 'claim-required' };
  }
  const isAssigneeEligible =
    ticket.assigneeAgentId === input.actor.agentId &&
    ((ticket.state.status === 'in-progress' &&
      ticket.state.claimedByAgentId === input.actor.agentId) ||
      (ticket.state.status === 'waiting' && ticket.state.resumeTo === 'todo'));
  const isReviewerEligible =
    input.routeKind === 'escalation' &&
    ticket.state.status === 'in-review' &&
    ticket.state.reviewPhase === 'active' &&
    sameActor(ticket.state.reviewClaimedBy, input.actor);
  if (!isAssigneeEligible && !isReviewerEligible) {
    return { status: 'rejected', reason: 'claim-required' };
  }

  const range = IDBKeyRange.bound([ticket.id, 1], [ticket.id, Number.MAX_SAFE_INTEGER]);
  const activities = parseStrict(
    z.array(TicketActivitySchema),
    await tx.objectStore('ticketActivities').index('by-ticket-sequence').getAll(range),
    'ticket activities',
  );
  const actorAgent = organization.agents.find(
    (a) => input.actor.kind === 'agent' && a.id === input.actor.agentId,
  );
  if (!actorAgent) throw new HandoffStoredDataError('Missing actor agent');

  const at = new Date().toISOString();
  const clarificationId = newClarificationId();
  let respondent: Actor | null;
  let ownerThread: Ticket | undefined;
  const writes: Promise<unknown>[] = [];

  if (input.routeKind === 'brief') {
    respondent = findUpstreamBriefRespondent(ticket, activities, input.actor.agentId);
  } else {
    if (actorAgent.managerId !== null) {
      respondent = { kind: 'agent', agentId: actorAgent.managerId };
    } else {
      respondent = { kind: 'owner' };
      ownerThread = await openOwnerEscalationThread(
        tx,
        organization,
        ticket,
        clarificationId,
        input.question,
        input.actor,
        input.operationId,
        at,
        writes,
      );
    }
  }
  if (!respondent) {
    return { status: 'rejected', reason: 'no-respondent' };
  }
  fields.authorizedRespondent = respondent;
  if (ownerThread) {
    fields.ownerThreadTicketId = ownerThread.id;
    fields.ownerThreadTicketKey = ownerThread.key;
  }

  const existingBlockers = parseStrict(
    z.array(TicketBlockerSchema),
    await tx.objectStore('ticketBlockers').index('by-ticket').getAll(ticket.id),
    'ticket blockers',
  );
  const openBefore = existingBlockers.filter((b) => b.status === 'open');
  fields.blockerCountBefore = openBefore.length;

  let blocker: TicketBlocker | undefined;
  let pausedRevision: TicketRevision | undefined;
  let nextState = ticket.state;
  let nextActor = ticket.nextActor;

  if (input.blocking) {
    const blockerId = newBlockerId();
    blocker = {
      id: blockerId,
      kind: 'clarification',
      companyId: organization.companyId,
      ticketId: ticket.id,
      clarificationId,
      status: 'open',
      createdAt: at,
    };
    fields.blockerId = blockerId;
    fields.blockerCountAfter = openBefore.length + 1;
    fields.blockerIds = [...openBefore.map((b) => b.id), blockerId];

    if (ticket.state.status === 'in-progress') {
      nextState = { status: 'waiting', waitingSince: at, resumeTo: 'todo' };
      nextActor = respondent;
    } else if (ticket.state.status === 'in-review') {
      const rawRev = await tx.objectStore('ticketRevisions').get(ticket.state.revisionId);
      const rev = parseStrict(TicketRevisionSchema, rawRev, 'paused revision');
      pausedRevision = {
        id: rev.id,
        ticketId: rev.ticketId,
        revision: rev.revision,
        kind: rev.kind,
        submittedByAgentId: rev.submittedByAgentId,
        submittedAt: rev.submittedAt,
        executionAttemptId: rev.executionAttemptId,
        result: rev.result,
        evidence: rev.evidence,
        reviewer: rev.reviewer,
        reviewStatus: 'paused',
        operationId: rev.operationId,
        ...(rev.decision ? { decision: rev.decision } : {}),
      };
      nextState = {
        status: 'waiting',
        waitingSince: at,
        resumeTo: 'in-review',
        pausedRevisionId: rev.id,
        pausedRevisionNumber: rev.revision,
      };
      nextActor = respondent;
    }
  } else {
    fields.blockerCountAfter = openBefore.length;
  }

  const clarification: TicketClarification = {
    id: clarificationId,
    companyId: organization.companyId,
    ticketId: ticket.id,
    ticketKey: ticket.key,
    routeKind: input.routeKind,
    requester: input.actor,
    currentRespondent: respondent,
    blocking: input.blocking,
    ...(blocker ? { blockerId: blocker.id } : {}),
    question: input.question,
    status: 'open',
    createdAt: at,
    updatedAt: at,
    hops: [
      {
        at,
        actor: input.actor,
        action: ownerThread ? 'linked-owner-thread' : 'opened',
        toRespondent: respondent,
        ...(ownerThread
          ? { ownerThreadTicketId: ownerThread.id, ownerThreadTicketKey: ownerThread.key }
          : {}),
      },
    ],
    ...(ownerThread
      ? { ownerThreadTicketId: ownerThread.id, ownerThreadTicketKey: ownerThread.key }
      : {}),
    operationId: input.operationId,
  };
  const updatedTicket: Ticket = {
    ...ticket,
    state: nextState,
    nextActor,
    activityCount: ticket.activityCount + 1,
    updatedAt: at,
  };
  const activity: TicketActivity = {
    id: newActivityId(),
    ticketId: ticket.id,
    sequence: updatedTicket.activityCount,
    at,
    operationId: input.operationId,
    kind: 'ticket-clarification-opened',
    actor: input.actor,
    clarificationId,
    routeKind: input.routeKind,
    respondent,
    blocking: input.blocking,
    ...(blocker ? { blockerId: blocker.id } : {}),
    ...(ownerThread
      ? { ownerThreadTicketId: ownerThread.id, ownerThreadTicketKey: ownerThread.key }
      : {}),
  };
  const op: RecordedOperation = {
    kind: 'ticket.clarification.create',
    operationId: input.operationId,
    ticketId: ticket.id,
    clarificationId,
    ...(blocker ? { blockerId: blocker.id } : {}),
    ...(ownerThread ? { ownerThreadTicketId: ownerThread.id } : {}),
    activityId: activity.id,
    recordedAt: at,
    request: input,
  };

  fields.clarificationId = clarificationId;
  fields.state = updatedTicket.state.status;
  fields.activitySequence = activity.sequence;

  fields.stage = 'write';
  try {
    writes.push(tx.objectStore('ticketClarifications').add(clarification));
    writes.push(tx.objectStore('tickets').put(updatedTicket));
    writes.push(tx.objectStore('ticketActivities').add(activity));
    if (blocker) writes.push(tx.objectStore('ticketBlockers').add(blocker));
    if (pausedRevision) writes.push(tx.objectStore('ticketRevisions').put(pausedRevision));
    if (updatedTicket.kind === 'question') {
      await syncWaitingParentsForQuestion(tx, updatedTicket, writes);
    }
    writes.push(tx.objectStore('operations').add(op));
  } catch (error) {
    tx.abort();
    await Promise.allSettled(writes);
    throw error;
  }
  await Promise.all(writes);
  fields.stage = 'commit';
  return {
    status: 'created',
    ticket: updatedTicket,
    clarification,
    ...(blocker ? { blocker } : {}),
    ...(ownerThread ? { ownerThread } : {}),
  };
}

export async function advanceClarificationTx(
  tx: HandoffTx,
  organization: Organization,
  input: AdvanceClarificationInput,
  fields: DiagnosticFields,
): Promise<ClarificationActionResult> {
  fields.stage = 'read';
  fields.clarificationId = input.clarificationId;
  fields.hopAction = input.action;
  fields.attemptedRespondent = input.actor;

  const previous = await tx.objectStore('operations').get(input.operationId);
  if (previous !== undefined) {
    const receipt = parseStrict(RecordedOperationSchema, previous, 'operation');
    if (
      receipt.kind !== 'ticket.clarification.advance' ||
      receipt.clarificationId !== input.clarificationId ||
      JSON.stringify(receipt.request) !== JSON.stringify(input)
    ) {
      return { status: 'rejected', reason: 'operation-id-conflict' };
    }
    const [rawTicket, rawClar, rawThread] = await Promise.all([
      tx.objectStore('tickets').get(receipt.ticketId),
      tx.objectStore('ticketClarifications').get(receipt.clarificationId),
      receipt.ownerThreadTicketId
        ? tx.objectStore('tickets').get(receipt.ownerThreadTicketId)
        : undefined,
    ]);
    const ticket = parseStrict(TicketSchema, rawTicket, 'ticket');
    const clarification = parseStrict(TicketClarificationSchema, rawClar, 'clarification');
    const ownerThread = rawThread
      ? parseStrict(TicketSchema, rawThread, 'owner thread')
      : undefined;
    return {
      status: 'replayed',
      ticket,
      clarification,
      ...(ownerThread ? { ownerThread } : {}),
    };
  }

  const [rawTicket, rawClar] = await Promise.all([
    tx.objectStore('tickets').get(input.ticketId),
    tx.objectStore('ticketClarifications').get(input.clarificationId),
  ]);
  if (!rawTicket) return { status: 'rejected', reason: 'ticket-not-found' };
  if (!rawClar) return { status: 'rejected', reason: 'clarification-not-found' };
  const ticket = parseStrict(TicketSchema, rawTicket, 'ticket');
  const clarification = parseStrict(TicketClarificationSchema, rawClar, 'clarification');
  if (clarification.ticketId !== ticket.id || ticket.companyId !== organization.companyId) {
    return { status: 'rejected', reason: 'clarification-not-found' };
  }
  fields.companyId = organization.companyId;
  fields.observedRevision = organization.orgRevision;
  fields.ticketId = ticket.id;
  fields.ticketKey = ticket.key;
  fields.routeKind = clarification.routeKind;
  fields.authorizedRespondent = clarification.currentRespondent;

  if (clarification.status !== 'open') {
    return { status: 'rejected', reason: 'already-resolved' };
  }
  if (input.actor.kind !== 'agent' || !sameActor(input.actor, clarification.currentRespondent)) {
    return { status: 'rejected', reason: 'wrong-respondent' };
  }
  const actorAgent = organization.agents.find(
    (a) => input.actor.kind === 'agent' && a.id === input.actor.agentId,
  );
  if (!actorAgent) throw new HandoffStoredDataError('Missing actor agent');

  const at = new Date().toISOString();
  const writes: Promise<unknown>[] = [];
  let toRespondent: Actor;
  let ownerThread: Ticket | undefined;

  if (input.action === 'forward-brief') {
    if (clarification.routeKind !== 'brief') {
      return { status: 'rejected', reason: 'invalid-hop' };
    }
    const range = IDBKeyRange.bound([ticket.id, 1], [ticket.id, Number.MAX_SAFE_INTEGER]);
    const activities = parseStrict(
      z.array(TicketActivitySchema),
      await tx.objectStore('ticketActivities').index('by-ticket-sequence').getAll(range),
      'ticket activities',
    );
    const upstream = findUpstreamBriefRespondent(ticket, activities, actorAgent.id);
    if (
      !upstream ||
      sameActor(upstream, clarification.requester) ||
      clarification.hops.some(
        (hop) => sameActor(hop.actor, upstream) || sameActor(hop.toRespondent, upstream),
      )
    ) {
      return { status: 'rejected', reason: 'invalid-hop' };
    }
    toRespondent = upstream;
  } else if (input.action === 'escalate-manager') {
    if (clarification.routeKind !== 'escalation' || actorAgent.managerId === null) {
      return { status: 'rejected', reason: 'invalid-hop' };
    }
    toRespondent = { kind: 'agent', agentId: actorAgent.managerId };
  } else {
    // escalate-owner
    if (clarification.routeKind !== 'escalation') {
      return { status: 'rejected', reason: 'invalid-hop' };
    }
    if (actorAgent.id !== organization.rootAgentId || actorAgent.managerId !== null) {
      return { status: 'rejected', reason: 'skip-to-owner-not-allowed' };
    }
    toRespondent = { kind: 'owner' };
    ownerThread = await openOwnerEscalationThread(
      tx,
      organization,
      ticket,
      clarification.id,
      input.note || clarification.question,
      input.actor,
      input.operationId,
      at,
      writes,
    );
    fields.ownerThreadTicketId = ownerThread.id;
    fields.ownerThreadTicketKey = ownerThread.key;
  }

  const updatedClarification: TicketClarification = {
    ...clarification,
    currentRespondent: toRespondent,
    updatedAt: at,
    hops: [
      ...clarification.hops,
      {
        at,
        actor: input.actor,
        action: ownerThread
          ? 'linked-owner-thread'
          : input.action === 'forward-brief'
            ? 'forwarded'
            : 'escalated',
        toRespondent,
        ...(input.note ? { note: input.note } : {}),
        ...(ownerThread
          ? { ownerThreadTicketId: ownerThread.id, ownerThreadTicketKey: ownerThread.key }
          : {}),
      },
    ],
    ...(ownerThread
      ? { ownerThreadTicketId: ownerThread.id, ownerThreadTicketKey: ownerThread.key }
      : {}),
  };

  let nextActor = ticket.nextActor;
  if (ticket.state.status === 'waiting') {
    const allBlockers = parseStrict(
      z.array(TicketBlockerSchema),
      await tx.objectStore('ticketBlockers').index('by-ticket').getAll(ticket.id),
      'ticket blockers',
    );
    const open = allBlockers.filter((b) => b.status === 'open');
    const [allTicketsRaw, allClarRaw] = await Promise.all([
      tx.objectStore('tickets').getAll(),
      tx.objectStore('ticketClarifications').getAll(),
    ]);
    const ticketsById = new Map(
      parseStrict(z.array(TicketSchema), allTicketsRaw, 'tickets').map((t) => [t.id, t]),
    );
    const clarById = new Map(
      parseStrict(z.array(TicketClarificationSchema), allClarRaw, 'clarifications').map((c) => [
        c.id,
        c,
      ]),
    );
    clarById.set(updatedClarification.id, updatedClarification);
    nextActor = resolveWaitingNextActor(ticket, open, ticketsById, clarById);
  }

  const updatedTicket: Ticket = {
    ...ticket,
    nextActor,
    activityCount: ticket.activityCount + 1,
    updatedAt: at,
  };
  const activity: TicketActivity = {
    id: newActivityId(),
    ticketId: ticket.id,
    sequence: updatedTicket.activityCount,
    at,
    operationId: input.operationId,
    kind: 'ticket-clarification-advanced',
    actor: input.actor,
    clarificationId: clarification.id,
    action: input.action,
    toRespondent,
    ...(ownerThread
      ? { ownerThreadTicketId: ownerThread.id, ownerThreadTicketKey: ownerThread.key }
      : {}),
  };
  const op: RecordedOperation = {
    kind: 'ticket.clarification.advance',
    operationId: input.operationId,
    ticketId: ticket.id,
    clarificationId: clarification.id,
    ...(ownerThread ? { ownerThreadTicketId: ownerThread.id } : {}),
    activityId: activity.id,
    recordedAt: at,
    request: input,
  };

  fields.authorizedRespondent = toRespondent;
  fields.state = updatedTicket.state.status;
  fields.activitySequence = activity.sequence;

  fields.stage = 'write';
  try {
    writes.push(tx.objectStore('ticketClarifications').put(updatedClarification));
    writes.push(tx.objectStore('tickets').put(updatedTicket));
    writes.push(tx.objectStore('ticketActivities').add(activity));
    if (updatedTicket.kind === 'question') {
      await syncWaitingParentsForQuestion(tx, updatedTicket, writes);
    }
    writes.push(tx.objectStore('operations').add(op));
  } catch (error) {
    tx.abort();
    await Promise.allSettled(writes);
    throw error;
  }
  await Promise.all(writes);
  fields.stage = 'commit';
  return {
    status: input.action === 'forward-brief' ? 'forwarded' : 'escalated',
    ticket: updatedTicket,
    clarification: updatedClarification,
    ...(ownerThread ? { ownerThread } : {}),
  };
}

export async function resolveClarificationTx(
  tx: HandoffTx,
  organization: Organization,
  input: ResolveClarificationInput,
  fields: DiagnosticFields,
): Promise<ClarificationActionResult> {
  fields.stage = 'read';
  fields.clarificationId = input.clarificationId;
  fields.hopAction = 'resolved';
  fields.attemptedRespondent = input.actor;

  const previous = await tx.objectStore('operations').get(input.operationId);
  if (previous !== undefined) {
    const receipt = parseStrict(RecordedOperationSchema, previous, 'operation');
    if (
      receipt.kind !== 'ticket.clarification.resolve' ||
      receipt.clarificationId !== input.clarificationId ||
      JSON.stringify(receipt.request) !== JSON.stringify(input)
    ) {
      return { status: 'rejected', reason: 'operation-id-conflict' };
    }
    const [rawTicket, rawClar, rawBlocker] = await Promise.all([
      tx.objectStore('tickets').get(receipt.ticketId),
      tx.objectStore('ticketClarifications').get(receipt.clarificationId),
      receipt.blockerId ? tx.objectStore('ticketBlockers').get(receipt.blockerId) : undefined,
    ]);
    const ticket = parseStrict(TicketSchema, rawTicket, 'ticket');
    const clarification = parseStrict(TicketClarificationSchema, rawClar, 'clarification');
    const blocker = rawBlocker
      ? parseStrict(TicketBlockerSchema, rawBlocker, 'blocker')
      : undefined;
    fields.ticketId = ticket.id;
    fields.ticketKey = ticket.key;
    if (blocker) fields.blockerId = blocker.id;
    return {
      status: 'replayed',
      ticket,
      clarification,
      ...(blocker ? { blocker } : {}),
    };
  }

  const [rawTicket, rawClar] = await Promise.all([
    tx.objectStore('tickets').get(input.ticketId),
    tx.objectStore('ticketClarifications').get(input.clarificationId),
  ]);
  if (!rawTicket) return { status: 'rejected', reason: 'ticket-not-found' };
  if (!rawClar) return { status: 'rejected', reason: 'clarification-not-found' };
  const ticket = parseStrict(TicketSchema, rawTicket, 'ticket');
  const clarification = parseStrict(TicketClarificationSchema, rawClar, 'clarification');
  if (clarification.ticketId !== ticket.id || ticket.companyId !== organization.companyId) {
    return { status: 'rejected', reason: 'clarification-not-found' };
  }
  fields.companyId = organization.companyId;
  fields.observedRevision = organization.orgRevision;
  fields.ticketId = ticket.id;
  fields.ticketKey = ticket.key;
  fields.boardId = ticket.boardId;
  fields.previousState = ticket.state.status;
  fields.routeKind = clarification.routeKind;
  fields.authorizedRespondent = clarification.currentRespondent;

  if (clarification.status !== 'open') {
    return { status: 'rejected', reason: 'already-resolved' };
  }

  let decisionText = input.decision;
  let sourceDecision = 'Direct respondent direction';
  let ownerThreadToClose: Ticket | undefined;

  if (clarification.ownerThreadTicketId) {
    // Only the root manager links the owner's reply back from Talk to Rowan to the ticket.
    const rootActor: Actor = { kind: 'agent', agentId: organization.rootAgentId };
    fields.authorizedRespondent = rootActor;
    if (!sameActor(input.actor, rootActor)) {
      return { status: 'rejected', reason: 'wrong-respondent' };
    }
    const threadRaw = await tx.objectStore('tickets').get(clarification.ownerThreadTicketId);
    if (!threadRaw) throw new HandoffStoredDataError('Missing owner escalation thread');
    const thread = parseStrict(TicketSchema, threadRaw, 'owner thread');
    const msgRange = IDBKeyRange.bound([thread.id, 1], [thread.id, Number.MAX_SAFE_INTEGER]);
    const threadMessages = parseStrict(
      z.array(TicketMessageSchema),
      await tx.objectStore('ticketMessages').index('by-ticket-sequence').getAll(msgRange),
      'owner thread messages',
    );
    const ownerReply = threadMessages.findLast((msg) => msg.actor.kind === 'owner');
    if (!ownerReply) {
      return { status: 'rejected', reason: 'owner-reply-required' };
    }
    // Always bind owner-thread resolution to the latest stored owner reply read inside this transaction.
    decisionText = ownerReply.body;
    sourceDecision = `Owner reply via ${thread.key}`;
    fields.ownerThreadTicketId = thread.id;
    fields.ownerThreadTicketKey = thread.key;
    fields.decisionSourceCode = 'owner-chat-link';
    ownerThreadToClose = thread;
  } else {
    if (!sameActor(input.actor, clarification.currentRespondent)) {
      return { status: 'rejected', reason: 'wrong-respondent' };
    }
    if (!decisionText) {
      return { status: 'rejected', reason: 'decision-empty' };
    }
    fields.decisionSourceCode = 'direct-respondent';
  }

  const at = new Date().toISOString();
  const ticketBlockers = parseStrict(
    z.array(TicketBlockerSchema),
    await tx.objectStore('ticketBlockers').index('by-ticket').getAll(ticket.id),
    'ticket blockers',
  );
  const openBefore = ticketBlockers.filter((b) => b.status === 'open');
  const matchingBlocker = openBefore.find(
    (b) => b.kind === 'clarification' && b.clarificationId === clarification.id,
  );
  let updatedBlocker: TicketBlocker | undefined;
  if (matchingBlocker && matchingBlocker.kind === 'clarification') {
    updatedBlocker = {
      ...matchingBlocker,
      status: 'resolved',
      resolvedAt: at,
      resolvedBy: input.actor,
      decisionSource: sourceDecision,
    };
  }
  const remainingOpen = openBefore.filter((b) => b.id !== matchingBlocker?.id);
  fields.blockerCountBefore = openBefore.length;
  fields.blockerCountAfter = remainingOpen.length;
  if (matchingBlocker) fields.blockerId = matchingBlocker.id;
  fields.blockerIds = remainingOpen.map((b) => b.id);

  let nextState = ticket.state;
  let nextBoardId = ticket.boardId;
  let nextActor = ticket.nextActor;
  let resumedRevision: TicketRevision | undefined;

  if (ticket.state.status === 'waiting') {
    if (remainingOpen.length === 0 && ticket.escalationLink) {
      const rawLinkedClar = await tx
        .objectStore('ticketClarifications')
        .get(ticket.escalationLink.clarificationId);
      const linkedClar = rawLinkedClar
        ? parseStrict(TicketClarificationSchema, rawLinkedClar, 'linked escalation clarification')
        : undefined;
      nextActor = linkedClar?.currentRespondent ?? { kind: 'owner' };
    } else if (remainingOpen.length === 0) {
      const assignee = organization.agents.find((a) => a.id === ticket.assigneeAgentId);
      if (ticket.state.resumeTo === 'todo') {
        nextState = { status: 'todo' };
        nextActor = { kind: 'agent', agentId: ticket.assigneeAgentId };
        if (assignee && assignee.kind === 'sme') {
          nextBoardId = boardForAgent(organization, assignee).id;
        }
      } else {
        const pausedId = ticket.state.pausedRevisionId;
        if (!pausedId) throw new HandoffStoredDataError('Missing paused revision');
        const rawPaused = await tx.objectStore('ticketRevisions').get(pausedId);
        const pausedRev = parseStrict(TicketRevisionSchema, rawPaused, 'paused revision');
        if (!assignee) throw new HandoffStoredDataError('Missing assignee');
        const reviewer = directReviewerForAgent(assignee);
        resumedRevision = {
          id: pausedRev.id,
          ticketId: pausedRev.ticketId,
          revision: pausedRev.revision,
          kind: pausedRev.kind,
          submittedByAgentId: pausedRev.submittedByAgentId,
          submittedAt: pausedRev.submittedAt,
          executionAttemptId: pausedRev.executionAttemptId,
          result: pausedRev.result,
          evidence: pausedRev.evidence,
          reviewer,
          reviewStatus: 'queued',
          operationId: pausedRev.operationId,
          ...(pausedRev.decision ? { decision: pausedRev.decision } : {}),
        };
        nextState = {
          status: 'in-review',
          revisionId: pausedRev.id,
          revisionNumber: pausedRev.revision,
          submittedAt: pausedRev.submittedAt,
          reviewer,
          reviewPhase: 'queued',
        };
        nextActor = reviewer;
      }
    } else {
      const [allTicketsRaw, allClarRaw] = await Promise.all([
        tx.objectStore('tickets').getAll(),
        tx.objectStore('ticketClarifications').getAll(),
      ]);
      const ticketsById = new Map(
        parseStrict(z.array(TicketSchema), allTicketsRaw, 'tickets').map((t) => [t.id, t]),
      );
      const clarById = new Map(
        parseStrict(z.array(TicketClarificationSchema), allClarRaw, 'clarifications').map((c) => [
          c.id,
          c,
        ]),
      );
      nextActor = resolveWaitingNextActor(ticket, remainingOpen, ticketsById, clarById);
    }
  }

  const updatedClarification: TicketClarification = {
    ...clarification,
    status: 'resolved',
    updatedAt: at,
    hops: [
      ...clarification.hops,
      {
        at,
        actor: input.actor,
        action: 'resolved',
        note: sourceDecision,
        ...(ownerThreadToClose
          ? {
              ownerThreadTicketId: ownerThreadToClose.id,
              ownerThreadTicketKey: ownerThreadToClose.key,
            }
          : {}),
      },
    ],
    resolution: {
      decision: decisionText,
      decidedBy: input.actor,
      decidedAt: at,
      sourceDecision,
      ...(ownerThreadToClose
        ? {
            ownerThreadTicketId: ownerThreadToClose.id,
            ownerThreadTicketKey: ownerThreadToClose.key,
          }
        : {}),
    },
  };

  const directionMessage: TicketMessage = {
    id: newMessageId(),
    ticketId: ticket.id,
    sequence: ticket.messageCount + 1,
    actor: input.actor,
    body: `Clarification direction (${sourceDecision}): ${decisionText}`,
    createdAt: at,
    operationId: input.operationId,
  };
  const updatedTicket: Ticket = {
    ...ticket,
    boardId: nextBoardId,
    state: nextState,
    nextActor,
    messageCount: directionMessage.sequence,
    activityCount: ticket.activityCount + 1,
    updatedAt: at,
  };
  const activity: TicketActivity = {
    id: newActivityId(),
    ticketId: ticket.id,
    sequence: updatedTicket.activityCount,
    at,
    operationId: input.operationId,
    kind: 'ticket-clarification-resolved',
    actor: input.actor,
    clarificationId: clarification.id,
    ...(matchingBlocker ? { blockerId: matchingBlocker.id } : {}),
    remainingBlockers: remainingOpen.length,
    toStatus: updatedTicket.state.status,
    ...(nextBoardId !== ticket.boardId ? { toBoardId: nextBoardId } : {}),
    ...(ownerThreadToClose
      ? {
          ownerThreadTicketId: ownerThreadToClose.id,
          ownerThreadTicketKey: ownerThreadToClose.key,
        }
      : {}),
  };
  const op: RecordedOperation = {
    kind: 'ticket.clarification.resolve',
    operationId: input.operationId,
    ticketId: ticket.id,
    clarificationId: clarification.id,
    ...(matchingBlocker ? { blockerId: matchingBlocker.id } : {}),
    activityId: activity.id,
    recordedAt: at,
    request: input,
  };

  let closedOwnerThread: Ticket | undefined;
  if (ownerThreadToClose) {
    closedOwnerThread = {
      ...ownerThreadToClose,
      state: {
        status: 'done',
        completedAt: at,
        approvedBy: input.actor,
      },
      nextActor: { kind: 'owner' },
      updatedAt: at,
    };
  }

  fields.state = updatedTicket.state.status;
  fields.activitySequence = activity.sequence;
  fields.messageId = directionMessage.id;
  fields.messageSequence = directionMessage.sequence;

  fields.stage = 'write';
  const writes: Promise<unknown>[] = [];
  try {
    writes.push(tx.objectStore('ticketClarifications').put(updatedClarification));
    writes.push(tx.objectStore('tickets').put(updatedTicket));
    writes.push(tx.objectStore('ticketMessages').add(directionMessage));
    writes.push(tx.objectStore('ticketActivities').add(activity));
    if (updatedBlocker) writes.push(tx.objectStore('ticketBlockers').put(updatedBlocker));
    if (resumedRevision) writes.push(tx.objectStore('ticketRevisions').put(resumedRevision));
    if (closedOwnerThread) writes.push(tx.objectStore('tickets').put(closedOwnerThread));
    if (updatedTicket.kind === 'question') {
      await syncWaitingParentsForQuestion(tx, updatedTicket, writes);
    }
    writes.push(tx.objectStore('operations').add(op));
  } catch (error) {
    tx.abort();
    await Promise.allSettled(writes);
    throw error;
  }
  await Promise.all(writes);
  fields.stage = 'commit';
  return {
    status: 'resolved',
    ticket: updatedTicket,
    clarification: updatedClarification,
    ...(updatedBlocker ? { blocker: updatedBlocker } : {}),
    ...(closedOwnerThread ? { ownerThread: closedOwnerThread } : {}),
  };
}

export {
  SubmitTicketInputSchema,
  StartReviewInputSchema,
  ReviewDecisionInputSchema,
  QuestionRequestInputSchema,
  DispatchAssistanceInputSchema,
  CreateClarificationInputSchema,
  AdvanceClarificationInputSchema,
  ResolveClarificationInputSchema,
};
