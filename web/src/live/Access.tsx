import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type SubmitEvent,
} from 'react';
import sansLicense from '@fontsource/ibm-plex-sans/LICENSE?url';
import monoLicense from '@fontsource/ibm-plex-mono/LICENSE?url';
import { createThemeSession } from '../theme';
import { clearPendingTicket } from './tickets';
import { clearPendingRoot, rootCommandKey } from './rootCommands';
import { LatestWrite } from './controls';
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

export function Access({ themeSession }: { themeSession?: ReturnType<typeof createThemeSession> }) {
  const [session, setSession] = useState<LiveSession | null>(null);
  const [credential, setCredential] = useState<Credential | undefined>(undefined);
  const [issued, setIssued] = useState<MintedCredential | null>(null);
  const latestWrite = useState<string>();
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [failure, setFailure] = useState('');
  const [themeSource] = useState(() => themeSession ?? createThemeSession());
  const theme = useSyncExternalStore(themeSource.subscribe, themeSource.getSnapshot);
  useLayoutEffect(() => {
    if (document.documentElement.dataset.theme !== theme)
      document.documentElement.dataset.theme = theme;
  }, [theme]);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const menu = useRef<HTMLDialogElement>(null);
  const account = useRef<HTMLDetailsElement>(null);
  const revision = useRef(0);
  const setupRevision = useRef(0);
  const [, updatePending] = useState(0);

  useEffect(() => {
    const changed = () => {
      updatePending((value) => value + 1);
    };
    window.addEventListener('hive:pending-write', changed);
    return () => {
      window.removeEventListener('hive:pending-write', changed);
    };
  }, []);

  const refresh = useCallback(async (settle = false) => {
    const current = ++revision.current;
    const setupAtStart = setupRevision.current;
    const pending = unconfirmedWrite();
    try {
      const next = await readSession();
      let active = next.status === 'authenticated' ? await readCredential() : null;
      if (revision.current !== current) return;
      // Setup can finish while the credential read is in flight. Keep its newer company.
      const setupCompleted = setupAtStart !== setupRevision.current;
      setSession((previous) =>
        setupCompleted &&
        next.status === 'authenticated' &&
        !next.company &&
        previous?.status === 'authenticated' &&
        previous.ownerId === next.ownerId
          ? previous
          : next,
      );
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
    setNeedsRefresh(
      !(error instanceof AccessFailure) ||
        error.unconfirmed ||
        !['invalid-code', 'code-expired', 'invalid-enrollment', 'invalid-password'].includes(
          error.code,
        ),
    );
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

  useEffect(() => {
    if (session?.status !== 'authenticated' || !session.hostedRoot) return;
    const endAccess = () => {
      // Invalidate an older refresh and unmount private data. A pending
      // command stays bound to the owner for recovery after sign-in.
      revision.current += 1;
      setSession({ status: 'sign-in-required' });
      setCredential(null);
      setIssued(null);
      setNotice('');
      showFailure(new AccessFailure('unauthenticated', false));
    };
    window.addEventListener('hive:root-access-ended', endAccess);
    return () => {
      window.removeEventListener('hive:root-access-ended', endAccess);
    };
  }, [session, showFailure]);

  async function act(work: () => Promise<void>, success: string | null) {
    if (busy) return;
    revision.current += 1;
    setBusy(true);
    setFailure('');
    setNeedsRefresh(false);
    setNotice('');
    try {
      await work();
      if (success !== null) {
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
      session?.status === 'enrollment-required' ? 'Owner enrolled. Sign in to continue.' : '',
    );
  }

  const owner = session?.status === 'authenticated' ? session : null;
  const recovering = needsRefresh || Boolean(unconfirmedWrite());
  const cannotWrite = busy || recoveryUnavailable() || Boolean(unconfirmedWrite());
  const cannotSignIn = busy || (Boolean(unconfirmedWrite()) && !pendingMintOperation());

  const reconnect = (
    <button
      disabled={busy}
      className="btn"
      onClick={() =>
        void act(async () => {
          const settling = pendingMintOperation();
          await refresh(true);
          if (!settling) setNotice('State confirmed by Hive.');
        }, null)
      }
    >
      Reconnect
    </button>
  );
  const feedback = (
    <div className="access-feedback" aria-live="polite">
      {recoveryUnavailable() && (
        <p className="failure" role="alert">
          Hive cannot read credential recovery information. Check active credentials before
          replacing any lost secret.
        </p>
      )}
      {failure && (
        <p className="failure" role="alert">
          {failure}
        </p>
      )}
      {notice && <p role="status">{notice}</p>}
      {!session && !failure && <p role="status">Connecting to Hive…</p>}
      {pendingMintOperation() && (
        <p>
          Reconnect confirms a completed credential creation or cancels it if it has not completed.
          A lost secret must be replaced.
        </p>
      )}

      {unconfirmedWrite() && !pendingMintOperation() && !failure && (
        <p>Write unconfirmed. Reconnect to check its state.</p>
      )}
      {(recovering || !session) && reconnect}
    </div>
  );
  const themeLabel = theme === 'light' ? 'Dark theme' : 'Light theme';
  return (
    <div className="app">
      <header className="topbar">
        {owner?.company && (
          <button
            className="menu-trigger btn-quiet"
            type="button"
            aria-haspopup="dialog"
            onClick={() => menu.current?.showModal()}
          >
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16">
              <path d="M2 4h12M2 8h12M2 12h12" stroke="currentColor" strokeWidth="1.5" />
            </svg>
            Menu
          </button>
        )}
        <span className="brand">
          <svg className="brand-mark" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path
              d="M12 2.5L20 7.2V16.8L12 21.5L4 16.8V7.2L12 2.5Z"
              stroke="currentColor"
              strokeWidth="1.8"
            />
            <path d="M12 7.5L16 9.8V14.2L12 16.5L8 14.2V9.8L12 7.5Z" fill="var(--accent)" />
          </svg>
          Hive
        </span>
        {owner?.company && <span className="topbar-breadcrumb">{owner.company.name}</span>}
        <div className="topbar-controls">
          <button
            type="button"
            className="theme-button btn-quiet"
            aria-label={themeLabel}
            title={themeLabel}
            onClick={() => {
              themeSource.choose(theme === 'light' ? 'dark' : 'light');
            }}
          >
            <svg
              width="18"
              height="18"
              viewBox="0 0 24 24"
              aria-hidden="true"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.7"
              strokeLinecap="round"
            >
              {theme === 'light' ? (
                <path d="M20.6 13.6A9 9 0 0 1 10.4 3.4a9 9 0 1 0 10.2 10.2Z" />
              ) : (
                <>
                  <circle cx="12" cy="12" r="4" />
                  <path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5" />
                </>
              )}
            </svg>
          </button>
          {owner && (
            <details
              className="account"
              ref={account}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.currentTarget.open = false;
                  event.currentTarget.querySelector('summary')?.focus();
                }
              }}
            >
              <summary>Account</summary>
              <section className="account-panel field" aria-label="Owner access">
                <h2>Your Hive</h2>
                <p>
                  Owner <span data-testid="owner-id">{owner.ownerId}</span>
                </p>
                {!recovering && reconnect}
                <h3>MCP access</h3>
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
                      if (owner.company) {
                        clearPendingTicket(owner.ownerId, owner.company.id);
                        clearPendingRoot(rootCommandKey(owner.ownerId, owner.company.id));
                      }
                      setSession({ status: 'sign-in-required' });
                      setCredential(null);
                    }, 'Signed out.');
                  }}
                >
                  Sign out
                </button>

                <small>
                  Font licenses ·{' '}
                  <a download="IBM-Plex-Sans.txt" href={sansLicense}>
                    Sans
                  </a>{' '}
                  ·{' '}
                  <a download="IBM-Plex-Mono.txt" href={monoLicense}>
                    Mono
                  </a>
                </small>
              </section>
            </details>
          )}
        </div>
      </header>
      <div
        className="app-content"
        onPointerDown={(event) => {
          if (
            account.current &&
            event.target instanceof Element &&
            !event.target.closest('.access-feedback')
          )
            account.current.open = false;
        }}
      >
        {owner ? (
          <LatestWrite value={latestWrite}>
            {feedback}
            <LiveWorkspace
              menu={menu}
              ownerId={owner.ownerId}
              hostedRoot={owner.hostedRoot}
              company={owner.company}
              onCompany={(company) => {
                setupRevision.current += 1;
                setSession((current) =>
                  current?.status === 'authenticated' && current.ownerId === owner.ownerId
                    ? { ...current, company }
                    : current,
                );
              }}
            />
          </LatestWrite>
        ) : (
          <main className="welcome">
            <section className="setup" aria-label="Owner access">
              <h1>
                {session?.status === 'enrollment-required' ? 'Enroll owner' : 'Sign in to Hive'}
              </h1>
              {session?.status === 'sign-in-required' && (
                <p className="lede">Use the portal password for this Hive server.</p>
              )}
              {feedback}
              {session?.status !== 'authenticated' && session && (
                <form className="setup-form" onSubmit={submit}>
                  {session.status === 'enrollment-required' && (
                    <>
                      <p>Generate an enrollment code on the Hive host to claim this instance.</p>
                      <label className="field">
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
                  <label className="field">
                    Password
                    <input
                      type="password"
                      autoComplete={
                        session.status === 'enrollment-required'
                          ? 'new-password'
                          : 'current-password'
                      }
                      value={password}
                      onChange={(e) => {
                        setPassword(e.target.value);
                      }}
                      required
                      disabled={cannotSignIn}
                    />
                  </label>
                  <button className="primary" type="submit" disabled={cannotSignIn}>
                    {session.status === 'enrollment-required' ? 'Enroll owner' : 'Sign in'}
                  </button>
                </form>
              )}
            </section>
          </main>
        )}
      </div>
    </div>
  );
}
