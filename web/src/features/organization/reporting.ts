import { z } from 'zod';
import { AgentIdSchema, AgentSchema, Harness, ScaleSchema, type AgentId } from '../agents/agent';
import {
  BoardIdSchema,
  BoardSchema,
  IssuedPrefixSchema,
  TicketPrefixSchema,
} from '../tickets/board';
import { ActorSchema } from '../tickets/ticket';
import { CompanyIdSchema } from './company';

const snapshot = z.object({
  companyId: CompanyIdSchema,
  rootAgentId: AgentIdSchema,
  boardId: BoardIdSchema,
  orgRevision: z.number().int().nonnegative(),
  agents: z.array(AgentSchema),
  boards: z.array(BoardSchema),
  prefixes: z.array(IssuedPrefixSchema),
});
export type Organization = z.infer<typeof snapshot>;
export const OrganizationSchema = snapshot.refine((org) => validateOrganization(org) === null);

const profile = {
  agentId: AgentIdSchema,
  managerId: AgentIdSchema,
  role: z.string().trim(),
  responsibilities: z.string().trim(),
};
const runtimeApprovals = z
  .array(
    z.strictObject({
      runnerId: z.uuid(),
      expectedEpoch: z.int().positive(),
      harness: Harness,
      mode: z.literal('native_networked'),
    }),
  )
  .optional();
const name = z.string().trim().min(1);
export const OrganizationChangeSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('team'),
    runtimeApprovals,
    teamName: name,
    prefix: TicketPrefixSchema,
    name,
    ...profile,
  }),
  z.strictObject({
    kind: z.literal('sme'),
    runtimeApprovals,
    ...profile,
    name,
    scale: ScaleSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('profile'),
    ...profile,
    managerId: AgentIdSchema.nullable(),
    scale: ScaleSchema.optional(),
  }),
]);
export type OrganizationChange = z.infer<typeof OrganizationChangeSchema>;
export const OrganizationInputSchema = z.object({
  actor: ActorSchema,
  expectedRevision: z.number().int().nonnegative(),
  change: OrganizationChangeSchema,
});
export type OrganizationInput = z.infer<typeof OrganizationInputSchema>;

export type RejectionReason =
  | 'runtime-worker-not-ready'
  | 'owner-required'
  | 'invalid-input'
  | 'stale-revision'
  | 'prefix-taken'
  | 'invalid-manager'
  | 'reporting-cycle'
  | 'invalid-root'
  | 'invalid-board'
  | 'invalid-agent';
export interface OrganizationRejection {
  status: 'rejected';
  reason: RejectionReason;
  path?: AgentId[];
}

export function validateOrganization(org: Organization): OrganizationRejection | null {
  const agents = new Map(org.agents.map((agent) => [agent.id, agent]));
  const boards = new Map(org.boards.map((board) => [board.ownerAgentId, board]));
  const prefixes = new Map(org.prefixes.map((issued) => [issued.prefix, issued.boardId]));
  const boardIds = new Set(org.boards.map((board) => board.id));
  const root = agents.get(org.rootAgentId);
  if (
    root?.kind !== 'manager' ||
    root.managerId !== null ||
    boards.get(root.id)?.id !== org.boardId
  ) {
    return { status: 'rejected', reason: 'invalid-root', path: [org.rootAgentId] };
  }
  if (
    agents.size !== org.agents.length ||
    org.agents.some((agent) => agent.companyId !== org.companyId)
  ) {
    return { status: 'rejected', reason: 'invalid-agent' };
  }
  if (
    boards.size !== org.boards.length ||
    boardIds.size !== org.boards.length ||
    prefixes.size !== org.prefixes.length ||
    org.boards.some(
      (board) =>
        board.companyId !== org.companyId ||
        agents.get(board.ownerAgentId)?.kind !== 'manager' ||
        prefixes.get(board.prefix) !== board.id,
    ) ||
    org.agents.some((agent) => agent.kind === 'manager' && !boards.has(agent.id))
  ) {
    return { status: 'rejected', reason: 'invalid-board' };
  }
  const rooted = new Set<AgentId>([root.id]);
  for (const start of agents.keys()) {
    const path = new Set<AgentId>();
    let id = start;
    while (!rooted.has(id)) {
      if (path.has(id)) {
        const chain = [...path];
        return {
          status: 'rejected',
          reason: 'reporting-cycle',
          path: [...chain.slice(chain.indexOf(id)), id],
        };
      }
      path.add(id);
      const parent: AgentId | null | undefined = agents.get(id)?.managerId;
      if (parent === null) return { status: 'rejected', reason: 'invalid-root', path: [...path] };
      if (!parent || agents.get(parent)?.kind !== 'manager')
        return {
          status: 'rejected',
          reason: 'invalid-manager',
          path: parent ? [...path, parent] : [...path],
        };
      id = parent;
    }
    for (const checked of path) rooted.add(checked);
  }
  return null;
}
