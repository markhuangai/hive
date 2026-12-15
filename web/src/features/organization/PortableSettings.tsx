import { useState } from 'react';
import { z } from 'zod';
import type { Agent } from '../agents/agent';
import type { Catalog, SaveProvider, Effort } from '../../live/providers';
import { request, AccessFailure } from '../../live/api';
import { explain } from '../../live/controls';

type Props = {
  catalog: Catalog;
  save: SaveProvider;
  refresh: () => void;
  agent: Agent | undefined;
};
export function PortableSettings(props: Props) {
  return props.agent ? <Automation {...props} agent={props.agent} /> : <Providers {...props} />;
}
function Providers({ catalog, save, refresh }: Props) {
  const [id, select] = useState('');
  const current = catalog.connections.find((c) => c.id === id);
  const configured = catalog.configured?.find((c) => c.id === id);
  const [messages, setMessages] = useState(true);
  const [loading, setLoading] = useState(false);
  const [requiredRevision, setRequiredRevision] = useState(0);
  const [removing, setRemoving] = useState(false);
  const busy = loading || catalog.revision < requiredRevision;
  const [error, setError] = useState('');
  async function discover() {
    setLoading(true);
    setError('');
    try {
      const result = await request(
        '/api/providers/discover',
        z.object({ models: z.array(z.string()), revision: z.int() }),
        { id, expectedRevision: catalog.revision },
      );
      setRequiredRevision(result.revision);
      refresh();
    } catch (e) {
      setError(
        e instanceof AccessFailure
          ? explain(e.code)
          : 'Could not load models. The previous list is unchanged.',
      );
    } finally {
      setLoading(false);
    }
  }
  const models = [
    ...new Set([...(configured?.models ?? []), ...(configured?.allowedModels ?? [])]),
  ];
  return (
    <>
      <h2>Providers</h2>
      <p>Hive saves provider keys in plain text in config.yaml. Only the server needs this file.</p>
      <label className="field">
        Provider
        <select
          value={id}
          disabled={busy}
          onChange={(e) => {
            select(e.target.value);
            setRemoving(false);
            setError('');
            setMessages(
              catalog.connections.find((c) => c.id === e.target.value)?.protocol !== 'responses',
            );
          }}
        >
          <option value="">Add provider</option>
          {catalog.connections
            .filter((c) => c.enabled || catalog.configured?.some((p) => p.id === c.id))
            .map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
                {c.enabled ? '' : ' (disabled during recovery)'}
              </option>
            ))}
        </select>
      </label>
      {current && !current.enabled ? (
        <p>Recovery disabled this provider. Remove it and add it again to review access.</p>
      ) : (
        <form
          key={id}
          className="agent-form"
          autoComplete="off"
          onSubmit={(e) => {
            e.preventDefault();
            if (busy || removing) return;
            const fields = new FormData(e.currentTarget);
            const key = z.string().parse(fields.get('apiKey'));
            void save({
              kind: 'file',
              id: id || null,
              name: z.string().parse(fields.get('name')),
              baseUrl: z.string().parse(fields.get('baseUrl')),
              protocol: messages ? 'messages' : 'responses',
              auth: fields.get('auth') === 'bearer' ? 'bearer' : 'x-api-key',
              ...(key ? { apiKey: key } : {}),
              allowedModels: fields.getAll('model').map(String),
            });
          }}
        >
          <label className="field">
            Provider name
            <input required name="name" defaultValue={current?.name} />
          </label>
          <label className="field">
            Protocol
            <select
              value={messages ? 'messages' : 'responses'}
              onChange={(e) => {
                setMessages(e.target.value === 'messages');
              }}
            >
              <option value="messages">Messages · Claude</option>
              <option value="responses">Responses · Codex</option>
            </select>
          </label>
          <label className="field">
            Base URL
            <input type="url" required name="baseUrl" defaultValue={current?.baseUrl} />
          </label>
          <small>
            Hive appends{' '}
            {messages
              ? '/v1/models and /v1/messages'
              : '/models and /responses. Include /v1 in the base URL when required'}
            .
          </small>
          <label className="field">
            API key
            <input type="password" name="apiKey" autoComplete="new-password" required={!current} />
          </label>
          {current && (
            <small>
              Leave blank to keep the current key. Enter a new key when changing the URL or
              protocol.
            </small>
          )}
          <label className="field">
            Authentication
            <select
              key={String(messages)}
              name="auth"
              defaultValue={
                current?.protocol === (messages ? 'messages' : 'responses')
                  ? configured?.auth
                  : messages
                    ? 'x-api-key'
                    : 'bearer'
              }
            >
              <option value="bearer">Authorization · Bearer</option>
              <option value="x-api-key">x-api-key</option>
            </select>
          </label>
          {current && (
            <>
              <button className="btn" type="button" disabled={busy} onClick={() => void discover()}>
                {busy ? 'Loading…' : 'Load models'}
              </button>
              <small>Load models uses the saved URL and key. Save changes first.</small>
              {error && <p role="alert">{error}</p>}
              <fieldset>
                <legend>Allowed models</legend>
                {models.length === 0 && <p>No models allowed.</p>}
                {models.map((model) => (
                  <label key={model}>
                    <input
                      type="checkbox"
                      name="model"
                      value={model}
                      defaultChecked={configured?.allowedModels.includes(model)}
                    />
                    {model}
                    {configured?.models && !configured.models.includes(model) && ' · Unavailable'}
                  </label>
                ))}
              </fieldset>
            </>
          )}
          <button className="btn" disabled={busy || removing}>
            Save provider
          </button>
        </form>
      )}
      {current &&
        (removing ? (
          <div>
            <p>
              Remove {current.name} and its key from config.yaml? This disables its agent bindings.
            </p>
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => void save({ kind: 'file', removeId: current.id })}
            >
              Confirm removal
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => {
                setRemoving(false);
              }}
            >
              Cancel
            </button>
          </div>
        ) : (
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => {
              setRemoving(true);
            }}
          >
            Remove provider
          </button>
        ))}
    </>
  );
}
function Automation({ catalog, save, agent }: Props & { agent: Agent }) {
  const b = catalog.bindings.find((item) => item.agentId === agent.id);
  const [id, select] = useState(b?.connectionId ?? '');
  const [model, setModel] = useState(b?.model ?? '');
  const [enabled, enable] = useState(b?.enabled ?? false);
  const [effort, setEffort] = useState<Effort | null>(b?.effort ?? null);
  const config = catalog.connections.some((c) => c.id === id && c.enabled)
    ? catalog.configured?.find((c) => c.id === id)
    : undefined;
  const models =
    config?.allowedModels.filter((m) => !config.models || config.models.includes(m)) ?? [];
  const levels =
    catalog.capabilities.find((c) => c.connectionId === id && c.model === model)?.levels ?? [];
  return (
    <form
      className="agent-form"
      onSubmit={(e) => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        void save({
          kind: 'direct',
          agentId: agent.id,
          connectionId: id,
          model,
          enabled,
          effort,
          maxTurns: Number(data.get('turns')),
          seconds: Number(data.get('seconds')),
        });
      }}
    >
      <label className="field">
        Provider
        <select
          required
          value={id}
          onChange={(e) => {
            select(e.target.value);
            setModel('');
            setEffort(null);
            enable(false);
          }}
        >
          <option value="">Choose provider</option>
          {catalog.connections
            .filter((c) => c.enabled)
            .map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
        </select>
      </label>
      <label className="field">
        Model
        <select
          required
          value={model}
          onChange={(e) => {
            setModel(e.target.value);
            setEffort(null);
            enable(false);
          }}
        >
          <option value="">Choose allowed model</option>
          {models.map((m) => (
            <option key={m}>{m}</option>
          ))}
        </select>
      </label>
      <label className="field">
        Thinking level
        <select
          value={effort ?? ''}
          onChange={(e) => {
            setEffort(levels.find((l) => l === e.target.value) ?? null);
          }}
        >
          <option value="">Provider default</option>
          {levels.map((l) => (
            <option key={l}>{l}</option>
          ))}
        </select>
      </label>
      <label className="field">
        Maximum turns
        <input
          name="turns"
          required
          type="number"
          min="1"
          max="10000"
          defaultValue={b?.maxTurns ?? 10}
        />
      </label>
      <label className="field">
        Time limit in seconds
        <input
          name="seconds"
          required
          type="number"
          min="1"
          max="86400"
          defaultValue={b?.seconds ?? 300}
        />
      </label>
      <label>
        <input
          type="checkbox"
          checked={enabled}
          onChange={(e) => {
            enable(e.target.checked);
          }}
        />
        Enable paid automation
      </label>
      <p>
        Set spending limits with your provider. Hive limits turns and time only. Native tool access
        requires separate approval.
      </p>
      {b?.reason === 'runner-offline' && (
        <p>No compatible runner online. Check Remote runners in Settings.</p>
      )}
      <button
        className="btn"
        disabled={!models.includes(model) || (effort !== null && !levels.includes(effort))}
      >
        Save automation
      </button>
      {b?.enabled && (
        <button
          type="button"
          className="btn"
          onClick={() => void save({ kind: 'off', agentId: agent.id })}
        >
          Turn off automation
        </button>
      )}
    </form>
  );
}
