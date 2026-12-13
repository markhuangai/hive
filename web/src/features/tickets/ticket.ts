import { z } from 'zod';
import { AgentIdSchema, type Agent } from '../agents/agent';
import { CompanyIdSchema } from '../organization/company';
import { BoardIdSchema, type TicketPrefix } from './board';
import type { Organization } from '../organization/reporting';
import {
  ActivityIdSchema,
  ActorSchema,
  AgentActorSchema,
  AssistanceRequestIdSchema,
  BlockerIdSchema,
  ClarificationIdSchema,
  DeliveryIdSchema,
  MessageIdSchema,
  OperationIdSchema,
  RevisionIdSchema,
  TicketIdSchema,
  TicketKeySchema,
  TicketKindSchema,
  SubmitTicketInputSchema,
  StartReviewInputSchema,
  ReviewDecisionInputSchema,
  QuestionRequestInputSchema,
  DispatchAssistanceInputSchema,
  CreateClarificationInputSchema,
  AdvanceClarificationInputSchema,
  ResolveClarificationInputSchema,
  type ActivityId,
  type Actor,
  type AssistanceRequest,
  type DeliveredAnswer,
  type MessageId,
  type OperationId,
  type PublicReviewSummary,
  type TicketBlocker,
  type TicketClarification,
  type TicketId,
  type TicketKey,
  type TicketKind,
  type TicketRevision,
} from './handoffs';

export {
  ActivityIdSchema,
  ActorSchema,
  AgentActorSchema,
  AssistanceRequestIdSchema,
  AssistanceRequestSchema,
  AssistanceRouteKindSchema,
  BlockerIdSchema,
  ClarificationHopSchema,
  ClarificationIdSchema,
  ClarificationResolutionSchema,
  ClarificationRouteKindSchema,
  CreateClarificationInputSchema,
  DeliveredAnswerSchema,
  DeliveryIdSchema,
  DispatchAssistanceInputSchema,
  EvidenceIdSchema,
  EvidenceInputItemSchema,
  EvidenceItemSchema,
  EvidenceLinkSchema,
  EvidenceNoteSchema,
  MessageIdSchema,
  OperationIdSchema,
  OwnerActorSchema,
  QuestionRequestInputSchema,
  ResolveClarificationInputSchema,
  ReviewDecisionInputSchema,
  RevisionDecisionSchema,
  RevisionIdSchema,
  StartReviewInputSchema,
  SubmitTicketInputSchema,
  TicketBlockerSchema,
  TicketClarificationSchema,
  TicketIdSchema,
  TicketKeySchema,
  TicketKindSchema,
  TicketRevisionSchema,
  AdvanceClarificationInputSchema,
  directReviewerForAgent,
  isValidEvidenceUrl,
  newAssistanceRequestId,
  newBlockerId,
  newClarificationId,
  newDeliveryId,
  newEvidenceId,
  newRevisionId,
  resolveQuestionRoute,
  type ActivityId,
  type Actor,
  type AdvanceClarificationInput,
  type AgentActor,
  type AssistanceRequest,
  type AssistanceRequestId,
  type AssistanceRouteKind,
  type BlockerId,
  type ClarificationHop,
  type ClarificationId,
  type ClarificationResolution,
  type ClarificationRouteKind,
  type CreateClarificationInput,
  type DeliveredAnswer,
  type DeliveryId,
  type DispatchAssistanceInput,
  type EvidenceId,
  type EvidenceInputItem,
  type EvidenceItem,
  type EvidenceLink,
  type EvidenceNote,
  type MessageId,
  type OperationId,
  type OwnerActor,
  type PublicReviewSummary,
  type QuestionRequestInput,
  type QuestionRouteResolution,
  type ResolveClarificationInput,
  type ReviewDecisionInput,
  type RevisionDecision,
  type RevisionId,
  type StartReviewInput,
  type SubmitTicketInput,
  type TicketBlocker,
  type TicketClarification,
  type TicketId,
  type TicketKey,
  type TicketKind,
  type TicketRevision,
} from './handoffs';

export const TicketStateSchema = z
  .discriminatedUnion('status', [
    z.object({ status: z.literal('todo') }),
    z.object({
      status: z.literal('in-progress'),
      claimedAt: z.iso.datetime(),
      claimedByAgentId: AgentIdSchema,
      executionAttemptId: ActivityIdSchema,
    }),
    z.object({
      status: z.literal('waiting'),
      waitingSince: z.iso.datetime(),
      resumeTo: z.enum(['todo', 'in-review']),
      pausedRevisionId: RevisionIdSchema.optional(),
      pausedRevisionNumber: z.number().int().positive().optional(),
    }),
    z.object({
      status: z.literal('in-review'),
      revisionId: RevisionIdSchema,
      revisionNumber: z.number().int().positive(),
      submittedAt: z.iso.datetime(),
      reviewer: ActorSchema,
      reviewPhase: z.enum(['queued', 'active']),
      reviewClaimedAt: z.iso.datetime().optional(),
      reviewClaimedBy: ActorSchema.optional(),
      reviewAttemptId: ActivityIdSchema.optional(),
    }),
    z.object({
      status: z.literal('done'),
      completedAt: z.iso.datetime(),
      approvedRevisionId: RevisionIdSchema.optional(),
      approvedRevisionNumber: z.number().int().positive().optional(),
      approvedBy: ActorSchema,
      deliveryId: DeliveryIdSchema.optional(),
    }),
  ])
  .superRefine((state, ctx) => {
    if (state.status === 'waiting' && state.resumeTo === 'in-review') {
      if (!state.pausedRevisionId) {
        ctx.addIssue({
          code: 'custom',
          path: ['pausedRevisionId'],
          message: 'pausedRevisionId is required when waiting to resume a review',
        });
      }
      if (state.pausedRevisionNumber === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['pausedRevisionNumber'],
          message: 'pausedRevisionNumber is required when waiting to resume a review',
        });
      }
    }
    if (state.status === 'in-review' && state.reviewPhase === 'active') {
      if (!state.reviewClaimedAt) {
        ctx.addIssue({
          code: 'custom',
          path: ['reviewClaimedAt'],
          message: 'reviewClaimedAt is required for an active review',
        });
      }
      if (!state.reviewClaimedBy) {
        ctx.addIssue({
          code: 'custom',
          path: ['reviewClaimedBy'],
          message: 'reviewClaimedBy is required for an active review',
        });
      }
      if (!state.reviewAttemptId) {
        ctx.addIssue({
          code: 'custom',
          path: ['reviewAttemptId'],
          message: 'reviewAttemptId is required for an active review',
        });
      }
    }
  });
export type TicketState = z.infer<typeof TicketStateSchema>;
export type TicketStatus = TicketState['status'];

export const WorkBriefSchema = z.object({
  title: z.string().trim().min(1),
  outcome: z.string().trim().min(1),
  criteria: z.string().trim().min(1).optional(),
});

export const EscalationLinkSchema = z.object({
  ticketId: TicketIdSchema,
  ticketKey: TicketKeySchema,
  clarificationId: ClarificationIdSchema,
});
export type EscalationLink = z.infer<typeof EscalationLinkSchema>;

export const ClaimInputSchema = z.strictObject({
  actor: ActorSchema,
  operationId: OperationIdSchema,
  boardId: BoardIdSchema,
  ticketId: TicketIdSchema.optional(),
});
export type ClaimInput = z.infer<typeof ClaimInputSchema>;

export const DelegationInputSchema = ClaimInputSchema.extend({
  ticketId: TicketIdSchema,
  expectedAssigneeId: AgentIdSchema,
  expectedRevision: z.number().int().nonnegative(),
  expectedActivityCount: z.number().int().positive(),
  expectedMessageCount: z.number().int().positive(),
  recipientId: AgentIdSchema.nullable(),
  title: z.string().trim(),
  outcome: z.string().trim(),
  criteria: z.string().trim().default(''),
  context: z.string().trim().default(''),
});
export type DelegationInput = z.infer<typeof DelegationInputSchema>;

export const ChildDeliverableInputSchema = DelegationInputSchema.omit({
  recipientId: true,
  context: true,
}).extend({
  receivingBoardId: BoardIdSchema.nullable(),
});
export type ChildDeliverableInput = z.infer<typeof ChildDeliverableInputSchema>;

export function siblingBoards(organization: Organization, senderId: Agent['id']) {
  const sender = organization.agents.find((agent) => agent.id === senderId);
  if (sender?.kind !== 'manager' || sender.managerId === null) return [];
  return organization.boards.filter((board) => {
    const manager = organization.agents.find((agent) => agent.id === board.ownerAgentId);
    return (
      board.companyId === organization.companyId &&
      manager?.kind === 'manager' &&
      manager.id !== sender.id &&
      manager.managerId === sender.managerId
    );
  });
}

export const TicketSchema = z.object({
  id: TicketIdSchema,
  key: TicketKeySchema,
  number: z.number().int().positive(),
  boardId: BoardIdSchema,
  companyId: CompanyIdSchema,
  kind: TicketKindSchema,
  state: TicketStateSchema,
  requester: ActorSchema,
  assigneeAgentId: AgentIdSchema,
  nextActor: ActorSchema,
  brief: WorkBriefSchema.optional(),
  escalationLink: EscalationLinkSchema.optional(),
  openingMessageId: MessageIdSchema,
  openingMessage: z.string().trim().min(1),
  messageCount: z.number().int().positive(),
  activityCount: z.number().int().positive(),
  originalReadyAt: z.iso.datetime(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type Ticket = z.infer<typeof TicketSchema>;

export const TicketMessageSchema = z.object({
  id: MessageIdSchema,
  ticketId: TicketIdSchema,
  sequence: z.number().int().positive(),
  actor: ActorSchema,
  body: z.string().trim().min(1),
  createdAt: z.iso.datetime(),
  operationId: OperationIdSchema,
});
export type TicketMessage = z.infer<typeof TicketMessageSchema>;

export const TicketOriginSchema = z.object({
  parentId: TicketIdSchema,
  receivingBoardId: BoardIdSchema,
  firstManagerId: AgentIdSchema,
  requestedTargetAgentId: AgentIdSchema.optional(),
  dispatchedByAgentId: AgentIdSchema.optional(),
  assistanceRequestId: AssistanceRequestIdSchema.optional(),
});
export type TicketOrigin = z.infer<typeof TicketOriginSchema>;

export const TicketActivitySchema = z.discriminatedUnion('kind', [
  z.object({
    id: ActivityIdSchema,
    ticketId: TicketIdSchema,
    sequence: z.number().int().positive(),
    at: z.iso.datetime(),
    operationId: OperationIdSchema,
    kind: z.literal('ticket-created'),
    actor: ActorSchema,
    toStatus: z.enum(['todo', 'waiting']),
    origin: TicketOriginSchema.optional(),
  }),
  z.object({
    id: ActivityIdSchema,
    ticketId: TicketIdSchema,
    sequence: z.number().int().positive(),
    at: z.iso.datetime(),
    operationId: OperationIdSchema,
    kind: z.literal('ticket-claimed'),
    actor: AgentActorSchema,
    fromStatus: z.literal('todo'),
    toStatus: z.literal('in-progress'),
  }),
  z.object({
    id: ActivityIdSchema,
    ticketId: TicketIdSchema,
    sequence: z.number().int().positive(),
    at: z.iso.datetime(),
    operationId: OperationIdSchema,
    kind: z.literal('ticket-delegated'),
    actor: AgentActorSchema,
    recipientId: AgentIdSchema,
    fromBoardId: BoardIdSchema,
    toBoardId: BoardIdSchema,
    fromStatus: z.literal('in-progress'),
    toStatus: z.literal('todo'),
    context: z.string().trim().min(1),
  }),
  z.object({
    id: ActivityIdSchema,
    ticketId: TicketIdSchema,
    sequence: z.number().int().positive(),
    at: z.iso.datetime(),
    operationId: OperationIdSchema,
    kind: z.literal('ticket-submitted'),
    actor: AgentActorSchema,
    revisionId: RevisionIdSchema,
    revisionNumber: z.number().int().positive(),
    reviewer: ActorSchema,
    evidenceCount: z.number().int().nonnegative(),
    fromStatus: z.literal('in-progress'),
    toStatus: z.literal('in-review'),
  }),
  z.object({
    id: ActivityIdSchema,
    ticketId: TicketIdSchema,
    sequence: z.number().int().positive(),
    at: z.iso.datetime(),
    operationId: OperationIdSchema,
    kind: z.literal('ticket-review-started'),
    actor: ActorSchema,
    revisionId: RevisionIdSchema,
    revisionNumber: z.number().int().positive(),
  }),
  z.object({
    id: ActivityIdSchema,
    ticketId: TicketIdSchema,
    sequence: z.number().int().positive(),
    at: z.iso.datetime(),
    operationId: OperationIdSchema,
    kind: z.literal('ticket-changes-requested'),
    actor: ActorSchema,
    revisionId: RevisionIdSchema,
    revisionNumber: z.number().int().positive(),
    toBoardId: BoardIdSchema,
    toStatus: z.literal('todo'),
  }),
  z.object({
    id: ActivityIdSchema,
    ticketId: TicketIdSchema,
    sequence: z.number().int().positive(),
    at: z.iso.datetime(),
    operationId: OperationIdSchema,
    kind: z.literal('ticket-approved'),
    actor: ActorSchema,
    revisionId: RevisionIdSchema,
    revisionNumber: z.number().int().positive(),
    deliveryId: DeliveryIdSchema.optional(),
    toStatus: z.literal('done'),
  }),
  z.object({
    id: ActivityIdSchema,
    ticketId: TicketIdSchema,
    sequence: z.number().int().positive(),
    at: z.iso.datetime(),
    operationId: OperationIdSchema,
    kind: z.literal('ticket-review-rerouted'),
    actor: ActorSchema,
    revisionId: RevisionIdSchema,
    revisionNumber: z.number().int().positive(),
    previousReviewer: ActorSchema,
    newReviewer: ActorSchema,
    paused: z.boolean(),
  }),
  z.object({
    id: ActivityIdSchema,
    ticketId: TicketIdSchema,
    sequence: z.number().int().positive(),
    at: z.iso.datetime(),
    operationId: OperationIdSchema,
    kind: z.literal('ticket-assistance-requested'),
    actor: AgentActorSchema,
    assistanceRequestId: AssistanceRequestIdSchema,
    targetAgentId: AgentIdSchema,
    routingManagerId: AgentIdSchema,
    receivingManagerId: AgentIdSchema,
    blocking: z.boolean(),
    blockerId: BlockerIdSchema.optional(),
    questionTicketId: TicketIdSchema.optional(),
    questionTicketKey: TicketKeySchema.optional(),
  }),
  z.object({
    id: ActivityIdSchema,
    ticketId: TicketIdSchema,
    sequence: z.number().int().positive(),
    at: z.iso.datetime(),
    operationId: OperationIdSchema,
    kind: z.literal('ticket-question-dispatched'),
    actor: AgentActorSchema,
    assistanceRequestId: AssistanceRequestIdSchema,
    questionTicketId: TicketIdSchema,
    questionTicketKey: TicketKeySchema,
    receivingManagerId: AgentIdSchema,
  }),
  z.object({
    id: ActivityIdSchema,
    ticketId: TicketIdSchema,
    sequence: z.number().int().positive(),
    at: z.iso.datetime(),
    operationId: OperationIdSchema,
    kind: z.literal('ticket-answer-delivered'),
    actor: ActorSchema,
    questionTicketId: TicketIdSchema,
    questionTicketKey: TicketKeySchema,
    deliveryId: DeliveryIdSchema,
    blockerId: BlockerIdSchema.optional(),
    remainingBlockers: z.number().int().nonnegative(),
    toStatus: z.enum(['todo', 'in-progress', 'waiting', 'in-review', 'done']),
    toBoardId: BoardIdSchema.optional(),
  }),
  z.object({
    id: ActivityIdSchema,
    ticketId: TicketIdSchema,
    sequence: z.number().int().positive(),
    at: z.iso.datetime(),
    operationId: OperationIdSchema,
    kind: z.literal('ticket-clarification-opened'),
    actor: AgentActorSchema,
    clarificationId: ClarificationIdSchema,
    routeKind: z.enum(['brief', 'escalation']),
    respondent: ActorSchema,
    blocking: z.boolean(),
    blockerId: BlockerIdSchema.optional(),
    ownerThreadTicketId: TicketIdSchema.optional(),
    ownerThreadTicketKey: TicketKeySchema.optional(),
  }),
  z.object({
    id: ActivityIdSchema,
    ticketId: TicketIdSchema,
    sequence: z.number().int().positive(),
    at: z.iso.datetime(),
    operationId: OperationIdSchema,
    kind: z.literal('ticket-clarification-advanced'),
    actor: AgentActorSchema,
    clarificationId: ClarificationIdSchema,
    action: z.enum(['forward-brief', 'escalate-manager', 'escalate-owner']),
    toRespondent: ActorSchema,
    ownerThreadTicketId: TicketIdSchema.optional(),
    ownerThreadTicketKey: TicketKeySchema.optional(),
  }),
  z.object({
    id: ActivityIdSchema,
    ticketId: TicketIdSchema,
    sequence: z.number().int().positive(),
    at: z.iso.datetime(),
    operationId: OperationIdSchema,
    kind: z.literal('ticket-clarification-resolved'),
    actor: ActorSchema,
    clarificationId: ClarificationIdSchema,
    blockerId: BlockerIdSchema.optional(),
    remainingBlockers: z.number().int().nonnegative(),
    toStatus: z.enum(['todo', 'in-progress', 'waiting', 'in-review', 'done']),
    toBoardId: BoardIdSchema.optional(),
    ownerThreadTicketId: TicketIdSchema.optional(),
    ownerThreadTicketKey: TicketKeySchema.optional(),
  }),
]);
export type TicketActivity = z.infer<typeof TicketActivitySchema>;

export const TicketCounterSchema = z.object({
  boardId: BoardIdSchema,
  lastNumber: z.number().int().nonnegative(),
});
export type TicketCounter = z.infer<typeof TicketCounterSchema>;

export const RecordedOperationSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('ticket.child.create'),
    operationId: OperationIdSchema,
    ticketId: TicketIdSchema,
    messageId: MessageIdSchema,
    activityId: ActivityIdSchema,
    recordedAt: z.iso.datetime(),
    request: ChildDeliverableInputSchema,
  }),
  z.object({
    kind: z.literal('ticket.create'),
    operationId: OperationIdSchema,
    ticketId: TicketIdSchema,
    messageId: MessageIdSchema,
    activityId: ActivityIdSchema,
    recordedAt: z.iso.datetime(),
  }),
  z.object({
    kind: z.literal('ticket.claim'),
    operationId: OperationIdSchema,
    ticketId: TicketIdSchema,
    boardId: BoardIdSchema.optional(),
    activityId: ActivityIdSchema,
    recordedAt: z.iso.datetime(),
  }),
  z.object({
    kind: z.literal('ticket.delegate'),
    operationId: OperationIdSchema,
    ticketId: TicketIdSchema,
    activityId: ActivityIdSchema,
    recordedAt: z.iso.datetime(),
    request: DelegationInputSchema,
  }),
  z.object({
    kind: z.literal('ticket.message.append'),
    operationId: OperationIdSchema,
    ticketId: TicketIdSchema,
    messageId: MessageIdSchema,
    recordedAt: z.iso.datetime(),
  }),
  z.object({
    kind: z.literal('ticket.submit'),
    operationId: OperationIdSchema,
    ticketId: TicketIdSchema,
    revisionId: RevisionIdSchema,
    activityId: ActivityIdSchema,
    recordedAt: z.iso.datetime(),
    request: SubmitTicketInputSchema,
  }),
  z.object({
    kind: z.literal('ticket.review.start'),
    operationId: OperationIdSchema,
    ticketId: TicketIdSchema,
    revisionId: RevisionIdSchema,
    activityId: ActivityIdSchema,
    recordedAt: z.iso.datetime(),
    request: StartReviewInputSchema,
  }),
  z.object({
    kind: z.literal('ticket.review.decide'),
    operationId: OperationIdSchema,
    ticketId: TicketIdSchema,
    revisionId: RevisionIdSchema,
    activityId: ActivityIdSchema,
    deliveryId: DeliveryIdSchema.optional(),
    recordedAt: z.iso.datetime(),
    request: ReviewDecisionInputSchema,
  }),
  z.object({
    kind: z.literal('ticket.question.request'),
    operationId: OperationIdSchema,
    ticketId: TicketIdSchema,
    assistanceRequestId: AssistanceRequestIdSchema,
    questionTicketId: TicketIdSchema.optional(),
    blockerId: BlockerIdSchema.optional(),
    activityId: ActivityIdSchema,
    recordedAt: z.iso.datetime(),
    request: QuestionRequestInputSchema,
  }),
  z.object({
    kind: z.literal('ticket.question.dispatch'),
    operationId: OperationIdSchema,
    ticketId: TicketIdSchema,
    assistanceRequestId: AssistanceRequestIdSchema,
    questionTicketId: TicketIdSchema,
    activityId: ActivityIdSchema,
    recordedAt: z.iso.datetime(),
    request: DispatchAssistanceInputSchema,
  }),
  z.object({
    kind: z.literal('ticket.clarification.create'),
    operationId: OperationIdSchema,
    ticketId: TicketIdSchema,
    clarificationId: ClarificationIdSchema,
    blockerId: BlockerIdSchema.optional(),
    ownerThreadTicketId: TicketIdSchema.optional(),
    activityId: ActivityIdSchema,
    recordedAt: z.iso.datetime(),
    request: CreateClarificationInputSchema,
  }),
  z.object({
    kind: z.literal('ticket.clarification.advance'),
    operationId: OperationIdSchema,
    ticketId: TicketIdSchema,
    clarificationId: ClarificationIdSchema,
    ownerThreadTicketId: TicketIdSchema.optional(),
    activityId: ActivityIdSchema,
    recordedAt: z.iso.datetime(),
    request: AdvanceClarificationInputSchema,
  }),
  z.object({
    kind: z.literal('ticket.clarification.resolve'),
    operationId: OperationIdSchema,
    ticketId: TicketIdSchema,
    clarificationId: ClarificationIdSchema,
    blockerId: BlockerIdSchema.optional(),
    activityId: ActivityIdSchema,
    recordedAt: z.iso.datetime(),
    request: ResolveClarificationInputSchema,
  }),
]);
export type RecordedOperation = z.infer<typeof RecordedOperationSchema>;

export interface TicketDetail {
  ticket: Ticket;
  messages: TicketMessage[];
  activities: TicketActivity[];
  revisions?: TicketRevision[];
  publicReview?: PublicReviewSummary;
  blockers?: TicketBlocker[];
  assistanceRequests?: AssistanceRequest[];
  deliveries?: DeliveredAnswer[];
  clarifications?: TicketClarification[];
  parent?: Ticket;
  children?: {
    ticket: Ticket;
    origin: TicketOrigin;
  }[];
  escalationSource?: {
    ticket: Ticket;
    clarification: TicketClarification;
  };
}

export interface ReviewInboxItem {
  ticket: Ticket;
  revision: TicketRevision;
  queuePosition?: number;
  blockedAheadBy?: TicketKey;
}

export interface ReviewInbox {
  actor: Actor;
  active: ReviewInboxItem[];
  queued: ReviewInboxItem[];
  paused: ReviewInboxItem[];
  pendingDispatches: AssistanceRequest[];
  pendingClarifications: TicketClarification[];
  worklist: WorklistItem[];
}

export function newTicketId(): TicketId {
  return TicketIdSchema.parse(`ticket-${crypto.randomUUID()}`);
}

export function formatTicketKey(prefix: TicketPrefix, number: number): TicketKey {
  return TicketKeySchema.parse(`${prefix}-${String(number)}`);
}

export function newMessageId(): MessageId {
  return MessageIdSchema.parse(`msg-${crypto.randomUUID()}`);
}

export function newActivityId(): ActivityId {
  return ActivityIdSchema.parse(`activity-${crypto.randomUUID()}`);
}

export function newOperationId(): OperationId {
  return OperationIdSchema.parse(`op-${crypto.randomUUID()}`);
}

export function formatActorName(actor: Actor, agents: readonly Agent[]): string {
  if (actor.kind === 'owner') {
    return 'Owner';
  }
  return agents.find((agent) => agent.id === actor.agentId)?.name ?? 'Unknown agent';
}

export function isAssignedManager(actor: Actor, manager: Agent, ticket: Ticket): boolean {
  return (
    actor.kind === 'agent' && actor.agentId === manager.id && ticket.assigneeAgentId === manager.id
  );
}

export function compareTicketOrder(left: Ticket, right: Ticket): number {
  return (
    Date.parse(left.originalReadyAt) - Date.parse(right.originalReadyAt) ||
    left.number - right.number ||
    (left.key < right.key ? -1 : left.key > right.key ? 1 : 0) ||
    (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
  );
}

export interface WorklistItem {
  kind: 'assignment' | 'review';
  ticket: Ticket;
  readyAt: string;
}

export function compareWorklistOrder(left: WorklistItem, right: WorklistItem): number {
  return (
    Date.parse(left.readyAt) - Date.parse(right.readyAt) ||
    left.ticket.number - right.ticket.number ||
    (left.ticket.key < right.ticket.key ? -1 : left.ticket.key > right.ticket.key ? 1 : 0) ||
    (left.kind === right.kind ? 0 : left.kind === 'assignment' ? -1 : 1) ||
    (left.ticket.id < right.ticket.id ? -1 : left.ticket.id > right.ticket.id ? 1 : 0)
  );
}

export function buildAgentWorklist(
  agent: Agent,
  tickets: readonly Ticket[],
  boardId: Ticket['boardId'],
): WorklistItem[] {
  const items: WorklistItem[] = [];
  for (const ticket of tickets) {
    if (
      ticket.assigneeAgentId === agent.id &&
      ticket.boardId === boardId &&
      ticket.state.status === 'todo'
    ) {
      items.push({ kind: 'assignment', ticket, readyAt: ticket.originalReadyAt });
    }
    if (
      agent.kind === 'manager' &&
      ticket.state.status === 'in-review' &&
      ticket.state.reviewPhase === 'queued' &&
      ticket.state.reviewer.kind === 'agent' &&
      ticket.state.reviewer.agentId === agent.id
    ) {
      items.push({ kind: 'review', ticket, readyAt: ticket.state.submittedAt });
    }
  }
  return items.sort(compareWorklistOrder);
}

export function formatTicketStatus(status: TicketStatus): string {
  switch (status) {
    case 'todo':
      return 'To Do';
    case 'in-progress':
      return 'In Progress';
    case 'waiting':
      return 'Waiting';
    case 'in-review':
      return 'In Review';
    case 'done':
      return 'Done';
  }
}

const TICKET_KIND_LABELS: Readonly<Record<TicketKind, string>> = {
  work: 'Work',
  question: 'Question',
};

export function formatTicketKind(kind: TicketKind): string {
  return TICKET_KIND_LABELS[kind];
}

export function formatReviewStatusLabel(
  status: PublicReviewSummary['reviewStatus'],
  queuePosition?: number,
): string {
  switch (status) {
    case 'queued':
      return queuePosition !== undefined
        ? `Queued for review · #${String(queuePosition)} in queue`
        : 'Queued for review';
    case 'active':
      return 'Active review';
    case 'paused':
      return 'Review paused (waiting)';
    case 'approved':
      return 'Approved';
    case 'changes-requested':
      return 'Changes requested';
  }
}

export function canClaimTicket(
  actor: Actor,
  manager: Agent,
  agents: readonly Agent[],
  ticket: Ticket,
): boolean {
  const agent =
    actor.kind === 'agent' ? agents.find((item) => item.id === actor.agentId) : undefined;
  return (
    agent !== undefined &&
    agent.id === ticket.assigneeAgentId &&
    agent.companyId === ticket.companyId &&
    (agent.id === manager.id || (agent.kind === 'sme' && agent.managerId === manager.id))
  );
}

export function findUpstreamBriefRespondent(
  ticket: Ticket,
  activities: readonly TicketActivity[],
  forAgentId: Agent['id'],
): Actor | null {
  const delegatedToAgent = activities.findLast(
    (entry) => entry.kind === 'ticket-delegated' && entry.recipientId === forAgentId,
  );
  if (delegatedToAgent && delegatedToAgent.kind === 'ticket-delegated') {
    return delegatedToAgent.actor;
  }
  const creation = activities.find((entry) => entry.kind === 'ticket-created');
  const dispatchedBy = creation?.origin?.dispatchedByAgentId;
  if (
    dispatchedBy !== undefined &&
    dispatchedBy !== forAgentId &&
    !(ticket.requester.kind === 'agent' && ticket.requester.agentId === dispatchedBy)
  ) {
    return { kind: 'agent', agentId: dispatchedBy };
  }
  if (ticket.requester.kind === 'owner' || ticket.requester.agentId !== forAgentId) {
    return ticket.requester;
  }
  return null;
}

export function summarizeAgentWork(
  agent: Agent,
  tickets: readonly Ticket[],
  boardId: Ticket['boardId'],
  pausedReviews: readonly Ticket[] = [],
) {
  const nowAssignments = tickets
    .filter(
      (ticket) => ticket.assigneeAgentId === agent.id && ticket.state.status === 'in-progress',
    )
    .toSorted(compareTicketOrder);
  const nowReviews =
    agent.kind === 'manager'
      ? tickets
          .filter(
            (ticket) =>
              ticket.state.status === 'in-review' &&
              ticket.state.reviewPhase === 'active' &&
              ticket.state.reviewer.kind === 'agent' &&
              ticket.state.reviewer.agentId === agent.id,
          )
          .toSorted(compareTicketOrder)
      : [];
  const now = [...nowAssignments, ...nowReviews];
  const worklist = buildAgentWorklist(agent, tickets, boardId);
  const ready = worklist.filter((item) => item.kind === 'assignment').map((item) => item.ticket);
  const waiting = tickets
    .filter(
      (ticket) =>
        ticket.assigneeAgentId === agent.id &&
        (ticket.state.status === 'waiting' || ticket.state.status === 'in-review'),
    )
    .concat(pausedReviews)
    .toSorted(compareTicketOrder);
  const status: 'Working' | 'Ready' | 'Waiting' | 'Idle' = now.length
    ? 'Working'
    : worklist.length
      ? 'Ready'
      : waiting.length
        ? 'Waiting'
        : 'Idle';
  const target = agent.kind === 'sme' ? agent.scale : 1;
  return {
    status,
    now,
    nowReviews,
    next: ready[0] ?? null,
    nextItem: worklist[0] ?? null,
    worklist,
    waiting,
    active: now.length,
    target,
    draining: agent.kind === 'sme' && now.length > target,
  };
}
export type AgentWorkSummary = ReturnType<typeof summarizeAgentWork>;
