import { useRef, useState } from 'react';
import { ThinkingLevel } from '../agents/ThinkingLevel';
import type { Agent } from '../agents/agent';
import {
  discoveryTarget,
  discoverPortable,
  Levels,
  type Catalog,
  type Effort,
  type PortableAuth,
  type PortableProtocol,
  type PortableListing,
  type SaveProvider,
} from '../../live/providers';
import { AccessFailure } from '../../live/api';
import { explainPortable } from '../../live/controls';
import { runnerDescription, type ProtocolAvailability } from '../../live/runners';
import { useCatalogDraft } from './useCatalogDraft';

type Props = {
  catalog: Catalog;
  save: SaveProvider;
  refresh: () => void;
  agent: Agent | undefined;
  protocolAvailability?: ProtocolAvailability | undefined;
  inventoryFailed?: boolean;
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
type Listing = PortableListing & { mode: LoadMode };
type PickSource = 'saved' | 'preview';
type RemovalReview = {
  id: string;
  name: string;
  revision: number;
  connectionRevision: number;
  destinationRevision: number;
  savedProtocol: Catalog['connections'][number]['protocol'];
  savedOrigin: string | null;
  hasHiddenPath: boolean;
  differsFromDraft: boolean;
  needsReview: boolean;
};

function reviewedEndpoint(baseUrl: string) {
  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      // Only the normalized origin belongs in the removal confirmation. Don't
      // reveal user info, a private path, a token-like query, or a fragment.
      return { savedOrigin: parsed.origin, hasHiddenPath: parsed.pathname !== '/' };
    }
  } catch {
    // Don't fall back to the raw spelling of an unusable saved connection.
  }
  return { savedOrigin: null, hasHiddenPath: false };
}

const protocolLabels: Record<RemovalReview['savedProtocol'], string> = {
  messages: 'Messages',
  responses: 'Responses',
  chat_completions: 'Chat Completions',
};

function defaultAuth(protocol: PortableProtocol) {
  return protocol === 'messages' ? 'x-api-key' : 'bearer';
}

function Providers({ catalog, save, refresh }: Props) {
  const [providerId, setProviderId] = useState('');
  const current = catalog.connections.find((connection) => connection.id === providerId);
  const configured = catalog.configured?.find((connection) => connection.id === providerId);
  const protocol = current?.protocol === 'responses' ? 'responses' : 'messages';
  const savedForm: ConnectionFields = current
    ? {
        id: current.id,
        name: current.name,
        baseUrl: current.baseUrl,
        protocol,
        auth: configured?.auth ?? defaultAuth(protocol),
      }
    : { ...initialFields, id: providerId };
  const draft = useCatalogDraft(
    {
      form: savedForm,
      selected: new Map<string, PickSource>(
        configured?.allowedModels.map((model) => [model, 'saved'] as const),
      ),
    },
    catalog.revision,
  );
  const { form, selected } = draft.value;
  const [savedRevision, setSavedRevision] = useState<number | null>(null);
  const [keyMode, setKeyMode] = useState<'saved' | 'replace' | 'typed'>('saved');
  const password = useRef<HTMLInputElement>(null);
  const generation = useRef(0);
  const inFlight = useRef(false);
  const [loading, setLoading] = useState<{ mode: LoadMode; discarded: boolean } | null>(null);
  const [listing, setListing] = useState<Listing | null>(null);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [selectionReview, setSelectionReview] = useState('');
  const [requiredRevision, setRequiredRevision] = useState(0);
  const [uncertainRefresh, setUncertainRefresh] = useState(false);
  const [removing, setRemoving] = useState<RemovalReview | null>(null);
  const [removalPending, setRemovalPending] = useState(false);
  const removalChanged =
    !!removing &&
    (removing.needsReview ||
      !current ||
      current.id !== removing.id ||
      current.name !== removing.name ||
      current.revision !== removing.connectionRevision ||
      current.destinationRevision !== removing.destinationRevision ||
      current.protocol !== removing.savedProtocol ||
      reviewedEndpoint(current.baseUrl).savedOrigin !== removing.savedOrigin ||
      catalog.revision !== removing.revision);
  const canReuseKey =
    current?.enabled === true &&
    current.baseUrl === form.baseUrl &&
    current.protocol === form.protocol;
  const showSavedKey = canReuseKey && keyMode === 'saved';
  const keyHint = savedRevision === null ? configured?.keyHint : undefined;
  const typedKey = keyMode === 'typed';
  const savedAuth = configured?.auth ?? defaultAuth(form.protocol);
  const refreshSaved = canReuseKey && !typedKey && savedAuth === form.auth;
  const waiting = catalog.revision < requiredRevision || savedRevision !== null;
  const unavailable = !!providerId && (!current || !current.enabled);
  const blocked = catalog.paused || uncertainRefresh || waiting;
  const busy = loading !== null || blocked;
  const connectionLocked = loading?.mode === 'refresh' || blocked || removing !== null;
  const staleDraft = !waiting && draft.stale;
  const target = discoveryTarget(form.baseUrl, form.protocol);
  const validListing =
    listing &&
    (listing.mode === 'preview'
      ? listing.revision === catalog.revision
      : listing.revision >= catalog.revision)
      ? listing
      : null;
  const models = validListing?.models ?? (refreshSaved ? (configured?.models ?? null) : null);
  const stalePicks = [...selected].some(
    ([id, source]) => source === 'preview' && !validListing?.models.includes(id),
  );

  // A file save publishes one provider. Wait for that revision before retiring the
  // draft, and never follow a different provider that later reuses the same name.
  if (savedRevision !== null && catalog.revision >= savedRevision) {
    if (!form.id) {
      const created = catalog.connections.find(
        (c) => c.enabled && c.revision === savedRevision && c.name === form.name,
      );
      setProviderId(created?.id ?? '');
    }
    draft.discard();
    setSavedRevision(null);
  }

  function reconcileDraft() {
    invalidateListing();
    const savedChoices = refreshSaved
      ? [...selected].filter(([, source]) => source === 'saved')
      : [];
    if (savedChoices.length < selected.size)
      setSelectionReview('Review model selections against the current settings before saving.');
    draft.review({ selected: new Map(savedChoices) });
  }

  function clearKey() {
    if (password.current) password.current.value = '';
    setKeyMode('saved');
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
    draft.change({ selected: new Map(retained) });
  }
  function clearEditor() {
    setSelectionReview('');
    setSearch('');
    setRemoving(null);
    clearKey();
    invalidateListing();
  }
  function selectProvider(id: string) {
    setProviderId(id);
    draft.discard();
    clearEditor();
  }
  function finishSave() {
    setSavedRevision(draft.revision + 1);
    clearEditor();
  }
  async function confirmRemoval() {
    if (!removing || removalChanged || removalPending || busy) return;
    const confirmedReview = removing;
    setRemovalPending(true);
    try {
      // Never rebase a destructive review on background catalog updates. The server
      // compares this exact reviewed revision again inside its write transaction.
      const confirmed = await save(
        { kind: 'file', removeId: confirmedReview.id },
        confirmedReview.revision,
        () => {
          selectProvider('');
        },
      );
      if (confirmed) {
        selectProvider('');
        return;
      }
    } finally {
      setRemovalPending(false);
    }
    setRemoving({ ...confirmedReview, needsReview: true });
    refresh();
  }
  function changeDestination(next: ConnectionFields) {
    if (selected.size)
      setSelectionReview('Destination changed. Load and select models for this URL and protocol.');
    draft.change({ form: next, selected: new Map() });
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
    if (inFlight.current || busy || staleDraft || removing || unavailable) return;
    const apiKey = password.current?.value ?? '';
    const validation = validateConnection(apiKey);
    if (validation) {
      setError(validation);
      return;
    }
    const mode = canReuseKey && !apiKey && savedAuth === form.auth ? 'refresh' : 'preview';
    const expectedRevision = draft.revision;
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
        draft.advance(expectedRevision, result.revision);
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
            value={providerId}
            disabled={connectionLocked}
            onChange={(e) => {
              selectProvider(e.target.value);
            }}
          >
            <option value="">Add provider</option>
            {providerId && !current && (
              <option value={providerId} disabled>
                Saved provider unavailable
              </option>
            )}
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
        {unavailable && !draft.dirty ? (
          <p className="notice">
            {current
              ? 'Recovery disabled this provider. Remove it and add it again to review access.'
              : 'This provider is no longer saved.'}
          </p>
        ) : (
          <form
            key={form.id}
            className="agent-form"
            autoComplete="off"
            onSubmit={(e) => {
              e.preventDefault();
              if (busy || staleDraft || stalePicks || inFlight.current || removing || unavailable)
                return;
              const apiKey = password.current?.value ?? '';
              const validation = validateConnection(apiKey);
              if (validation) {
                setError(validation);
                return;
              }
              const preview = validListing?.mode === 'preview' ? validListing : undefined;
              const handle = preview?.previewReceipt
                ? {
                    previewReceipt: preview.previewReceipt,
                    ...(preview.draftId ? { draftId: preview.draftId } : {}),
                  }
                : {};
              const ticket = generation.current;
              void (async () => {
                const confirmed = await save(
                  {
                    ...form,
                    kind: 'file',
                    id: form.id || null,
                    ...(apiKey ? { apiKey } : {}),
                    ...handle,
                    allowedModels: [...selected.keys()],
                  },
                  draft.revision,
                  finishSave,
                );
                if (ticket !== generation.current) return;
                if (confirmed) finishSave();
                else if (preview?.previewReceipt) {
                  invalidateListing();
                  clearPicks('Load models again and review the preview before saving.', true);
                }
              })();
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
                    draft.change({ form: { ...form, name: e.target.value } });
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
            <HttpWarning baseUrl={form.baseUrl} />
            <div className="provider-row">
              <label className="field">
                API key
                {showSavedKey ? (
                  <input key="hint" type="text" disabled value={keyHint ?? '*****'} />
                ) : (
                  <input
                    key="credential"
                    ref={password}
                    type="password"
                    name="apiKey"
                    autoComplete="new-password"
                    maxLength={8192}
                    required={!canReuseKey}
                    disabled={connectionLocked}
                    onChange={(e) => {
                      setKeyMode(e.target.value ? 'typed' : 'replace');
                      clearPicks('API key changed. Load and select models for this key.');
                      invalidateListing();
                    }}
                  />
                )}
              </label>
              <label className="field">
                Authentication
                <select
                  name="auth"
                  value={form.auth}
                  disabled={connectionLocked}
                  onChange={(e) => {
                    draft.change({
                      form: {
                        ...form,
                        auth: e.target.value === 'bearer' ? 'bearer' : 'x-api-key',
                      },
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
              <div className="provider-actions">
                {showSavedKey && (
                  <button
                    className="btn btn-sm"
                    type="button"
                    disabled={connectionLocked}
                    onClick={() => {
                      setKeyMode('replace');
                    }}
                  >
                    Replace key
                  </button>
                )}
                <small>
                  {canReuseKey && !showSavedKey && 'Leave the key blank to keep the saved key. '}
                  Changing the URL or protocol clears the entered key and model selections.
                </small>
              </div>
            )}
            <div className="portable-discovery">
              <p>GET destination: {target ? <code>{target}</code> : 'Enter a valid base URL.'}</p>
              <div className="provider-actions">
                <button
                  className="btn btn-sm"
                  type="button"
                  disabled={busy || staleDraft || removing !== null || unavailable}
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
                const next = new Map(selected);
                if (checked)
                  next.set(model, validListing?.mode === 'preview' ? 'preview' : 'saved');
                else next.delete(model);
                draft.change({ selected: next });
              }}
            />
            {unavailable && (
              <p className="notice">
                This provider is no longer available. This draft cannot be saved.
              </p>
            )}
            {staleDraft && (
              <div className="notice" role="status">
                Saved settings changed. Review the latest settings without losing the provider
                fields.
                <button type="button" className="btn btn-sm" onClick={reconcileDraft}>
                  Review latest settings
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    selectProvider(providerId);
                  }}
                >
                  Discard provider draft
                </button>
              </div>
            )}
            {!staleDraft && stalePicks && (
              <p className="notice">Uncheck selections missing from this preview before saving.</p>
            )}
            {selectionReview && (
              <small className="notice" aria-live="polite">
                {selectionReview}
              </small>
            )}
            {!refreshSaved && (
              <small>
                Save applies only the checked model IDs. You can save without loading models. A
                later saved refresh checks the full catalog and updates model information.
              </small>
            )}
            <div className="provider-actions">
              <button
                className="btn btn-primary"
                type="submit"
                disabled={busy || staleDraft || stalePicks || removing !== null || unavailable}
              >
                Save provider
              </button>
            </div>
          </form>
        )}
        {removing ? (
          <div className="settings-confirm" role="region" aria-label="Provider removal review">
            <p>
              Remove {removing.name} and its key from config.yaml? This disables its agent bindings.
            </p>
            <p className="muted-note">
              Saved protocol: {protocolLabels[removing.savedProtocol]}. Saved destination origin:{' '}
              {removing.savedOrigin ?? 'unavailable'}. Destination revision:{' '}
              {removing.destinationRevision}.
              {removing.hasHiddenPath && ' The custom path is hidden.'}
            </p>
            <p className="muted-note">
              {removing.differsFromDraft
                ? 'The current saved destination differs from the open draft. Only the saved destination will be removed.'
                : 'This review applies to the current saved destination, not to an editor draft.'}
              {removing.hasHiddenPath &&
                ' To verify the hidden path, cancel and review the saved connection first.'}
            </p>
            {removalChanged && (
              <p role="status" className="muted-note">
                This removal is no longer current. Cancel and review the saved provider before
                confirming again. Your editor draft has not changed.
              </p>
            )}
            <div className="provider-actions">
              <button
                type="button"
                className="btn btn-danger"
                disabled={busy || removalChanged || removalPending}
                onClick={() => {
                  void confirmRemoval();
                }}
              >
                Confirm removal
              </button>
              <button
                type="button"
                className="btn"
                disabled={removalPending}
                onClick={() => {
                  setRemoving(null);
                }}
              >
                Cancel
              </button>
            </div>
          </div>
        ) : (
          current && (
            <div className="provider-actions settings-danger-row">
              <button
                type="button"
                className="btn btn-danger"
                disabled={busy}
                onClick={() => {
                  setRemoving({
                    id: current.id,
                    name: current.name,
                    revision: catalog.revision,
                    connectionRevision: current.revision,
                    destinationRevision: current.destinationRevision,
                    savedProtocol: current.protocol,
                    ...reviewedEndpoint(current.baseUrl),
                    differsFromDraft:
                      current.baseUrl !== form.baseUrl || current.protocol !== form.protocol,
                    needsReview: false,
                  });
                }}
              >
                Remove provider
              </button>
            </div>
          )
        )}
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
function HttpWarning({ baseUrl }: { baseUrl: string }) {
  if (!/^http:\/\//iu.test(baseUrl)) return null;
  return (
    <p className="notice portable-http-warning">
      HTTP sends API keys, prompts and responses in cleartext. Use HTTPS unless you trust the entire
      network path.
    </p>
  );
}

function Automation({
  catalog,
  save,
  agent,
  protocolAvailability,
  inventoryFailed = false,
}: Props & { agent: Agent }) {
  const b = catalog.bindings.find((item) => item.agentId === agent.id);
  const savedEffort: Effort | null = b?.effort ?? null;
  const draft = useCatalogDraft(
    {
      id: b?.connectionId ?? '',
      model: b?.model ?? '',
      effort: savedEffort,
      effortHarness: b?.harness ?? null,
      turns: String(b?.maxTurns ?? 10),
      seconds: String(b?.seconds ?? 300),
    },
    catalog.revision,
  );
  const { id, model, turns, seconds } = draft.value;
  const connection = catalog.connections.find((c) => c.id === id && c.enabled);
  const config = connection ? catalog.configured?.find((c) => c.id === id) : undefined;
  const harness =
    connection?.protocol === 'messages'
      ? 'claude'
      : connection?.protocol === 'responses'
        ? 'codex'
        : b && id === b.connectionId
          ? b.harness
          : null;
  // A saved provider can change protocol without changing its connection ID.
  const effort =
    connection && draft.value.effortHarness === harness
      ? (Levels[connection.provider].find((level) => level === draft.value.effort) ?? null)
      : null;
  const models =
    config?.eligibleModels ??
    config?.allowedModels.filter((m) => !config.models || config.models.includes(m)) ??
    [];
  const support = catalog.capabilities.find(
    (c) =>
      c.connectionId === id &&
      c.destinationRevision === connection?.destinationRevision &&
      c.model === model,
  );
  const stale = draft.stale;
  return (
    <form
      className="agent-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (stale || !models.includes(model)) return;
        void (async () => {
          if (
            await save(
              {
                kind: 'direct',
                agentId: agent.id,
                connectionId: id,
                model,
                effort,
                maxTurns: Number(turns),
                seconds: Number(seconds),
              },
              draft.revision,
            )
          )
            draft.discard();
        })();
      }}
    >
      <div className="provider-row">
        <label className="field">
          Provider
          <select
            required
            value={id}
            onChange={(e) => {
              draft.change({ id: e.target.value, model: '', effort: null });
            }}
          >
            <option value="">Choose provider</option>
            {id && !connection && (
              <option value={id} disabled>
                Saved provider unavailable
              </option>
            )}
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
              draft.change({ model: e.target.value, effort: null });
            }}
          >
            <option value="">Choose allowed model</option>
            {model && !models.includes(model) && (
              <option value={model} disabled>
                {model} · Unavailable
              </option>
            )}
            {models.map((m) => (
              <option key={m}>{m}</option>
            ))}
          </select>
        </label>
      </div>
      {connection && <HttpWarning baseUrl={connection.baseUrl} />}
      <ThinkingLevel
        provider={connection?.provider}
        selection={{
          agentId: agent.id,
          connectionId: id,
          model,
          effort,
          expectedRevision: draft.revision,
        }}
        disabled={stale || !models.includes(model) || catalog.paused}
        onChange={(effort) => {
          draft.change({ effort, effortHarness: harness });
        }}
      />
      {model && <small>{supportLabel(support)}</small>}
      <div className="provider-row">
        <label className="field">
          Maximum turns
          <input
            name="turns"
            required
            type="number"
            min="1"
            max="10000"
            value={turns}
            onChange={(e) => {
              draft.change({ turns: e.target.value });
            }}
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
            value={seconds}
            onChange={(e) => {
              draft.change({ seconds: e.target.value });
            }}
          />
        </label>
      </div>
      {b?.enabled === false && b.reason && (
        <p className="notice" role="status">
          {b.reason === 'automation-off' ? 'Automation off.' : explainPortable(b.reason)}
        </p>
      )}
      {harness && (
        <p className="muted-note">
          {agent.managerId === null &&
            'Root chat and scheduled tasks run on the Hive server without a runner. For native ticket work only · '}
          {runnerDescription(harness, protocolAvailability, inventoryFailed)}
        </p>
      )}
      <p className="muted-note">
        Save enables this model for automation. Set spending limits with your provider; Hive limits
        turns and time. Saving does not approve native runtime access or bypass the start mode.
      </p>
      {stale && (
        <div role="status" className="notice">
          Saved settings changed. Review provider, model and limits before saving this draft.
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              draft.review({ effort, effortHarness: harness });
            }}
          >
            Use latest settings revision
          </button>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              draft.discard();
            }}
          >
            Discard automation draft
          </button>
        </div>
      )}
      <div className="provider-actions">
        <button className="btn btn-primary" disabled={stale || !models.includes(model)}>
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

function supportLabel(support: Catalog['capabilities'][number] | undefined) {
  if (support?.source === 'provider' || support?.verified)
    return 'Recorded model support · ' + (support.levels.join(', ') || 'No levels listed');
  if (support?.source === 'known-model')
    return 'Inferred from the model ID · ' + (support.levels.join(', ') || 'No levels listed');
  return 'Thinking levels are unverified for this model.';
}
