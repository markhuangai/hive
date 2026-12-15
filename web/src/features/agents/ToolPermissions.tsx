import { z } from 'zod';
import { ControlFeedback } from '../../live/ControlFeedback';
import { useControls } from '../../live/controls';
import type { CompanyId } from '../organization/company';
import { AgentIdSchema, type AgentId } from './agent';

const Policy = z.object({
  agentId: AgentIdSchema.optional(),
  nativeAllowed: z.boolean(),
  ticketKey: z.string().optional(),
});
const Settings = z.object({
  revision: z.int().nonnegative(),
  policies: z.array(Policy),
  instance: Policy,
});

export function ToolPermissions({
  companyId,
  agentId,
}: {
  companyId: CompanyId;
  agentId: AgentId;
}) {
  const controls = useControls(companyId, '/api/tool-policy', Settings);
  const settings = controls.data;
  const agent = settings?.policies.find((item) => item.agentId === agentId);
  const installation = settings?.instance.nativeAllowed;
  return (
    <section aria-label="Tool permissions" className="provider-area">
      <h2>Tool permissions</h2>
      <p>
        Native sessions can run Bash commands, edit files and access the network without asking.
        Commands and subprocesses can read any secrets you grant. Previous command and host limits
        do not apply.
      </p>
      <p>
        Each session starts with an empty workspace. Publish files to the Work ticket to keep them.
      </p>
      <ControlFeedback controls={controls} label="permissions" />
      {settings && (
        <>
          <div className="provider-actions">
            <button
              className="btn"
              disabled={controls.locked}
              onClick={() =>
                void controls.save(
                  () => ({ instance: true, nativeAllowed: !installation }),
                  settings.revision,
                )
              }
            >
              {installation ? 'Disable' : 'Allow'} native execution for this installation
            </button>
            <button
              className="btn"
              disabled={controls.locked || (!installation && !agent?.nativeAllowed)}
              onClick={() =>
                void controls.save(
                  () => ({ agentId, nativeAllowed: !agent?.nativeAllowed }),
                  settings.revision,
                )
              }
            >
              {agent?.nativeAllowed ? 'Disable' : 'Allow'} native execution for this agent
            </button>
          </div>
          <small>
            Both permissions must be enabled. A restriction on a ticket can still block execution.
          </small>
        </>
      )}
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
  const blocked =
    settings?.policies.some((item) => item.ticketKey === ticketKey && !item.nativeAllowed) ?? false;
  return (
    <section aria-label="Ticket permissions">
      <ControlFeedback controls={controls} label="permissions" />
      {settings && (
        <>
          <button
            className="btn btn-sm"
            disabled={controls.locked}
            onClick={() =>
              void controls.save(() => ({ ticketKey, nativeAllowed: blocked }), settings.revision)
            }
          >
            {blocked ? 'Remove ticket restriction' : 'Block native execution on this ticket'}
          </button>
          <p>
            Blocking requests cancellation of active sessions. Installation and agent approvals
            still apply when the restriction is removed.
          </p>
        </>
      )}
    </section>
  );
}
