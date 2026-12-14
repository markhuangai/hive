import { z } from 'zod';
import { AgentIdSchema, type Agent, type AgentId } from '../agents/agent';
import { CompanyIdSchema } from '../organization/company';
import type { Organization } from '../organization/reporting';
import { BoardIdSchema, type BoardId } from './board';

export const TicketIdSchema = z.string().startsWith('ticket-').brand<'TicketId'>();
export type TicketId = z.infer<typeof TicketIdSchema>;

export const TicketKeySchema = z
  .string()
  .regex(/^[A-Z0-9]{1,4}-[1-9][0-9]*$/)
  .brand<'TicketKey'>();
export type TicketKey = z.infer<typeof TicketKeySchema>;

export const MessageIdSchema = z.string().startsWith('msg-').brand<'MessageId'>();
export type MessageId = z.infer<typeof MessageIdSchema>;

export const ActivityIdSchema = z.string().startsWith('activity-').brand<'ActivityId'>();
export type ActivityId = z.infer<typeof ActivityIdSchema>;

export const OperationIdSchema = z.string().trim().min(1).brand<'OperationId'>();
export type OperationId = z.infer<typeof OperationIdSchema>;

export const RevisionIdSchema = z.string().startsWith('rev-').brand<'RevisionId'>();
export type RevisionId = z.infer<typeof RevisionIdSchema>;

export const EvidenceIdSchema = z.string().startsWith('ev-').brand<'EvidenceId'>();
export type EvidenceId = z.infer<typeof EvidenceIdSchema>;

export const DeliveryIdSchema = z.string().startsWith('deliv-').brand<'DeliveryId'>();
export type DeliveryId = z.infer<typeof DeliveryIdSchema>;

export const BlockerIdSchema = z.string().startsWith('blocker-').brand<'BlockerId'>();
export type BlockerId = z.infer<typeof BlockerIdSchema>;

export const AssistanceRequestIdSchema = z
  .string()
  .startsWith('assist-')
  .brand<'AssistanceRequestId'>();
export type AssistanceRequestId = z.infer<typeof AssistanceRequestIdSchema>;

export const ClarificationIdSchema = z.string().startsWith('clar-').brand<'ClarificationId'>();
export type ClarificationId = z.infer<typeof ClarificationIdSchema>;

export const OwnerActorSchema = z.object({ kind: z.literal('owner') });
export type OwnerActor = z.infer<typeof OwnerActorSchema>;

export const AgentActorSchema = z.object({ kind: z.literal('agent'), agentId: AgentIdSchema });
export type AgentActor = z.infer<typeof AgentActorSchema>;

export const ActorSchema = z.discriminatedUnion('kind', [OwnerActorSchema, AgentActorSchema]);
export type Actor = z.infer<typeof ActorSchema>;

export const TicketKindSchema = z.enum(['work', 'question']);
export type TicketKind = z.infer<typeof TicketKindSchema>;

export function isValidEvidenceUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username !== '' || parsed.password !== '') return false;
    return parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

export const EvidenceLinkSchema = z.strictObject({
  kind: z.literal('link'),
  id: EvidenceIdSchema,
  url: z
    .string()
    .trim()
    .min(1)
    .refine(isValidEvidenceUrl, 'URL must use http or https without credentials'),
  label: z.string().trim().min(1),
});
export type EvidenceLink = z.infer<typeof EvidenceLinkSchema>;

export const EvidenceNoteSchema = z.strictObject({
  kind: z.literal('note'),
  id: EvidenceIdSchema,
  body: z.string().trim().min(1),
});
export type EvidenceNote = z.infer<typeof EvidenceNoteSchema>;

export const EvidenceItemSchema = z.discriminatedUnion('kind', [
  EvidenceLinkSchema,
  EvidenceNoteSchema,
]);
export type EvidenceItem = z.infer<typeof EvidenceItemSchema>;

export const EvidenceInputItemSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('link'),
    url: z.string().trim(),
    label: z.string().trim(),
  }),
  z.strictObject({
    kind: z.literal('note'),
    body: z.string().trim(),
  }),
]);
export type EvidenceInputItem = z.infer<typeof EvidenceInputItemSchema>;

export const RevisionDecisionSchema = z.object({
  outcome: z.enum(['approved', 'changes-requested']),
  decidedAt: z.iso.datetime(),
  decidedBy: ActorSchema,
  feedback: z.string().trim().min(1).optional(),
  deliveryId: DeliveryIdSchema.optional(),
});
export type RevisionDecision = z.infer<typeof RevisionDecisionSchema>;

export const TicketRevisionSchema = z.object({
  id: RevisionIdSchema,
  ticketId: TicketIdSchema,
  revision: z.number().int().positive(),
  kind: TicketKindSchema,
  submittedByAgentId: AgentIdSchema,
  submittedAt: z.iso.datetime(),
  executionAttemptId: ActivityIdSchema,
  result: z.string().trim().min(1),
  evidence: z.array(EvidenceItemSchema),
  reviewer: ActorSchema,
  reviewStatus: z.enum(['queued', 'active', 'paused', 'approved', 'changes-requested']),
  reviewClaimedAt: z.iso.datetime().optional(),
  reviewClaimedBy: ActorSchema.optional(),
  reviewAttemptId: ActivityIdSchema.optional(),
  decision: RevisionDecisionSchema.optional(),
  operationId: OperationIdSchema,
});
export type TicketRevision = z.infer<typeof TicketRevisionSchema>;

export interface PublicReviewSummary {
  revisionNumber: number;
  reviewStatus: TicketRevision['reviewStatus'];
  reviewer: Actor;
  submittedAt: string;
  queuePosition?: number;
}

export const SubmitTicketInputSchema = z.strictObject({
  actor: ActorSchema,
  operationId: OperationIdSchema,
  ticketId: TicketIdSchema,
  expectedExecutionAttemptId: ActivityIdSchema,
  expectedActivityCount: z.number().int().positive(),
  result: z.string().trim(),
  evidence: z.array(EvidenceInputItemSchema),
});
export type SubmitTicketInput = z.infer<typeof SubmitTicketInputSchema>;

export const StartReviewInputSchema = z.strictObject({
  actor: ActorSchema,
  operationId: OperationIdSchema,
  ticketId: TicketIdSchema,
  expectedRevisionId: RevisionIdSchema,
  expectedRevisionNumber: z.number().int().positive(),
});
export type StartReviewInput = z.infer<typeof StartReviewInputSchema>;

export const ReviewDecisionInputSchema = z.strictObject({
  actor: ActorSchema,
  operationId: OperationIdSchema,
  ticketId: TicketIdSchema,
  expectedRevisionId: RevisionIdSchema,
  expectedRevisionNumber: z.number().int().positive(),
  expectedReviewAttemptId: ActivityIdSchema,
  decision: z.enum(['approve', 'request-changes']),
  feedback: z.string().trim().default(''),
});
export type ReviewDecisionInput = z.infer<typeof ReviewDecisionInputSchema>;

export const AssistanceRouteKindSchema = z.enum([
  'sme-via-manager',
  'manager-to-sibling',
  'to-own-manager',
]);
export type AssistanceRouteKind = z.infer<typeof AssistanceRouteKindSchema>;

export const AssistanceRequestSchema = z.object({
  id: AssistanceRequestIdSchema,
  companyId: CompanyIdSchema,
  originTicketId: TicketIdSchema,
  originTicketKey: TicketKeySchema,
  originBoardId: BoardIdSchema,
  originKind: z.enum(['work', 'review']),
  requesterAgentId: AgentIdSchema,
  routingManagerId: AgentIdSchema,
  targetAgentId: AgentIdSchema,
  receivingBoardId: BoardIdSchema,
  receivingManagerId: AgentIdSchema,
  routeKind: AssistanceRouteKindSchema,
  blocking: z.boolean(),
  blockerId: BlockerIdSchema.optional(),
  questionPrompt: z.string().trim().min(1),
  status: z.enum(['pending-dispatch', 'dispatched', 'cancelled']),
  questionTicketId: TicketIdSchema.optional(),
  questionTicketKey: TicketKeySchema.optional(),
  createdAt: z.iso.datetime(),
  dispatchedAt: z.iso.datetime().optional(),
  dispatchedByAgentId: AgentIdSchema.optional(),
  operationId: OperationIdSchema,
});
export type AssistanceRequest = z.infer<typeof AssistanceRequestSchema>;

export const QuestionRequestInputSchema = z.strictObject({
  actor: ActorSchema,
  operationId: OperationIdSchema,
  originTicketId: TicketIdSchema,
  targetAgentId: AgentIdSchema,
  blocking: z.boolean(),
  questionPrompt: z.string().trim(),
});
export type QuestionRequestInput = z.infer<typeof QuestionRequestInputSchema>;

export const DispatchAssistanceInputSchema = z.strictObject({
  actor: ActorSchema,
  operationId: OperationIdSchema,
  assistanceRequestId: AssistanceRequestIdSchema,
});
export type DispatchAssistanceInput = z.infer<typeof DispatchAssistanceInputSchema>;

export const DeliveredAnswerSchema = z.object({
  id: DeliveryIdSchema,
  companyId: CompanyIdSchema,
  questionTicketId: TicketIdSchema,
  questionTicketKey: TicketKeySchema,
  originTicketId: TicketIdSchema,
  originTicketKey: TicketKeySchema,
  blockerId: BlockerIdSchema.optional(),
  revisionId: RevisionIdSchema,
  revisionNumber: z.number().int().positive(),
  answer: z.string().trim().min(1),
  evidence: z.array(EvidenceItemSchema),
  answeredByAgentId: AgentIdSchema,
  approvedBy: ActorSchema,
  deliveredAt: z.iso.datetime(),
  operationId: OperationIdSchema,
});
export type DeliveredAnswer = z.infer<typeof DeliveredAnswerSchema>;

export const ClarificationRouteKindSchema = z.enum(['brief', 'escalation']);
export type ClarificationRouteKind = z.infer<typeof ClarificationRouteKindSchema>;

export const ClarificationHopSchema = z.object({
  at: z.iso.datetime(),
  actor: ActorSchema,
  action: z.enum(['opened', 'forwarded', 'escalated', 'linked-owner-thread', 'resolved']),
  toRespondent: ActorSchema.optional(),
  note: z.string().trim().min(1).optional(),
  ownerThreadTicketId: TicketIdSchema.optional(),
  ownerThreadTicketKey: TicketKeySchema.optional(),
});
export type ClarificationHop = z.infer<typeof ClarificationHopSchema>;

export const ClarificationResolutionSchema = z.object({
  decision: z.string().trim().min(1),
  decidedBy: ActorSchema,
  decidedAt: z.iso.datetime(),
  sourceDecision: z.string().trim().min(1),
  ownerThreadTicketId: TicketIdSchema.optional(),
  ownerThreadTicketKey: TicketKeySchema.optional(),
});
export type ClarificationResolution = z.infer<typeof ClarificationResolutionSchema>;

export const TicketClarificationSchema = z.object({
  id: ClarificationIdSchema,
  companyId: CompanyIdSchema,
  ticketId: TicketIdSchema,
  ticketKey: TicketKeySchema,
  routeKind: ClarificationRouteKindSchema,
  requester: AgentActorSchema,
  currentRespondent: ActorSchema,
  blocking: z.boolean(),
  blockerId: BlockerIdSchema.optional(),
  question: z.string().trim().min(1),
  status: z.enum(['open', 'resolved', 'cancelled']),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  hops: z.array(ClarificationHopSchema).min(1),
  ownerThreadTicketId: TicketIdSchema.optional(),
  ownerThreadTicketKey: TicketKeySchema.optional(),
  resolution: ClarificationResolutionSchema.optional(),
  operationId: OperationIdSchema,
});
export type TicketClarification = z.infer<typeof TicketClarificationSchema>;

export const CreateClarificationInputSchema = z.strictObject({
  actor: ActorSchema,
  operationId: OperationIdSchema,
  ticketId: TicketIdSchema,
  routeKind: ClarificationRouteKindSchema,
  blocking: z.boolean(),
  question: z.string().trim(),
});
export type CreateClarificationInput = z.infer<typeof CreateClarificationInputSchema>;

export const AdvanceClarificationInputSchema = z.strictObject({
  actor: ActorSchema,
  operationId: OperationIdSchema,
  ticketId: TicketIdSchema,
  clarificationId: ClarificationIdSchema,
  action: z.enum(['forward-brief', 'escalate-manager', 'escalate-owner']),
  note: z.string().trim().default(''),
});
export type AdvanceClarificationInput = z.infer<typeof AdvanceClarificationInputSchema>;

export const ResolveClarificationInputSchema = z.strictObject({
  actor: ActorSchema,
  operationId: OperationIdSchema,
  ticketId: TicketIdSchema,
  clarificationId: ClarificationIdSchema,
  decision: z.string().trim(),
  ownerThreadTicketId: TicketIdSchema.optional(),
});
export type ResolveClarificationInput = z.infer<typeof ResolveClarificationInputSchema>;

export const TicketBlockerSchema = z.discriminatedUnion('kind', [
  z.object({
    id: BlockerIdSchema,
    kind: z.literal('question'),
    companyId: CompanyIdSchema,
    ticketId: TicketIdSchema,
    assistanceRequestId: AssistanceRequestIdSchema,
    questionTicketId: TicketIdSchema.optional(),
    questionTicketKey: TicketKeySchema.optional(),
    targetAgentId: AgentIdSchema,
    routingManagerId: AgentIdSchema,
    receivingManagerId: AgentIdSchema,
    status: z.enum(['open', 'resolved']),
    createdAt: z.iso.datetime(),
    resolvedAt: z.iso.datetime().optional(),
    resolvedBy: ActorSchema.optional(),
    deliveryId: DeliveryIdSchema.optional(),
  }),
  z.object({
    id: BlockerIdSchema,
    kind: z.literal('clarification'),
    companyId: CompanyIdSchema,
    ticketId: TicketIdSchema,
    clarificationId: ClarificationIdSchema,
    status: z.enum(['open', 'resolved']),
    createdAt: z.iso.datetime(),
    resolvedAt: z.iso.datetime().optional(),
    resolvedBy: ActorSchema.optional(),
    decisionSource: z.string().trim().min(1).optional(),
  }),
]);
export type TicketBlocker = z.infer<typeof TicketBlockerSchema>;

export function newRevisionId(): RevisionId {
  return RevisionIdSchema.parse(`rev-${crypto.randomUUID()}`);
}

export function newEvidenceId(): EvidenceId {
  return EvidenceIdSchema.parse(`ev-${crypto.randomUUID()}`);
}

export function newDeliveryId(): DeliveryId {
  return DeliveryIdSchema.parse(`deliv-${crypto.randomUUID()}`);
}

export function newBlockerId(): BlockerId {
  return BlockerIdSchema.parse(`blocker-${crypto.randomUUID()}`);
}

export function newAssistanceRequestId(): AssistanceRequestId {
  return AssistanceRequestIdSchema.parse(`assist-${crypto.randomUUID()}`);
}

export function newClarificationId(): ClarificationId {
  return ClarificationIdSchema.parse(`clar-${crypto.randomUUID()}`);
}

export function directReviewerForAgent(agent: Agent): Actor {
  return agent.managerId !== null ? { kind: 'agent', agentId: agent.managerId } : { kind: 'owner' };
}

export type QuestionRouteResolution =
  | {
      supported: true;
      mode: 'direct' | 'request-via-manager';
      routeKind: AssistanceRouteKind;
      routingManagerId: AgentId;
      receivingManagerId: AgentId;
      receivingBoardId: BoardId;
      targetAgent: Agent;
      routingManager: Agent;
      receivingManager: Agent;
    }
  | {
      supported: false;
      reason: 'self-target' | 'unsupported-route';
    };

export function resolveQuestionRoute(
  organization: Organization,
  requesterAgentId: AgentId,
  targetAgentId: AgentId,
): QuestionRouteResolution {
  const agents = new Map(organization.agents.map((agent) => [agent.id, agent]));
  const boards = new Map(organization.boards.map((board) => [board.ownerAgentId, board]));
  const requester = agents.get(requesterAgentId);
  const target = agents.get(targetAgentId);
  if (!requester || !target || requester.companyId !== target.companyId) {
    return { supported: false, reason: 'unsupported-route' };
  }
  if (requester.id === target.id) {
    return { supported: false, reason: 'self-target' };
  }
  if (target.id === requester.managerId && target.kind === 'manager') {
    const board = boards.get(target.id);
    if (!board) return { supported: false, reason: 'unsupported-route' };
    return {
      supported: true,
      mode: 'direct',
      routeKind: 'to-own-manager',
      routingManagerId: target.id,
      receivingManagerId: target.id,
      receivingBoardId: board.id,
      targetAgent: target,
      routingManager: target,
      receivingManager: target,
    };
  }
  const targetTeamManager =
    target.kind === 'manager'
      ? target
      : target.managerId
        ? agents.get(target.managerId)
        : undefined;
  if (!targetTeamManager || targetTeamManager.kind !== 'manager') {
    return { supported: false, reason: 'unsupported-route' };
  }
  const targetBoard = boards.get(targetTeamManager.id);
  if (!targetBoard) return { supported: false, reason: 'unsupported-route' };

  if (requester.kind === 'manager') {
    if (
      requester.managerId !== null &&
      targetTeamManager.managerId === requester.managerId &&
      targetTeamManager.id !== requester.id
    ) {
      return {
        supported: true,
        mode: 'direct',
        routeKind: 'manager-to-sibling',
        routingManagerId: requester.id,
        receivingManagerId: targetTeamManager.id,
        receivingBoardId: targetBoard.id,
        targetAgent: target,
        routingManager: requester,
        receivingManager: targetTeamManager,
      };
    }
    return { supported: false, reason: 'unsupported-route' };
  }

  const requesterManager = requester.managerId ? agents.get(requester.managerId) : undefined;
  if (
    requesterManager?.kind === 'manager' &&
    requesterManager.managerId !== null &&
    targetTeamManager.managerId === requesterManager.managerId &&
    targetTeamManager.id !== requesterManager.id
  ) {
    return {
      supported: true,
      mode: 'request-via-manager',
      routeKind: 'sme-via-manager',
      routingManagerId: requesterManager.id,
      receivingManagerId: targetTeamManager.id,
      receivingBoardId: targetBoard.id,
      targetAgent: target,
      routingManager: requesterManager,
      receivingManager: targetTeamManager,
    };
  }
  return { supported: false, reason: 'unsupported-route' };
}
