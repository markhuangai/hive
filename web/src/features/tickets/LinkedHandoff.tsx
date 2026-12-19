import type { AttemptTarget } from '../../routing';
import { WorkspaceLink } from '../organization/WorkspaceLink';
import type { LinkedHandoff as Handoff, Ticket, TicketKey } from './ticket';
import { retryHelp } from './retry';

const summary: Record<Handoff['status'], string> = {
  'awaiting-owner': 'Waiting for the owner’s reply.',
  'awaiting-claim': 'Reply saved. Waiting for the origin agent to pick it up.',
  'external-claimed':
    'The origin agent claimed this outside a Hive runner. There is no linked native run.',
  'manual-hold':
    'Reply saved. Waiting for the owner to select Start on the origin agent’s worklist.',
  queued: 'Reply saved. Origin work is queued.',
  starting: 'The origin run is starting.',
  running: 'The origin run is processing the reply.',
  cancelling: 'The origin run is cancelling.',
  timeout: 'The origin run timed out. Open the linked run to check retry options.',
  failed: 'The origin run failed. Open the linked run to check retry options.',
  uncertain: 'The origin run outcome is uncertain. Check what happened before retrying.',
  'retry-ready': 'The origin run can be retried.',
  'retry-blocked': 'The origin run’s outcome was recorded.',
  retrying: 'Retry selected for the origin run.',
  'run-cancelled': 'The origin run was cancelled. Open the linked run to check retry options.',
  cancelled: 'The linked clarification was cancelled.',
  resolved: 'The owner’s direction was recorded on the origin ticket.',
};

export function LinkedHandoff({
  link,
  open,
}: {
  link: NonNullable<Ticket['escalationLink']>;
  open: (ticket: TicketKey, attempt?: AttemptTarget) => void;
}) {
  const handoff = link.handoff;
  if (!handoff) return null;
  const attempt =
    handoff.attemptId && handoff.generation
      ? { id: handoff.attemptId, generation: handoff.generation }
      : undefined;
  return (
    <section className="detail-subsection" aria-label="Reply handoff">
      <h3>Reply handoff</h3>
      <p className="muted-note">{summary[handoff.status]}</p>
      {handoff.retryBlockedReason && (
        <p className="muted-note">{retryHelp[handoff.retryBlockedReason]}</p>
      )}
      {attempt && handoff.attemptProvenance === 'restored' && (
        <p className="muted-note">
          {handoff.retryBlockedReason
            ? 'This link identifies the restored run.'
            : 'This link identifies a restored run. Check its recorded outcome before retrying.'}
        </p>
      )}
      {attempt && (
        <WorkspaceLink
          to={{ kind: 'ticket', workspace: 'owner', ticketKey: link.ticketKey, attempt }}
          navigate={() => {
            open(link.ticketKey, attempt);
          }}
          className="ticket-key-link"
        >
          Open {link.ticketKey} run · generation {attempt.generation}
        </WorkspaceLink>
      )}
    </section>
  );
}
