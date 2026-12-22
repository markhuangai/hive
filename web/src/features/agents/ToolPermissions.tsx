import { useState } from 'react';
import { z } from 'zod';
import { ControlFeedback } from '../../live/ControlFeedback';
import { useControls } from '../../live/controls';
import { Harness } from '../../live/providers';
import { canApproveRunner, harnessName, type Runner } from '../../live/runners';
import type { CompanyId } from '../organization/company';
import { TicketKeySchema } from '../tickets/ticket';
import { AgentIdSchema, type AgentId } from './agent';

const Settings = z.object({
  revision: z.int().nonnegative(),
  authorizations: z.array(
    z.object({
      runnerId: z.uuid(),
      agentId: AgentIdSchema,
      harness: Harness,
      mode: z.literal('native_networked'),
      version: z.int().positive(),
      approved: z.boolean(),
    }),
  ),
  blockedTickets: z.array(TicketKeySchema),
});

export function ToolPermissions({
  companyId,
  agentId,
  runners,
  inventoryFailed,
}: {
  companyId: CompanyId;
  agentId: AgentId;
  runners: Runner[] | undefined;
  inventoryFailed: boolean;
}) {
  const controls = useControls(companyId, '/api/tool-policy', Settings);
  const settings = controls.data;
  const [runnerId, select] = useState('');
  const [accepted, setAccepted] = useState<string | null>(null);
  const approved =
    settings?.authorizations.filter((a) => a.agentId === agentId && a.approved) ?? [];
  const candidates =
    runners?.filter(
      (runner) =>
        canApproveRunner(runner) &&
        !approved.some((a) => a.runnerId === runner.id && a.harness === runner.harness),
    ) ?? [];
  const runner = candidates.find((candidate) => candidate.id === runnerId);
  const consent =
    runner?.harness && settings ? [runner.id, runner.harness, settings.revision].join(':') : null;
  return (
    <section aria-label="Tool permissions" className="provider-area settings-section">
      <div className="settings-aside">
        <h2>Tool permissions</h2>
        <p className="muted-note">
          Approve one enrolled runner and harness for this agent. Native sessions can run shell
          commands, edit their workspace and use outbound network access without per-command or
          per-host approval.
        </p>
        <p className="muted-note">
          Every runner you approve now or later can receive this agent’s environment bindings.
          Commands can read bound secrets. Ticket restrictions still apply. Revoking access cannot
          recall a delivered secret. Rotate it at its source.
        </p>
      </div>
      <div className="settings-panel">
        <ControlFeedback controls={controls} label="permissions" />
        {!settings && !controls.error && <p className="muted-note">Loading permissions…</p>}
        {settings && (
          <>
            {inventoryFailed && (
              <p role="alert" className="failure">
                Hive could not load enrolled runners.
              </p>
            )}
            {approved.length > 0 && (
              <ul className="agent-work-list" aria-label="Approved native runtimes">
                {approved.map((rule) => (
                  <li key={rule.runnerId} className="worklist-row">
                    <p>
                      {runners?.find((r) => r.id === rule.runnerId)?.name ?? 'Enrolled runner'} ·{' '}
                      {harnessName[rule.harness]}
                    </p>
                    <small>
                      Runner <code>{rule.runnerId}</code>
                    </small>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={controls.locked}
                      onClick={() =>
                        void controls.save(
                          () => ({ kind: 'revokeRuntime', agentId, runnerId: rule.runnerId }),
                          settings.revision,
                        )
                      }
                    >
                      Revoke native runtime
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <form
              className="agent-form"
              onSubmit={(event) => {
                event.preventDefault();
                if (!runner?.harness || !consent || accepted !== consent || controls.locked) return;
                const { id, harness } = runner;
                void (async () => {
                  if (
                    await controls.save(
                      () => ({
                        kind: 'approveRuntime',
                        agentId,
                        runnerId: id,
                        harness,
                        mode: 'native_networked',
                      }),
                      settings.revision,
                    )
                  ) {
                    select('');
                    setAccepted(null);
                  }
                })();
              }}
            >
              <label className="field">
                Enrolled runner
                <select
                  value={runnerId}
                  disabled={controls.locked || !candidates.length}
                  onChange={(event) => {
                    select(event.target.value);
                    setAccepted(null);
                  }}
                >
                  <option value="">Choose a compatible runner</option>
                  {candidates.map((candidate) => (
                    <option key={candidate.id} value={candidate.id}>
                      {candidate.name} · {candidate.harness && harnessName[candidate.harness]} ·{' '}
                      {candidate.id}
                    </option>
                  ))}
                </select>
              </label>
              {!candidates.length && (
                <p className="muted-note">No unapproved compatible runner is online.</p>
              )}
              {runner && (
                <label className="checkbox-field">
                  <input
                    type="checkbox"
                    required
                    checked={consent !== null && accepted === consent}
                    onChange={(event) => {
                      setAccepted(event.target.checked ? consent : null);
                    }}
                  />
                  <span>
                    Allow this agent to run commands and access the network on this runner
                  </span>
                </label>
              )}
              <div className="provider-actions">
                <button
                  type="submit"
                  className="btn"
                  disabled={controls.locked || !consent || accepted !== consent}
                >
                  Authorize native runtime
                </button>
              </div>
            </form>
          </>
        )}
      </div>
    </section>
  );
}

export function TicketPermission({
  companyId,
  ticketKey,
}: {
  companyId: CompanyId;
  ticketKey: string;
}) {
  const controls = useControls(companyId, '/api/tool-policy', Settings);
  const settings = controls.data;
  const valid = TicketKeySchema.parse(ticketKey);
  const blocked = settings?.blockedTickets.includes(valid) ?? false;
  return (
    <section aria-label="Ticket permissions" className="detail-subsection">
      <div className="section-head">
        <h3>Ticket permissions</h3>
        <ControlFeedback controls={controls} label="permissions" />
      </div>
      {controls.error || controls.pending ? (
        <p className="muted-note">Restriction unknown</p>
      ) : !settings ? (
        <p className="muted-note">Loading permissions…</p>
      ) : (
        <span className={blocked ? 'chip ticket-blocked' : 'chip'}>
          {blocked ? 'Blocked' : 'No ticket restriction'}
        </span>
      )}
      {settings && (
        <>
          <div className="provider-actions">
            <button
              type="button"
              className="btn btn-sm"
              disabled={controls.locked}
              onClick={() =>
                void controls.save(
                  () => ({ kind: 'setTicketBlock', ticketKey: valid, blocked: !blocked }),
                  settings.revision,
                )
              }
            >
              {blocked ? 'Remove ticket restriction' : 'Block native execution on this ticket'}
            </button>
          </div>
          <p className="muted-note">
            Blocking requests cancellation of active sessions. Removing the restriction does not
            approve a runner or an agent.
          </p>
        </>
      )}
    </section>
  );
}
