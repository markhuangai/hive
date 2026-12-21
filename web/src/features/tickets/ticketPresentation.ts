import type { Agent } from '../agents/agent';
import { formatActorName, type Ticket, type TicketDetail } from './ticket';

export function deriveTicketHeadline(ticket: Ticket) {
  return (
    ticket.brief?.title ?? ticket.openingMessage.trim().split(/\r?\n/u, 1)[0]?.trim() ?? ticket.key
  );
}

export function shouldCollapseOpeningRequest(text: string, hasContext: boolean) {
  return hasContext && (text.length > 280 || text.split('\n', 5).length > 4);
}

export function formatElapsedDuration(start: string, end: string) {
  const seconds = Math.floor((Date.parse(end) - Date.parse(start)) / 1000);
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  if (seconds < 60) return '< 1m';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return String(minutes) + 'm ' + String(seconds % 60) + 's';
  return String(Math.floor(minutes / 60)) + 'h ' + String(minutes % 60) + 'm';
}

export function formatByteCount(bytes: number) {
  return bytes.toLocaleString('en-US') + (bytes === 1 ? ' byte' : ' bytes');
}
export function shortenDigest(digest: string) {
  return digest.slice(0, 8) + '…' + digest.slice(-8);
}

interface RelayStep {
  label: string;
  detail: string;
  at?: string;
}

// Only public milestones belong in the strip. History retains every attempt.
export function buildRelaySteps(
  { ticket, activities, blockers, publicReview }: TicketDetail,
  agents: readonly Agent[],
): RelayStep[] {
  const state = ticket.state;
  const steps: RelayStep[] = [
    { label: 'Opened', detail: formatActorName(ticket.requester, agents), at: ticket.createdAt },
  ];
  const claim = activities.findLast((a) => a.kind === 'ticket-claimed');
  const child = activities.findLast((a) => a.kind === 'ticket-child-approved');
  const submitted = activities.findLast((a) => a.kind === 'ticket-submitted');
  const last = activities.at(-1);
  const claimed = claim && {
    label: 'Claimed',
    detail: formatActorName(claim.actor, agents),
    at: claim.at,
  };
  // A blocking approval releases the parent for a fresh claim. Show the
  // initial claim before the handoff when the same agent reclaimed it.
  const first = activities.find((a) => a.kind === 'ticket-claimed');
  const initial =
    child &&
    first &&
    claim &&
    first.sequence < child.sequence &&
    first.actor.agentId === claim.actor.agentId &&
    state.status !== 'in-progress'
      ? first
      : undefined;
  if (initial)
    steps.push({
      label: 'Claimed',
      detail: formatActorName(initial.actor, agents),
      at: initial.at,
    });
  else if (claimed && (!child || claim.sequence < child.sequence)) steps.push(claimed);
  if (child)
    steps.push({
      label: 'Child ' + child.childTicketKey,
      detail: 'Done · Revision ' + String(child.revisionNumber),
      at: child.at,
    });
  if (claimed && child && claim.sequence > child.sequence && !initial) steps.push(claimed);
  if (
    submitted &&
    (state.status === 'done' ||
      state.status === 'in-review' ||
      (state.status === 'waiting' && state.resumeTo === 'in-review'))
  ) {
    steps.push({
      label: 'Submitted',
      detail:
        'Revision ' +
        String(submitted.revisionNumber) +
        ' · ' +
        formatActorName(submitted.actor, agents),
      at: submitted.at,
    });
  }
  switch (state.status) {
    case 'todo':
      if (last?.kind === 'ticket-changes-requested')
        steps.push({
          label: 'Changes requested',
          detail: 'Revision ' + String(last.revisionNumber),
          at: last.at,
        });
      else steps.push({ label: 'To Do', detail: formatActorName(ticket.nextActor, agents) });
      break;
    case 'in-progress':
      if (!claimed)
        steps.push({
          label: 'Claimed',
          detail: formatActorName({ kind: 'agent', agentId: state.claimedByAgentId }, agents),
          at: state.claimedAt,
        });
      break;
    case 'waiting': {
      const count = blockers?.filter((b) => b.status === 'open').length ?? 0;
      steps.push({
        label: 'Waiting',
        detail: String(count) + (count === 1 ? ' open blocker' : ' open blockers'),
        at: state.waitingSince,
      });
      break;
    }
    case 'in-review': {
      const position =
        publicReview?.revisionNumber === state.revisionNumber
          ? publicReview.queuePosition
          : undefined;
      const phase =
        state.reviewPhase === 'active'
          ? 'Active'
          : position
            ? 'Queued #' + String(position)
            : 'Queued';
      steps.push({
        label: formatActorName(state.reviewer, agents) + ' review',
        detail: 'Revision ' + String(state.revisionNumber) + ' · ' + phase,
      });
      break;
    }
    case 'done':
      steps.push({
        label: 'Approved',
        detail: formatActorName(state.approvedBy, agents),
        at: state.completedAt,
      });
  }
  return steps;
}
