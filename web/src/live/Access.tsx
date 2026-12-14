import { useCallback, useEffect, useRef, useState, type SubmitEvent } from 'react';
import { clearPendingTicket } from './tickets';
import { LiveWorkspace } from './Workspace';
import {
  AccessFailure,
  confirmReconciliation,
  enroll,
  unconfirmedWrite,
  mintCredential,
  pendingMintOperation,
  pendingMintSubject,
  readCredential,
  readSession,
  recoveryUnavailable,
  revokeCredential,
  settleCredentialMint,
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
  'recovery-storage': 'Hive cannot save credential recovery information in this tab.',
  'reconciliation-sign-in-required': 'Sign in before reconnecting to settle credential creation.',
};

export function Access() {
  const [session, setSession] = useState<LiveSession | null>(null);
  const [credential, setCredential] = useState<Credential | undefined>(undefined);
  const [issued, setIssued] = useState<MintedCredential | null>(null);
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [failure, setFailure] = useState('');
  const revision = useRef(0);
  const [, updatePending] = useState(0);

  useEffect(() => {
    const changed = () => {
      updatePending((value) => value + 1);
    };
    window.addEventListener('hive:pending-mint', changed);
    return () => {
      window.removeEventListener('hive:pending-mint', changed);
    };
  }, []);

  const refresh = useCallback(async (settle = false) => {
    const current = ++revision.current;
    const pending = unconfirmedWrite();
    try {
      const next = await readSession();
      let active = next.status === 'authenticated' ? await readCredential() : null;
      if (revision.current !== current) return;
      setSession(next);
      if (settle && pending && pendingMintOperation() === pending) {
        if (next.status !== 'authenticated')
          throw new AccessFailure('reconciliation-sign-in-required', true);
        const subject = pendingMintSubject();
        const settled = await settleCredentialMint(pending);
        if (revision.current !== current) return;
        confirmReconciliation(pending, true);
        setNotice(
          {
            committed: 'Credential creation was confirmed. The secret cannot be shown again.',
            cancelled: 'Credential creation was cancelled.',
            revoked: 'The requested credential was already revoked.',
          }[settled.outcome],
        );
        if (subject === 'owner') active = settled.credential;
      } else confirmReconciliation(pending);
      if (settle && next.status === 'authenticated')
        window.dispatchEvent(new Event('hive:reconnected'));
      setCredential(active);
      setIssued((issued) => (issued?.id === active?.id ? issued : null));
    } catch (error) {
      if (revision.current === current) throw error;
    }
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
    void (async () => {
      try {
        await refresh();
      } catch (error) {
        showFailure(error);
      }
    })();
    return () => {
      revision.current += 1;
    };
  }, [refresh, showFailure]);

  async function act(work: () => Promise<void>, success: string) {
    if (busy) return;
    revision.current += 1;
    setBusy(true);
    setFailure('');
    setNotice('');
    try {
      await work();
      if (success) {
        setNotice(success);
        await refresh();
      }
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
        if (session?.status === 'enrollment-required') {
          await enroll(code, password);
          setSession({ status: 'sign-in-required' });
          setCredential(null);
        } else {
          setSession(await signIn(password));
          setCredential(undefined);
        }
      },
      session?.status === 'enrollment-required'
        ? 'Owner enrolled. Sign in to continue.'
        : 'Signed in.',
    );
  }

  const AccessHeading = session?.status === 'authenticated' ? 'h2' : 'h1';
  const cannotWrite = busy || recoveryUnavailable() || Boolean(unconfirmedWrite());
  const cannotSignIn = busy || (Boolean(unconfirmedWrite()) && !pendingMintOperation());

  return (
    <main className="app-shell">
      <section className="setup" aria-label="Owner access">
        <p className="eyebrow">HIVE</p>
        <AccessHeading>
          {session?.status === 'enrollment-required'
            ? 'Enroll owner'
            : session?.status === 'authenticated'
              ? 'Your Hive'
              : 'Sign in to Hive'}
        </AccessHeading>
        {recoveryUnavailable() && (
          <p role="alert">
            Hive cannot read credential recovery information. Check active credentials before
            replacing any lost secret.
          </p>
        )}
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
                    disabled={cannotSignIn}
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
                disabled={cannotSignIn}
              />
            </label>
            <button type="submit" disabled={cannotSignIn}>
              {session.status === 'enrollment-required' ? 'Enroll owner' : 'Sign in'}
            </button>
          </form>
        )}
        {session?.status === 'authenticated' && (
          <>
            <p>
              {session.company
                ? 'You are signed in.'
                : 'You are signed in. This company has not been initialized.'}
            </p>
            <p>
              Owner <span data-testid="owner-id">{session.ownerId}</span>
            </p>
            <h2>MCP access</h2>
            {credential === undefined ? (
              <p>Reconnect to check MCP access.</p>
            ) : credential ? (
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
                    void act(async () => {
                      await revokeCredential(credential.id);
                      setCredential(null);
                    }, 'Credential revoked.');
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
                    const minted = await mintCredential();
                    setIssued(minted);
                    setCredential({ id: minted.id, operationId: minted.operationId });
                  }, 'Credential created. Store it securely. It is shown once.')
                }
              >
                Create credential
              </button>
            )}
            <button
              disabled={busy || Boolean(unconfirmedWrite())}
              onClick={() => {
                setIssued(null);
                void act(async () => {
                  await signOut();
                  if (session.company) clearPendingTicket(session.ownerId, session.company.id);
                  setSession({ status: 'sign-in-required' });
                  setCredential(null);
                }, 'Signed out.');
              }}
            >
              Sign out
            </button>
          </>
        )}
        {pendingMintOperation() && (
          <p>
            Reconnect confirms a completed credential creation or cancels it if it has not
            completed. A lost secret must be replaced.
          </p>
        )}
        <button
          disabled={busy}
          onClick={() =>
            void act(async () => {
              const settling = pendingMintOperation();
              await refresh(true);
              if (!settling) setNotice('State confirmed by Hive.');
            }, '')
          }
        >
          Reconnect
        </button>
      </section>
      {session?.status === 'authenticated' && (
        <LiveWorkspace
          ownerId={session.ownerId}
          company={session.company}
          onCompany={(company) => {
            setSession((current) =>
              current?.status === 'authenticated' ? { ...current, company } : current,
            );
          }}
        />
      )}
    </main>
  );
}
