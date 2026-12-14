import { useState, type SubmitEvent } from 'react';
import { AccessFailure } from '../../live/api';
import { explain } from '../../live/controls';
import {
  approved,
  eligible,
  Levels,
  modelLevels,
  type Catalog,
  type Effort,
  type ProviderKey,
  type SaveProvider,
} from '../../live/providers';
import type { Agent } from './agent';

const keyLabel = (key: ProviderKey) =>
  key.name + (key.privateOwner ? ' · Private' : ' · Organization');
const effortLabel = (level: Effort) =>
  level === 'xhigh' ? 'Extra high' : level.charAt(0).toUpperCase() + level.slice(1);

export function ProviderForm({
  agent,
  catalog,
  save,
}: {
  agent: Agent;
  catalog: Catalog;
  save: SaveProvider;
}) {
  const binding = catalog.bindings.find((item) => item.agentId === agent.id);
  const [connectionId, setConnection] = useState(binding?.connectionId ?? '');
  const [keyId, setKey] = useState(binding?.keyId ?? '');
  const [model, setModel] = useState(binding?.model ?? '');
  const [checking, setChecking] = useState(false);
  const [message, setMessage] = useState('');
  const connection = catalog.connections.find((item) => item.id === connectionId);
  const current = connection?.destinationRevision === binding?.destinationRevision;
  const [levels, setLevels] = useState<Effort[]>(current && binding ? binding.levels : []);
  const [effort, setEffort] = useState<Effort | null>(current && binding ? binding.effort : null);
  const keys = catalog.keys.filter((key) => eligible(key, agent.id));
  const chosen = keys.find((item) => item.id === keyId);
  const authorized = !!connection?.enabled && !!chosen && approved(chosen, connection);
  const original = catalog.keys.find((key) => key.id === binding?.keyId);
  const shared = catalog.keys.find((key) => key.id === connection?.sharedKeyId);

  function clearSupport() {
    setEffort(null);
    setLevels([]);
    setMessage('');
  }
  async function discover() {
    clearSupport();
    setChecking(true);
    try {
      const found = await modelLevels({
        agentId: agent.id,
        keyId,
        connectionId,
        model: model.trim(),
      });
      setLevels(found);
      setMessage(
        found.length ? 'Model metadata received.' : 'The provider reported no supported levels.',
      );
    } catch (error) {
      setMessage(
        error instanceof AccessFailure ? explain(error.code) : 'Could not read model metadata.',
      );
    } finally {
      setChecking(false);
    }
  }
  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    if (Number(data.get('budget')) <= 0) {
      setMessage('Estimated spend must be greater than zero.');
      return;
    }
    void save({
      kind: 'binding',
      agentId: agent.id,
      keyId,
      connectionId,
      model: model.trim(),
      effort,
      levels,
      enabled: data.has('automate'),
      maxTurns: Number(data.get('turns')),
      seconds: Number(data.get('seconds')),
      budget: Number(data.get('budget')),
    });
  }

  return (
    <form className="agent-form" onSubmit={submit}>
      <div>
        <strong>{binding?.enabled ? 'Automation enabled' : 'Automation off'}</strong>
        {original && (
          <p>
            Saved with {keyLabel(original)} · Version {original.version}
            {original.revoked ? ' · Revoked' : ''}
          </p>
        )}
        {binding?.reason && binding.reason !== 'automation-off' && <p>{explain(binding.reason)}</p>}
        {binding && (
          <p>
            Turning automation off prevents new attempts. Cancel an active attempt in Run history.
          </p>
        )}
        {binding?.enabled && (
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              void save({ kind: 'off', agentId: agent.id });
            }}
          >
            Turn automation off
          </button>
        )}
      </div>
      <fieldset disabled={checking}>
        <label className="field">
          Saved connection
          <select
            required
            value={connectionId}
            onChange={(event) => {
              const next = catalog.connections.find((item) => item.id === event.target.value);
              setConnection(event.target.value);
              setKey(keys.find((key) => key.id === next?.sharedKeyId)?.id ?? '');
              clearSupport();
            }}
          >
            <option value="">Choose a connection</option>
            {catalog.connections.map((item) => (
              <option key={item.id} value={item.id} disabled={!item.enabled}>
                {item.name}
                {item.enabled ? '' : ' · Disabled'}
              </option>
            ))}
          </select>
        </label>
        {!catalog.connections.length && (
          <small>Save a connection in Settings to configure this agent.</small>
        )}
        {connection && (
          <>
            <small>
              {connection.provider === 'claude' ? 'Claude' : 'OpenAI-compatible'} ·{' '}
              {connection.baseUrl}
            </small>
            {connection.provider === 'openai' && <small>{explain('openai-unavailable')}</small>}
            {shared && (
              <small>
                Shared key · {shared.name}
                {eligible(shared, agent.id)
                  ? ''
                  : shared.revoked
                    ? ' · Revoked'
                    : ' · Grant access in Settings'}
              </small>
            )}
            <label className="field">
              Agent key
              <select
                required
                value={keyId}
                onChange={(event) => {
                  setKey(event.target.value);
                  clearSupport();
                }}
              >
                <option value="">Choose an authorized key</option>
                {keyId && !chosen && (
                  <option disabled value={keyId}>
                    Saved key unavailable
                  </option>
                )}
                {keys.map((key) => (
                  <option key={key.id} value={key.id}>
                    {keyLabel(key)}
                  </option>
                ))}
              </select>
            </label>
            {!chosen && <small>{explain('key-access-denied')}</small>}
            {chosen && !authorized && <small>{explain('destination-unapproved')}</small>}
            <label className="field">
              Model ID
              <input
                required
                value={model}
                onChange={(event) => {
                  setModel(event.target.value);
                  clearSupport();
                }}
              />
            </label>
            {connection.provider === 'claude' && (
              <>
                <small>
                  Lookup uses this agent’s selected key to request metadata from the displayed URL.
                </small>
                <button
                  className="btn btn-sm"
                  type="button"
                  disabled={
                    !authorized || !model.trim() || !catalog.runnerAvailable || catalog.paused
                  }
                  onClick={() => {
                    void discover();
                  }}
                >
                  Look up model support
                </button>
              </>
            )}
            {message && <small>{message}</small>}
            <details>
              <summary>Specify supported levels</summary>
              <small>Select only the levels this exact model supports at this destination.</small>
              <div className="provider-actions">
                {Levels[connection.provider].map((level) => (
                  <label key={level}>
                    <input
                      type="checkbox"
                      checked={levels.includes(level)}
                      onChange={(event) => {
                        setMessage('');
                        setLevels(
                          event.target.checked
                            ? [...levels, level]
                            : levels.filter((item) => item !== level),
                        );
                        if (effort === level) setEffort(null);
                      }}
                    />{' '}
                    {effortLabel(level)}
                  </label>
                ))}
              </div>
            </details>
            <label className="field">
              Thinking level
              <select
                value={effort ?? ''}
                onChange={(event) => {
                  setEffort(levels.find((item) => item === event.target.value) ?? null);
                }}
              >
                <option value="">Provider default</option>
                {levels.map((level) => (
                  <option value={level} key={level}>
                    {effortLabel(level)}
                  </option>
                ))}
              </select>
            </label>
            {!levels.length && (
              <small>Only Provider default is available until model support is known.</small>
            )}
            <div className="provider-row">
              <label className="field">
                Maximum turns
                <input
                  required
                  name="turns"
                  type="number"
                  min="1"
                  max="10000"
                  step="1"
                  defaultValue={binding?.maxTurns ?? 10}
                />
              </label>
              <label className="field">
                Time limit (seconds)
                <input
                  required
                  name="seconds"
                  type="number"
                  min="1"
                  max="86400"
                  step="1"
                  defaultValue={binding?.seconds ?? 120}
                />
              </label>
              <label className="field">
                Estimated spend (USD)
                <input
                  required
                  name="budget"
                  type="number"
                  min="0"
                  step="any"
                  defaultValue={binding?.budget ?? 1}
                />
              </label>
            </div>
            <small>Spend is an SDK estimate. The final request may exceed the limit.</small>
            <label>
              <input type="checkbox" name="automate" defaultChecked={binding?.enabled ?? false} />{' '}
              Enable automation
            </label>
            <button
              className="btn btn-primary"
              disabled={!authorized || !model.trim() || catalog.paused}
            >
              Save provider settings
            </button>
          </>
        )}
      </fieldset>
    </form>
  );
}
