import { useEffect, useRef, useState, type ReactNode } from 'react';
import { z } from 'zod';
import type { AttemptTarget } from '../../routing';
import { Readiness } from '../../live/start';
import { WorkReadiness } from '../../live/WorkReadiness';
import { AgentIdSchema, type AgentId } from '../agents/agent';
import { TicketKeySchema, type TicketKey } from './ticket';
import type { Organization } from '../organization/reporting';
import { ControlFeedback } from '../../live/ControlFeedback';
import { explain, useControls } from '../../live/controls';
import { ToolHistory } from './ToolHistory';
import { RetryBlockedReason, retryHelp } from './retry';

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

const RunStatus = z.enum([
  'starting',
  'running',
  'cancelling',
  'completed',
  'failed',
  'cancelled',
  'uncertain',
  'resolved',
  'retry',
]);
const Runtime = z.object({
  nextCursor: z.uuid().nullish(),
  portable: z.boolean().optional(),
  paused: z.boolean(),
  runnerAvailable: z.boolean(),
  readiness: Readiness.nullish(),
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
      generation: z.int().positive().optional(),
      canRetry: z.boolean().optional(),
      retryBlockedReason: RetryBlockedReason.nullish(),
      agentId: AgentIdSchema,
      ticketKey: TicketKeySchema,
      actionKind: z.string(),
      status: RunStatus,
      reason: z.string(),
      externalCalls: z
        .array(
          z.object({
            operationId: z.uuid(),
            connectionId: z.uuid(),
            status: z.enum(['admitted', 'confirmed', 'uncertain', 'denied']),
            durationMs: z.int().nonnegative().nullable(),
          }),
        )
        .optional(),
      providerExchanges: z
        .array(
          z.object({
            requestId: z.uuid(),
            status: z.int().min(100).max(999).nullable(),
            durationMs: z.int().nonnegative(),
            reason: z.string(),
          }),
        )
        .optional(),
      model: z.string(),
      provider: z.enum(['claude', 'openai']),
      connectionId: z.uuid(),
      runnerId: z.uuid().nullable(),
      inputTokens: z.int().nonnegative().nullish(),
      outputTokens: z.int().nonnegative().nullish(),
      usageIncomplete: z.boolean().optional(),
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
type Props = { organization: Organization } & (
  { agentId: AgentId } | { ticketKey: TicketKey; attempt?: AttemptTarget | null | undefined }
);

const unknownSpend = new Set(['missing-usage', 'usage-unconfirmed', 'invalid-usage']);

function RunEntry({
  heading,
  children,
  collapsed,
}: {
  heading: ReactNode;
  children: ReactNode;
  collapsed: boolean;
}) {
  if (!collapsed)
    return (
      <>
        {heading}
        {children}
      </>
    );
  return (
    <details className="run-entry">
      <summary>{heading}</summary>
      <div className="run-details">{children}</div>
    </details>
  );
}

export function RunHistory(props: Props) {
  const { organization } = props;
  const query = new URLSearchParams(
    'agentId' in props ? { agentId: props.agentId } : { ticketKey: props.ticketKey },
  );
  const inTicket = 'ticketKey' in props;
  const collapsible = !inTicket || props.attempt === undefined;
  const [cursors, setCursors] = useState<string[]>([]);
  const [status, setStatus] = useState('');
  const before = cursors.at(-1);
  if (!inTicket && before) query.set('before', before);
  if (!inTicket && status) query.set('status', status);
  const selection = inTicket ? props.attempt : undefined;
  const controls = useControls(organization.companyId, '/api/runtime', Runtime, query.toString(), {
    observe: true,
    keepData: true,
  });
  const runtime = controls.data;
  const attempts = runtime?.attempts.filter(
    (attempt) =>
      (inTicket ? attempt.ticketKey === props.ticketKey : attempt.agentId === props.agentId) &&
      (selection === undefined ||
        (selection !== null &&
          attempt.id === selection.id &&
          attempt.generation === selection.generation)),
  );
  const matched = selection && attempts?.length === 1 ? attempts[0] : undefined;
  const pendingTarget = controls.pendingRuntimeTarget;
  const scopedControls =
    selection === undefined ||
    (matched &&
      pendingTarget &&
      pendingTarget.id === matched.id &&
      pendingTarget.generation === matched.generation)
      ? controls
      : { ...controls, pending: null };
  const exact = useRef<HTMLElement>(null);
  useEffect(() => {
    if (matched?.id) exact.current?.focus();
  }, [matched?.id, matched?.generation]);
  function act(
    run: z.infer<typeof Runtime>['attempts'][number],
    action: 'cancel' | 'resolve' | 'retry',
    note = '',
  ) {
    if (
      selection !== undefined &&
      (!matched || run.id !== matched.id || run.generation !== matched.generation)
    )
      return;
    if (
      action === 'retry' &&
      (run.canRetry !== true || run.retryBlockedReason || !run.generation || runtime?.paused)
    )
      return;
    void controls.save(() => ({
      attemptId: run.id,
      ...(run.generation !== undefined ? { expectedGeneration: run.generation } : {}),
      action,
      note,
    }));
  }
  return (
    <section
      className={inTicket ? 'detail-subsection' : 'provider-area settings-section'}
      aria-label="Run history"
    >
      {inTicket ? (
        <div className="section-head">
          <h2>Run history</h2>
          <ControlFeedback controls={scopedControls} label="runs" />
        </div>
      ) : (
        <div className="settings-aside">
          <h2>Run history</h2>
          <p className="muted-note">Automated execution attempts, spend, and reconciliation.</p>
          <ControlFeedback controls={scopedControls} label="runs" />
        </div>
      )}
      <div className="run-history-list">
        {!inTicket && (
          <div className="history-toolbar">
            <label className="field">
              Run status
              <select
                value={status}
                onChange={(event) => {
                  setStatus(event.target.value);
                  setCursors([]);
                }}
              >
                <option value="">All statuses</option>
                {RunStatus.options.map((option) => (
                  <option key={option} value={option}>
                    {option.charAt(0).toUpperCase() + option.slice(1)}
                  </option>
                ))}
              </select>
            </label>
            <div className="header-actions" role="group" aria-label="Run history pages">
              <button
                type="button"
                className="btn btn-sm"
                disabled={!before}
                onClick={() => {
                  setCursors((previous) => previous.slice(0, -1));
                }}
              >
                Newer
              </button>
              <span className="muted-note" aria-live="polite">
                Page {cursors.length + 1}
              </span>
              <button
                type="button"
                className="btn btn-sm"
                disabled={!runtime?.nextCursor}
                onClick={() => {
                  const cursor = runtime?.nextCursor;
                  if (cursor) setCursors((previous) => [...previous, cursor]);
                }}
              >
                Older
              </button>
            </div>
          </div>
        )}
        {runtime?.readiness && selection === undefined && (
          <div>
            {!inTicket && runtime.readiness.ticketKey && (
              <strong>
                Current action · {runtime.readiness.ticketKey}
                {runtime.readiness.actionKind && ' · ' + runtime.readiness.actionKind}
              </strong>
            )}
            <WorkReadiness readiness={runtime.readiness} />
          </div>
        )}
        {runtime?.paused && <p className="notice">{explain('paused')}</p>}
        {runtime && !runtime.readiness && !runtime.runnerAvailable && selection === undefined && (
          <p className="notice">
            {runtime.portable ? 'No compatible runner online' : 'Host relay offline'}
          </p>
        )}
        {attempts === undefined && !controls.error && (
          <p className="muted-note">Loading run history…</p>
        )}
        {selection === null || (selection && attempts !== undefined && !matched) ? (
          <p role="status" className="notice">
            This exact run is no longer available in this ticket’s history.
          </p>
        ) : null}
        {selection === undefined && attempts?.length === 0 && (
          <p className="muted-note">
            {status || before ? 'No matching runs on this page.' : 'No automated attempts yet.'}
          </p>
        )}
        {(selection === undefined ? attempts : matched ? [matched] : [])?.map((run) => (
          <article
            className={collapsible ? 'agent-work-panel run-card' : 'agent-work-panel'}
            key={run.id}
            ref={matched ? exact : undefined}
            tabIndex={matched ? -1 : undefined}
          >
            <RunEntry
              collapsed={collapsible}
              heading={
                <span className="agent-work-heading">
                  <strong>
                    {run.ticketKey} ·{' '}
                    {inTicket && (
                      <>
                        {organization.agents.find((agent) => agent.id === run.agentId)?.name ??
                          run.agentId}{' '}
                        ·{' '}
                      </>
                    )}
                    {run.actionKind}
                  </strong>
                  {collapsible && (
                    <time dateTime={new Date(run.startedAt * 1000).toISOString()}>
                      {new Date(run.startedAt * 1000).toLocaleString()}
                    </time>
                  )}
                  <span
                    className={
                      run.status === 'running' || run.status === 'starting'
                        ? 'chip chip-live'
                        : 'chip'
                    }
                  >
                    {run.status}
                  </span>
                </span>
              }
            >
              {run.reason && <p className="muted-note">{explain(run.reason)}</p>}
              {run.externalCalls?.map((call) => (
                <p className="muted-note" key={call.operationId}>
                  External MCP · {call.status}
                  {call.durationMs !== null && ' · ' + String(call.durationMs) + ' ms'}{' '}
                  <code>Connection {call.connectionId}</code>{' '}
                  <code>Operation {call.operationId}</code>
                </p>
              ))}
              {run.providerExchanges?.map((exchange, index) => (
                <p className="muted-note" key={exchange.requestId + '-' + String(index)}>
                  {exchange.reason === 'turn-limit'
                    ? 'Turn limit'
                    : exchange.reason === 'unexpected-tools'
                      ? 'Request validation'
                      : exchange.status === null
                        ? 'No response'
                        : 'HTTP ' + String(exchange.status)}{' '}
                  · {exchange.durationMs} ms ·{' '}
                  {exchange.reason === 'confirmed' ? 'Usage confirmed' : explain(exchange.reason)}{' '}
                  <code>Trace {exchange.requestId}</code>
                </p>
              ))}
              <small className="detail-meta-note">
                Attempt {run.id}
                {run.generation !== undefined && ' · Generation ' + String(run.generation)} · Slot{' '}
                {run.slot} · {new Date(run.startedAt * 1000).toLocaleString()}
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
              {run.usageIncomplete ? (
                <p className="notice">
                  Incomplete usage. Only confirmed tokens are shown. Check your provider for
                  charges.
                </p>
              ) : (
                unknownSpend.has(run.reason) && (
                  <p className="notice">
                    Total spend unknown. Reconcile provider charges before retrying.
                  </p>
                )
              )}
              {run.inputTokens != null && run.outputTokens != null && (
                <p className="muted-note">
                  {run.inputTokens} input tokens · {run.outputTokens} output tokens
                  {runtime?.portable &&
                    !run.usageIncomplete &&
                    ' · Check your provider for charges.'}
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
                      act(run, 'cancel');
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
                    if (note) act(run, 'resolve', note);
                  }}
                >
                  <p className="muted-note">
                    Verify what happened before retrying. Record any changes that already took
                    effect.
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
                    disabled={
                      controls.locked ||
                      runtime?.paused ||
                      run.canRetry !== true ||
                      !!run.retryBlockedReason ||
                      !run.generation
                    }
                    onClick={() => {
                      act(run, 'retry');
                    }}
                  >
                    Retry work
                  </button>
                  {run.retryBlockedReason && (
                    <span className="muted-note">{retryHelp[run.retryBlockedReason]}</span>
                  )}
                </div>
              )}
            </RunEntry>
          </article>
        ))}
      </div>
    </section>
  );
}
