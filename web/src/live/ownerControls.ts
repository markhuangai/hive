import { useCallback, useEffect, useRef, useState } from 'react';
import type { z } from 'zod';
import { AccessFailure, request } from './api';

// The request path and query are part of the snapshot identity. Never show a former ticket's data.
export function useOwnerRead<T>(
  path: string | null,
  schema: z.ZodType<T>,
  observe: boolean,
  query = '',
) {
  const [generation, setGeneration] = useState(0);
  const [snapshot, setSnapshot] = useState<{ key: string; data?: T; failed: boolean }>();
  const key = path === null ? null : path + '?' + query;
  const refresh = useCallback(() => {
    setGeneration((n) => n + 1);
  }, []);
  useEffect(() => {
    if (!path || !key) return;
    let active = true;
    let timer = 0;
    async function load(target: string) {
      try {
        const data = await request(target, schema, undefined, query);
        if (active) setSnapshot({ key: target + '?' + query, data, failed: false });
      } catch {
        if (active) setSnapshot({ key: target + '?' + query, failed: true });
      } finally {
        if (active && observe) timer = window.setTimeout(() => void load(target), 4_000);
      }
    }
    void load(path);
    window.addEventListener('hive:reconnected', refresh);
    window.addEventListener('hive:owner-controls-changed', refresh);
    return () => {
      active = false;
      window.clearTimeout(timer);
      window.removeEventListener('hive:reconnected', refresh);
      window.removeEventListener('hive:owner-controls-changed', refresh);
    };
  }, [path, key, query, schema, observe, generation, refresh]);
  const current = snapshot?.key === key ? snapshot : undefined;
  return { data: current?.data, failed: current?.failed ?? false, refresh };
}

function loadPending<T>(key: string | null, schema: z.ZodType<T>) {
  if (!key) return null;
  try {
    const raw = sessionStorage.getItem(key);
    return raw === null ? null : schema.parse(JSON.parse(raw) as unknown);
  } catch {
    return 'unavailable' as const;
  }
}

// These owner-only writes have an exact idempotency envelope rather than a separate operation
// endpoint. A lost response can only be checked by replaying that original envelope.
export function useOwnerWrite<T extends { operationId: string }, R>(
  scope: string | null,
  schema: z.ZodType<T>,
  submit: (scope: string, input: T) => Promise<R>,
  onCommitted: (receipt: R) => void,
) {
  const key = scope === null ? null : 'hive.owner-write:' + scope;
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const pending = loadPending(key, schema);
  async function perform(input: T, retry = false) {
    if (!key || !scope || running.current) return;
    running.current = true;
    setBusy(true);
    setFailure('');
    try {
      if (!retry) {
        if (loadPending(key, schema) !== null) return;
        try {
          sessionStorage.setItem(key, JSON.stringify(input));
        } catch {
          setFailure('Operation recovery storage is unavailable. Nothing was sent.');
          return;
        }
      }
      const receipt = await submit(scope, input);
      sessionStorage.removeItem(key);
      onCommitted(receipt);
      window.dispatchEvent(new Event('hive:owner-controls-changed'));
    } catch (error) {
      if (error instanceof AccessFailure && !error.unconfirmed) {
        if (error.code !== 'unauthenticated') sessionStorage.removeItem(key);
        setFailure(
          error.code === 'stale-revision' || error.code.startsWith('stale-')
            ? 'The saved state changed. Refresh before trying again.'
            : error.code === 'unauthenticated'
              ? 'Sign in again before checking this change.'
              : 'Hive rejected this change. Refresh and check the current state.',
        );
        window.dispatchEvent(new Event('hive:owner-controls-changed'));
      } else {
        setFailure(
          'Hive could not confirm this change. Check the original operation before retrying.',
        );
      }
    } finally {
      running.current = false;
      setBusy(false);
    }
  }
  return {
    busy,
    pending: pending && pending !== 'unavailable' ? pending : null,
    locked: busy || pending !== null,
    failure: pending === 'unavailable' ? 'Operation recovery storage unavailable.' : failure,
    save: (input: T) => perform(input),
    retry: () =>
      pending && pending !== 'unavailable' ? perform(pending, true) : Promise.resolve(),
  };
}
