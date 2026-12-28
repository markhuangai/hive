import { v4 as randomUUID } from 'uuid';
import { useEffect, useRef, useState, type SubmitEvent } from 'react';
import {
  AuthKind,
  GrantMessage,
  previewOAuth,
  signIn,
  type OAuthDestinations,
  testConnection,
  type Connection,
  type Credential,
  type Save,
  type Tool,
} from '../../live/registry';
import { AccessFailure } from '../../live/api';
import { credentialEchoWarning } from '../../live/controls';
import { ToolList } from './ToolList';

const titles = {
  bearer: 'Bearer token',
  headers: 'Custom headers',
  oauth: 'Browser OAuth',
  clientCredentials: 'OAuth client credentials',
};
function text(data: FormData, key: string) {
  const entry = data.get(key);
  return typeof entry === 'string' ? entry : '';
}

function credentials(
  kind: Credential['kind'],
  data: FormData,
  grantId: string,
): Credential | undefined {
  if (kind === 'bearer') return { kind, token: text(data, 'token') };
  if (kind === 'oauth') return grantId ? { kind, grantId } : undefined;
  if (kind === 'clientCredentials')
    return {
      kind,
      clientId: text(data, 'clientId'),
      clientSecret: text(data, 'clientSecret'),
      tokenUrl: text(data, 'tokenUrl'),
      scope: text(data, 'scope'),
    };
  const values = data.getAll('headerValue');
  const headers = new Map<string, string>();
  for (const [i, key] of data.getAll('headerName').entries()) {
    if (typeof key !== 'string') return;
    const name = key.trim().toLowerCase();
    const value = values[i];
    if (!name || headers.has(name) || typeof value !== 'string') return;
    headers.set(name, value);
  }
  return { kind, headers: Object.fromEntries(headers) };
}

function HeaderFields() {
  const [rows, setRows] = useState(['first']);
  return (
    <>
      {rows.map((id) => (
        <div className="registry-binding" key={id}>
          <label className="field">
            Header name
            <input required name="headerName" placeholder="X-API-Key" />
          </label>
          <label className="field">
            Header value
            <input required type="password" name="headerValue" autoComplete="new-password" />
          </label>
          {rows.length > 1 && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                setRows(rows.filter((row) => row !== id));
              }}
            >
              Remove header
            </button>
          )}
        </div>
      ))}
      <div>
        <button
          type="button"
          className="btn btn-sm"
          disabled={rows.length >= 16}
          onClick={() => {
            setRows([...rows, randomUUID()]);
          }}
        >
          Add header
        </button>
      </div>
    </>
  );
}

function clearPasswords(form: HTMLFormElement) {
  for (const input of form.querySelectorAll<HTMLInputElement>('input[type="password"]'))
    input.value = '';
}

function useBrowserLogin() {
  const [review, setReview] = useState<OAuthDestinations>();
  const [approved, setApproved] = useState(false);
  function resetReview() {
    setReview(undefined);
    setApproved(false);
  }
  const [grant, setGrant] = useState('');
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState('');
  const popup = useRef<Window | null>(null);
  const nonce = useRef('');
  useEffect(() => {
    if (!waiting) return;
    function receive(event: MessageEvent<unknown>) {
      if (!popup.current || event.source !== popup.current || event.origin !== location.origin)
        return;
      const message = GrantMessage.safeParse(event.data);
      if (!message.success || !nonce.current || message.data.nonce !== nonce.current) return;
      setGrant(message.data.grantId);
      setWaiting(false);
    }
    window.addEventListener('message', receive);
    const watcher = window.setInterval(() => {
      if (popup.current?.closed) {
        setWaiting(false);
        setError('Sign-in closed before Hive confirmed access. Sign in again.');
      }
    }, 1000);
    return () => {
      window.removeEventListener('message', receive);
      window.clearInterval(watcher);
      popup.current?.close();
      popup.current = null;
      nonce.current = '';
    };
  }, [waiting]);
  async function start(url: string, revision: number, data: FormData) {
    if (text(data, 'clientId') && !(approved && review)) return;
    setGrant('');
    const tab = window.open('about:blank', '_blank', 'popup');
    if (!tab) {
      setError('Allow the sign-in window in this browser and try again.');
      return;
    }
    popup.current = tab;
    setWaiting(true);
    setError('');
    try {
      const reply = await signIn(
        url,
        revision,
        text(data, 'clientId'),
        text(data, 'clientSecret'),
        text(data, 'scope'),
        approved ? review : undefined,
      );
      if (popup.current !== tab) return;
      nonce.current = reply.nonce;
      tab.location.replace(reply.authorizationUrl);
    } catch (failure) {
      if (popup.current === tab) {
        setWaiting(false);
        resetReview();
        setError(
          failure instanceof AccessFailure && failure.code === 'destination-unapproved'
            ? 'OAuth destinations changed. Review the issuer and token URL again.'
            : 'Could not start sign-in. Check the MCP URL and client registration.',
        );
      }
    }
  }
  return {
    review,
    setReview,
    approved,
    setApproved,
    resetReview,
    grant,
    waiting,
    error,
    start,
    clear() {
      setGrant('');
      setError('');
    },
    cancel() {
      setWaiting(false);
    },
  };
}

type Props = {
  connection: Connection | undefined;
  revision: number;
  callback: string | null | undefined;
  loopbackAvailable?: boolean;
  oauthFailed: boolean;
  save: Save;
  cancel: () => void;
};
export function ConnectionForm({
  connection,
  revision,
  callback: serverCallback,
  loopbackAvailable,
  oauthFailed,
  save,
  cancel,
}: Props) {
  const [url, setUrl] = useState(connection?.url ?? '');
  const [auth, setAuth] = useState<Credential['kind']>(connection?.auth ?? 'bearer');
  const [tested, setTested] = useState<Tool[]>();
  const [error, setError] = useState('');
  const [testing, setTesting] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const login = useBrowserLogin();
  const [clientId, setClientId] = useState('');
  const browser = auth === 'oauth';
  const callbackMismatch =
    !!serverCallback && serverCallback !== location.origin + '/oauth/callback';
  const callback = callbackMismatch ? null : serverCallback;
  const machine = auth === 'clientCredentials';
  const http = /^http:/iu.test(url.trim());
  const signInRequired = browser && !login.grant;
  useEffect(() => {
    const node = form.current;
    if (!node) return;
    const clear = () => {
      clearPasswords(node);
    };
    window.addEventListener('pagehide', clear);
    return () => {
      window.removeEventListener('pagehide', clear);
    };
  }, []);
  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const node = event.currentTarget;
    const data = new FormData(node);
    const action = event.nativeEvent.submitter?.getAttribute('value');
    setError('');
    if (action === 'preview') {
      setTesting(true);
      try {
        login.setReview(await previewOAuth(url.trim(), revision, clientId));
      } catch {
        setError(
          'Could not discover OAuth destinations. Check the MCP URL and client registration.',
        );
      } finally {
        setTesting(false);
      }
      return;
    }
    if (action === 'signin') {
      clearPasswords(node);
      await login.start(url.trim(), revision, data);
      return;
    }
    const credential = credentials(auth, data, login.grant);
    if (!credential) {
      setError('Each header must have a unique name.');
      return;
    }
    const destination = {
      ...(connection ? { id: connection.id } : {}),
      url: url.trim(),
      name: text(data, 'name').trim(),
      credential,
    };
    if (action === 'test') {
      setTesting(true);
      setTested(undefined);
      try {
        setTested((await testConnection(destination, revision)).tools);
      } catch (failure) {
        if (failure instanceof AccessFailure && failure.code === 'credential-echo') {
          clearPasswords(node);
          setError(credentialEchoWarning);
        } else
          setError('Connection test failed. Check the URL, credentials and server availability.');
      } finally {
        setTesting(false);
      }
      return;
    }
    clearPasswords(node);
    setTested(undefined);
    if (await save({ action: 'connection', ...destination })) cancel();
  }
  return (
    <form
      className="agent-form"
      ref={form}
      aria-busy={testing || login.waiting}
      autoComplete="off"
      onSubmit={(event) => void submit(event)}
      onChange={(event) => {
        setTested(undefined);
        setError('');
        if (event.target instanceof HTMLInputElement) {
          if (event.target.name === 'name') return;
          if (event.target.name === 'tokenUrl') clearPasswords(event.currentTarget);
        }
        login.clear();
      }}
    >
      <fieldset className="settings-fieldset" disabled={testing || login.waiting}>
        <label className="field">
          Connection name
          <input name="name" required maxLength={100} defaultValue={connection?.name} />
        </label>
        <label className="field">
          MCP URL
          <input
            required
            type="url"
            value={url}
            onChange={(e) => {
              login.resetReview();
              setClientId('');
              setUrl(e.target.value);
            }}
            placeholder="https://example.org/mcp"
            maxLength={2048}
          />
        </label>
        <label className="field">
          MCP authentication
          <select
            value={auth}
            onChange={(event) => {
              login.resetReview();
              setClientId('');
              setAuth(AuthKind.parse(event.target.value));
            }}
          >
            {AuthKind.options.map((kind) => (
              <option key={kind} value={kind}>
                {titles[kind]}
              </option>
            ))}
          </select>
        </label>
        {http && (
          <p className="failure" role="alert">
            {browser || machine
              ? 'OAuth requires an HTTPS MCP URL.'
              : 'HTTP sends credentials, tool arguments and results in plaintext. Use only on a trusted network.'}
          </p>
        )}
        {connection && (
          <p className="muted-note">
            Enter fresh credentials to update this connection. Verify the destination before sending
            any credentials.
          </p>
        )}
        <div key={url + ' ' + auth} className="registry-auth">
          {auth === 'bearer' && (
            <label className="field">
              Bearer token
              <input required type="password" name="token" autoComplete="new-password" />
            </label>
          )}
          {auth === 'headers' && <HeaderFields />}
          {browser && (
            <>
              <p className="muted-note">
                One owner sign-in is shared by agents with access to this connection. For manual
                registration, use this callback URL.
              </p>
              <label className="field">
                OAuth callback URL
                <input readOnly value={callback ?? ''} />
              </label>
              {callback === null && (
                <p className="failure">
                  {callbackMismatch
                    ? 'The OAuth callback does not match this Hive address. Check that the proxy preserves the host and protocol.'
                    : loopbackAvailable
                      ? 'Open Hive over HTTPS or at its local OAuth address to sign in.'
                      : 'Open Hive over HTTPS to sign in.'}
                </p>
              )}
              {callback === undefined && (
                <p className={oauthFailed ? 'failure' : 'muted-note'}>
                  {oauthFailed
                    ? 'Choose Refresh OAuth settings under Personal Codex access to try again.'
                    : 'Loading OAuth settings…'}
                </p>
              )}
            </>
          )}
          {machine && (
            <label className="field">
              Token URL
              <input
                required
                type="url"
                name="tokenUrl"
                pattern="https://.+"
                placeholder="https://example.org/oauth/token"
              />
            </label>
          )}
          {(machine || browser) && (
            <>
              {browser && (
                <p className="muted-note">Leave Client ID empty for automatic registration.</p>
              )}
              <div className="provider-row">
                <label className="field">
                  Client ID
                  <input
                    required={machine}
                    name="clientId"
                    value={clientId}
                    onChange={(e) => {
                      login.resetReview();
                      if (e.currentTarget.form) clearPasswords(e.currentTarget.form);
                      setClientId(e.target.value);
                    }}
                  />
                </label>
                {(machine || login.approved) && (
                  <label className="field">
                    Client secret
                    <input
                      type="password"
                      required={machine}
                      name="clientSecret"
                      autoComplete="new-password"
                    />
                  </label>
                )}
              </div>
              {browser &&
                clientId &&
                (login.review ? (
                  <div className="notice">
                    <p>
                      Check the issuer and token URL against your provider’s registration before
                      entering a client secret.
                    </p>
                    <p>
                      Issuer <code>{login.review.issuer}</code>
                    </p>
                    <p>
                      Token URL <code>{login.review.tokenUrl}</code>
                    </p>
                    <label className="checkbox-field">
                      <input
                        type="checkbox"
                        checked={login.approved}
                        onChange={(event) => {
                          login.setApproved(event.target.checked);
                        }}
                      />
                      Approve these OAuth destinations
                    </label>
                  </div>
                ) : (
                  <button
                    type="submit"
                    value="preview"
                    className="btn"
                    disabled={http || !callback}
                  >
                    Review destinations
                  </button>
                ))}
              <label className="field">
                Scopes
                <input name="scope" placeholder="Optional, space-separated" />
              </label>
            </>
          )}
        </div>
        {browser && (
          <div className="provider-actions">
            <button
              type="submit"
              value="signin"
              className="btn"
              disabled={http || !callback || (!!clientId && !login.approved)}
            >
              Sign in
            </button>
            {login.grant && <span role="status">Sign-in confirmed</span>}
          </div>
        )}
        <p className="muted-note">
          New connections start with every discovered tool enabled. Grant access separately in each
          agent’s profile.
        </p>
        <div className="provider-actions">
          <button
            className="btn"
            type="submit"
            value="test"
            disabled={signInRequired || (machine && http)}
          >
            Test connection
          </button>
          <button
            type="submit"
            value="save"
            className="btn btn-primary"
            disabled={signInRequired || (machine && http)}
          >
            Save connection
          </button>
          <button type="button" className="btn" onClick={cancel}>
            Cancel
          </button>
        </div>
      </fieldset>
      {login.waiting && (
        <div className="provider-actions">
          <span role="status">Waiting for sign-in…</span>
          <button
            type="button"
            className="btn"
            onClick={() => {
              login.cancel();
            }}
          >
            Cancel sign-in
          </button>
        </div>
      )}
      {testing && <p role="status">Testing connection…</p>}
      {(error || login.error) && (
        <p className="failure" role="alert">
          {error || login.error}
        </p>
      )}
      {tested && (
        <>
          <p role="status">Connection verified. Tools found: {tested.length}.</p>
          <ToolList tools={tested}>{(tool) => <code>{tool.name}</code>}</ToolList>
        </>
      )}
    </form>
  );
}
