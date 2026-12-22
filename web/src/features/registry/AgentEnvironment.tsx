import type { AgentId } from '../agents/agent';
import type { Profile, Registry, Save } from '../../live/registry';
import { useCatalogDraft } from '../organization/useCatalogDraft';
import { LockedTool, ToolList } from './ToolList';

function toggle<T>(entries: T[], item: T) {
  return entries.includes(item) ? entries.filter((value) => value !== item) : [...entries, item];
}

export function AgentEnvironment({
  agentId,
  registry,
  save,
}: {
  agentId: AgentId;
  registry: Registry;
  save: Save;
}) {
  const draft = useCatalogDraft<Profile & { detached?: Profile['connections'] }>(
    registry.profiles.find((p) => p.agentId === agentId) ?? {
      agentId,
      bindings: [],
      connections: [],
      setup: '',
      installers: [],
    },
    registry.revision,
  );
  const { detached = [], ...profile } = draft.value;
  const { connections, bindings, installers, setup } = profile;
  const available = registry.secrets.filter((secret) => !secret.revoked);
  const blocked = bindings.some((item) => !available.some((secret) => secret.id === item.secretId));
  return (
    <form
      className="agent-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (draft.dirty && !draft.stale && !blocked)
          void save({ action: 'profile', profile }, () => {
            draft.discard();
          }).then((saved) => {
            if (saved) draft.discard();
          });
      }}
    >
      <h3>MCP connections</h3>
      <p className="muted-note">
        Select a connection to share its enabled tools. Clear individual tools to keep them excluded
        when permissions change.
      </p>
      {!registry.connections.length && (
        <p className="muted-note">Add an MCP connection in Settings first.</p>
      )}
      {registry.connections.map((connection) => {
        const grant = connections.find((entry) => entry.id === connection.id);
        const rest = connections.filter((entry) => entry.id !== connection.id);
        return (
          <div key={connection.id} className="registry-connection">
            <label className="checkbox-field">
              <input
                type="checkbox"
                checked={!!grant}
                onChange={() => {
                  const prior = detached.find((entry) => entry.id === connection.id);
                  draft.change({
                    connections: grant
                      ? rest
                      : [...rest, prior ?? { id: connection.id, excluded: [] }],
                    detached: grant
                      ? [...detached, grant]
                      : detached.filter((entry) => entry !== prior),
                  });
                }}
              />
              {connection.name}
            </label>
            {(!connection.enabled || connection.stale) && (
              <span className="chip">
                {connection.stale ? 'Paused · Retry in Settings' : 'Disabled in Settings'}
              </span>
            )}
            {grant && (
              <ToolList tools={connection.tools}>
                {(tool) =>
                  tool.enabled ? (
                    <label className="checkbox-field">
                      <input
                        type="checkbox"
                        checked={!grant.excluded.includes(tool.name)}
                        onChange={() => {
                          draft.change({
                            connections: [
                              ...rest,
                              { ...grant, excluded: toggle(grant.excluded, tool.name) },
                            ],
                          });
                        }}
                      />
                      {tool.name}
                    </label>
                  ) : (
                    <LockedTool name={tool.name} />
                  )
                }
              </ToolList>
            )}
          </div>
        );
      })}
      <div className="settings-subsection">
        <h3>Installers</h3>
        <p className="muted-note">
          Each runner installs the selected versions on first use and reuses verified tools. GitHub
          CLI includes Git.
        </p>
        <div className="provider-actions">
          {(['git', 'gh'] as const).map((id) => (
            <label key={id} className="checkbox-field">
              <input
                type="checkbox"
                checked={installers.includes(id)}
                onChange={() => {
                  draft.change({ installers: toggle(installers, id) });
                }}
              />
              {id === 'git' ? 'Git' : 'GitHub CLI'}
            </label>
          ))}
        </div>
      </div>
      <div className="settings-subsection">
        <h3>Secret bindings</h3>
        <p className="muted-note">
          Every runner you approve for this agent, now or later, can receive these secrets. Setup,
          the agent and its commands can read them and send them over the network.
        </p>
        {installers.includes('gh') && (
          <p className="muted-note">
            Bind a fine-grained GitHub token to <code>GH_TOKEN</code> for HTTPS pushes and pull
            requests. This token can authorize actions even if an MCP tool is disabled.
          </p>
        )}
        {!available.length && (
          <p className="muted-note">Add a string or file under Environment secrets in Settings.</p>
        )}
        {bindings.map((binding, index) => {
          const secret = registry.secrets.find((s) => s.id === binding.secretId);
          const file = secret?.kind === 'file';
          function update(next: Profile['bindings'][number]) {
            draft.change({ bindings: bindings.map((old, i) => (i === index ? next : old)) });
          }
          return (
            <div className="registry-binding" key={index}>
              <label className="field">
                Secret
                <select
                  required
                  value={binding.secretId}
                  onChange={(e) => {
                    update({ secretId: e.target.value, target: '' });
                  }}
                >
                  <option value="">Select a secret</option>
                  {secret?.revoked && (
                    <option value={secret.id} disabled>
                      {secret.name} · Revoked
                    </option>
                  )}
                  {available.map((entry) => (
                    <option value={entry.id} key={entry.id}>
                      {entry.name}
                    </option>
                  ))}
                </select>
              </label>
              {secret && (
                <label className="field">
                  {file ? 'File path' : 'Environment variable'}
                  <input
                    required
                    value={binding.target}
                    autoComplete="off"
                    placeholder={file ? '~/.ssh/id_ed25519' : 'GH_TOKEN'}
                    onChange={(e) => {
                      update({ ...binding, target: e.target.value });
                    }}
                  />
                </label>
              )}
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  draft.change({ bindings: bindings.filter((_, i) => i !== index) });
                }}
              >
                Remove binding
              </button>
            </div>
          );
        })}
        {bindings.length > 0 && (
          <p className="muted-note">
            Use uppercase secret names such as GH_TOKEN. File paths start at the workspace or use{' '}
            <code>~/</code> for the temporary home.
          </p>
        )}
        <div>
          <button
            className="btn btn-sm"
            type="button"
            disabled={!available.length}
            onClick={() => {
              draft.change({ bindings: [...bindings, { secretId: '', target: '' }] });
            }}
          >
            Add binding
          </button>
        </div>
      </div>
      <div className="settings-subsection">
        <label className="field">
          Setup script
          <textarea
            spellCheck={false}
            autoComplete="off"
            rows={4}
            value={setup}
            placeholder="Optional"
            onChange={(event) => {
              draft.change({ setup: event.target.value });
            }}
          />
        </label>
        <p className="muted-note">
          Runs before each attempt. Reference secrets by name instead of pasting values. Files carry
          over to the agent during this attempt. Shell exports stay in the script. Hive stops on
          failure and cleans up after every attempt.
        </p>
      </div>
      {draft.stale && (
        <p className="notice" role="status">
          Registry settings changed. Discard the draft to review current permissions.
        </p>
      )}
      <div className="provider-actions">
        <button className="btn btn-primary" disabled={!draft.dirty || draft.stale || blocked}>
          Save environment
        </button>
        {draft.dirty && (
          <button
            type="button"
            className="btn"
            onClick={() => {
              draft.discard();
            }}
          >
            Discard draft
          </button>
        )}
      </div>
    </form>
  );
}
