import { useState, type SubmitEvent } from 'react';
import { AccessFailure } from '../../live/api';
import { explain } from '../../live/controls';
import { runnerDescription, type ProtocolAvailability } from '../../live/runners';
import { useCatalogDraft } from '../organization/useCatalogDraft';
import { DraftReview } from '../organization/DraftReview';
import {
  approved,
  Harness,
  eligible,
  modelLevels,
  refreshModels,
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
  protocolAvailability,
  inventoryFailed = false,
}: {
  agent: Agent;
  catalog: Catalog;
  save: SaveProvider;
  protocolAvailability?: ProtocolAvailability | undefined;
  inventoryFailed?: boolean;
}) {
  const binding = catalog.bindings.find((item) => item.agentId === agent.id);
  const savedConnection = catalog.connections.find((item) => item.id === binding?.connectionId);
  const current =
    !!savedConnection && savedConnection.destinationRevision === binding?.destinationRevision;
  const savedHarness: NonNullable<Catalog['bindings'][number]['harness']> =
    binding?.harness ?? 'claude';
  const savedEffort: Effort | null = current ? binding.effort : null;
  const draft = useCatalogDraft(
    {
      automate: binding?.enabled ?? false,
      harness: savedHarness,
      connectionId: binding?.connectionId ?? '',
      keyId: current ? binding.keyId : '',
      model: binding?.model ?? '',
      effort: savedEffort,
      turns: String(binding?.maxTurns ?? 10),
      seconds: String(binding?.seconds ?? 120),
      budget: String(binding?.budget ?? 1),
    },
    catalog.revision,
  );
  const { automate, harness, connectionId, keyId, model, effort, turns, seconds, budget } =
    draft.value;
  const compatible = catalog.connections.filter(
    (item) => item.protocol === (harness === 'claude' ? 'messages' : 'responses'),
  );
  const [checking, setChecking] = useState(false);
  const [message, setMessage] = useState('');
  const connection = compatible.find((item) => item.id === connectionId);
  const matches = catalog.capabilities.filter((item) => item.connectionId === connectionId);
  const prices = catalog.prices.filter((item) => item.connectionId === connectionId);
  const price = prices.find((item) => item.model === model.trim())?.price;
  const ids = new Set([...matches, ...prices].map((item) => item.model));
  const [discovery, setDiscovery] = useState<{ catalog: Catalog; levels: Map<string, Effort[]> }>();
  const lookups = discovery?.catalog.revision === catalog.revision ? discovery.levels : undefined;
  const lookupKey = JSON.stringify([
    connectionId,
    connection?.destinationRevision,
    keyId,
    model.trim(),
  ]);
  const discovered = lookups?.get(lookupKey);
  const support = matches.find((item) => item.model === model.trim());
  const levels = discovered ?? support?.levels ?? [];
  const verified = discovered !== undefined || support?.verified;
  const unavailable = effort !== null && !levels.includes(effort);
  const keys = catalog.keys.filter((key) => eligible(key, agent.id));
  const chosen = keys.find((item) => item.id === keyId);
  const authorized = !!connection?.enabled && !!chosen && approved(chosen, connection);
  const [updates, setUpdates] = useState<{
    catalog: Catalog;
    lists: Map<
      string,
      { models: string[]; stale: boolean; staleReason?: string | null | undefined }
    >;
  }>();
  const lists = updates?.catalog.revision === catalog.revision ? updates.lists : undefined;
  const listKey = JSON.stringify([connectionId, keyId]);
  const saved = catalog.catalogs?.find(
    (item) => item.connectionId === connectionId && item.keyId === keyId,
  );
  const list = lists?.get(listKey) ?? saved;
  if (authorized) for (const id of list?.models ?? []) ids.add(id);

  async function refresh() {
    if (draft.stale || !authorized) return;
    setChecking(true);
    setMessage('');
    try {
      const { models } = await refreshModels({ agentId: agent.id, keyId, connectionId });
      setUpdates({ catalog, lists: new Map(lists).set(listKey, { models, stale: false }) });
      setMessage(models.length ? 'Model list updated.' : 'The endpoint returned no models.');
    } catch (error) {
      setUpdates({
        catalog,
        lists: new Map(lists).set(listKey, {
          models: list?.models ?? [],
          stale: true,
          staleReason: error instanceof AccessFailure ? error.code : undefined,
        }),
      });
    } finally {
      setChecking(false);
    }
  }
  const original = catalog.keys.find((key) => key.id === binding?.keyId);

  async function discover() {
    if (draft.stale || !authorized || !model.trim()) return;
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
    if (draft.stale || unavailable || !authorized || !model.trim()) return;
    if (Number(budget) <= 0) {
      setMessage('Estimated spend must be greater than zero.');
      return;
    }
    void (async () => {
      if (
        await save(
          {
            kind: 'binding',
            harness,
            agentId: agent.id,
            keyId,
            connectionId,
            model: model.trim(),
            effort,
            levels,
            enabled: automate && !!price && authorized,
            maxTurns: Number(turns),
            seconds: Number(seconds),
            budget: Number(budget),
          },
          draft.revision,
        )
      )
        draft.discard();
    })();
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
          CLI harness
          <select
            value={harness}
            onChange={(event) => {
              draft.change({
                harness: Harness.parse(event.target.value),
                connectionId: '',
                keyId: '',
                model: '',
                effort: null,
                automate: false,
              });
              setMessage('');
            }}
          >
            <option value="claude">Claude Code</option>
            <option value="codex">Codex</option>
          </select>
        </label>
        <p className="muted-note">
          {runnerDescription(harness, protocolAvailability, inventoryFailed)}
        </p>
        {draft.stale && (
          <DraftReview
            review={() => {
              draft.review();
            }}
            discard={() => {
              draft.discard();
            }}
          />
        )}
        {binding && !binding.harness && (
          <p>Legacy profile inactive. Select a compatible connection and review native access.</p>
        )}
        <label className="field">
          Saved connection
          <select
            required
            value={connectionId}
            onChange={(event) => {
              draft.change({
                connectionId: event.target.value,
                model: '',
                keyId: '',
                effort: null,
                automate: false,
              });
              setMessage('');
            }}
          >
            <option value="">Choose a connection</option>
            {connectionId && !connection && (
              <option value={connectionId} disabled>
                Saved connection unavailable
              </option>
            )}
            {compatible.map((item) => (
              <option key={item.id} value={item.id} disabled={!item.enabled}>
                {item.name}
                {item.enabled ? '' : ' · Disabled'}
              </option>
            ))}
          </select>
        </label>
        {!compatible.length && (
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
                  draft.change({ keyId: event.target.value, effort: null, automate: false });
                  setMessage('');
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
            <button
              type="button"
              className="btn btn-sm"
              disabled={draft.stale || !authorized || catalog.paused || !catalog.runnerAvailable}
              onClick={() => void refresh()}
            >
              Refresh models
            </button>
            {authorized && list?.stale && (
              <small role="status">
                Model refresh failed or was interrupted.{' '}
                {list.staleReason && explain(list.staleReason)}{' '}
                {list.models.length ? 'Showing the last saved list.' : 'Enter an alias or retry.'}
              </small>
            )}
            <label className="field">
              Model ID
              <input
                required
                list="known-models"
                value={model}
                onChange={(event) => {
                  const next = event.target.value;
                  if (next.trim() !== model.trim()) {
                    draft.change({ model: next, effort: null, automate: false });
                    setMessage('');
                  } else draft.change({ model: next });
                }}
              />
            </label>
            <datalist id="known-models">
              {Array.from(ids).map((id) => (
                <option value={id} key={id} />
              ))}
            </datalist>
            {price ? (
              <small>
                USD per million tokens · Input {price.rates.input} · Output {price.rates.output} ·{' '}
                {price.source}
              </small>
            ) : (
              <small>{explain('price-required')}</small>
            )}
            {connection.provider === 'claude' && (
              <>
                <small>
                  Lookup uses this agent’s selected key to request metadata from the displayed URL.
                </small>
                <button
                  className="btn btn-sm"
                  type="button"
                  disabled={
                    draft.stale ||
                    !authorized ||
                    !model.trim() ||
                    !catalog.runnerAvailable ||
                    catalog.paused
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
                  draft.change({
                    effort: levels.find((item) => item === event.target.value) ?? null,
                  });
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
                  value={turns}
                  onChange={(event) => {
                    draft.change({ turns: event.target.value });
                  }}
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
                  value={seconds}
                  onChange={(event) => {
                    draft.change({ seconds: event.target.value });
                  }}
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
                  value={budget}
                  onChange={(event) => {
                    draft.change({ budget: event.target.value });
                  }}
                />
              </label>
            </div>
            <small>Spend is estimated. The final request may exceed the limit.</small>
            <label className="checkbox-field">
              <input
                type="checkbox"
                name="automate"
                disabled={!price || !authorized}
                checked={automate && !!price && authorized}
                onChange={(event) => {
                  draft.change({ automate: event.target.checked });
                }}
              />
              <span>Enable automation</span>
            </label>
            <div className="provider-actions">
              <button
                className="btn btn-primary"
                disabled={
                  draft.stale || unavailable || !authorized || !model.trim() || catalog.paused
                }
              >
                Save provider settings
              </button>
            </div>
          </>
        )}
      </fieldset>
    </form>
  );
}
