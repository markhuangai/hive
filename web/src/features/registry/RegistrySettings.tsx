import { useState } from 'react';
import { useControls } from '../../live/controls';
import { ControlFeedback } from '../../live/ControlFeedback';
import { useOwnerRead } from '../../live/ownerControls';
import { OAuth, Registry, revokeClient, type Connection, type Save } from '../../live/registry';
import type { AgentId } from '../agents/agent';
import type { CompanyId } from '../organization/company';
import { EnvironmentSecrets } from './EnvironmentSecrets';
import { AgentEnvironment } from './AgentEnvironment';
import { ToolList } from './ToolList';
import { ConnectionForm } from './ConnectionForm';
import './registry.css';

function ConnectionTools({
  registry,
  connection,
  save,
  edit,
}: {
  registry: Registry;
  connection: Connection;
  save: Save;
  edit: () => void;
}) {
  const [preview, setPreview] = useState<string | null>();
  const { enabled, id, name, url, tools, stale } = connection;
  const affected = registry.profiles
    .filter((profile) =>
      profile.connections.some(
        (grant) =>
          grant.id === id &&
          preview !== undefined &&
          (preview === null || !grant.excluded.includes(preview)),
      ),
    )
    .map((profile) => profile.agentId)
    .sort();
  const confirmation = preview !== undefined && !stale && (
    <div className="notice" role="group" aria-label="Access preview">
      {affected.length ? (
        <>
          <p>
            {preview === null
              ? 'These agents have grants for this connection. Enabled tools will be available on their next attempt, subject to exclusions.'
              : 'These agents will inherit ' +
                preview +
                ' on their next attempt when this connection is active.'}
          </p>
          <ul>
            {affected.map((agent) => (
              <li key={agent}>
                {registry.agents.find((item) => item.id === agent)?.name ?? agent}
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p>No existing agent will gain access.</p>
      )}
      <p>Saved agent exclusions will stay in place.</p>
      <div className="provider-actions">
        <button
          type="button"
          className="btn btn-primary"
          onClick={() =>
            void save(
              preview === null
                ? { action: 'enable', id, enabled: true, affected }
                : { action: 'tool', id, tool: preview, enabled: true, affected },
            )
          }
        >
          Confirm enable
        </button>
        <button
          type="button"
          className="btn"
          onClick={() => {
            setPreview(undefined);
          }}
        >
          Cancel
        </button>
      </div>
    </div>
  );
  return (
    <section className="settings-subsection" aria-label={name}>
      <div className="registry-row">
        <h3>{name}</h3>
        <span className={enabled && !stale ? 'chip chip-live' : 'chip'}>
          {stale ? 'Paused' : enabled ? 'Enabled' : 'Disabled'}
        </span>
      </div>
      <code>{url}</code>
      {stale && (
        <p role="alert" className="failure">
          Refresh failed. Search and calls are paused. This is the last complete list. Retry to
          restore access.
        </p>
      )}
      <div className="provider-actions">
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => void save({ action: 'refresh', id })}
        >
          {stale ? 'Retry' : 'Refresh tools'}
        </button>
        <button type="button" className="btn btn-sm" onClick={edit}>
          Edit {name}
        </button>
        <button
          type="button"
          className="btn btn-sm"
          disabled={!enabled && stale}
          onClick={() => {
            if (enabled) void save({ action: 'enable', id, enabled: false, affected: [] });
            else setPreview(null);
          }}
        >
          {enabled ? 'Disable connection' : 'Enable connection'}
        </button>
      </div>
      {preview === null && confirmation}
      <small>
        {tools.filter((tool) => tool.enabled).length} of {tools.length} tools enabled
      </small>
      <ToolList tools={tools}>
        {(tool) => (
          <>
            <div className="registry-row">
              <code>{tool.name}</code>
              <button
                type="button"
                className="btn btn-sm"
                disabled={stale}
                aria-label={(tool.enabled ? 'Disable ' : 'Enable ') + tool.name}
                onClick={() => {
                  if (tool.enabled)
                    void save({
                      action: 'tool',
                      id,
                      tool: tool.name,
                      enabled: false,
                      affected: [],
                    });
                  else setPreview(tool.name);
                }}
              >
                {tool.enabled ? 'Disable' : 'Enable'}
              </button>
            </div>
            {preview === tool.name && confirmation}
          </>
        )}
      </ToolList>
    </section>
  );
}

function OwnerSettings({ registry, save }: { registry: Registry; save: Save }) {
  const [editing, edit] = useState<Connection | 'new'>();
  const oauth = useOwnerRead('/api/oauth', OAuth, false);
  const [revoking, setRevoking] = useState(false);
  const [error, setError] = useState(false);
  async function revoke(id: string) {
    setError(false);
    setRevoking(true);
    try {
      await revokeClient(id);
    } catch {
      setError(true);
    } finally {
      setRevoking(false);
      oauth.refresh();
    }
  }
  return (
    <>
      <section className="settings-section" aria-label="MCP connections">
        <div className="settings-aside">
          <h2>MCP connections</h2>
          <p className="muted-note">
            Connect external servers for managed agents. Hive keeps credentials on the server. New,
            changed and returning tools stay off after a refresh until you enable them.
          </p>
        </div>
        <div className="settings-panel">
          {editing ? (
            <ConnectionForm
              save={save}
              revision={registry.revision}
              callback={oauth.data?.callbackUrl}
              loopbackAvailable={oauth.data?.loopbackAvailable ?? false}
              oauthFailed={oauth.failed}
              connection={editing === 'new' ? undefined : editing}
              cancel={() => {
                edit(undefined);
              }}
            />
          ) : (
            <>
              <div className="provider-actions">
                <button
                  className="btn"
                  type="button"
                  onClick={() => {
                    edit('new');
                  }}
                >
                  Add connection
                </button>
              </div>
              {registry.connections.map((connection) => (
                <ConnectionTools
                  registry={registry}
                  connection={connection}
                  save={save}
                  key={connection.id}
                  edit={() => {
                    edit(connection);
                  }}
                />
              ))}
            </>
          )}
        </div>
      </section>
      <EnvironmentSecrets registry={registry} save={save} />
      <section className="settings-section" aria-label="Personal Codex access">
        <div className="settings-aside">
          <h2>Personal Codex access</h2>
          <p className="muted-note">
            Existing owner credentials and personal Codex authorizations can configure providers,
            grant external tools, edit setup scripts and assign stored secrets. Scripts can disclose
            assigned secrets. Only managed agents can call the external tools.
          </p>
        </div>
        <div className="settings-panel">
          <label className="field">
            Hive MCP URL
            <input readOnly value={location.origin + '/mcp'} />
          </label>
          <div className="provider-actions">
            <button className="btn btn-sm" type="button" onClick={oauth.refresh}>
              Refresh OAuth settings
            </button>
          </div>
          {oauth.failed && (
            <p className="failure" role="alert">
              Could not load OAuth settings.
            </p>
          )}
          {error && (
            <p className="failure" role="alert">
              Revocation unconfirmed. Check the current authorizations.
            </p>
          )}
          {oauth.data?.codexAvailable === false ? (
            <p className="muted-note">
              {oauth.data.loopbackAvailable
                ? 'OAuth requires a configured HTTPS address or a local Hive URL.'
                : 'OAuth requires the configured HTTPS address.'}{' '}
              You can use a Hive bearer credential at this MCP URL.
            </p>
          ) : (
            oauth.data?.clients.length === 0 && (
              <p className="muted-note">No personal Codex authorizations.</p>
            )
          )}
          {oauth.data?.clients.map((client) => (
            <div key={client.id} className="registry-row">
              <span>
                Authorized {new Date(client.createdAt * 1000).toLocaleString()} ·{' '}
                <code>{client.id}</code>
              </span>
              <button
                type="button"
                className="btn btn-sm btn-danger"
                disabled={revoking}
                onClick={() => void revoke(client.id)}
              >
                Revoke Codex access
              </button>
            </div>
          ))}
        </div>
      </section>
    </>
  );
}

export function RegistrySettings({
  companyId,
  agentId,
  paused,
}: {
  companyId: CompanyId;
  agentId?: AgentId;
  paused: boolean;
}) {
  const controls = useControls(companyId, '/api/registry', Registry, '', { keepData: true });
  const registry = controls.data;
  const save: Save = (change, onRecovered) =>
    registry ? controls.save(() => change, registry.revision, onRecovered) : Promise.resolve(false);
  const feedback = <ControlFeedback controls={controls} label="registry" />;
  const disabled = controls.locked || paused;
  if (agentId)
    return (
      <section className="settings-section registry" aria-label="Agent environment">
        <div className="settings-aside">
          <h2>Agent environment</h2>
          <p className="muted-note">
            Each attempt starts with a fresh workspace and home. Configure tool access, secrets and
            setup here.
          </p>
          {feedback}
        </div>
        <fieldset className="settings-fieldset" disabled={disabled}>
          <div className="settings-panel">
            {registry && (
              <AgentEnvironment key={agentId} registry={registry} agentId={agentId} save={save} />
            )}
          </div>
        </fieldset>
      </section>
    );
  return (
    <div className="registry">
      {feedback}
      <fieldset className="settings-fieldset" disabled={disabled}>
        {registry && <OwnerSettings registry={registry} key={registry.revision} save={save} />}
      </fieldset>
    </div>
  );
}
