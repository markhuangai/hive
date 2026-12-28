import { useEffect, useRef, useState, type SubmitEvent } from 'react';
import type { Registry, Save, Secret } from '../../live/registry';

function encode(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => {
      reject(new Error('File read failed'));
    };
    reader.onload = () => {
      const data = reader.result;
      if (typeof data !== 'string') {
        reject(new Error('File read failed'));
        return;
      }
      resolve(data.slice(data.indexOf(',') + 1));
    };
    reader.readAsDataURL(file);
  });
}

function SecretForm({
  existing,
  save,
  cancel,
}: {
  existing: Secret | undefined;
  save: Save;
  cancel: () => void;
}) {
  const [kind, setKind] = useState<Secret['kind']>(existing?.kind ?? 'string');
  const [error, setError] = useState('');
  const [reading, setReading] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    function clear() {
      if (input.current) input.current.value = '';
    }
    window.addEventListener('pagehide', clear);
    return () => {
      window.removeEventListener('pagehide', clear);
    };
  }, []);
  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const value = data.get('value');
    const name = data.get('name');
    if (typeof name !== 'string') return;
    if (input.current) input.current.value = '';
    setError('');
    if (!value || (value instanceof File && (!value.size || value.size > 256 * 1024))) {
      setError('Choose a non-empty file up to 256 KiB.');
      return;
    }
    setReading(true);
    try {
      if (
        await save({
          action: 'secret',
          ...(existing ? { id: existing.id } : {}),
          name: name.trim(),
          kind,
          value: typeof value === 'string' ? value : await encode(value),
        })
      )
        cancel();
    } catch {
      setError('Could not read this file. Choose it again.');
    } finally {
      setReading(false);
    }
  }
  return (
    <form
      className="agent-form"
      aria-busy={reading}
      autoComplete="off"
      onSubmit={(event) => void submit(event)}
    >
      <label className="field">
        Secret name
        <input name="name" required maxLength={100} defaultValue={existing?.name} />
      </label>
      <label className="field">
        Secret type
        <select
          disabled={!!existing}
          value={kind}
          onChange={(event) => {
            setKind(event.target.value === 'file' ? 'file' : 'string');
          }}
        >
          <option value="string">String</option>
          <option value="file">File</option>
        </select>
      </label>
      <label className="field">
        {kind === 'string' ? 'Secret value' : 'Secret file'}
        {kind === 'string' ? (
          <input
            key="value"
            type="password"
            ref={input}
            name="value"
            required
            maxLength={8192}
            autoComplete="new-password"
          />
        ) : (
          <input key="file" ref={input} name="value" type="file" required />
        )}
      </label>
      {existing && (
        <p className="muted-note">
          Replacing this value affects all agents using it. Rotate the old value at its source too.
        </p>
      )}
      {error && (
        <p className="failure" role="alert">
          {error}
        </p>
      )}
      <div className="provider-actions">
        <button className="btn btn-primary" disabled={reading}>
          Save secret
        </button>
        <button type="button" className="btn" disabled={reading} onClick={cancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

export function EnvironmentSecrets({ registry, save }: { registry: Registry; save: Save }) {
  const [editing, edit] = useState<Secret | 'new'>();
  const [revoking, revoke] = useState<string>();
  return (
    <section className="settings-section" aria-label="Environment secrets">
      <div className="settings-aside">
        <h2>Environment secrets</h2>
        <p className="muted-note">
          Store encrypted strings or files here. Bind them in an agent’s profile. Hive shows only
          the name, type and version after saving.
        </p>
      </div>
      <div className="settings-panel">
        {editing ? (
          <SecretForm
            existing={editing === 'new' ? undefined : editing}
            save={save}
            cancel={() => {
              edit(undefined);
            }}
          />
        ) : (
          <div className="provider-actions">
            <button
              type="button"
              className="btn"
              onClick={() => {
                edit('new');
              }}
            >
              Add secret
            </button>
          </div>
        )}
        {registry.secrets.map((secret) => (
          <div className="settings-subsection" key={secret.id}>
            <div className="registry-row">
              <strong>{secret.name}</strong>
              <span className="chip">
                {secret.kind === 'file' ? 'File' : 'String'} ·{' '}
                {secret.revoked ? 'Revoked' : 'Version ' + String(secret.version)}
              </span>
            </div>
            {!editing && (
              <div className="provider-actions">
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    edit(secret);
                  }}
                >
                  {secret.revoked ? 'Replace' : 'Rotate'} {secret.name}
                </button>
                {!secret.revoked && (
                  <button
                    type="button"
                    className="btn btn-sm btn-danger"
                    onClick={() => {
                      revoke(secret.id);
                    }}
                  >
                    Revoke {secret.name}
                  </button>
                )}
              </div>
            )}
            {!editing && revoking === secret.id && (
              <div className="settings-confirm">
                <p>
                  Stop all agents from receiving {secret.name}? Revoke the original credential at
                  its source to invalidate copies already delivered.
                </p>
                <div className="provider-actions">
                  <button
                    className="btn btn-danger"
                    type="button"
                    onClick={() => void save({ action: 'revoke', id: secret.id })}
                  >
                    Confirm revocation
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      revoke(undefined);
                    }}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}
