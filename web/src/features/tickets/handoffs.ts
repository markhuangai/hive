import { z } from 'zod';
import { AgentIdSchema } from '../agents/agent';
import { CompanyIdSchema } from '../organization/company';
import { BoardIdSchema } from './board';

export const TicketIdSchema = z.string().startsWith('ticket-').brand<'TicketId'>();

export type TicketId = z.infer<typeof TicketIdSchema>;

export const TicketKeySchema = z
  .string()
  .regex(/^[A-Z0-9]{1,4}-[1-9][0-9]*$/)
  .brand<'TicketKey'>();

export type TicketKey = z.infer<typeof TicketKeySchema>;

export const MessageIdSchema = z.string().startsWith('msg-').brand<'MessageId'>();

export const ActivityIdSchema = z.string().startsWith('activity-').brand<'ActivityId'>();

export const OperationIdSchema = z.string().trim().min(1).brand<'OperationId'>();

export type OperationId = z.infer<typeof OperationIdSchema>;

export const RevisionIdSchema = z.string().startsWith('rev-').brand<'RevisionId'>();

export const EvidenceIdSchema = z.string().startsWith('ev-').brand<'EvidenceId'>();

export const DeliveryIdSchema = z.string().startsWith('deliv-').brand<'DeliveryId'>();

export const BlockerIdSchema = z.string().startsWith('blocker-').brand<'BlockerId'>();

export const AssistanceRequestIdSchema = z
  .string()
  .startsWith('assist-')
  .brand<'AssistanceRequestId'>();

export const ClarificationIdSchema = z.string().startsWith('clar-').brand<'ClarificationId'>();

export const OwnerActorSchema = z.object({ kind: z.literal('owner') });

export type OwnerActor = z.infer<typeof OwnerActorSchema>;

export const AgentActorSchema = z.object({ kind: z.literal('agent'), agentId: AgentIdSchema });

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

export const EvidenceNoteSchema = z.strictObject({
  kind: z.literal('note'),
  id: EvidenceIdSchema,
  body: z.string().trim().min(1),
});

export const EvidenceItemSchema = z.discriminatedUnion('kind', [
  EvidenceLinkSchema,
  EvidenceNoteSchema,
]);

export type EvidenceItem = z.infer<typeof EvidenceItemSchema>;

export const RevisionDecisionSchema = z.object({
  outcome: z.enum(['approved', 'changes-requested']),
  decidedAt: z.iso.datetime(),
  decidedBy: ActorSchema,
  feedback: z.string().trim().min(1).optional(),
  deliveryId: DeliveryIdSchema.optional(),
});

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

export const ClarificationHopSchema = z.object({
  at: z.iso.datetime(),
  actor: ActorSchema,
  action: z.enum(['opened', 'forwarded', 'escalated', 'linked-owner-thread', 'resolved']),
  toRespondent: ActorSchema.optional(),
  note: z.string().trim().min(1).optional(),
  ownerThreadTicketId: TicketIdSchema.optional(),
  ownerThreadTicketKey: TicketKeySchema.optional(),
});

export const ClarificationResolutionSchema = z.object({
  decision: z.string().trim().min(1),
  decidedBy: ActorSchema,
  decidedAt: z.iso.datetime(),
  sourceDecision: z.string().trim().min(1),
  sourceMessageId: MessageIdSchema.optional(),
  ownerThreadTicketId: TicketIdSchema.optional(),
  ownerThreadTicketKey: TicketKeySchema.optional(),
});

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
  questionMessageId: MessageIdSchema.optional(),
  canAnswer: z.literal(true).optional(),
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

export const TicketBlockerSchema = z.discriminatedUnion('kind', [
  z.object({
    id: BlockerIdSchema,
    kind: z.literal('child'),
    companyId: CompanyIdSchema,
    ticketId: TicketIdSchema,
    childTicketKey: TicketKeySchema,
    status: z.enum(['open', 'resolved']),
    createdAt: z.iso.datetime(),
    resolvedAt: z.iso.datetime().optional(),
  }),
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
