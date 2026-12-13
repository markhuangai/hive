import { AgentIdSchema, type AgentId } from '../features/agents/agent';
import type { OrganizationChange } from '../features/organization/reporting';
import {
  deriveTicketPrefix,
  TicketPrefixSchema,
  type TicketPrefix,
} from '../features/tickets/board';
import { OperationIdSchema, type Ticket } from '../features/tickets/ticket';
import type { StorageFailure, Workspace, WorkspaceStore } from './store';

const SAMPLE_OP_FIRST_REQUEST = OperationIdSchema.parse('sample-ns-1-create');
const SAMPLE_OP_FIRST_CLAIM = OperationIdSchema.parse('sample-ns-1-claim');
const SAMPLE_OP_FIRST_FOLLOWUP = OperationIdSchema.parse('sample-ns-1-followup');
const SAMPLE_OP_FIRST_REPLY = OperationIdSchema.parse('sample-ns-1-reply');
const SAMPLE_OP_SECOND_REQUEST = OperationIdSchema.parse('sample-ns-2-create');

export type SampleSeedResult =
  | {
      status: 'ready';
      tickets: Ticket[];
      threads: Ticket[];
      activeCrossBoardReviews?: Ticket[];
    }
  | { status: 'failed'; failure: StorageFailure };

function sampleProfiles(root: AgentId): OrganizationChange[] {
  const maya = AgentIdSchema.parse('agent-sample-finance');
  const avery = AgentIdSchema.parse('agent-sample-sales');
  return [
    {
      kind: 'team',
      agentId: maya,
      name: 'Maya',
      managerId: root,
      teamName: 'Finance',
      prefix: deriveTicketPrefix('Finance'),
      role: 'Coordinate financial reporting and payments.',
      responsibilities: 'Reporting, planning',
    },
    {
      kind: 'team',
      agentId: AgentIdSchema.parse('agent-sample-billing'),
      name: 'Dana',
      managerId: maya,
      teamName: 'Billing',
      prefix: deriveTicketPrefix('Billing'),
      role: 'Manage customer billing and collections.',
      responsibilities: 'Billing, collections',
    },
    {
      kind: 'sme',
      agentId: AgentIdSchema.parse('agent-sample-tax'),
      name: 'Ben',
      scale: 2,
      managerId: maya,
      role: 'Check invoices for tax compliance.',
      responsibilities: 'Invoices, tax',
    },
    {
      kind: 'sme',
      agentId: AgentIdSchema.parse('agent-sample-payroll'),
      name: 'Bea',
      managerId: maya,
      role: 'Reconcile invoices and payroll.',
      responsibilities: 'Invoices, payroll',
    },
    {
      kind: 'team',
      agentId: avery,
      name: 'Avery',
      managerId: root,
      teamName: 'Sales',
      prefix: deriveTicketPrefix('Sales'),
      role: 'Lead customer deals and enterprise renewals.',
      responsibilities: 'Deals, renewals',
    },
    {
      kind: 'sme',
      agentId: AgentIdSchema.parse('agent-sample-account'),
      name: 'Ada',
      managerId: avery,
      role: 'Prepare customer pricing proposals.',
      responsibilities: 'Pricing, proposals',
    },
    {
      kind: 'team',
      agentId: AgentIdSchema.parse('agent-sample-legal'),
      name: 'Elena',
      managerId: root,
      teamName: 'Legal',
      prefix: deriveTicketPrefix('Legal'),
      role: 'Review contracts and compliance policies.',
      responsibilities: 'Contracts, compliance',
    },
  ];
}

function pickAvailablePrefix(preferred: TicketPrefix, used: ReadonlySet<string>): TicketPrefix {
  if (!used.has(preferred)) return preferred;
  const base = preferred.slice(0, 3);
  for (const letter of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
    const candidate = `${base}${letter}`;
    if (candidate.length <= 4 && !used.has(candidate)) return TicketPrefixSchema.parse(candidate);
  }
  for (const first of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
    for (const second of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
      const candidate = `${first}${second}`;
      if (!used.has(candidate)) return TicketPrefixSchema.parse(candidate);
    }
  }
  return preferred;
}

async function ensureSampleOrganization(
  store: WorkspaceStore,
  root: AgentId,
): Promise<StorageFailure | null> {
  const initial = await store.loadOrganization();
  if (initial.status === 'failed') return initial.failure;
  let org = initial.organization;
  for (const template of sampleProfiles(root)) {
    if (org.agents.some((agent) => agent.id === template.agentId)) continue;
    const usedPrefixes = new Set(org.prefixes.map((entry) => entry.prefix));
    const change: OrganizationChange =
      template.kind === 'team'
        ? { ...template, prefix: pickAvailablePrefix(template.prefix, usedPrefixes) }
        : template;
    const result = await store.saveOrganization({
      actor: { kind: 'owner' },
      expectedRevision: org.orgRevision,
      change,
    });
    if (result.status === 'failed') return result.failure;
    if (result.status === 'saved') {
      org = result.organization;
      continue;
    }
    if (result.reason === 'stale-revision') {
      const latest = await store.loadOrganization();
      if (latest.status === 'failed') return latest.failure;
      org = latest.organization;
      if (org.agents.some((agent) => agent.id === template.agentId)) continue;
    }
    return { operation: 'org-save', errorType: result.reason };
  }
  return null;
}

/** Seeds the Northstar Studio sample through the same ticket operations used by the UI. */
export async function ensureSampleTickets(
  store: WorkspaceStore,
  workspace: Workspace,
): Promise<SampleSeedResult> {
  const failure = await ensureSampleOrganization(store, workspace.rootAgent.id);
  if (failure) return { status: 'failed', failure };
  const initial = await store.listBoardTickets();
  if (initial.status === 'failed') {
    return { status: 'failed', failure: initial.failure };
  }
  if (initial.status === 'setup-required') {
    return {
      status: 'failed',
      failure: { operation: 'ticket-list', errorType: 'InvalidStoredData' },
    };
  }
  if (initial.threadFailure) return { status: 'failed', failure: initial.threadFailure };
  if (initial.threads.some((ticket) => ticket.key === 'NS-2')) {
    return {
      status: 'ready',
      tickets: initial.tickets,
      threads: initial.threads,
      ...(initial.activeCrossBoardReviews
        ? { activeCrossBoardReviews: initial.activeCrossBoardReviews }
        : {}),
    };
  }

  const first = await store.createRootRequest({
    body: 'Prepare the autumn release launch checklist.',
    operationId: SAMPLE_OP_FIRST_REQUEST,
  });
  if (first.status === 'failed') {
    return { status: 'failed', failure: first.failure };
  }
  if (first.status === 'rejected') {
    throw new Error(`Built-in sample request rejected: ${first.reason}`);
  }

  const claimed = await store.claimTicket({
    actor: { kind: 'agent', agentId: workspace.rootAgent.id },
    boardId: workspace.board.id,
    operationId: SAMPLE_OP_FIRST_CLAIM,
    ticketId: first.ticket.id,
  });
  if (claimed.status === 'failed') {
    return { status: 'failed', failure: claimed.failure };
  }
  if (claimed.status === 'rejected' && claimed.reason !== 'active-slot-occupied') {
    throw new Error(`Built-in sample claim rejected: ${claimed.reason}`);
  }

  const followUp = await store.appendTicketMessage({
    ticketId: first.ticket.id,
    actor: { kind: 'agent', agentId: workspace.rootAgent.id },
    body: 'Should the launch checklist include the press kit handoff?',
    operationId: SAMPLE_OP_FIRST_FOLLOWUP,
  });
  if (followUp.status === 'failed') {
    return { status: 'failed', failure: followUp.failure };
  }
  if (followUp.status === 'rejected') {
    throw new Error(`Built-in sample follow-up rejected: ${followUp.reason}`);
  }

  const reply = await store.appendTicketMessage({
    ticketId: first.ticket.id,
    actor: { kind: 'owner' },
    body: 'Yes, include the press kit handoff and final QA sign-off.',
    operationId: SAMPLE_OP_FIRST_REPLY,
  });
  if (reply.status === 'failed') {
    return { status: 'failed', failure: reply.failure };
  }
  if (reply.status === 'rejected') {
    throw new Error(`Built-in sample reply rejected: ${reply.reason}`);
  }

  const second = await store.createRootRequest({
    body: 'Audit onboarding emails for the new customer tier.',
    operationId: SAMPLE_OP_SECOND_REQUEST,
  });
  if (second.status === 'failed') {
    return { status: 'failed', failure: second.failure };
  }
  if (second.status === 'rejected') {
    throw new Error(`Built-in sample second request rejected: ${second.reason}`);
  }

  const finalList = await store.listBoardTickets();
  if (finalList.status === 'failed') {
    return { status: 'failed', failure: finalList.failure };
  }
  if (finalList.status === 'setup-required') {
    return {
      status: 'failed',
      failure: { operation: 'ticket-list', errorType: 'InvalidStoredData' },
    };
  }
  if (finalList.threadFailure) return { status: 'failed', failure: finalList.threadFailure };
  return {
    status: 'ready',
    tickets: finalList.tickets,
    threads: finalList.threads,
    ...(finalList.activeCrossBoardReviews
      ? { activeCrossBoardReviews: finalList.activeCrossBoardReviews }
      : {}),
  };
}
