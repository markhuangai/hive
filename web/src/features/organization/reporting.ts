import { z } from 'zod';
import { AgentIdSchema, AgentSchema, ScaleSchema, type Agent, type AgentId } from '../agents/agent';
import {
  BoardIdSchema,
  BoardSchema,
  IssuedPrefixSchema,
  TicketPrefixSchema,
  newBoardId,
  type Board,
  type IssuedPrefix,
} from '../tickets/board';
import { ActorSchema } from '../tickets/ticket';
import { CompanyIdSchema } from './company';

export const OrganizationSchema = z.object({
  companyId: CompanyIdSchema,
  rootAgentId: AgentIdSchema,
  boardId: BoardIdSchema,
  orgRevision: z.number().int().nonnegative(),
  agents: z.array(AgentSchema),
  boards: z.array(BoardSchema),
  prefixes: z.array(IssuedPrefixSchema),
});
export type Organization = z.infer<typeof OrganizationSchema>;

const profile = {
  agentId: AgentIdSchema,
  managerId: AgentIdSchema,
  role: z.string().trim(),
  responsibilities: z.string().trim(),
};
const name = z.string().trim().min(1);
export const OrganizationChangeSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('team'),
    teamName: name,
    prefix: TicketPrefixSchema,
    name,
    ...profile,
  }),
  z.strictObject({ kind: z.literal('sme'), ...profile, name, scale: ScaleSchema.optional() }),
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

export function validateOrganization(
  org: Organization,
  first?: AgentId,
): OrganizationRejection | null {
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
  // Check the proposed edge first so the diagnostic path starts at the edited agent.
  for (const start of first ? [first, ...agents.keys()] : agents.keys()) {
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

interface Candidate {
  status: 'saved';
  organization: Organization;
  agent: Agent;
  team: { board: Board; issued: IssuedPrefix } | null;
}

export function applyOrganizationChange(
  org: Organization,
  input: OrganizationInput,
): OrganizationRejection | Candidate {
  const { change, actor, expectedRevision } = input;
  if (actor.kind !== 'owner') return { status: 'rejected', reason: 'owner-required' };
  if (expectedRevision !== org.orgRevision) return { status: 'rejected', reason: 'stale-revision' };
  if (!Number.isSafeInteger(org.orgRevision + 1))
    return { status: 'rejected', reason: 'invalid-input' };
  const existing = org.agents.find((agent) => agent.id === change.agentId);
  const { managerId, role, responsibilities } = change;
  const next = { ...org, orgRevision: org.orgRevision + 1 };
  let agent: Agent;
  let team: Candidate['team'] = null;
  if (change.kind === 'profile') {
    if (!existing) return { status: 'rejected', reason: 'invalid-agent' };
    if (existing.kind === 'sme') {
      if (!managerId || change.scale === undefined)
        return { status: 'rejected', reason: 'invalid-input' };
      agent = { ...existing, managerId, role, responsibilities, scale: change.scale };
    } else {
      if (change.scale !== undefined) return { status: 'rejected', reason: 'invalid-input' };
      agent = { ...existing, managerId, role, responsibilities };
    }
    next.agents = org.agents.map((item) => (item.id === agent.id ? agent : item));
  } else {
    if (existing) return { status: 'rejected', reason: 'invalid-agent' };
    const createdAt = new Date().toISOString();
    const base = {
      id: change.agentId,
      companyId: org.companyId,
      name: change.name,
      managerId: change.managerId,
      role,
      responsibilities,
      createdAt,
    };
    if (change.kind === 'team') {
      if (org.prefixes.some((issued) => issued.prefix === change.prefix))
        return { status: 'rejected', reason: 'prefix-taken' };
      agent = { ...base, kind: 'manager' };
      const board = {
        id: newBoardId(),
        companyId: org.companyId,
        ownerAgentId: agent.id,
        teamName: change.teamName,
        prefix: change.prefix,
        createdAt,
      };
      team = { board, issued: { boardId: board.id, prefix: board.prefix, issuedAt: createdAt } };
      next.boards = [...org.boards, board];
      next.prefixes = [...org.prefixes, team.issued];
    } else {
      agent = { ...base, kind: 'sme', scale: change.scale ?? 1 };
    }
    next.agents = [...org.agents, agent];
  }
  return (
    validateOrganization(next, agent.id) ?? { status: 'saved', organization: next, agent, team }
  );
}
