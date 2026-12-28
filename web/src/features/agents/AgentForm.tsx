import { v4 as randomUUID } from 'uuid';
import { LatestWrite } from '../../live/controls';
import { Confirmation } from '../../live/ControlFeedback';
import { useContext, useEffect, useRef, useState, type SubmitEvent } from 'react';
import type { WorkspaceStore } from '../../workspace/store';
import {
  OrganizationChangeSchema,
  type Organization,
  type RejectionReason,
} from '../organization/reporting';
import { deriveTicketPrefix } from '../tickets/board';
import type { OwnerActor } from '../tickets/ticket';
import { canApproveRunner, harnessName, useRunnerInventory } from '../../live/runners';
import { newAgentId, type Agent } from './agent';

interface AgentFormProps {
  target: 'team' | 'sme' | Agent;
  organization: Organization;
  store: Pick<WorkspaceStore, 'saveOrganization'>;
  owner: OwnerActor;
  onSaved: (organization: Organization) => void;
  onCancel?: () => void;
}

const rejectionMessages: Record<RejectionReason, string> = {
  'runtime-worker-not-ready':
    'A selected runner changed or went offline. Review the available runners and try again.',
  'stale-revision': 'The organization changed in another tab. Reload before editing again.',
  'reporting-cycle':
    'This would create a reporting cycle. Choose someone who does not report to this manager, directly or indirectly.',
  'prefix-taken': 'That ticket prefix is already in use. Choose another prefix.',
  'invalid-manager': 'Choose a manager in this company.',
  'invalid-agent': 'This agent is no longer available.',
  'invalid-root': 'Only the root manager can report to the owner.',
  'invalid-board': 'The manager must have a team board.',
  'owner-required': 'Only the owner can make changes.',
  'invalid-input': 'Check the profile fields and try again.',
};

export function AgentForm({
  target,
  organization,
  store,
  owner,
  onSaved,
  onCancel,
}: AgentFormProps) {
  const agent = typeof target === 'string' ? null : target;
  const inventory = useRunnerInventory(!agent, false);
  const eligible = (inventory.data?.runners ?? []).filter(canApproveRunner);
  const [selection, setSelection] = useState<Set<string>>();
  const [confirmed, setConfirmed] = useState<string | null>(null);
  const approvals = eligible.flatMap((runner) =>
    runner.harness && (!selection || selection.has(runner.id))
      ? [
          {
            runnerId: runner.id,
            expectedEpoch: runner.epoch,
            harness: runner.harness,
            mode: 'native_networked' as const,
          },
        ]
      : [],
  );
  const consent = JSON.stringify(approvals);
  const awaitingPermission =
    !agent &&
    ((!inventory.data && !inventory.failed) || (approvals.length > 0 && confirmed !== consent));
  const managers = organization.agents.filter(
    (item) => item.kind === 'manager' && item.id !== agent?.id,
  );
  const [revision, setRevision] = useState(organization.orgRevision);
  const [team, setTeam] = useState('');
  const [prefix, setPrefix] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const latest = useContext(LatestWrite);
  const [saved, setSaved] = useState<string>();
  const [error, setError] = useState<{ message: string; field?: string; stale?: boolean } | null>(
    null,
  );
  const form = useRef<HTMLFormElement>(null);

  useEffect(() => {
    if (error?.field) form.current?.querySelector<HTMLElement>(`[name="${error.field}"]`)?.focus();
  }, [error]);

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || awaitingPermission) return;
    const data = new FormData(event.currentTarget);
    const text = (key: string) => {
      const value = data.get(key);
      return typeof value === 'string' ? value.trim() : '';
    };
    const base = {
      agentId: agent?.id ?? newAgentId(),
      managerId: text('managerId') || null,
      role: text('role'),
      responsibilities: text('responsibilities'),
    };
    const change = OrganizationChangeSchema.safeParse(
      agent
        ? {
            ...base,
            kind: 'profile',
            ...(agent.kind === 'sme' ? { scale: Number(text('scale')) } : {}),
          }
        : {
            ...base,
            kind: target,
            ...(approvals.length ? { runtimeApprovals: approvals } : {}),
            name: text('name'),
            ...(target === 'team' ? { teamName: team.trim(), prefix: text('prefix') } : {}),
          },
    );
    setSaved(undefined);
    if (!change.success) {
      const field = String(change.error.issues[0]?.path[0] ?? 'name');
      const messages: Record<string, string> = {
        teamName: 'Enter a team name.',
        prefix: 'Use one to four uppercase letters or digits.',
        name: 'Enter an agent name.',
        managerId: 'Choose a manager.',
        scale: 'Enter a positive whole number for Scale.',
      };
      setError({ field, message: messages[field] ?? rejectionMessages['invalid-input'] });
      return;
    }
    setError(null);
    const submission = randomUUID();
    latest?.[1](submission);
    setSaving(true);
    const result = await store.saveOrganization({
      actor: owner,
      expectedRevision: revision,
      change: change.data,
    });
    setSaving(false);
    if (result.status === 'saved') {
      setRevision(result.organization.orgRevision);
      setSaved(submission);
      onSaved(result.organization);
    } else if (result.status === 'failed') {
      setError({
        message: `Hive couldn’t save this profile (${result.failure.errorType}). Reconnect and try again.`,
      });
    } else if (result.reason === 'runtime-worker-not-ready') {
      setConfirmed(null);
      inventory.refresh();
      setError({ message: rejectionMessages[result.reason] });
    } else if (result.reason === 'stale-revision') {
      setError({ message: rejectionMessages[result.reason], stale: true });
    } else {
      setError({
        field: result.reason === 'prefix-taken' ? 'prefix' : 'managerId',
        message: rejectionMessages[result.reason],
      });
    }
  }

  const feedback = (field: string) => ({
    'aria-invalid': error?.field === field,
    'aria-describedby': error?.field === field ? 'agent-form-error' : undefined,
  });
  return (
    <form
      className="agent-form"
      ref={form}
      noValidate
      onChange={() => {
        setSaved(undefined);
        setError((current) => (current?.stale ? current : null));
      }}
      onSubmit={(event) => {
        void submit(event);
      }}
    >
      <fieldset disabled={saving}>
        <legend>
          {target === 'team'
            ? 'New team'
            : target === 'sme'
              ? 'New subject-matter expert'
              : 'Profile settings'}
        </legend>
        {target === 'team' && (
          <div className="org-pair">
            <div className="field">
              <label htmlFor="team-name">Team name</label>
              <input
                id="team-name"
                name="teamName"
                value={team}
                onChange={(event) => {
                  setTeam(event.target.value);
                }}
                {...feedback('teamName')}
                required
              />
            </div>
            <div className="field">
              <label htmlFor="team-prefix">Ticket prefix</label>
              <input
                id="team-prefix"
                name="prefix"
                placeholder="e.g. FIN"
                value={prefix ?? (team.trim() ? deriveTicketPrefix(team) : '')}
                onChange={(event) => {
                  setPrefix(event.target.value.toUpperCase());
                }}
                {...feedback('prefix')}
                required
              />
            </div>
          </div>
        )}
        {!agent && (
          <div className="field">
            <label htmlFor="agent-name">Agent name</label>
            <input id="agent-name" name="name" required {...feedback('name')} />
            {target === 'team' && (
              <small>This manager receives tickets on the new team’s board.</small>
            )}
          </div>
        )}
        {agent?.id === organization.rootAgentId ? (
          <p className="field-static">Reports to Owner</p>
        ) : (
          <div className="field">
            <label htmlFor="direct-manager">Direct manager</label>
            <select
              id="direct-manager"
              name="managerId"
              defaultValue={agent?.managerId ?? organization.rootAgentId}
              {...feedback('managerId')}
            >
              {managers.map((manager) => (
                <option key={manager.id} value={manager.id}>
                  {manager.name}
                  {managers.some((other) => other.id !== manager.id && other.name === manager.name)
                    ? ` · ${organization.boards.find((board) => board.ownerAgentId === manager.id)?.prefix ?? ''}`
                    : ''}
                </option>
              ))}
            </select>
          </div>
        )}
        <div className="field">
          <label htmlFor="agent-role">Role instructions</label>
          <textarea id="agent-role" name="role" rows={3} defaultValue={agent?.role} />
        </div>
        <div className="field">
          <label htmlFor="agent-responsibilities">Responsibilities</label>
          <textarea
            id="agent-responsibilities"
            name="responsibilities"
            rows={2}
            defaultValue={agent?.responsibilities}
          />
        </div>
        {!agent && (
          <section className="settings-subsection" aria-label="Runner access">
            <div className="section-head">
              <h3>Runner access</h3>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  setConfirmed(null);
                  inventory.refresh();
                }}
              >
                Refresh runners
              </button>
            </div>
            {inventory.failed ? (
              <p role="alert">
                Could not load runners. You can create this agent without access and authorize
                runners later in Tool permissions.
              </p>
            ) : !inventory.data ? (
              <p className="muted-note">Loading eligible runners…</p>
            ) : eligible.length === 0 ? (
              <p className="muted-note">
                No eligible runners online. You can authorize runners later in Tool permissions.
              </p>
            ) : (
              <>
                <p className="muted-note">
                  Only selected runners get access. Runners added later need separate approval. Each
                  runner you approve now or later can receive this agent’s environment bindings,
                  including secrets, during a run.
                </p>
                <div className="runner-choices">
                  {eligible.map((runner) => (
                    <label key={runner.id} className="checkbox-field">
                      <input
                        type="checkbox"
                        checked={!selection || selection.has(runner.id)}
                        onChange={(event) => {
                          const next = new Set(approvals.map((a) => a.runnerId));
                          if (event.target.checked) next.add(runner.id);
                          else next.delete(runner.id);
                          setSelection(next);
                          setConfirmed(null);
                        }}
                      />
                      <span>
                        {runner.name} · {runner.harness && harnessName[runner.harness]}{' '}
                        <code>{runner.id}</code>
                      </span>
                    </label>
                  ))}
                </div>
                {approvals.length > 0 && (
                  <label className="checkbox-field">
                    <input
                      type="checkbox"
                      checked={confirmed === consent}
                      onChange={(event) => {
                        setSelection(new Set(approvals.map((a) => a.runnerId)));
                        setConfirmed(event.target.checked ? consent : null);
                      }}
                    />
                    <span>
                      Allow this agent to run commands, edit workspace files and access the network
                      on the selected runners without further prompts.
                    </span>
                  </label>
                )}
              </>
            )}
          </section>
        )}
        {agent?.kind === 'sme' && (
          <div className="field">
            <label htmlFor="agent-scale">Scale</label>
            <input
              name="scale"
              type="number"
              min={1}
              step={1}
              id="agent-scale"
              defaultValue={agent.scale}
              required
              {...feedback('scale')}
            />
            <small>Configured replicas share this agent’s identity.</small>
          </div>
        )}
      </fieldset>
      {error && (
        <div className="failure" role="alert" id="agent-form-error">
          {error.message}{' '}
          {error.stale && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                window.location.reload();
              }}
            >
              Reload organization
            </button>
          )}
        </div>
      )}
      <div className="header-actions">
        <button
          className="btn btn-primary"
          type="submit"
          disabled={saving || awaitingPermission || error?.stale}
        >
          {saving
            ? 'Saving…'
            : agent
              ? 'Save changes'
              : target === 'team'
                ? 'Create team'
                : 'Create SME'}
        </button>
        {onCancel && (
          <button type="button" className="btn" disabled={saving} onClick={onCancel}>
            Cancel
          </button>
        )}
        {saved && (!latest || latest[0] === saved) && <Confirmation text="Changes saved." />}
      </div>
    </form>
  );
}
