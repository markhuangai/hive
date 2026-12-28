import { v4 as randomUUID } from 'uuid';
import { LatestWrite } from './controls';
import { useContext, useCallback, useState } from 'react';
import { z } from 'zod';
import { AgentIdSchema, type AgentId } from '../features/agents/agent';
import { TicketKeySchema } from '../features/tickets/ticket';
import { AccessFailure, request } from './api';
import { useOwnerWrite, useOwnerRead } from './ownerControls';

export const StartMode = z.enum(['automatic', 'manual']);
export type StartMode = z.infer<typeof StartMode>;
export type StartModeEdit = { startMode: StartMode; expectedStartModeRevision: number };
export type OptionalStartModeEdit =
  StartModeEdit | { startMode?: never; expectedStartModeRevision?: never };

export const WorkActionKind = z.enum(['assignment', 'clarification', 'review', 'dispatch']);

export const Readiness = z.object({
  ticketKey: TicketKeySchema.nullish(),
  actionKind: WorkActionKind.nullish(),
  actionId: z.string().min(1).nullish(),
  status: z.enum([
    'idle',
    'unconfigured',
    'stopped',
    'paused',
    'invalid-binding',
    'restricted-ticket',
    'waiting-for-start',
    'runner-missing',
    'runner-incompatible',
    'runner-busy',
    'authorization-required',
    'relay-unavailable',
    'queued',
    'running',
    'waiting-for-answer',
    'configuration-pending',
    'runner-affinity',
    'agent-busy',
    'ticket-busy',
    'awaiting-conversation',
    'failed',
    'timed-out',
    'uncertain',
    'cancelled',
    'retry-ready',
    'retry-blocked',
  ]),
  requiredRunner: z.enum(['Claude Code', 'Codex']).nullish(),
  nextAction: z
    .enum([
      'save-provider',
      'enable-automation',
      'finish-recovery',
      'wait-for-answer',
      'wait-for-settings',
      'review-binding',
      'review-restriction',
      'select-start',
      'connect-runner',
      'connect-assigned-runner',
      'wait-for-capacity',
      'review-runtime-authorization',
      'restore-relay',
      'wait-for-ticket',
      'reply-if-needed',
      'review-attempt',
      'resolve-uncertainty',
      'retry-attempt',
      'wait-for-worker',
      'none',
    ])
    .optional(),
  message: z.string().trim().min(1),
});
export type Readiness = z.infer<typeof Readiness>;

const ModeState = z.object({
  agentId: AgentIdSchema,
  mode: StartMode,
  revision: z.int().nonnegative(),
});
export const ModeWrite = z.strictObject({
  operationId: z.uuid(),
  mode: StartMode,
  expectedRevision: z.int().nonnegative(),
});
export async function writeStartMode(agentId: AgentId, input: z.infer<typeof ModeWrite>) {
  return request(
    '/api/agents/' + encodeURIComponent(agentId) + '/start-mode',
    ModeState.extend({ operationId: z.uuid() }).refine(
      (record) =>
        record.agentId === agentId &&
        record.operationId === input.operationId &&
        record.mode === input.mode &&
        record.revision === input.expectedRevision + 1,
    ),
    input,
  );
}

export function useAgentStartMode(agentId?: AgentId, bindingSavePending = false) {
  const path = agentId ? '/api/agents/' + encodeURIComponent(agentId) + '/start-mode' : null;
  const read = useOwnerRead(path, ModeState, true);
  const row = read.data?.agentId === agentId ? read.data : undefined;
  const latest = useContext(LatestWrite);
  const [settled, setSettled] = useState<z.infer<typeof ModeState> & { operationId?: string }>();
  const saved =
    settled && settled.agentId === agentId && (!row || settled.revision > row.revision)
      ? settled
      : row;
  const [draft, setDraft] = useState<z.infer<typeof ModeWrite> | null>(null);
  const { refresh } = read;
  const discard = useCallback(() => {
    setDraft(null);
    refresh();
  }, [refresh]);
  function committed(record: z.infer<typeof ModeState>) {
    setSettled(record);
    discard();
  }
  const write = useOwnerWrite(
    path,
    ModeWrite,
    async (scope, input) => {
      if (!agentId || scope !== '/api/agents/' + encodeURIComponent(agentId) + '/start-mode')
        throw new AccessFailure('invalid-input', false);
      latest?.[1](input.operationId);
      return writeStartMode(agentId, input);
    },
    committed,
  );
  const stale = !!draft && (!saved || draft.expectedRevision !== saved.revision);
  const conflict = stale && !write.pending;
  return {
    saved,
    confirmed:
      !!settled?.operationId &&
      settled.agentId === saved?.agentId &&
      settled.revision === saved.revision &&
      !draft &&
      !write.locked &&
      (!latest || latest[0] === settled.operationId),
    mode: draft?.mode ?? saved?.mode ?? 'automatic',
    dirty: !!draft,
    conflict,
    bindingEdit: draft
      ? { startMode: draft.mode, expectedStartModeRevision: draft.expectedRevision }
      : undefined,
    choose(mode: StartMode) {
      if (!saved || read.failed || write.locked || bindingSavePending) return;
      setDraft(
        mode === saved.mode
          ? null
          : {
              mode,
              operationId: randomUUID(),
              expectedRevision: saved.revision,
            },
      );
    },
    async save() {
      if (draft && !stale && !read.failed) await write.save(draft);
    },
    discard,
    confirmBinding(edit: StartModeEdit) {
      if (agentId)
        committed({ agentId, mode: edit.startMode, revision: edit.expectedStartModeRevision + 1 });
    },
    read,
    write,
  };
}

export const StartSelector = z.object({
  occurrence: z.string().regex(/^[a-f0-9]{32}$/u),
  selected: z.boolean(),
  selectable: z.boolean(),
  expectedClaimId: z.string().min(1).nullable(),
  expectedGeneration: z.int().nonnegative(),
  expectedModeRevision: z.int().nonnegative(),
});
export type StartSelector = z.infer<typeof StartSelector>;

export const StartInput = z.strictObject({
  ...StartSelector.omit({ selectable: true, selected: true }).shape,
  ticketKey: TicketKeySchema,
  operationId: z.uuid(),
  agentId: AgentIdSchema,
  actionId: z.string().min(1),
  actionKind: WorkActionKind,
});
export type StartInput = z.infer<typeof StartInput>;

export async function selectStart(scope: string, input: StartInput) {
  if (scope !== '/api/tickets/work/' + encodeURIComponent(input.agentId))
    throw new AccessFailure('invalid-input', false);
  const { ticketKey, ...body } = input;
  return request(
    '/api/tickets/' + ticketKey + '/start',
    z.object({
      operationId: z.literal(body.operationId),
      actionId: z.literal(body.actionId),
      occurrence: z.literal(body.occurrence),
      selected: z.literal(true),
    }),
    body,
  );
}
