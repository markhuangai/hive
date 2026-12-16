import { useEffect, useRef, useState, type SubmitEvent } from 'react';
import { z } from 'zod';
import type { Agent, AgentId } from '../agents/agent';
import { PortableSettings } from './PortableSettings';
import { ModelSettings } from './ModelSettings';
import { ProviderForm } from '../agents/ProviderForm';
import type { Organization } from './reporting';
import { ControlFeedback } from '../../live/ControlFeedback';
import { useControls, explain } from '../../live/controls';
import {
  approved,
  canEncrypt,
  CatalogSchema,
  Destination,
  encodeChange,
  Protocol,
  type Catalog,
  type Connection,
  type ProviderKey,
  type SaveProvider,
} from '../../live/providers';

type EditorProps = { catalog: Catalog; save: SaveProvider };

function KeyFields({
  rotation = false,
  environment = false,
}: {
  rotation?: boolean;
  environment?: boolean;
}) {
  const secret = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const field = secret.current;
    if (!field) return;
    const form = field.form;
    const clear = () => {
      field.value = '';
    };
    form?.addEventListener('invalid', clear, true);
    window.addEventListener('pagehide', clear);
    return () => {
      clear();
      form?.removeEventListener('invalid', clear, true);
      window.removeEventListener('pagehide', clear);
    };
  }, []);
  return (
    <>
      {!rotation && (
        <label className="field">
          {environment ? 'Session secret name' : 'Key name'}
          <input required name="keyName" autoComplete="off" />
        </label>
      )}
      <label className="field">
        {environment ? 'Session secret value' : 'Provider key value'}
        <input
          ref={secret}
          type="password"
          name="secret"
          required
          autoComplete="off"
          spellCheck={false}
          maxLength={8192}
        />
      </label>
      <small>
        The browser encrypts this value before sending it to Hive. You cannot view it again.
      </small>
    </>
  );
}

function readKey(
  form: HTMLFormElement,
  privateOwner: AgentId | null,
  previous?: Pick<ProviderKey, 'id' | 'name' | 'version'>,
) {
  const input = form.querySelector<HTMLInputElement>('input[name="secret"]');
  if (!input) throw new Error('Missing provider key field');
  const value = input.value;
  input.value = '';
  return {
    id: previous?.id ?? crypto.randomUUID(),
    name: previous?.name ?? z.string().trim().parse(new FormData(form).get('keyName')),
    privateOwner,
    version: (previous?.version ?? 0) + 1,
    value,
  };
}

function ConnectionForm({
  catalog,
  save,
  connection,
  onClose,
}: EditorProps & { connection: Connection | null; onClose: () => void }) {
  const [shared, setShared] = useState(connection?.sharedKeyId ?? '');
  const [protocol, setProtocol] = useState(connection?.protocol ?? 'messages');
  const [base, setBase] = useState(connection?.baseUrl ?? 'https://api.anthropic.com');
  const provider = protocol === 'messages' ? 'claude' : 'openai';
  const suffix =
    protocol === 'messages'
      ? '/v1/messages'
      : protocol === 'responses'
        ? '/responses'
        : '/chat/completions';
  const [invalid, setInvalid] = useState(false);
  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const key = shared === 'new' ? readKey(form, null) : null;
    const fields = new FormData(form);
    const url = Destination.safeParse(fields.get('url'));
    setInvalid(!url.success);
    if (!url.success) return;
    void save({
      kind: 'connection',
      id: connection?.id ?? crypto.randomUUID(),
      name: z.string().trim().parse(fields.get('name')),
      provider,
      protocol,
      baseUrl: url.data,
      enabled: fields.has('enabled'),
      sharedKeyId: key?.id ?? (shared || null),
      ...(key ? { key } : {}),
    });
  }
  return (
    <form className="agent-form" onSubmit={submit} autoComplete="off">
      <div className="provider-row">
        <label className="field">
          Connection name
          <input required name="name" defaultValue={connection?.name} />
        </label>
        <label className="field">
          API protocol
          <select
            value={protocol}
            onChange={(event) => {
              const next = Protocol.parse(event.target.value);
              if (
                !connection &&
                (base === 'https://api.anthropic.com' || base === 'https://api.openai.com/v1')
              )
                setBase(
                  next === 'messages' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1',
                );
              setProtocol(next);
            }}
          >
            <option value="messages">Anthropic Messages · Claude Code</option>
            <option value="responses">OpenAI Responses · Codex</option>
            {connection?.protocol === 'chat_completions' && (
              <option value="chat_completions">Chat Completions · Inactive</option>
            )}
          </select>
        </label>
      </div>
      <label className="field">
        Base URL
        <input
          required
          name="url"
          aria-invalid={invalid}
          value={base}
          onChange={(event) => {
            setBase(event.target.value);
          }}
        />
      </label>
      {invalid && (
        <p className="field-error" role="alert">
          {explain('invalid-url')}
        </p>
      )}
      {Destination.safeParse(base).success && (
        <small>
          Requests go to <code>{base.replace(/\/$/u, '') + suffix}</code>
        </small>
      )}
      {connection && (
        <small>
          Changing the type or URL requires fresh destination approval and model settings.
        </small>
      )}
      <label className="field">
        Shared key
        <select
          value={shared}
          onChange={(event) => {
            setShared(event.target.value);
          }}
        >
          <option value="">No shared key</option>
          {catalog.keys
            .filter((key) => !key.privateOwner && (!key.revoked || key.id === shared))
            .map((key) => (
              <option key={key.id} value={key.id} disabled={key.revoked}>
                {key.name}
                {key.revoked ? ' · Revoked' : ''}
              </option>
            ))}
          <option value="new" disabled={!canEncrypt(catalog)}>
            New organization key
          </option>
        </select>
      </label>
      {shared === 'new' && <KeyFields />}
      <small>
        Choose named agents and approve the exact destination separately. Saved agents keep their
        selected key.
      </small>
      <label className="checkbox-field">
        <input type="checkbox" name="enabled" defaultChecked={connection?.enabled ?? true} />
        <span>Enabled</span>
      </label>
      <div className="provider-actions">
        <button className="btn btn-primary">Save connection</button>
        <button type="button" className="btn" onClick={onClose}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function Connections({ catalog, save }: EditorProps) {
  const [editing, setEditing] = useState<Connection | null>();
  return (
    <section className="settings-section" aria-label="Connections">
      <div className="settings-aside">
        <h2>Connections</h2>
        <p className="muted-note">Provider endpoints available to agent automation.</p>
        <div className="provider-actions">
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => {
              setEditing(null);
            }}
          >
            New connection
          </button>
        </div>
      </div>
      <div className="settings-panel">
        {editing !== undefined && (
          <ConnectionForm
            key={editing?.id ?? 'new'}
            connection={editing}
            catalog={catalog}
            save={save}
            onClose={() => {
              setEditing(undefined);
            }}
          />
        )}
        {!catalog.connections.length && editing === undefined && (
          <p className="empty-slot">No connections saved.</p>
        )}
        {catalog.connections.map((connection) => {
          const key = catalog.keys.find((key) => key.id === connection.sharedKeyId);
          return (
            <article key={connection.id} className="agent-work-panel">
              <div className="agent-work-heading">
                <h3>{connection.name}</h3>
                <span className={connection.enabled ? 'chip chip-live' : 'chip'}>
                  {connection.enabled ? 'Enabled' : 'Disabled'}
                </span>
              </div>
              <p className="muted-note">
                {connection.protocol === 'messages'
                  ? 'Anthropic Messages'
                  : connection.protocol === 'responses'
                    ? 'OpenAI Responses'
                    : 'Chat Completions · Inactive, change the protocol to enable automation'}{' '}
                · <code>{connection.baseUrl}</code>
              </p>
              <p className="muted-note">
                {key
                  ? 'Shared key · ' + key.name + (key.revoked ? ' · Revoked' : '')
                  : 'No shared key'}
              </p>
              <div className="provider-actions">
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    setEditing(connection);
                  }}
                >
                  Edit {connection.name}
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    void save({ kind: 'remove', id: connection.id });
                  }}
                >
                  Remove {connection.name}
                </button>
              </div>
              <ModelSettings connection={connection} catalog={catalog} save={save} />
            </article>
          );
        })}
      </div>
    </section>
  );
}

function KeyInventory({
  catalog,
  save,
  agents,
  privateOwner,
}: EditorProps & { agents: Agent[]; privateOwner: AgentId | null }) {
  const [editing, setEditing] = useState<ProviderKey | null>();
  const keys = catalog.keys.filter((key) => key.privateOwner === privateOwner);
  const title = privateOwner ? 'Private keys' : 'Organization keys';
  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    void save({
      kind: 'key',
      key: readKey(event.currentTarget, privateOwner, editing ?? undefined),
    });
  }
  const addButton = (
    <button
      type="button"
      className="btn btn-sm"
      disabled={!canEncrypt(catalog)}
      onClick={() => {
        setEditing(null);
      }}
    >
      {privateOwner ? 'Add private key' : 'Add organization key'}
    </button>
  );
  const content = (
    <>
      {editing !== undefined && (
        <form
          className="agent-form"
          key={editing?.id ?? 'new'}
          onSubmit={submit}
          autoComplete="off"
        >
          {editing && <strong>Rotate {editing.name}</strong>}
          <KeyFields rotation={!!editing} />
          <div className="provider-actions">
            <button className="btn btn-primary">Save key</button>
            <button
              type="button"
              className="btn"
              onClick={() => {
                setEditing(undefined);
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      )}
      {keys.length === 0 && editing === undefined && (
        <p className="muted-note">No keys saved yet.</p>
      )}
      {keys.map((key) => (
        <article className="agent-work-panel" key={key.id} aria-label={key.name}>
          <h3>
            {key.name} · Version {key.version}
            {key.revoked ? ' · Revoked' : ''}
          </h3>
          {!key.revoked && (
            <>
              <h4 className="detail-subheading">Destinations</h4>
              {!catalog.connections.length && (
                <p className="muted-note">Save a connection before approval.</p>
              )}
              {catalog.connections.map((connection) => (
                <div key={connection.id} className="provider-actions">
                  <strong>{connection.name}</strong>
                  <code>{connection.baseUrl}</code>
                  {approved(key, connection) ? (
                    <span className="chip chip-live">Approved</span>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={!connection.enabled}
                      onClick={() => {
                        void save({
                          kind: 'approve',
                          id: key.id,
                          connectionId: connection.id,
                          destinationRevision: connection.destinationRevision,
                        });
                      }}
                    >
                      Approve {connection.name}
                    </button>
                  )}
                </div>
              ))}
              {!privateOwner && (
                <>
                  <h4 className="detail-subheading">Agent grants</h4>
                  <div className="provider-actions">
                    {agents.map((agent) => {
                      const granted = key.grants.includes(agent.id);
                      const distinctName = agents.some(
                        (other) => agent.id !== other.id && agent.name === other.name,
                      )
                        ? agent.name + ' · ' + agent.id
                        : agent.name;
                      return (
                        <button
                          type="button"
                          key={agent.id}
                          className="btn btn-sm"
                          onClick={() => {
                            void save({
                              kind: 'grant',
                              id: key.id,
                              agentId: agent.id,
                              grant: !granted,
                            });
                          }}
                        >
                          {granted ? 'Remove grant for ' : 'Grant '}
                          {distinctName}
                        </button>
                      );
                    })}
                  </div>
                </>
              )}
              <div className="provider-actions">
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={!canEncrypt(catalog)}
                  onClick={() => {
                    setEditing(key);
                  }}
                >
                  Rotate {key.name}
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    void save({ kind: 'revoke', id: key.id });
                  }}
                >
                  Revoke {key.name}
                </button>
              </div>
            </>
          )}
        </article>
      ))}
    </>
  );
  if (privateOwner) {
    return (
      <section className="settings-subsection" aria-label={title}>
        <div className="agent-work-heading">
          <h2>{title}</h2>
          {addButton}
        </div>
        <small>Only this agent can use a private key.</small>
        {content}
      </section>
    );
  }
  return (
    <section className="settings-section" aria-label={title}>
      <div className="settings-aside">
        <h2>{title}</h2>
        <p className="muted-note">New keys have no grants. Grant access to each agent by name.</p>
        <div className="provider-actions">{addButton}</div>
      </div>
      <div className="settings-panel">{content}</div>
    </section>
  );
}

function SessionSecrets({ catalog, save, agent }: EditorProps & { agent: Agent | undefined }) {
  const secrets = catalog.environment ?? [];
  const [rotation, setRotation] = useState<(typeof secrets)[number]>();
  const runners = catalog.enrolled ?? [];
  const grants = catalog.environmentGrants?.filter((item) => item.agentId === agent?.id) ?? [];
  const body = agent ? (
    <>
      {grants.map((item) => (
        <div className="provider-actions" key={item.variable}>
          <span>
            {item.variable} · {secrets.find((s) => s.id === item.id)?.name} ·{' '}
            {runners.find((r) => r.id === item.runnerId)?.name ?? 'Revoked runner'}
          </span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void save({ ...item, kind: 'environmentGrant', grant: false })}
          >
            Remove {item.variable}
          </button>
        </div>
      ))}
      {secrets.length && runners.length ? (
        <form
          className="agent-form"
          onSubmit={(event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            void save({
              kind: 'environmentGrant',
              grant: true,
              agentId: agent.id,
              id: z.string().parse(data.get('secretId')),
              runnerId: z.string().parse(data.get('runnerId')),
              variable: z.string().parse(data.get('variable')),
            });
          }}
        >
          <div className="provider-row">
            <label className="field">
              Session secret
              <select required name="secretId" defaultValue="">
                <option value="">Select secret</option>
                {secrets.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              Authorized runner
              <select required name="runnerId" defaultValue={grants[0]?.runnerId ?? ''}>
                <option value="">Select runner</option>
                {runners.map((item) => (
                  <option
                    key={item.id}
                    value={item.id}
                    disabled={!!grants.length && grants[0]?.runnerId !== item.id}
                  >
                    {item.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <label className="field">
            Variable name
            <input
              required
              name="variable"
              maxLength={64}
              placeholder="PROJECT_TOKEN"
              pattern="[A-Z][A-Z0-9_]*_(TOKEN|SECRET|PASSWORD|API_KEY|ACCESS_KEY_ID|SECRET_ACCESS_KEY)"
            />
          </label>
          <small>
            All grants for this agent must use one runner. Use an uppercase name such as
            PROJECT_TOKEN. Runtime and provider variables are reserved.
          </small>
          <div className="provider-actions">
            <button className="btn btn-primary">Grant session access</button>
          </div>
        </form>
      ) : (
        <p className="muted-note">Add a secret and enroll a runner in Settings to grant access.</p>
      )}
    </>
  ) : (
    <>
      <form
        className="agent-form"
        key={rotation?.id ?? 'new'}
        autoComplete="off"
        onSubmit={(event) => {
          event.preventDefault();
          if (!canEncrypt(catalog)) return;
          void save({ kind: 'environment', key: readKey(event.currentTarget, null, rotation) });
        }}
      >
        {rotation && <strong>Rotate {rotation.name}</strong>}
        {canEncrypt(catalog) && <KeyFields environment rotation={!!rotation} />}
        <div className="provider-actions">
          <button className="btn btn-primary" disabled={!canEncrypt(catalog)}>
            Save session secret
          </button>
          {rotation && (
            <button
              type="button"
              className="btn"
              onClick={() => {
                setRotation(undefined);
              }}
            >
              Cancel
            </button>
          )}
        </div>
      </form>
      {secrets.map((item) => (
        <div key={item.id} className="provider-actions">
          <span>
            {item.name} · Version {item.version}
          </span>
          <button
            className="btn btn-sm"
            type="button"
            onClick={() => {
              setRotation(item);
            }}
          >
            Rotate {item.name}
          </button>
          <button
            className="btn btn-sm"
            type="button"
            onClick={() => void save({ kind: 'environmentRevoke', id: item.id })}
          >
            Revoke {item.name}
          </button>
        </div>
      ))}
    </>
  );
  if (agent) {
    return (
      <section className="settings-subsection" aria-label="Session secrets">
        <h2>Session secrets</h2>
        <p className="muted-note">
          Only grant non-provider secrets. The agent, its shell and all child processes can read
          these values and send them over the network. Revoking access cannot recall a disclosed
          value.
        </p>
        {body}
      </section>
    );
  }
  return (
    <section className="settings-section" aria-label="Session secrets">
      <div className="settings-aside">
        <h2>Session secrets</h2>
        <p className="muted-note">
          Only grant non-provider secrets. The agent, its shell and all child processes can read
          these values and send them over the network. Revoking access cannot recall a disclosed
          value.
        </p>
      </div>
      <div className="settings-panel">{body}</div>
    </section>
  );
}

export function ProviderSettings({
  organization,
  agent,
}: {
  organization: Organization;
  agent?: Agent;
}) {
  const controls = useControls(organization.companyId, '/api/providers', CatalogSchema);
  const catalog = controls.data;
  const revision = useRef(catalog?.revision);
  useEffect(() => {
    revision.current = catalog?.revision;
    function advance(event: Event) {
      if (!(event instanceof CustomEvent) || revision.current === undefined) return;
      // Skip only the known runtime write. A gap can include another tab's settings change.
      const next = z
        .object({ companyId: z.literal(organization.companyId), revision: z.int() })
        .safeParse(event.detail);
      if (next.success && next.data.revision === revision.current + 1) revision.current++;
    }
    window.addEventListener('hive:runtime-confirmed', advance);
    return () => {
      window.removeEventListener('hive:runtime-confirmed', advance);
    };
  }, [catalog?.revision, organization.companyId]);
  const save: SaveProvider = async (change) => {
    if (!catalog || revision.current === undefined) return false;
    return controls.save((operation) => encodeChange(catalog, change, operation), revision.current);
  };
  const body = (
    <>
      {!catalog && !controls.error && <p className="muted-note">Loading settings…</p>}
      {catalog?.portable && catalog.companyId === organization.companyId && (
        <fieldset
          className="settings-fieldset"
          key={
            agent
              ? catalog.revision
              : JSON.stringify(catalog.connections.map((c) => [c.id, c.revision]))
          }
          disabled={controls.locked || catalog.paused}
        >
          {catalog.paused && <p className="notice">{explain('paused')}</p>}
          <PortableSettings
            catalog={catalog}
            agent={agent}
            save={save}
            refresh={controls.refresh}
          />
        </fieldset>
      )}
      {catalog && !catalog.portable && catalog.companyId === organization.companyId && (
        <>
          <div className="settings-status-bar">
            <span className={catalog.runnerAvailable ? 'chip chip-live' : 'chip'}>
              Host relay · {catalog.runnerAvailable ? 'Online' : 'Offline'}
            </span>
            {catalog.paused && <p className="notice">{explain('paused')}</p>}
            {!canEncrypt(catalog) && (
              <p className="muted-note">
                Adding or rotating keys requires HTTPS or localhost and a verified runner recovery
                key.
              </p>
            )}
          </div>
          <fieldset className="settings-fieldset" key={catalog.revision} disabled={controls.locked}>
            {agent ? (
              <ProviderForm agent={agent} catalog={catalog} save={save} />
            ) : (
              <Connections catalog={catalog} save={save} />
            )}
            <SessionSecrets agent={agent} catalog={catalog} save={save} />
            <KeyInventory
              catalog={catalog}
              save={save}
              agents={organization.agents}
              privateOwner={agent?.id ?? null}
            />
          </fieldset>
        </>
      )}
    </>
  );
  if (agent) {
    return (
      <section className="provider-area settings-section" aria-label="Provider settings">
        <div className="settings-aside">
          <h2>Provider settings</h2>
          <p className="muted-note">Model binding, limits, secrets, and private keys.</p>
          <ControlFeedback controls={controls} label="settings" />
        </div>
        <div className="settings-panel">{body}</div>
      </section>
    );
  }
  return (
    <section className="settings-page" aria-label="Settings">
      <header className="sheet-header">
        <div>
          <h1>Settings</h1>
          <span className="org-kind">Providers, keys, and worker status</span>
        </div>
        <ControlFeedback controls={controls} label="settings" />
      </header>
      {body}
    </section>
  );
}
