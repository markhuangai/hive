import { v4 as randomUUID } from 'uuid';
import { useRef, useState } from 'react';
import { z } from 'zod';
import { AccessFailure, request } from '../../live/api';
import type { SaveProvider } from '../../live/providers';
import { ModelPicker, type PickSource } from './ModelPicker';

const endpoint = '/api/providers/shares';
const Share = z.object({ shareId: z.uuid(), expiresAt: z.number().int() });
const Shares = z.object({ items: z.array(Share), revision: z.number().int() });
const useEndpoint = endpoint + '/use';
const ModelPage = z.object({
  previewReceipt: z.uuid(),
  items: z.array(z.string()),
  nextCursor: z.string().nullable(),
  catalogReachable: z.literal(true),
  inferenceTested: z.literal(false),
});
type Preview = {
  shareId: string;
  expectedRevision: number;
  previewReceipt: string;
  models: string[];
};

async function discover(shareId: string, expectedRevision: number): Promise<Preview> {
  const query = { action: 'discover', shareId, expectedRevision };
  const first = await request(useEndpoint, ModelPage, query);
  const { items: models, previewReceipt } = first;
  let cursor = first.nextCursor;
  while (cursor) {
    const next = await request(useEndpoint, ModelPage, { ...query, previewReceipt, cursor });
    models.push(...next.items);
    cursor = next.nextCursor;
  }
  return { shareId, expectedRevision, previewReceipt, models };
}

export function ProviderShares({ save, revision }: { save: SaveProvider; revision: number }) {
  const [shares, setShares] = useState<z.infer<typeof Shares>>({ items: [], revision: 0 });
  const [preview, setPreview] = useState<Preview | null>(null);
  const [name, setName] = useState('');
  const [search, setSearch] = useState('');
  const [selection, setSelection] = useState(new Map<string, PickSource>());
  const [baseUrl, setBaseUrl] = useState('');
  const [protocol, setProtocol] = useState('messages');
  const [auth, setAuth] = useState('x-api-key');
  const [approved, setApproved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; role: 'status' | 'alert' }>();
  function setMessage(text: string, role: 'status' | 'alert' = 'status') {
    setFeedback(text ? { text, role } : undefined);
  }
  const key = useRef<HTMLInputElement>(null);

  async function load(shareId: string) {
    if (busy) return;
    setBusy(true);
    setPreview(null);
    setMessage('Loading models via GET…');
    try {
      setPreview(await discover(shareId, shares.revision));
      setSelection(new Map());
      setSearch('');
      setName('');
      setMessage('Catalog reachable. Model execution has not been tested.');
    } catch {
      setMessage(
        'Could not load models. Refresh unused shares and check the approved destination.',
        'alert',
      );
    } finally {
      setBusy(false);
    }
  }

  async function add() {
    if (busy || !preview || !name.trim() || !selection.size) return;
    const { shareId, expectedRevision, previewReceipt } = preview;
    if (expectedRevision !== revision) {
      setMessage(
        'Provider settings changed. Refresh settings and unused shares, then load the models again.',
        'alert',
      );
      return;
    }
    function confirmed() {
      setShares({
        revision: expectedRevision + 1,
        items: shares.items.filter((item) => item.shareId !== shareId),
      });
      setPreview(null);
    }
    setBusy(true);
    setMessage('');
    try {
      if (
        await save(
          {
            kind: 'share',
            action: 'add',
            shareId,
            previewReceipt,
            name: name.trim(),
            allowedModels: [...selection.keys()],
          },
          expectedRevision,
          confirmed,
        )
      )
        confirmed();
    } finally {
      setBusy(false);
    }
  }

  async function update(action: 'share' | 'revoke' | 'list', id?: string) {
    if (busy) return;
    setBusy(true);
    setMessage('');
    setPreview(null);
    try {
      if (action === 'share') {
        if (!approved || !key.current?.value) return;
        const apiKey = key.current.value;
        key.current.value = '';
        setApproved(false);
        const saved = await request(endpoint, Share, {
          action,
          operationId: randomUUID(),
          baseUrl,
          protocol,
          auth,
          apiKey,
        });
        setMessage(
          'Share ' + saved.shareId + ' is ready for model discovery and one provider save.',
        );
      } else if (action === 'revoke') {
        await request(endpoint, z.object({ revoked: z.literal(true) }), { action, id });
        setMessage('Unused share revoked.');
      }
      setShares(await request(endpoint, Shares));
    } catch (error) {
      if (error instanceof AccessFailure && error.code === 'invalid-url') {
        setBaseUrl('');
        setMessage(
          'Use a valid provider URL without credentials. Only enter the key in the key field.',
          'alert',
        );
      } else {
        setMessage('Could not confirm the current shares. Refresh before trying again.', 'alert');
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <details
      aria-busy={busy}
      onToggle={(event) => {
        if (!event.currentTarget.open) {
          setApproved(false);
          if (key.current) key.current.value = '';
        }
      }}
    >
      <summary>Share a provider key with owner MCP</summary>
      <p className="muted-note">
        Owner connections can use this key for catalog requests and one provider save. Hive stores
        the saved key in config.yaml. An unused share expires in ten minutes.
      </p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void update('share');
        }}
      >
        <fieldset disabled={busy} className="settings-panel">
          <label className="field">
            Approved base URL
            <input
              required
              type="url"
              value={baseUrl}
              autoComplete="off"
              placeholder="https://provider.example/v1"
              onChange={(event) => {
                setApproved(false);
                setBaseUrl(event.target.value);
              }}
            />
          </label>
          <label className="field">
            Shared protocol
            <select
              value={protocol}
              onChange={(event) => {
                setApproved(false);
                setProtocol(event.target.value);
                setAuth(event.target.value === 'messages' ? 'x-api-key' : 'bearer');
              }}
            >
              <option value="messages">Messages</option>
              <option value="responses">Responses</option>
            </select>
          </label>
          <label className="field">
            Shared key header
            <select
              value={auth}
              onChange={(event) => {
                setApproved(false);
                setAuth(event.target.value);
              }}
            >
              <option value="x-api-key">x-api-key</option>
              <option value="bearer">Authorization Bearer</option>
            </select>
          </label>
          <label className="field">
            Key to share
            <input
              required
              ref={key}
              type="password"
              autoComplete="new-password"
              maxLength={8192}
              onChange={() => {
                setApproved(false);
              }}
            />
          </label>
          {/^http:/iu.test(baseUrl) && (
            <p role="alert" className="failure">
              HTTP exposes this key to anyone who can observe the connection.
            </p>
          )}
          <label>
            <input
              type="checkbox"
              checked={approved}
              onChange={(event) => {
                setApproved(event.target.checked);
              }}
            />
            I approve {baseUrl || 'this destination'} with {protocol} and {auth}.
          </label>
          <button type="submit" className="btn btn-primary" disabled={!approved || !baseUrl}>
            Share for 10 minutes
          </button>
        </fieldset>
      </form>
      <button
        type="button"
        className="btn btn-sm"
        disabled={busy}
        onClick={() => void update('list')}
      >
        Refresh unused shares
      </button>
      {feedback && <p role={feedback.role}>{feedback.text}</p>}
      {shares.items.map((item) => (
        <div key={item.shareId} className="registry-row">
          <span>
            <code>{item.shareId}</code> · expires{' '}
            {new Date(item.expiresAt * 1000).toLocaleTimeString()}
          </span>
          <button
            type="button"
            className="btn btn-sm"
            disabled={busy}
            onClick={() => void load(item.shareId)}
          >
            Load shared models
          </button>
          <button
            type="button"
            className="btn btn-sm btn-danger"
            disabled={busy}
            onClick={() => void update('revoke', item.shareId)}
          >
            Revoke share
          </button>
        </div>
      ))}
      {preview && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void add();
          }}
        >
          <p>
            Use share <code>{preview.shareId}</code> for one provider.
          </p>
          <label className="field">
            New provider name
            <input
              required
              disabled={busy}
              value={name}
              onChange={(event) => {
                setName(event.target.value);
              }}
            />
          </label>
          <ModelPicker
            models={preview.models}
            selection={selection}
            search={search}
            setSearch={setSearch}
            disabled={busy}
            toggle={(model, checked) => {
              const next = new Map(selection);
              if (checked) next.set(model, 'preview');
              else next.delete(model);
              setSelection(next);
            }}
          />
          <button className="btn btn-primary" disabled={busy || !name.trim() || !selection.size}>
            Add from share
          </button>
        </form>
      )}
    </details>
  );
}
