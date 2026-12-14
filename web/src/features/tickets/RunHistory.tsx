import { z } from 'zod';
import { AgentIdSchema, type AgentId } from '../agents/agent';
import { TicketKeySchema, type TicketKey } from './ticket';
import type { Organization } from '../organization/reporting';
import { ControlFeedback } from '../../live/ControlFeedback';
import { explain, useControls } from '../../live/controls';

const Runtime = z.object({
  paused: z.boolean(),
  runnerAvailable: z.boolean(),
  attempts: z.array(
    z.object({
      id: z.uuid(),
      agentId: AgentIdSchema,
      ticketKey: TicketKeySchema,
      actionKind: z.string(),
      status: z.enum([
        'starting',
        'running',
        'cancelling',
        'completed',
        'failed',
        'cancelled',
        'uncertain',
        'resolved',
        'retry',
      ]),
      reason: z.string(),
      model: z.string(),
      effort: z.string().nullable(),
      slot: z.int().nonnegative(),
      startedAt: z.int(),
      tool: z.string().nullable(),
    }),
  ),
});
type Props = { organization: Organization } & ({ agentId: AgentId } | { ticketKey: TicketKey });

export function RunHistory(props: Props) {
  const { organization } = props;
  const controls = useControls(organization.companyId, '/api/runtime', Runtime);
  const runtime = controls.data;
  const attempts = runtime?.attempts.filter((attempt) =>
    'agentId' in props ? attempt.agentId === props.agentId : attempt.ticketKey === props.ticketKey,
  );
  function act(attemptId: string, action: 'cancel' | 'resolve' | 'retry', note = '') {
    void controls.save(() => ({ attemptId, action, note }));
  }
  return (
    <section className="provider-area" aria-label="Run history">
      <h2>Run history</h2>
      <ControlFeedback controls={controls} label="runs" />
      {runtime?.paused && <p>{explain('paused')}</p>}
      {runtime && !runtime.runnerAvailable && <p>Claude runner offline</p>}
      {attempts?.length === 0 && <p>No automated attempts yet.</p>}
      {attempts?.map((run) => (
        <article className="agent-work-panel" key={run.id}>
          <h3>
            {run.ticketKey} ·{' '}
            {organization.agents.find((agent) => agent.id === run.agentId)?.name ?? run.agentId} ·{' '}
            {run.actionKind}
          </h3>
          <p>
            <strong>{run.status}</strong>
            {run.reason && ' · ' + explain(run.reason)}
          </p>
          <small>
            Attempt {run.id} · Slot {run.slot} · {new Date(run.startedAt * 1000).toLocaleString()}
          </small>
          <p>
            {run.model} · {run.effort ?? 'Provider default'}
            {run.tool ? ' · Tool ' + run.tool : ''}
          </p>
          {(run.status === 'running' || run.status === 'starting') && (
            <button
              className="btn"
              disabled={controls.locked}
              onClick={() => {
                act(run.id, 'cancel');
              }}
            >
              Cancel attempt
            </button>
          )}
          {run.status === 'uncertain' && (
            <form
              className="agent-form"
              onSubmit={(event) => {
                event.preventDefault();
                const note = z.string().trim().parse(new FormData(event.currentTarget).get('note'));
                if (note) act(run.id, 'resolve', note);
              }}
            >
              <p>
                Verify what happened before retrying. Record any changes that already took effect.
              </p>
              <label className="field">
                Reconciliation note
                <textarea name="note" required maxLength={2048} />
              </label>
              <button className="btn" disabled={controls.locked}>
                Record resolution
              </button>
            </form>
          )}
          {['failed', 'cancelled', 'resolved'].includes(run.status) && (
            <button
              className="btn"
              disabled={controls.locked || runtime?.paused}
              onClick={() => {
                act(run.id, 'retry');
              }}
            >
              Retry work
            </button>
          )}
        </article>
      ))}
    </section>
  );
}
