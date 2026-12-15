import { useState, type SubmitEvent } from 'react';
import { AccessFailure } from '../../live/api';
import { explain } from '../../live/controls';
import {
  approved,
  eligible,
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
  const [model, setModel] = useState(binding?.model ?? '');
  const [checking, setChecking] = useState(false);
  const [message, setMessage] = useState('');
  const connection = catalog.connections.find((item) => item.id === connectionId);
  const current = connection?.destinationRevision === binding?.destinationRevision;
  const [keyId, setKey] = useState(current && binding ? binding.keyId : '');
  const matches = catalog.capabilities.filter((item) => item.connectionId === connectionId);
  const prices = catalog.prices.filter((item) => item.connectionId === connectionId);
  const price = prices.find((item) => item.model === model.trim())?.price;
  const ids = new Set([...matches, ...prices].map((item) => item.model));
  const [discovery, setDiscovery] = useState<{ catalog: Catalog; levels: Map<string, Effort[]> }>();
  const lookups = discovery?.catalog === catalog ? discovery.levels : undefined;
  const lookupKey = JSON.stringify([connectionId, connection?.destinationRevision, model.trim()]);
  const discovered = lookups?.get(lookupKey);
  const support = matches.find((item) => item.model === model.trim());
  const levels = discovered ?? support?.levels ?? [];
  const verified = discovered !== undefined || support?.verified;
  const [effort, setEffort] = useState<Effort | null>(current ? (binding?.effort ?? null) : null);
  const unavailable = effort !== null && !levels.includes(effort);
  const keys = catalog.keys.filter((key) => eligible(key, agent.id));
  const chosen = keys.find((item) => item.id === keyId);
  const authorized = !!connection?.enabled && !!chosen && approved(chosen, connection);
  const original = catalog.keys.find((key) => key.id === binding?.keyId);

  function resetSelection() {
    setEffort(null);
    setMessage('');
  }
  async function discover() {
    setMessage('');
    setChecking(true);
    try {
      const found = await modelLevels({
        agentId: agent.id,
        keyId,
        connectionId,
        model: model.trim(),
      });
      setDiscovery({ catalog, levels: new Map(lookups).set(lookupKey, found) });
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
    if (unavailable) return;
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
              setConnection(event.target.value);
              setModel('');
              setKey('');
              resetSelection();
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
            <label className="field">
              Agent key
              <select
                required
                value={keyId}
                onChange={(event) => {
                  setKey(event.target.value);
                  resetSelection();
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
                list="known-models"
                value={model}
                onChange={(event) => {
                  if (event.target.value.trim() !== model.trim()) resetSelection();
                  setModel(event.target.value);
                }}
              />
            </label>
            <datalist id="known-models">
              {Array.from(ids).map((id) => (
                <option value={id} key={id} />
              ))}
            </datalist>
            {connection.provider === 'openai' &&
              (price ? (
                <small>
                  USD per million tokens · Input {price.rates.input} · Output {price.rates.output} ·{' '}
                  {price.source}
                </small>
              ) : (
                <small>{explain('price-required')}</small>
              ))}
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
            <label className="field">
              Thinking level
              <select
                value={effort ?? ''}
                onChange={(event) => {
                  setEffort(levels.find((item) => item === event.target.value) ?? null);
                }}
              >
                <option value="">Provider default</option>
                {unavailable && (
                  <option disabled value={effort}>
                    {effortLabel(effort)} · Unavailable
                  </option>
                )}
                {levels.map((level) => (
                  <option value={level} key={level}>
                    {effortLabel(level)}
                  </option>
                ))}
              </select>
            </label>
            {unavailable && (
              <small>Choose another thinking level or Provider default before saving.</small>
            )}
            {!levels.length && (
              <small>
                Only Provider default is available.{' '}
                {connection.provider === 'claude' && verified
                  ? 'Use Look up model support to refresh the available levels.'
                  : 'Set model support for this connection in Settings.'}
              </small>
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
            <small>Spend is estimated. The final request may exceed the limit.</small>
            <label>
              <input type="checkbox" name="automate" defaultChecked={binding?.enabled ?? false} />{' '}
              Enable automation
            </label>
            <button
              className="btn btn-primary"
              disabled={unavailable || !authorized || !model.trim() || catalog.paused}
            >
              Save provider settings
            </button>
          </>
        )}
      </fieldset>
    </form>
  );
}
