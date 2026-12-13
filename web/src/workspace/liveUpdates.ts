import { z } from 'zod';
import { DATABASE_NAMES, type WorkspaceKind } from './database';
import { errorType, type DiagnosticLog } from './diagnostics';

type Listener = (sourceOperationId: string | null) => void;

const uuid = z.uuid();

export function isChangeId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 39 &&
    uuid.safeParse(value.replace(/^op-/, '')).success
  );
}

export function createLiveUpdates(kind: WorkspaceKind, log: DiagnosticLog) {
  const listeners = new Set<Listener>();
  let channel: BroadcastChannel | undefined;
  let unavailable = false;

  function close() {
    channel?.close();
    channel = undefined;
  }

  function disable(cause: string) {
    close();
    if (unavailable) return;
    unavailable = true;
    void log.record({
      event: 'organization.status',
      level: 'warn',
      outcome: 'failed',
      reason: 'live-unavailable',
      stage: 'open',
      errorType: cause,
      operationId: crypto.randomUUID(),
      attempt: 1,
    });
    for (const listener of listeners) listener(null);
  }

  function connect() {
    if (channel || unavailable) return;
    if (typeof BroadcastChannel === 'undefined') {
      disable('Unsupported');
      return;
    }
    try {
      channel = new BroadcastChannel(DATABASE_NAMES[kind] + '-status');
      channel.onmessage = ({ data }: MessageEvent<unknown>) => {
        if (isChangeId(data)) for (const listener of listeners) listener(data);
      };
      channel.onmessageerror = () => {
        disable('MessageError');
      };
    } catch (error) {
      disable(errorType(error));
    }
  }

  return {
    subscribe: (listener: Listener) => {
      connect();
      listeners.add(listener);
      if (unavailable) listener(null);
      return () => {
        listeners.delete(listener);
        if (!listeners.size) close();
      };
    },
    publish(operationId: string) {
      const id = isChangeId(operationId) ? operationId : crypto.randomUUID();
      connect();
      try {
        channel?.postMessage(id);
      } catch (error) {
        disable(errorType(error));
      }
      if (!listeners.size) close();
      // A BroadcastChannel never receives its own messages.
      for (const listener of listeners) listener(id);
    },
    close,
  };
}
