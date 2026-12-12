import { z } from 'zod';
import { AgentIdSchema, type Agent } from '../agents/agent';
import { CompanyIdSchema } from '../organization/company';
import { BoardIdSchema, type TicketPrefix } from './board';
import type { Organization } from '../organization/reporting';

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

export const OwnerActorSchema = z.object({ kind: z.literal('owner') });
export type OwnerActor = z.infer<typeof OwnerActorSchema>;

export const AgentActorSchema = z.object({ kind: z.literal('agent'), agentId: AgentIdSchema });
export type AgentActor = z.infer<typeof AgentActorSchema>;

export const ActorSchema = z.discriminatedUnion('kind', [OwnerActorSchema, AgentActorSchema]);
export type Actor = z.infer<typeof ActorSchema>;

export const TicketKindSchema = z.literal('work');
export type TicketKind = z.infer<typeof TicketKindSchema>;

export const TicketStateSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('todo') }),
  z.object({
    status: z.literal('in-progress'),
    claimedAt: z.iso.datetime(),
    claimedByAgentId: AgentIdSchema,
    executionAttemptId: ActivityIdSchema,
  }),
]);
export type TicketState = z.infer<typeof TicketStateSchema>;
export type TicketStatus = TicketState['status'];

export const WorkBriefSchema = z.object({
  title: z.string().trim().min(1),
  outcome: z.string().trim().min(1),
  criteria: z.string().trim().min(1).optional(),
});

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

export const TicketActivitySchema = z.discriminatedUnion('kind', [
  z.object({
    id: ActivityIdSchema,
    ticketId: TicketIdSchema,
    sequence: z.number().int().positive(),
    at: z.iso.datetime(),
    operationId: OperationIdSchema,
    kind: z.literal('ticket-created'),
    actor: ActorSchema,
    toStatus: z.literal('todo'),
    origin: z
      .object({
        parentId: TicketIdSchema,
        receivingBoardId: BoardIdSchema,
        firstManagerId: AgentIdSchema,
      })
      .optional(),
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
]);
export type RecordedOperation = z.infer<typeof RecordedOperationSchema>;

export interface TicketDetail {
  ticket: Ticket;
  messages: TicketMessage[];
  activities: TicketActivity[];
  parent?: Ticket;
  children?: {
    ticket: Ticket;
    origin: NonNullable<Extract<TicketActivity, { kind: 'ticket-created' }>['origin']>;
  }[];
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
    (left.key < right.key ? -1 : left.key > right.key ? 1 : 0)
  );
}

export function formatTicketStatus(status: TicketStatus): string {
  return status === 'todo' ? 'To Do' : 'In Progress';
}

const TICKET_KIND_LABELS: Readonly<Record<TicketKind, string>> = {
  work: 'Work',
};

export function formatTicketKind(kind: TicketKind): string {
  return TICKET_KIND_LABELS[kind];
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

export function summarizeAgentWork(
  agent: Agent,
  tickets: readonly Ticket[],
  boardId: Ticket['boardId'],
) {
  const assigned = tickets.filter((ticket) => ticket.assigneeAgentId === agent.id);
  const now = assigned
    .filter((ticket) => ticket.state.status === 'in-progress')
    .toSorted(compareTicketOrder);
  const ready = assigned
    .filter((ticket) => ticket.boardId === boardId && ticket.state.status === 'todo')
    .toSorted(compareTicketOrder);
  const target = agent.kind === 'sme' ? agent.scale : 1;
  return { now, next: ready[0] ?? null, active: now.length, target, draining: now.length > target };
}
export type AgentWorkSummary = ReturnType<typeof summarizeAgentWork>;
