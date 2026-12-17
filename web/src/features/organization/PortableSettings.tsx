import { useRef, useState } from 'react';
import type { Agent } from '../agents/agent';
import {
  discoveryTarget,
  discoverPortable,
  type Catalog,
  type Effort,
  type PortableAuth,
  type PortableProtocol,
  type SaveProvider,
} from '../../live/providers';
import { AccessFailure } from '../../live/api';
import { explainPortable } from '../../live/controls';

type Props = {
  catalog: Catalog;
  save: SaveProvider;
  refresh: () => void;
  agent: Agent | undefined;
};
export function PortableSettings(props: Props) {
  return props.agent ? <Automation {...props} agent={props.agent} /> : <Providers {...props} />;
}

type ConnectionFields = {
  id: string;
  name: string;
  baseUrl: string;
  protocol: PortableProtocol;
  auth: PortableAuth;
};
const initialFields: ConnectionFields = {
  id: '',
  name: '',
  baseUrl: '',
  protocol: 'messages',
  auth: 'x-api-key',
};
type LoadMode = 'preview' | 'refresh';
type Listing = { mode: LoadMode; revision: number; models: string[] };
type PickSource = 'saved' | 'preview';

function defaultAuth(protocol: PortableProtocol) {
  return protocol === 'messages' ? 'x-api-key' : 'bearer';
}

function Providers({ catalog, save, refresh }: Props) {
  const [form, setForm] = useState(initialFields);
  const [typedKey, setTypedKey] = useState(false);
  const password = useRef<HTMLInputElement>(null);
  const generation = useRef(0);
  const inFlight = useRef(false);
  const [loading, setLoading] = useState<{ mode: LoadMode; discarded: boolean } | null>(null);
  const [listing, setListing] = useState<Listing | null>(null);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState(() => new Map<string, PickSource>());
  const [selectionReview, setSelectionReview] = useState('');
  const [requiredRevision, setRequiredRevision] = useState(0);
  const [uncertainRefresh, setUncertainRefresh] = useState(false);
  const [removing, setRemoving] = useState(false);
  const current = catalog.connections.find((connection) => connection.id === form.id);
  const configured = catalog.configured?.find((connection) => connection.id === form.id);
  const canReuseKey =
    current?.enabled === true &&
    current.baseUrl === form.baseUrl &&
    current.protocol === form.protocol;
  const savedAuth = configured?.auth ?? defaultAuth(form.protocol);
  const refreshSaved = canReuseKey && !typedKey && savedAuth === form.auth;
  const waiting = catalog.revision < requiredRevision;
  const blocked = catalog.paused || uncertainRefresh || waiting;
  const busy = loading !== null || blocked;
  const connectionLocked = loading?.mode === 'refresh' || blocked || removing;
  const target = discoveryTarget(form.baseUrl, form.protocol);
  const validListing =
    listing &&
    (listing.mode === 'preview'
      ? listing.revision === catalog.revision
      : listing.revision >= catalog.revision)
      ? listing
      : null;
  const models = validListing?.models ?? (refreshSaved ? (configured?.models ?? null) : null);

  function clearKey() {
    if (password.current) password.current.value = '';
    setTypedKey(false);
  }
  function invalidateListing() {
    generation.current++;
    setListing(null);
    setError('');
    setLoading((prior) =>
      prior?.mode === 'preview' ? { mode: 'preview', discarded: true } : prior,
    );
  }
  function clearPicks(message: string, keepSaved = false) {
    const retained = keepSaved ? [...selected].filter(([, source]) => source === 'saved') : [];
    if (retained.length < selected.size) setSelectionReview(message);
    setSelected(new Map(retained));
  }
  function selectProvider(id: string) {
    const connection = catalog.connections.find((c) => c.id === id);
    const config = catalog.configured?.find((c) => c.id === id);
    const protocol = connection?.protocol === 'responses' ? 'responses' : 'messages';
    setForm({
      id,
      name: connection?.name ?? '',
      baseUrl: connection?.baseUrl ?? '',
      protocol,
      auth: config?.auth ?? defaultAuth(protocol),
    });
    setSelected(new Map(config?.allowedModels.map((model) => [model, 'saved'] as const)));
    setSelectionReview('');
    setSearch('');
    setRemoving(false);
    clearKey();
    invalidateListing();
  }
  function changeDestination(next: ConnectionFields) {
    setForm(next);
    clearPicks('Destination changed. Load and select models for this URL and protocol.');
    setSearch('');
    clearKey();
    invalidateListing();
  }
  function validateConnection(key: string) {
    if (target === null) return explainPortable('invalid-url');
    if (!key && !canReuseKey) return explainPortable('replacement-key-required');
    if (key && !/^[!-~]{1,8192}$/u.test(key))
      return 'Enter an API key with up to 8,192 printable characters and no spaces.';
    return '';
  }
  async function load() {
    if (inFlight.current || busy || removing || (current && !current.enabled)) return;
    const apiKey = password.current?.value ?? '';
    const validation = validateConnection(apiKey);
    if (validation) {
      setError(validation);
      return;
    }
    const mode = canReuseKey && !apiKey && savedAuth === form.auth ? 'refresh' : 'preview';
    const expectedRevision = catalog.revision;
    const ticket = ++generation.current;
    inFlight.current = true;
    setLoading({ mode, discarded: false });
    setError('');
    try {
      const result = await discoverPortable(
        mode === 'refresh'
          ? { id: form.id, expectedRevision }
          : {
              expectedRevision,
              draft: {
                ...(form.id ? { id: form.id } : {}),
                baseUrl: form.baseUrl,
                protocol: form.protocol,
                auth: form.auth,
                ...(apiKey ? { apiKey } : {}),
              },
            },
      );
      if (ticket !== generation.current) return;
      setListing({ mode, ...result });
      if (mode === 'refresh') {
        setRequiredRevision(result.revision);
        refresh();
      }
    } catch (cause) {
      if (ticket !== generation.current) return;
      if (mode === 'refresh' && (!(cause instanceof AccessFailure) || cause.unconfirmed))
        setUncertainRefresh(true);
      setError(
        cause instanceof AccessFailure
          ? explainPortable(cause.code)
          : 'Hive could not verify the model list.',
      );
    } finally {
      inFlight.current = false;
      setLoading(null);
    }
  }

  const count =
    models === null ? '' : `${String(models.length)} ${models.length === 1 ? 'model' : 'models'}`;
  const status = loading
    ? loading.discarded
      ? 'The previous request is finishing. Its results will not be used.'
      : 'Loading models via GET…'
    : error && models !== null
      ? `Previous results · ${count}`
      : validListing
        ? `Connected via GET · ${count} · ${validListing.mode === 'preview' ? 'Preview' : 'Saved refresh'}`
        : models !== null
          ? `Saved catalog · ${count}`
          : 'No list loaded.';

  return (
    <div className="settings-section">
      <div className="settings-aside">
        <h2>Providers</h2>
        <p className="muted-note">
          Hive saves provider keys in plain text in config.yaml. Only the server needs this file.
        </p>
        <label className="field">
          Provider
          <select
            value={form.id}
            disabled={connectionLocked}
            onChange={(e) => {
              selectProvider(e.target.value);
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
      </div>
      <div className="settings-panel">
        {current && !current.enabled ? (
          <p className="notice">
            Recovery disabled this provider. Remove it and add it again to review access.
          </p>
        ) : (
          <form
            key={form.id}
            className="agent-form"
            autoComplete="off"
            onSubmit={(e) => {
              e.preventDefault();
              if (busy || inFlight.current || removing) return;
              const apiKey = password.current?.value ?? '';
              const validation = validateConnection(apiKey);
              if (validation) {
                setError(validation);
                return;
              }
              void save({
                ...form,
                kind: 'file',
                id: form.id || null,
                ...(apiKey ? { apiKey } : {}),
                allowedModels: [...selected.keys()],
              });
            }}
          >
            <div className="provider-row">
              <label className="field">
                Provider name
                <input
                  required
                  name="name"
                  value={form.name}
                  disabled={connectionLocked}
                  onChange={(e) => {
                    setForm({ ...form, name: e.target.value });
                  }}
                />
              </label>
              <label className="field">
                Protocol
                <select
                  value={form.protocol}
                  disabled={connectionLocked}
                  onChange={(e) => {
                    const protocol = e.target.value === 'responses' ? 'responses' : 'messages';
                    changeDestination({ ...form, protocol, auth: defaultAuth(protocol) });
                  }}
                >
                  <option value="messages">Messages · Claude</option>
                  <option value="responses">Responses · Codex</option>
                </select>
              </label>
            </div>
            <label className="field">
              Base URL
              <input
                type="url"
                required
                name="baseUrl"
                value={form.baseUrl}
                disabled={connectionLocked}
                onChange={(e) => {
                  changeDestination({ ...form, baseUrl: e.target.value });
                }}
              />
            </label>
            <small>Prefer HTTPS. Keep the gateway prefix in the base URL, if required.</small>
            {/^http:\/\//u.test(form.baseUrl) && (
              <p className="notice portable-http-warning">
                HTTP sends API keys, prompts and responses in cleartext. Use HTTPS unless you trust
                the entire network path.
              </p>
            )}
            <div className="provider-row">
              <label className="field">
                API key
                <input
                  ref={password}
                  type="password"
                  name="apiKey"
                  autoComplete="new-password"
                  maxLength={8192}
                  required={!canReuseKey}
                  disabled={connectionLocked}
                  onChange={(e) => {
                    setTypedKey(e.target.value !== '');
                    clearPicks('API key changed. Load and select models for this key.');
                    invalidateListing();
                  }}
                />
              </label>
              <label className="field">
                Authentication
                <select
                  name="auth"
                  value={form.auth}
                  disabled={connectionLocked}
                  onChange={(e) => {
                    setForm({
                      ...form,
                      auth: e.target.value === 'bearer' ? 'bearer' : 'x-api-key',
                    });
                    clearPicks(
                      'Authentication changed. Review models for this connection before saving.',
                      canReuseKey && !typedKey,
                    );
                    invalidateListing();
                  }}
                >
                  <option value="bearer">Authorization · Bearer</option>
                  <option value="x-api-key">x-api-key</option>
                </select>
              </label>
            </div>
            {current && (
              <small>
                Leave the key blank to keep it for the same URL and protocol. Changing either clears
                the entered key and model selections.
              </small>
            )}
            <div className="portable-discovery">
              <p>GET destination: {target ? <code>{target}</code> : 'Enter a valid base URL.'}</p>
              <div className="provider-actions">
                <button
                  className="btn btn-sm"
                  type="button"
                  disabled={busy || removing}
                  onClick={() => void load()}
                >
                  Load models
                </button>
                <small>
                  {refreshSaved
                    ? 'Refresh the saved catalog and update which models agents can use.'
                    : 'Preview the model list without saving. No provider name or completion is needed.'}
                </small>
              </div>
              <p role="status" aria-atomic="true">
                {status}
                {waiting && ' Waiting for the settings revision. Use Refresh settings if needed.'}
              </p>
              {error && (
                <p role="alert" className="failure">
                  {error}
                  {uncertainRefresh && ' Hive could not confirm whether the saved catalog changed.'}
                </p>
              )}
              {uncertainRefresh && (
                <button
                  className="btn btn-sm"
                  type="button"
                  onClick={() => {
                    window.location.reload();
                  }}
                >
                  Reload saved settings
                </button>
              )}
            </div>
            <ModelPicker
              models={models}
              selection={selected}
              search={search}
              setSearch={setSearch}
              disabled={connectionLocked}
              toggle={(model, checked) => {
                if (checked) setSelectionReview('');
                setSelected((prior) => {
                  const next = new Map(prior);
                  if (checked)
                    next.set(model, validListing?.mode === 'preview' ? 'preview' : 'saved');
                  else next.delete(model);
                  return next;
                });
              }}
            />
            {selectionReview && (
              <small className="notice" aria-live="polite">
                {selectionReview}
              </small>
            )}
            {!refreshSaved && (
              <small>
                Save applies only the checked model IDs. You can save without loading models. A
                later saved refresh verifies the full catalog and thinking levels.
              </small>
            )}
            <div className="provider-actions">
              <button className="btn btn-primary" type="submit" disabled={busy || removing}>
                Save provider
              </button>
            </div>
          </form>
        )}
        {current &&
          (removing ? (
            <div className="settings-confirm">
              <p>
                Remove {current.name} and its key from config.yaml? This disables its agent
                bindings.
              </p>
              <div className="provider-actions">
                <button
                  type="button"
                  className="btn btn-danger"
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
            </div>
          ) : (
            <div className="provider-actions settings-danger-row">
              <button
                type="button"
                className="btn btn-danger"
                disabled={busy}
                onClick={() => {
                  setRemoving(true);
                }}
              >
                Remove provider
              </button>
            </div>
          ))}
      </div>
    </div>
  );
}

function ModelPicker({
  models,
  selection,
  search,
  setSearch,
  disabled,
  toggle,
}: {
  models: string[] | null;
  selection: ReadonlyMap<string, PickSource>;
  search: string;
  setSearch: (search: string) => void;
  disabled: boolean;
  toggle: (model: string, checked: boolean) => void;
}) {
  const catalog = new Set(models);
  const unavailable = [...selection.keys()].filter((model) => !catalog.has(model));
  const query = search.trim().toLowerCase();
  const matches = (id: string) => id.toLowerCase().includes(query);
  const visible = models?.filter(matches) ?? [];
  const missing = unavailable.filter(matches);
  const rows = (ids: string[]) =>
    ids.map((id) => (
      <label key={id} className="checkbox-field">
        <input
          type="checkbox"
          checked={selection.has(id)}
          onChange={(e) => {
            toggle(id, e.target.checked);
          }}
        />
        <code>{id}</code>
      </label>
    ));
  return (
    <fieldset className="portable-model-picker" disabled={disabled}>
      <legend>Allowed models</legend>
      <label className="field">
        Search models
        <input
          type="search"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.preventDefault();
          }}
        />
      </label>
      <p className="portable-model-counts" aria-live="polite">
        {selection.size} selected ·{' '}
        {models === null ? 'No list loaded' : `${String(models.length)} available`}
      </p>
      {visible.length || missing.length ? (
        <div
          role="region"
          aria-label="Model results"
          className="portable-model-results"
          tabIndex={0}
        >
          {visible.length > 0 && (
            <div className="portable-model-grid" role="group" aria-label="Returned models">
              {rows(visible)}
            </div>
          )}
          {missing.length > 0 && (
            <div className="portable-model-missing" role="group" aria-label="Unlisted selections">
              <p>{models === null ? 'Selected but not yet checked' : 'Unavailable in this list'}</p>
              <div className="portable-model-grid">{rows(missing)}</div>
            </div>
          )}
        </div>
      ) : (
        <p className="muted-note">
          {catalog.size + unavailable.length > 0
            ? 'No models match your search.'
            : models === null
              ? 'Load models to see choices.'
              : 'The provider returned no models.'}
        </p>
      )}
    </fieldset>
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
      <div className="provider-row">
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
      </div>
      <div className="provider-row">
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
      </div>
      <label className="checkbox-field">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(e) => {
            enable(e.target.checked);
          }}
        />
        <span>Enable paid automation</span>
      </label>
      <p className="muted-note">
        Set spending limits with your provider. Hive limits turns and time only. Native tool access
        requires separate approval.
      </p>
      {b?.reason === 'runner-offline' && (
        <p className="notice">No compatible runner online. Check Remote runners in Settings.</p>
      )}
      <div className="provider-actions">
        <button
          className="btn btn-primary"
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
      </div>
    </form>
  );
}
