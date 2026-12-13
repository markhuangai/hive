import { useCallback, useEffect, useState, type SubmitEvent } from 'react';
import {
  AccessFailure,
  confirmReconciliation,
  enroll,
  hasUnconfirmedWrite,
  mintCredential,
  readCredential,
  readSession,
  revokeCredential,
  signIn,
  signOut,
  type Credential,
  type LiveSession,
  type MintedCredential,
} from './api';

const messages: Readonly<Record<string, string>> = {
  'invalid-password': 'The password was not accepted.',
  'invalid-enrollment': 'Use a valid enrollment code and a password of 12 to 256 bytes.',
  'invalid-code': 'The enrollment code was not accepted.',
  'code-used': 'This enrollment code has already been used. Sign in as the existing owner.',
  'code-expired': 'This enrollment code has expired. Generate a fresh code on the host.',
  'owner-exists': 'An owner already exists. Sign in to continue.',
  'credential-exists': 'A credential already exists. Reconnect to check its status.',
  'credential-changed': 'The active credential changed. Reconnect before revoking it.',
  'reconciliation-required': 'Reconnect to confirm the previous write before another action.',
  unauthenticated: 'Your session has ended. Sign in again.',
  'connection-failed': 'Cannot connect to Hive. Reconnect to check the latest state.',
};

export function Access() {
  const [session, setSession] = useState<LiveSession | null>(null);
  const [credential, setCredential] = useState<Credential>(null);
  const [issued, setIssued] = useState<MintedCredential | null>(null);
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [failure, setFailure] = useState('');

  const refresh = useCallback(async () => {
    const next = await readSession();
    const active = next.status === 'authenticated' ? await readCredential() : null;
    confirmReconciliation();
    setSession(next);
    setCredential(active);
    setIssued((current) => (current?.id === active?.id ? current : null));
    return next;
  }, []);

  const showFailure = useCallback((error: unknown) => {
    const text =
      error instanceof AccessFailure
        ? (messages[error.code] ??
          'Hive could not complete this request. Reconnect to check its state.')
        : 'Hive returned an unexpected result. Reconnect to check its state.';
    setFailure(
      error instanceof AccessFailure && error.unconfirmed ? `Write unconfirmed. ${text}` : text,
    );
  }, []);

  useEffect(() => {
    const effect = new AbortController();
    void (async () => {
      try {
        await refresh();
      } catch (error) {
        if (!effect.signal.aborted) showFailure(error);
      }
    })();
    return () => {
      effect.abort();
    };
  }, [refresh, showFailure]);

  async function act(work: () => Promise<void>, success: string) {
    if (busy) return;
    setBusy(true);
    setFailure('');
    setNotice('');
    try {
      await work();
      setNotice(success);
      await refresh();
    } catch (error) {
      showFailure(error);
    } finally {
      setBusy(false);
      setPassword('');
      setCode('');
    }
  }

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const bytes = new TextEncoder().encode(password).length;
    if (bytes < 12 || bytes > 256) {
      setFailure('Use a password of 12 to 256 UTF-8 bytes.');
      return;
    }
    void act(
      async () => {
        if (session?.status === 'enrollment-required') await enroll(code, password);
        else await signIn(password);
      },
      session?.status === 'enrollment-required'
        ? 'Owner enrolled. Sign in to continue.'
        : 'Signed in.',
    );
  }

  const cannotWrite = busy || hasUnconfirmedWrite();

  return (
    <main className="app-shell">
      <section className="setup" aria-label="Owner access">
        <p className="eyebrow">HIVE</p>
        <h1>
          {session?.status === 'enrollment-required'
            ? 'Enroll owner'
            : session?.status === 'authenticated'
              ? 'Your Hive'
              : 'Sign in to Hive'}
        </h1>
        {failure && <p role="alert">{failure}</p>}
        {notice && <p role="status">{notice}</p>}
        {!session && !failure && <p role="status">Connecting to Hive…</p>}
        {session?.status !== 'authenticated' && session && (
          <form className="setup-form" onSubmit={submit}>
            {session.status === 'enrollment-required' && (
              <>
                <p>Generate an enrollment code on the Hive host to claim this instance.</p>
                <label>
                  Enrollment code
                  <input
                    autoComplete="off"
                    value={code}
                    onChange={(e) => {
                      setCode(e.target.value);
                    }}
                    required
                    disabled={cannotWrite}
                  />
                </label>
              </>
            )}
            <label>
              Password
              <input
                type="password"
                autoComplete={
                  session.status === 'enrollment-required' ? 'new-password' : 'current-password'
                }
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                }}
                required
                disabled={cannotWrite}
              />
            </label>
            <button type="submit" disabled={cannotWrite}>
              {session.status === 'enrollment-required' ? 'Enroll owner' : 'Sign in'}
            </button>
          </form>
        )}
        {session?.status === 'authenticated' && (
          <>
            <p>You are signed in. This company has not been initialized.</p>
            <p>
              Owner <span data-testid="owner-id">{session.ownerId}</span>
            </p>
            <h2>MCP access</h2>
            {credential ? (
              <>
                <p>One credential is active.</p>
                {issued && issued.id === credential.id ? (
                  <>
                    <label htmlFor="mcp-credential">MCP credential</label>
                    <textarea id="mcp-credential" readOnly value={issued.token} />
                  </>
                ) : (
                  <p>
                    The secret is shown only when created. Revoke this credential if you did not
                    receive it.
                  </p>
                )}
                <button
                  disabled={cannotWrite}
                  onClick={() => {
                    setIssued(null);
                    void act(() => revokeCredential(credential.id), 'Credential revoked.');
                  }}
                >
                  Revoke credential
                </button>
              </>
            ) : (
              <button
                disabled={cannotWrite}
                onClick={() =>
                  void act(async () => {
                    setIssued(await mintCredential());
                  }, 'Credential created. Store it securely. It is shown once.')
                }
              >
                Create credential
              </button>
            )}
            <button
              disabled={cannotWrite}
              onClick={() => {
                setIssued(null);
                void act(signOut, 'Signed out.');
              }}
            >
              Sign out
            </button>
          </>
        )}
        <button
          disabled={busy}
          onClick={() =>
            void act(async () => {
              await refresh();
            }, 'State confirmed by Hive.')
          }
        >
          Reconnect
        </button>
      </section>
    </main>
  );
}
