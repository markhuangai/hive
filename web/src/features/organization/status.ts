import type { AgentId } from '../agents/agent';
import {
  directReviewerForAgent,
  summarizeAgentWork,
  type Actor,
  type AgentWorkSummary,
  type Ticket,
  type TicketActivity,
  type TicketBlocker,
  type TicketId,
  type TicketKey,
  type TicketMessage,
} from '../tickets/ticket';
import type { Organization } from './reporting';

export interface AgentWait {
  ticket: Ticket;
  kind: 'question' | 'review' | 'clarification';
  key: TicketKey;
  actor: Actor;
  blockers: TicketBlocker[];
}

export interface LatestAction {
  kind: TicketActivity['kind'] | 'reply';
  key: TicketKey;
  at: string;
  sequence: number;
  id: TicketActivity['id'] | TicketMessage['id'];
  ticketId: TicketId;
}

export interface AgentStatus extends AgentWorkSummary {
  waits: AgentWait[];
  latest: LatestAction | undefined;
}

export function summarizeWork(
  organization: Organization,
  tickets: readonly Ticket[],
  only?: AgentId,
) {
  const agents = new Map(organization.agents.map((agent) => [agent.id, agent]));
  const boards = new Map(organization.boards.map((board) => [board.ownerAgentId, board.id]));
  const work = new Map<AgentId, Ticket[]>();
  const paused = new Map<AgentId, Ticket[]>();
  function add(index: Map<AgentId, Ticket[]>, id: AgentId, ticket: Ticket) {
    const items = index.get(id);
    if (items) items.push(ticket);
    else index.set(id, [ticket]);
  }
  for (const ticket of tickets) {
    add(work, ticket.assigneeAgentId, ticket);
    const state = ticket.state;
    if (state.status === 'in-review' && state.reviewer.kind === 'agent') {
      add(work, state.reviewer.agentId, ticket);
    } else if (state.status === 'waiting' && state.resumeTo === 'in-review') {
      const assignee = agents.get(ticket.assigneeAgentId);
      const reviewer = assignee && directReviewerForAgent(assignee);
      if (reviewer?.kind === 'agent') add(paused, reviewer.agentId, ticket);
    }
  }
  const summaries = new Map<AgentId, AgentWorkSummary>();
  for (const agent of agents.values()) {
    if (only && agent.id !== only) continue;
    const board = boards.get(agent.kind === 'manager' ? agent.id : agent.managerId);
    if (board)
      summaries.set(
        agent.id,
        summarizeAgentWork(agent, work.get(agent.id) ?? [], board, paused.get(agent.id)),
      );
  }
  return summaries;
}

export function latestActions(
  keys: ReadonlyMap<TicketId, TicketKey>,
  activities: readonly TicketActivity[],
  messages: readonly Omit<TicketMessage, 'body'>[],
) {
  const latest = new Map<AgentId, LatestAction>();
  function record(
    actor: Actor,
    ticketId: TicketId,
    action: Omit<LatestAction, 'key' | 'ticketId'>,
  ) {
    const key = keys.get(ticketId);
    if (!key || actor.kind !== 'agent') return;
    const prior = latest.get(actor.agentId);
    const time = Date.parse(action.at);
    if (
      !prior ||
      time > Date.parse(prior.at) ||
      (time === Date.parse(prior.at) &&
        (action.sequence > prior.sequence ||
          (action.sequence === prior.sequence && key > prior.key)))
    ) {
      latest.set(actor.agentId, { ...action, key, ticketId });
    }
  }
  const operations = new Set<string>();
  for (const { actor, ticketId, operationId, id, kind, at, sequence } of activities) {
    operations.add(operationId);
    record(actor, ticketId, { id, kind, at, sequence });
  }
  // Opening and delivery messages already have a more specific history entry.
  for (const { actor, ticketId, operationId, id, createdAt, sequence } of messages) {
    if (!operations.has(operationId))
      record(actor, ticketId, { id, kind: 'reply', at: createdAt, sequence });
  }
  return latest;
}
