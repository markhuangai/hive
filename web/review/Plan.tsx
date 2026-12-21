import { useState } from 'react';
import {
  assignment,
  directory,
  eligibleModel,
  catalog,
  person,
  readiness,
  workers,
  type Binding,
  type State,
} from './scenario';

export function Plan({ state, apply }: { state: State; apply: (bindings: Binding[]) => void }) {
  const [rows, setRows] = useState(state.bindings);
  const [stage, setStage] = useState<'edit' | 'access' | 'saved'>('edit');
  const invalid = rows.some((row) => !eligibleModel(row) || !row.job.trim());
  const pending = state.rooms.some((r) => r.turn);
  function change(row: Binding, patch: Partial<Binding>) {
    setRows(rows.map((b) => (b === row ? { ...b, ...patch } : b)));
  }
  return (
    <main className="company-plan">
      <header>
        <div>
          <small>Trusted MCP client · Example proposal</small>
          <h1>Northstar Studio</h1>
        </div>
        {stage === 'edit' ? (
          <button
            className="primary"
            disabled={pending || invalid}
            onClick={() => {
              setStage('access');
            }}
          >
            Review access
          </button>
        ) : (
          <>
            <button
              onClick={() => {
                setRows(
                  rows.map((row) => ({
                    ...row,
                    grants: assignment(state.bindings, row.id).grants,
                  })),
                );
                setStage('edit');
              }}
            >
              Revise plan
            </button>
            {stage === 'access' && (
              <button
                className="primary"
                disabled={pending || invalid}
                onClick={() => {
                  apply(rows.map((row) => ({ ...row, job: row.job.trim() })));
                  setStage('saved');
                }}
              >
                Confirm local plan
              </button>
            )}
          </>
        )}
      </header>
      {pending && (
        <p role="alert">Finish or stop pending room turns before changing assignments.</p>
      )}
      {invalid && (
        <p role="alert">
          Each person needs a responsibility and a model available from their provider.
        </p>
      )}
      {stage === 'edit' && (
        <p>
          Review reporting lines, responsibilities and assignments. Replies in this local example
          follow fixed scripts even when you edit a role.
        </p>
      )}
      {stage === 'access' && (
        <p>
          Review execution access separately. A native grant would allow commands and network
          access. Existing grants stay in place. Unapproved assignments will wait.
        </p>
      )}
      {stage === 'saved' && (
        <p role="status">
          Plan saved in this tab. No company, permissions or tickets changed on the server.
        </p>
      )}
      {rows.map((row) => {
        const p = person(row.id);
        const existing = assignment(state.bindings, row.id).grants;
        const permitted = row.grants.includes(row.runner);
        const reason = readiness(row, state);
        return (
          <section
            key={row.id}
            aria-label={p.name}
            className={'plan-row field ' + (p.kind === 'sme' ? 'specialist' : '')}
          >
            <div>
              <strong>{p.name}</strong>{' '}
              {stage === 'edit' && p.kind === 'sme' ? (
                <label>
                  Reports to
                  <select
                    value={row.manager ?? ''}
                    onChange={(e) => {
                      const manager = directory.find(
                        (m) => m.kind === 'manager' && m.id === e.target.value,
                      );
                      if (manager) change(row, { manager: manager.id });
                    }}
                  >
                    {directory
                      .filter((m) => m.kind === 'manager')
                      .map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.name}
                        </option>
                      ))}
                  </select>
                </label>
              ) : (
                <small>
                  {p.kind === 'sme' ? 'SME' : p.team + ' manager'} · Reports to{' '}
                  {row.manager ? person(row.manager).name : 'Owner'}
                </small>
              )}
              {stage === 'edit' ? (
                <input
                  aria-label="Responsibility"
                  required
                  maxLength={160}
                  value={row.job}
                  onChange={(e) => {
                    change(row, { job: e.target.value });
                  }}
                />
              ) : (
                <div>{row.job}</div>
              )}
            </div>
            {stage === 'edit' ? (
              <>
                <label>
                  Provider
                  <select
                    value={row.provider}
                    onChange={(e) => {
                      const provider = e.target.value === 'Studio' ? 'Studio' : 'Workshop';
                      change(row, { provider });
                    }}
                  >
                    {Object.keys(catalog).map((k) => (
                      <option key={k}>{k}</option>
                    ))}
                  </select>
                </label>
                <label>
                  Model
                  <select
                    value={eligibleModel(row) ? row.model : ''}
                    aria-invalid={!eligibleModel(row)}
                    onChange={(e) => {
                      const model = catalog[row.provider].find((m) => m === e.target.value);
                      if (model) change(row, { model });
                    }}
                  >
                    {!eligibleModel(row) && (
                      <option value="" disabled>
                        Choose a model
                      </option>
                    )}
                    {catalog[row.provider].map((m) => (
                      <option key={m}>{m}</option>
                    ))}
                  </select>
                </label>
                <label>
                  Runner
                  <select
                    value={row.runner}
                    onChange={(e) => {
                      change(row, { runner: e.target.value === 'A' ? 'A' : 'B' });
                    }}
                  >
                    {workers.map((w) => (
                      <option key={w}>{w}</option>
                    ))}
                  </select>
                </label>
                <label>
                  Start
                  <select
                    value={row.manual ? 'Manual' : 'Automatic'}
                    onChange={(e) => {
                      change(row, { manual: e.target.value === 'Manual' });
                    }}
                  >
                    <option>Automatic</option>
                    <option>Manual</option>
                  </select>
                </label>
              </>
            ) : (
              <>
                <div>
                  {row.provider} · {row.model}
                  <small>
                    Runner {row.runner} · {row.manual ? 'Manual' : 'Automatic'}
                  </small>
                </div>
                <div>
                  <small>Existing access · {existing.join(', ')}</small>
                  {stage === 'access' && !existing.includes(row.runner) && (
                    <label>
                      <input
                        type="checkbox"
                        checked={permitted}
                        onChange={(e) => {
                          change(row, {
                            grants: e.target.checked ? [...existing, row.runner] : existing,
                          });
                        }}
                      />{' '}
                      Approve {p.name} on Runner {row.runner}
                    </label>
                  )}
                  <div className={reason ? 'warning' : ''}>
                    {reason ? p.name + ' ' + reason.detail : 'Ready on Runner ' + row.runner}
                  </div>
                </div>
              </>
            )}
          </section>
        );
      })}
      <p>
        Root receives work separately through the assistant. Room conversations never open tickets.
      </p>
    </main>
  );
}
