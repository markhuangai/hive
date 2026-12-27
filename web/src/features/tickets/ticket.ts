import { v4 as randomUUID } from 'uuid';
import { z } from 'zod';
import type { Readiness } from '../../live/start';
import { AgentIdSchema, type Agent } from '../agents/agent';
import { CompanyIdSchema } from '../organization/company';
import { BoardIdSchema } from './board';
import { RetryBlockedReason } from './retry';
import {
  ActivityIdSchema,
  ActorSchema,
  AgentActorSchema,
  AssistanceRequestIdSchema,
  BlockerIdSchema,
  ClarificationIdSchema,
  DeliveryIdSchema,
  EvidenceItemSchema,
  MessageIdSchema,
  OperationIdSchema,
  RevisionIdSchema,
  TicketIdSchema,
  TicketKeySchema,
  TicketKindSchema,
  type Actor,
  type AssistanceRequest,
  type DeliveredAnswer,
  type OperationId,
  type PublicReviewSummary,
  type TicketBlocker,
  type TicketClarification,
  type TicketKey,
  type TicketKind,
  type TicketRevision,
} from './handoffs';
export {
  ActorSchema,
  AssistanceRequestSchema,
  DeliveredAnswerSchema,
  TicketRevisionSchema,
  ReviewDecisionInputSchema,
  StartReviewInputSchema,
  TicketBlockerSchema,
  TicketClarificationSchema,
  TicketKeySchema,
  type Actor,
  type EvidenceItem,
  type OwnerActor,
  type PublicReviewSummary,
  type ReviewDecisionInput,
  type StartReviewInput,
  type TicketId,
  type TicketKey,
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
  requiredFiles: z.array(z.string().min(1)).max(32).optional(),
  title: z.string().trim().min(1),
  outcome: z.string().trim().min(1),
  criteria: z.string().trim().min(1).optional(),
});

const LinkedHandoffSchema = z
  .object({
    status: z.enum([
      'awaiting-owner',
      'awaiting-claim',
      'external-claimed',
      'run-cancelled',
      'manual-hold',
      'queued',
      'starting',
      'running',
      'cancelling',
      'timeout',
      'failed',
      'uncertain',
      'retry-ready',
      'retry-blocked',
      'retrying',
      'cancelled',
      'resolved',
    ]),
    claimId: z.string().min(1).optional(),
    attemptId: z.uuid().optional(),
    generation: z.int().positive().optional(),
    attemptProvenance: z.enum(['current', 'restored']).optional(),
    retryBlockedReason: RetryBlockedReason.optional(),
  })
  .refine(
    (value) =>
      (value.attemptId === undefined) === (value.generation === undefined) &&
      (!value.attemptProvenance || (!!value.attemptId && !!value.claimId)) &&
      (value.status === 'retry-blocked') === (value.retryBlockedReason !== undefined) &&
      (value.status !== 'retry-blocked' || (!!value.attemptId && !!value.claimId)) &&
      (value.status !== 'external-claimed' || (!!value.claimId && !value.attemptId)) &&
      (!['resolved', 'cancelled'].includes(value.status) || (!value.claimId && !value.attemptId)),
  );
export type LinkedHandoff = z.infer<typeof LinkedHandoffSchema>;

export const EscalationLinkSchema = z.object({
  ticketId: TicketIdSchema,
  ticketKey: TicketKeySchema,
  clarificationId: ClarificationIdSchema,
  handoff: LinkedHandoffSchema.optional(),
});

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

const childActivity = z.object({
  id: ActivityIdSchema,
  ticketId: TicketIdSchema,
  sequence: z.number().int().positive(),
  at: z.iso.datetime(),
  operationId: OperationIdSchema,
  actor: ActorSchema,
  childTicketKey: TicketKeySchema,
});

export const TicketActivitySchema = z.discriminatedUnion('kind', [
  childActivity.extend({
    kind: z.literal('ticket-child-requested'),
    toStatus: z.literal('waiting'),
  }),
  childActivity.extend({
    kind: z.literal('ticket-child-approved'),
    revisionNumber: z.number().int().positive(),
    toStatus: z.enum(['todo', 'waiting']),
  }),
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
    toStatus: z.enum(['done', 'in-review']),
    nextReviewer: ActorSchema.optional(),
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

export const WorkProgressSchema = z.object({
  agentId: AgentIdSchema,
  operationId: OperationIdSchema,
  at: z.iso.datetime(),
  completed: z.string().min(1),
  next: z.string().min(1),
  attachmentIds: z.array(z.uuid()).max(32),
});

export const AttachmentSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  size: z.int().nonnegative(),
  digest: z.string().regex(/^[a-f0-9]{64}$/u),
});
export const ChildApprovedWorkSchema = z.object({
  result: z.string(),
  evidence: z.array(EvidenceItemSchema).exactOptional(),
  attachments: z.array(AttachmentSchema),
});

export interface TicketDetail {
  replyLocked?: boolean;
  readiness?: Readiness | null | undefined;
  progress?: z.infer<typeof WorkProgressSchema>;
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
  requiredChildKeys?: TicketKey[];
  children?: {
    ticket: Ticket;
    origin: TicketOrigin;
    changesRequested?: boolean;
    approvedWork?: z.infer<typeof ChildApprovedWorkSchema>;
  }[];
  escalationSource?: {
    ticket: Ticket;
    clarification: TicketClarification;
  };
}

export function newOperationId(): OperationId {
  return OperationIdSchema.parse(`op-${randomUUID()}`);
}

export function formatActorName(actor: Actor, agents: readonly Agent[]): string {
  if (actor.kind === 'owner') {
    return 'Owner';
  }
  return agents.find((agent) => agent.id === actor.agentId)?.name ?? 'Unknown agent';
}

export function compareTicketOrder(left: Ticket, right: Ticket): number {
  return (
    Date.parse(left.originalReadyAt) - Date.parse(right.originalReadyAt) ||
    left.number - right.number ||
    (left.key < right.key ? -1 : left.key > right.key ? 1 : 0) ||
    (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
  );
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
