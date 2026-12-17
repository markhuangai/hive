import { useEffect, useRef, useState } from 'react';
import type { AgentId } from '../features/agents/agent';
import {
  AccessFailure,
  mintAgentCredential,
  readAgentCredential,
  revokeAgentCredential,
  unconfirmedWrite,
  type Credential,
  type MintedCredential,
} from './api';

export function AgentAccess({ agentId }: { agentId: AgentId }) {
  const [credential, setCredential] = useState<Credential | undefined>(undefined);
  const [issued, setIssued] = useState<MintedCredential | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [, updatePending] = useState(0);
  const revision = useRef(0);

  useEffect(() => {
    let active = true;
    async function refresh() {
      const current = ++revision.current;
      try {
        const result = await readAgentCredential(agentId);
        if (active && current === revision.current) {
          setError('');
          setCredential(result);
          setIssued((value) => (value?.id === result?.id ? value : null));
        }
      } catch {
        if (active && current === revision.current)
          setError('Hive could not read this agent’s credential.');
      }
    }
    const reconnected = () => {
      void refresh();
    };
    const changed = () => {
      updatePending((value) => value + 1);
    };
    window.addEventListener('hive:reconnected', reconnected);
    window.addEventListener('hive:pending-write', changed);
    void refresh();
    return () => {
      active = false;
      revision.current += 1;
      window.removeEventListener('hive:reconnected', reconnected);
      window.removeEventListener('hive:pending-write', changed);
    };
  }, [agentId]);

  async function act(action: () => Promise<void>) {
    if (busy || unconfirmedWrite()) return;
    revision.current += 1;
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (failure) {
      setError(
        failure instanceof AccessFailure && failure.unconfirmed
          ? 'Write unconfirmed. Use Reconnect to settle credential creation.'
          : 'Hive could not change this agent’s credential. Reconnect and try again.',
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="provider-area settings-section" aria-label="Agent MCP access">
      <div className="settings-aside">
        <h2>Agent MCP access</h2>
        <p className="muted-note">
          Issue or revoke a bearer credential for direct MCP access as this agent.
        </p>
      </div>
      <div className="settings-panel">
        {error && (
          <p role="alert" className="failure">
            {error}
          </p>
        )}
        {credential === undefined ? (
          <p className="muted-note">Loading agent access…</p>
        ) : credential ? (
          <>
            {issued?.id === credential.id ? (
              <div className="field">
                <label htmlFor="agent-mcp-credential">Agent MCP credential</label>
                <textarea id="agent-mcp-credential" readOnly value={issued.token} />
              </div>
            ) : (
              <p className="muted-note">
                The secret is shown only when created. Revoke it if you did not receive it.
              </p>
            )}
            <div className="provider-actions">
              <button
                type="button"
                className="btn"
                disabled={busy || Boolean(unconfirmedWrite())}
                onClick={() => {
                  void act(async () => {
                    await revokeAgentCredential(agentId, credential.id);
                    setCredential(null);
                    setIssued(null);
                  });
                }}
              >
                Revoke agent credential
              </button>
            </div>
          </>
        ) : (
          <div className="provider-actions">
            <button
              type="button"
              className="btn"
              disabled={busy || Boolean(unconfirmedWrite())}
              onClick={() => {
                void act(async () => {
                  const minted = await mintAgentCredential(agentId);
                  setIssued(minted);
                  setCredential({ id: minted.id, operationId: minted.operationId });
                });
              }}
            >
              Create agent credential
            </button>
          </div>
        )}
      </div>
    </section>
  );
}
