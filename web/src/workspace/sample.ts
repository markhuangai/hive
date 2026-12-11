import { OperationIdSchema, type Ticket } from '../features/tickets/ticket';
import type { StorageFailure, Workspace, WorkspaceStore } from './store';

const SAMPLE_OP_FIRST_REQUEST = OperationIdSchema.parse('sample-ns-1-create');
const SAMPLE_OP_FIRST_CLAIM = OperationIdSchema.parse('sample-ns-1-claim');
const SAMPLE_OP_FIRST_FOLLOWUP = OperationIdSchema.parse('sample-ns-1-followup');
const SAMPLE_OP_FIRST_REPLY = OperationIdSchema.parse('sample-ns-1-reply');
const SAMPLE_OP_SECOND_REQUEST = OperationIdSchema.parse('sample-ns-2-create');

export type SampleSeedResult =
  { status: 'ready'; tickets: Ticket[] } | { status: 'failed'; failure: StorageFailure };

/** Seeds the Northstar Studio sample through the same ticket operations used by the UI. */
export async function ensureSampleTickets(
  store: WorkspaceStore,
  workspace: Workspace,
): Promise<SampleSeedResult> {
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
  if (initial.tickets.some((ticket) => ticket.key === 'NS-2')) {
    return { status: 'ready', tickets: initial.tickets };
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

  const claimed = await store.claimRootTicket({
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
  return { status: 'ready', tickets: finalList.tickets };
}
