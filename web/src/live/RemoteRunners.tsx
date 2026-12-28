import { v4 as randomUUID } from 'uuid';
import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { AccessFailure, request } from './api';
import { explain } from './controls';

const Runner = z.object({
  id: z.uuid(),
  name: z.string(),
  revoked: z.boolean(),
  epoch: z.int().nonnegative(),
  available: z.boolean(),
  capacity: z.int().nonnegative(),
  harness: z.enum(['claude', 'codex']).nullable(),
  cliVersion: z.string().nullable(),
  buildRevision: z.string().nullable(),
  protocolVersion: z.int().nullable(),
  compatible: z.boolean(),
  occupied: z.int().nonnegative(),
  quarantined: z.int().nonnegative(),
  localOnly: z.boolean().optional(),
  assignedAgents: z.array(z.string()).optional(),
  assignments: z.array(z.string()),
});
const Inventory = z.object({
  runners: z.array(Runner),
  canReplaceLocal: z.boolean().default(false),
});
const Receipt = z.object({
  id: z.uuid(),
  token: z
    .string()
    .regex(/^[A-Za-z0-9_-]{43}$/)
    .optional(),
});

export function RemoteRunners() {
  const [inventory, setInventory] = useState<z.infer<typeof Inventory>>();
  const rows = inventory?.runners;
  const [issued, setIssued] = useState<z.infer<typeof Receipt> | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [offline, setOffline] = useState(false);
  const stamp = useRef(0);

  async function refresh() {
    const revision = ++stamp.current;
    try {
      const result = await request('/api/runners', Inventory);
      if (stamp.current !== revision) return;
      setOffline(false);
      setInventory(result);
      setIssued((item) =>
        result.runners.some((r) => r.id === item?.id && !r.revoked) ? item : null,
      );
    } catch {
      if (stamp.current === revision) setOffline(true);
    }
  }
  useEffect(() => {
    let stopped = false;
    let timer = 0;
    async function poll() {
      await refresh();
      if (!stopped) timer = window.setTimeout(() => void poll(), 5000);
    }
    const hide = () => {
      setIssued(null);
    };
    void poll();
    window.addEventListener('pagehide', hide);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      window.removeEventListener('pagehide', hide);
    };
  }, []);

  async function change(
    edit:
      | { action: 'replace' }
      | { action: 'enroll'; name: string }
      | { action: 'revoke'; id: string; expectedEpoch: number },
  ) {
    if (busy) return;
    setBusy(true);
    setProblem('');
    setIssued(null);
    stamp.current++;
    try {
      const receipt = await request('/api/runners', Receipt, {
        ...edit,
        operationId: randomUUID(),
      });
      if (edit.action === 'enroll') setIssued(receipt);
    } catch (error) {
      if (error instanceof AccessFailure && !error.unconfirmed) {
        const action = { enroll: 'enrollment', replace: 'pairing', revoke: 'revocation' }[
          edit.action
        ];
        const reason =
          error.code === 'unauthenticated'
            ? 'Sign in again to manage runners.'
            : explain(error.code);
        setProblem('Hive rejected runner ' + action + '. ' + reason);
      } else if (edit.action === 'revoke') {
        setProblem(
          'Hive could not confirm revocation. Check the runner status and retry if needed.',
        );
      } else {
        setProblem(
          'Hive could not confirm enrollment. Check the list and revoke any runner whose credential you did not receive.',
        );
      }
    } finally {
      await refresh();
      setBusy(false);
    }
  }

  return (
    <section
      className="provider-area settings-section"
      aria-label="Remote runners"
      aria-busy={busy}
    >
      <div className="settings-aside">
        <h2>Remote runners</h2>
        <p className="muted-note">
          Enroll a trusted machine to run assignments. It receives assigned ticket content. Provider
          keys stay on this Hive host.
        </p>
        <form
          className="agent-form"
          autoComplete="off"
          onSubmit={(event) => {
            event.preventDefault();
            const form = event.currentTarget;
            const name = z.string().trim().parse(new FormData(form).get('name'));
            if (!name) return;
            form.reset();
            void change({ action: 'enroll', name });
          }}
        >
          <label className="field">
            Runner name
            <input required name="name" maxLength={80} />
          </label>
          <div className="provider-actions">
            <button className="btn" disabled={busy || Boolean(issued)}>
              Add runner
            </button>
          </div>
        </form>
      </div>
      <div className="settings-panel">
        {problem && (
          <p role="alert" className="failure">
            {problem}
          </p>
        )}
        {offline && (
          <p role="alert" className="failure">
            Runner status is unavailable. Hive will reconnect automatically.
          </p>
        )}
        {issued?.token && (
          <div className="credential-reveal">
            <label className="field">
              Runner credential
              <textarea readOnly spellCheck={false} value={issued.token} />
            </label>
            <p className="muted-note">Save this once in the worker’s private credential file.</p>
            <div className="provider-actions">
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  setIssued(null);
                }}
              >
                Hide credential
              </button>
            </div>
          </div>
        )}
        {rows === undefined && !offline && <p className="muted-note">Loading runners…</p>}
        {rows?.length === 0 && <p className="empty-slot">No remote runners yet.</p>}
        {rows && rows.length > 0 && (
          <div className="runner-list">
            {rows.map((row) => {
              const statusText = row.revoked
                ? 'Revoked'
                : offline
                  ? 'Status unknown'
                  : row.buildRevision && !row.compatible
                    ? 'Incompatible build or protocol'
                    : row.available
                      ? 'Online'
                      : 'Offline';
              const statusClass =
                !row.revoked && !offline && row.available && (!row.buildRevision || row.compatible)
                  ? 'chip chip-live'
                  : row.revoked || (row.buildRevision && !row.compatible)
                    ? 'chip chip-danger'
                    : 'chip';
              return (
                <article className="agent-work-panel runner-card" key={row.id}>
                  <div className="agent-work-heading">
                    <h3>{row.name}</h3>
                    <span className={statusClass}>{statusText}</span>
                  </div>
                  <small className="runner-id">{row.id}</small>
                  {row.revoked && row.localOnly && inventory.canReplaceLocal && (
                    <div className="provider-actions">
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={busy}
                        onClick={() => void change({ action: 'replace' })}
                      >
                        Replace local pairing
                      </button>
                    </div>
                  )}
                  {!row.revoked && (
                    <>
                      <p className="runner-slots">
                        {row.occupied} occupied · {row.quarantined} quarantined · {row.capacity}{' '}
                        slots
                      </p>
                      <p className="muted-note">
                        {row.harness ? (
                          <>
                            {row.harness === 'codex' ? 'Codex' : 'Claude Code'} {row.cliVersion} ·
                            Protocol {row.protocolVersion} · Build <code>{row.buildRevision}</code>
                          </>
                        ) : (
                          'Waiting for capabilities'
                        )}
                      </p>
                      {row.assignments.length > 0 && (
                        <p className="muted-note">
                          Assigned tickets · {(row.assignedAgents ?? row.assignments).join(', ')}
                        </p>
                      )}
                      <div className="provider-actions">
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={busy}
                          onClick={() =>
                            void change({ action: 'revoke', id: row.id, expectedEpoch: row.epoch })
                          }
                        >
                          Revoke {row.name}
                        </button>
                      </div>
                    </>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
