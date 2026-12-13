import type { IDBPTransaction } from 'idb';
import { AgentIdSchema } from '../features/agents/agent';
import { z } from 'zod';
import {
  ActorSchema,
  ActivityIdSchema,
  AssistanceRequestIdSchema,
  BlockerIdSchema,
  ClarificationIdSchema,
  DeliveryIdSchema,
  MessageIdSchema,
  RevisionIdSchema,
  TicketIdSchema,
  TicketKeySchema,
  type Actor,
  type MessageId,
  type TicketId,
  type TicketKey,
  type TicketStatus,
} from '../features/tickets/ticket';
import {
  COUNTERS_KEY,
  SCHEMA_VERSION,
  type HiveDatabase,
  type HiveDb,
  type WorkspaceKind,
} from './database';

export const DIAGNOSTIC_CAPACITY = 500;

export type DiagnosticLevel = 'info' | 'warn' | 'error';
export type DiagnosticEventName =
  | 'organization.read'
  | 'organization.edit'
  | 'workspace.setup'
  | 'workspace.reopen'
  | 'ticket.create'
  | 'ticket.claim'
  | 'ticket.delegate'
  | 'ticket.message.append'
  | 'ticket.list'
  | 'ticket.detail'
  | 'ticket.submit'
  | 'ticket.review'
  | 'ticket.question'
  | 'ticket.clarification';
export type StorageOperation =
  | 'org-read'
  | 'org-save'
  | 'open'
  | 'setup'
  | 'reopen'
  | 'export'
  | 'ticket-create'
  | 'ticket-claim'
  | 'ticket-delegate'
  | 'ticket-message-append'
  | 'ticket-list'
  | 'ticket-detail'
  | 'ticket-submit'
  | 'ticket-review'
  | 'ticket-question'
  | 'ticket-clarification';
export type DiagnosticOutcome =
  | 'evaluated'
  | 'loaded'
  | 'started'
  | 'saved'
  | 'created'
  | 'existing'
  | 'rejected'
  | 'reopened'
  | 'setup-required'
  | 'claimed'
  | 'delegated'
  | 'appended'
  | 'replayed'
  | 'submitted'
  | 'review-started'
  | 'approved'
  | 'changes-requested'
  | 'requested'
  | 'dispatched'
  | 'delivered'
  | 'escalated'
  | 'forwarded'
  | 'resolved'
  | 'failed';

const TicketStatusEnum = z.enum(['todo', 'in-progress', 'waiting', 'in-review', 'done']);

const TransitionFieldsSchema = z.object({
  executionAttemptId: ActivityIdSchema.optional(),
  observedExecutionAttemptId: ActivityIdSchema.optional(),
  reviewAttemptId: ActivityIdSchema.optional(),
  originalReadyAt: z.iso.datetime().optional(),
  activeCapacity: z.number().int().nonnegative().optional(),
  resultingCapacity: z.number().int().nonnegative().optional(),
  targetCapacity: z.number().int().positive().optional(),
  draining: z.boolean().optional(),
  stage: z
    .enum(['validate', 'read', 'capacity', 'order', 'write', 'commit', 'open', 'upgrade'])
    .optional(),
  decisionPart: z.number().int().nonnegative().optional(),
  decisionParts: z.number().int().positive().optional(),
  readyOrder: z
    .array(
      z.object({
        ticketId: TicketIdSchema,
        key: TicketKeySchema,
        originalReadyAt: z.iso.datetime(),
        number: z.number().int().positive(),
        itemKind: z.enum(['assignment', 'review']).optional(),
      }),
    )
    .optional(),
  activeAttempts: z
    .array(z.object({ ticketId: TicketIdSchema, executionAttemptId: ActivityIdSchema }))
    .optional(),
  parentId: TicketIdSchema.optional(),
  receivingBoardId: z.string().optional(),
  firstManagerId: AgentIdSchema.optional(),
  rootPrefix: z.string().optional(),
  failureScope: z.enum(['board', 'owner-threads']).optional(),
  expectedBoardId: z.string().optional(),
  expectedAssigneeId: AgentIdSchema.optional(),
  previousAssigneeId: AgentIdSchema.optional(),
  resultingAssigneeId: AgentIdSchema.optional(),
  recipientId: AgentIdSchema.optional(),
  resultingBoardId: z.string().optional(),
  previousState: TicketStatusEnum.optional(),
  expectedMessageCount: z.number().int().positive().optional(),
  observedMessageCount: z.number().int().positive().optional(),
  expectedActivityCount: z.number().int().positive().optional(),
  observedActivityCount: z.number().int().positive().optional(),
  // Review, submission, Question and clarification diagnostic fields (IDs, codes, counts only)
  revisionId: RevisionIdSchema.optional(),
  attemptedRevisionNumber: z.number().int().positive().optional(),
  currentRevisionNumber: z.number().int().positive().optional(),
  evidenceCount: z.number().int().nonnegative().optional(),
  evidenceLinkCount: z.number().int().nonnegative().optional(),
  evidenceNoteCount: z.number().int().nonnegative().optional(),
  missingFields: z.array(z.string()).optional(),
  reviewer: ActorSchema.optional(),
  previousReviewer: ActorSchema.optional(),
  queuePosition: z.number().int().positive().optional(),
  reviewAction: z.enum(['start', 'approve', 'request-changes']).optional(),
  reroutedReviewCount: z.number().int().nonnegative().optional(),
  reroutedReviewTicketIds: z.array(TicketIdSchema).optional(),
  assistanceRequestId: AssistanceRequestIdSchema.optional(),
  questionTicketId: TicketIdSchema.optional(),
  questionTicketKey: TicketKeySchema.optional(),
  routingManagerId: AgentIdSchema.optional(),
  receivingManagerId: AgentIdSchema.optional(),
  targetAgentId: AgentIdSchema.optional(),
  deliveryId: DeliveryIdSchema.optional(),
  blockerId: BlockerIdSchema.optional(),
  blockerIds: z.array(BlockerIdSchema).optional(),
  blockerCountBefore: z.number().int().nonnegative().optional(),
  blockerCountAfter: z.number().int().nonnegative().optional(),
  blocking: z.boolean().optional(),
  clarificationId: ClarificationIdSchema.optional(),
  routeKind: z
    .enum(['sme-via-manager', 'manager-to-sibling', 'to-own-manager', 'brief', 'escalation'])
    .optional(),
  hopAction: z
    .enum(['opened', 'forward-brief', 'escalate-manager', 'escalate-owner', 'resolved'])
    .optional(),
  authorizedRespondent: ActorSchema.optional(),
  attemptedRespondent: ActorSchema.optional(),
  ownerThreadTicketId: TicketIdSchema.optional(),
  ownerThreadTicketKey: TicketKeySchema.optional(),
  decisionSourceCode: z.enum(['direct-respondent', 'owner-chat-link']).optional(),
});
type TransitionFields = z.infer<typeof TransitionFieldsSchema>;

const OrganizationFieldsSchema = z.object({
  attempt: z.number().int().positive().optional(),
  elapsedMs: z.number().nonnegative().optional(),
  editKind: z.enum(['team', 'sme', 'profile']).optional(),
  agentId: AgentIdSchema.optional(),
  previousManagerId: AgentIdSchema.nullable().optional(),
  attemptedManagerId: AgentIdSchema.nullable().optional(),
  resultingManagerId: AgentIdSchema.nullable().optional(),
  previousScale: z.number().int().positive().optional(),
  attemptedScale: z.number().int().positive().optional(),
  resultingScale: z.number().int().positive().optional(),
  expectedRevision: z.number().int().nonnegative().optional(),
  observedRevision: z.number().int().nonnegative().optional(),
  resultingRevision: z.number().int().nonnegative().optional(),
  path: z.array(AgentIdSchema).optional(),
  changedFields: z
    .array(z.enum(['role', 'responsibilities', 'managerId', 'scale', 'name', 'teamName', 'prefix']))
    .optional(),
});
export type OrganizationFields = z.infer<typeof OrganizationFieldsSchema>;

/** Fields are identifiers and codes only; names or message text typed by users never belong here. */
export interface DiagnosticEventInput extends OrganizationFields, TransitionFields {
  at: string;
  level: DiagnosticLevel;
  event: DiagnosticEventName;
  operationId: string;
  workspaceKind: WorkspaceKind;
  schemaVersion: number;
  outcome: DiagnosticOutcome;
  companyId?: string;
  rootAgentId?: string;
  boardId?: string;
  prefix?: string;
  actor?: Actor;
  ticketId?: TicketId;
  ticketKey?: TicketKey;
  activeTicketId?: TicketId;
  eligibleTicketId?: TicketId;
  messageId?: MessageId;
  messageSequence?: number;
  activitySequence?: number;
  state?: TicketStatus;
  reason?: string;
  attemptedOperation?: StorageOperation;
  errorType?: string;
}

const DiagnosticEventSchema = OrganizationFieldsSchema.extend({
  ...TransitionFieldsSchema.shape,
  sequence: z.number().int().positive(),
  at: z.string(),
  level: z.enum(['info', 'warn', 'error']),
  event: z.enum([
    'organization.read',
    'organization.edit',
    'workspace.setup',
    'workspace.reopen',
    'ticket.create',
    'ticket.claim',
    'ticket.delegate',
    'ticket.message.append',
    'ticket.list',
    'ticket.detail',
    'ticket.submit',
    'ticket.review',
    'ticket.question',
    'ticket.clarification',
  ]),
  operationId: z.string(),
  workspaceKind: z.enum(['owner', 'sample']),
  schemaVersion: z.number().int(),
  outcome: z.enum([
    'evaluated',
    'loaded',
    'started',
    'saved',
    'created',
    'existing',
    'rejected',
    'reopened',
    'setup-required',
    'claimed',
    'delegated',
    'appended',
    'replayed',
    'submitted',
    'review-started',
    'approved',
    'changes-requested',
    'requested',
    'dispatched',
    'delivered',
    'escalated',
    'forwarded',
    'resolved',
    'failed',
  ]),
  companyId: z.string().optional(),
  rootAgentId: z.string().optional(),
  boardId: z.string().optional(),
  prefix: z.string().optional(),
  actor: ActorSchema.optional(),
  ticketId: TicketIdSchema.optional(),
  ticketKey: TicketKeySchema.optional(),
  activeTicketId: TicketIdSchema.optional(),
  eligibleTicketId: TicketIdSchema.optional(),
  messageId: MessageIdSchema.optional(),
  messageSequence: z.number().int().positive().optional(),
  activitySequence: z.number().int().positive().optional(),
  state: TicketStatusEnum.optional(),
  reason: z.string().optional(),
  attemptedOperation: z
    .enum([
      'org-read',
      'org-save',
      'open',
      'setup',
      'reopen',
      'export',
      'ticket-create',
      'ticket-claim',
      'ticket-delegate',
      'ticket-message-append',
      'ticket-list',
      'ticket-detail',
      'ticket-submit',
      'ticket-review',
      'ticket-question',
      'ticket-clarification',
    ])
    .optional(),
  errorType: z.string().optional(),
});
export type DiagnosticEvent = z.infer<typeof DiagnosticEventSchema>;

const DiagnosticCountersSchema = z.object({ droppedCount: z.number().int().nonnegative() });
export type DiagnosticCounters = z.infer<typeof DiagnosticCountersSchema>;

export interface DiagnosticExport {
  format: 'hive-diagnostics';
  formatVersion: 1;
  workspaceKind: WorkspaceKind;
  schemaVersion: number;
  exportedAt: string;
  capacity: number;
  retainedCount: number;
  droppedCount: number;
  firstRetainedSequence: number | null;
  events: DiagnosticEvent[];
}

export type DiagnosticFields = Omit<DiagnosticEventInput, 'at' | 'workspaceKind' | 'schemaVersion'>;

export function errorType(error: unknown): string {
  return error instanceof Error || error instanceof DOMException ? error.name : 'UnknownError';
}

export interface DiagnosticLog {
  record(fields: DiagnosticFields): Promise<void>;
  exportAll(): Promise<DiagnosticExport>;
}

export function createDiagnosticLog(
  workspaceKind: WorkspaceKind,
  db: HiveDb | null,
  capacity = DIAGNOSTIC_CAPACITY,
): DiagnosticLog {
  async function persist(event: DiagnosticEventInput, database: HiveDb): Promise<void> {
    const transaction = database.transaction(['diagnostics', 'diagnosticCounters'], 'readwrite');
    const [write, completion] = await Promise.allSettled([
      writeEvent(transaction, event),
      transaction.done,
    ]);
    if (write.status === 'rejected') throw write.reason;
    if (completion.status === 'rejected') throw completion.reason;
  }

  async function writeEvent(
    transaction: IDBPTransaction<HiveDatabase, ['diagnostics', 'diagnosticCounters'], 'readwrite'>,
    event: DiagnosticEventInput,
  ) {
    const events = transaction.objectStore('diagnostics');
    const counters = transaction.objectStore('diagnosticCounters');
    await events.add(event);
    const excess = (await events.count()) - capacity;
    if (excess > 0) {
      let cursor = await events.openCursor();
      for (let removed = 0; cursor && removed < excess; removed += 1) {
        await cursor.delete();
        cursor = await cursor.continue();
      }
      const current = await counters.get(COUNTERS_KEY);
      await counters.put({ droppedCount: (current?.droppedCount ?? 0) + excess }, COUNTERS_KEY);
    }
  }

  return {
    async record(fields) {
      const event: DiagnosticEventInput = {
        at: new Date().toISOString(),
        workspaceKind,
        schemaVersion: SCHEMA_VERSION,
        ...fields,
      };
      console[event.level](`Hive ${event.event} ${event.outcome}`, JSON.stringify(event));
      try {
        if (!db) {
          throw new DOMException('Workspace database is not open', 'InvalidStateError');
        }
        await persist(event, db);
      } catch (error) {
        console.error(
          'Hive could not record a diagnostic event',
          JSON.stringify({ event, writeErrorType: errorType(error) }),
        );
      }
    },

    async exportAll() {
      if (!db) {
        throw new DOMException('Workspace database is not open', 'InvalidStateError');
      }
      const transaction = db.transaction(['diagnostics', 'diagnosticCounters'], 'readonly');
      const [storedEvents, storedCounters] = await Promise.all([
        transaction.objectStore('diagnostics').getAll(),
        transaction.objectStore('diagnosticCounters').get(COUNTERS_KEY),
        transaction.done,
      ]);
      const events = z.array(DiagnosticEventSchema).parse(storedEvents);
      const counters = DiagnosticCountersSchema.parse(storedCounters ?? { droppedCount: 0 });
      return {
        format: 'hive-diagnostics',
        formatVersion: 1,
        workspaceKind,
        schemaVersion: SCHEMA_VERSION,
        exportedAt: new Date().toISOString(),
        capacity,
        retainedCount: events.length,
        droppedCount: counters.droppedCount,
        firstRetainedSequence: events[0]?.sequence ?? null,
        events,
      };
    },
  };
}
