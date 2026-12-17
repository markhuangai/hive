import { z } from 'zod';
import { AgentIdSchema, type AgentId } from '../agents/agent';
import { TicketKeySchema, type TicketKey } from './ticket';
import type { Organization } from '../organization/reporting';
import { ControlFeedback } from '../../live/ControlFeedback';
import { explain, useControls } from '../../live/controls';
import { ToolHistory } from './ToolHistory';

const ToolCall = z.object({
  callId: z.uuid(),
  attemptId: z.uuid(),
  tool: z.enum(['file_read', 'file_write', 'web_read', 'shell_run']),
  target: z.string(),
  mode: z.string(),
  decision: z.enum(['allow', 'deny']),
  outcome: z.enum(['uncertain', 'denied', 'failed', 'completed']),
  reason: z.string(),
  durationMs: z.int().nonnegative().nullable(),
  exitStatus: z.int().nullable(),
});
export type ToolCall = z.infer<typeof ToolCall>;

const Runtime = z.object({
  portable: z.boolean().optional(),
  paused: z.boolean(),
  runnerAvailable: z.boolean(),
  toolCalls: z.array(ToolCall).transform((toolCalls) => {
    const callsByAttempt = new Map<string, ToolCall[]>();
    for (const call of toolCalls) {
      const calls = callsByAttempt.get(call.attemptId);
      if (calls) calls.push(call);
      else callsByAttempt.set(call.attemptId, [call]);
    }
    return callsByAttempt;
  }),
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
      provider: z.enum(['claude', 'openai']),
      connectionId: z.uuid(),
      runnerId: z.uuid().nullable(),
      inputTokens: z.int().nonnegative().nullish(),
      outputTokens: z.int().nonnegative().nullish(),
      costUsd: z.number().nonnegative().nullable(),
      price: z
        .object({
          source: z.enum(['models.dev', 'manual', 'override']),
          revision: z.int().positive(),
        })
        .nullable(),
      effort: z.string().nullable(),
      slot: z.int().nonnegative(),
      startedAt: z.int(),
      tool: z.string().nullable(),
    }),
  ),
});
type Props = { organization: Organization } & ({ agentId: AgentId } | { ticketKey: TicketKey });

const unknownSpend = new Set(['missing-usage', 'usage-unconfirmed', 'invalid-usage']);

export function RunHistory(props: Props) {
  const { organization } = props;
  const query = new URLSearchParams(
    'agentId' in props ? { agentId: props.agentId } : { ticketKey: props.ticketKey },
  );
  const controls = useControls(organization.companyId, '/api/runtime', Runtime, query.toString());
  const runtime = controls.data;
  const attempts = runtime?.attempts;
  function act(attemptId: string, action: 'cancel' | 'resolve' | 'retry', note = '') {
    void controls.save(() => ({ attemptId, action, note }));
  }
  const inTicket = 'ticketKey' in props;
  return (
    <section
      className={inTicket ? 'detail-subsection' : 'provider-area settings-section'}
      aria-label="Run history"
    >
      {inTicket ? (
        <div className="section-head">
          <h2>Run history</h2>
          <ControlFeedback controls={controls} label="runs" />
        </div>
      ) : (
        <div className="settings-aside">
          <h2>Run history</h2>
          <p className="muted-note">Automated execution attempts, spend, and reconciliation.</p>
          <ControlFeedback controls={controls} label="runs" />
        </div>
      )}
      <div className={inTicket ? 'run-history-list' : 'settings-panel'}>
        {runtime?.paused && <p className="notice">{explain('paused')}</p>}
        {runtime && !runtime.runnerAvailable && (
          <p className="notice">
            {runtime.portable ? 'No compatible runner online' : 'Host relay offline'}
          </p>
        )}
        {attempts === undefined && !controls.error && (
          <p className="muted-note">Loading run history…</p>
        )}
        {attempts?.length === 0 && <p className="muted-note">No automated attempts yet.</p>}
        {attempts?.map((run) => (
          <article className="agent-work-panel" key={run.id}>
            <div className="agent-work-heading">
              <h3>
                {run.ticketKey} ·{' '}
                {organization.agents.find((agent) => agent.id === run.agentId)?.name ?? run.agentId}{' '}
                · {run.actionKind}
              </h3>
              <span
                className={
                  run.status === 'running' || run.status === 'starting' ? 'chip chip-live' : 'chip'
                }
              >
                {run.status}
              </span>
            </div>
            {run.reason && <p className="muted-note">{explain(run.reason)}</p>}
            <small className="detail-meta-note">
              Attempt {run.id} · Slot {run.slot} · {new Date(run.startedAt * 1000).toLocaleString()}
            </small>
            <p>
              {run.provider === 'claude' ? 'Claude' : 'OpenAI-compatible'} · {run.model} ·{' '}
              {run.effort ?? 'Provider default'}
              {run.tool ? ' · Tool ' + run.tool : ''}
            </p>
            <small className="detail-meta-note">
              Connection {run.connectionId} ·{' '}
              {run.runnerId ? 'Runner ' + run.runnerId : 'Local runner'}
            </small>
            {unknownSpend.has(run.reason) && (
              <p className="notice">
                Total spend unknown. Reconcile provider charges before retrying.
              </p>
            )}
            {runtime?.portable && run.inputTokens != null && (
              <p className="muted-note">
                {run.inputTokens} input tokens · {run.outputTokens} output tokens · Check your
                provider for charges.
              </p>
            )}
            {run.costUsd !== null && (
              <p className="muted-note">
                {unknownSpend.has(run.reason) ? 'Confirmed spend only' : 'Estimated spend'} ·{' '}
                {run.costUsd.toLocaleString('en-US', {
                  style: 'currency',
                  currency: 'USD',
                  maximumFractionDigits: 10,
                })}
                {run.price
                  ? ' · ' + run.price.source + ' · revision ' + String(run.price.revision)
                  : ' · Claude SDK'}
              </p>
            )}
            <ToolHistory calls={runtime?.toolCalls.get(run.id) ?? []} />
            {(run.status === 'running' || run.status === 'starting') && (
              <div className="provider-actions">
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={controls.locked}
                  onClick={() => {
                    act(run.id, 'cancel');
                  }}
                >
                  Cancel attempt
                </button>
              </div>
            )}
            {run.status === 'uncertain' && (
              <form
                className="agent-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  const note = z
                    .string()
                    .trim()
                    .parse(new FormData(event.currentTarget).get('note'));
                  if (note) act(run.id, 'resolve', note);
                }}
              >
                <p className="muted-note">
                  Verify what happened before retrying. Record any changes that already took effect.
                </p>
                <label className="field">
                  Reconciliation note
                  <textarea name="note" required maxLength={2048} />
                </label>
                <div className="provider-actions">
                  <button className="btn btn-primary" disabled={controls.locked}>
                    Record resolution
                  </button>
                </div>
              </form>
            )}
            {['failed', 'cancelled', 'resolved'].includes(run.status) && (
              <div className="provider-actions">
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={controls.locked || runtime?.paused}
                  onClick={() => {
                    act(run.id, 'retry');
                  }}
                >
                  Retry work
                </button>
              </div>
            )}
          </article>
        ))}
      </div>
    </section>
  );
}
