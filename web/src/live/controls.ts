import { v4 as randomUUID } from 'uuid';
import { createContext, useContext, useEffect, useState } from 'react';
import {
  ActiveSettings,
  settingsLabels,
  portableSections,
  relaySections,
  type SettingsSection,
} from '../features/organization/ownerSettings';
import { z } from 'zod';
import type { CompanyId } from '../features/organization/company';
import { AccessFailure, request, unconfirmedWrite } from './api';

// Separate API clients share one visible success. Keep revision attribution
// local to each client so superseding a notice never changes draft validation.
export const LatestWrite = createContext<
  readonly [string | undefined, (id: string) => void] | null
>(null);

const messages: Readonly<Record<string, string>> = {
  'stale-revision': 'Settings changed elsewhere. Refresh before editing again.',
  'key-access-denied': 'This agent needs a named grant or a private key.',
  'destination-unapproved': 'Approve this key for the current destination before use.',
  'connection-in-use': 'An agent uses this connection. Change their settings before removing it.',
  'runner-rejected': 'The relay rejected the request.',
  'refresh-interrupted': 'Refresh did not finish.',
  'runner-offline': 'The host relay is offline. Check the relay and its recovery key.',
  'preview-expired':
    'The preview expired or no longer matches this draft. Load models again and review your selections.',
  'authorization-required':
    'Approve the matching enrolled runner for this agent in Tool permissions.',
  'runner-incompatible': 'The required runner is incompatible. Check its build and harness.',
  'stale-generation': 'The attempt changed. Open the current run before retrying.',
  timeout: 'The run timed out.',
  'unsupported-effort': 'Choose a thinking level from this provider’s list.',
  'invalid-url': 'Enter an HTTPS base URL without credentials, a query or a fragment.',
  paused: 'Execution is paused for recovery. Review access before resuming on the host.',
  'attempt-uncertain': 'Check for work already performed and record the outcome before retrying.',
  'verified-model': 'This provider supplied model metadata. Look it up again to refresh it.',
  'tools-with-reasoning':
    'This provider route cannot combine function tools with reasoning. Configure a compatible gateway route or model.',
  'connection-disabled': 'Enable the connection or choose another provider.',
  'model-not-allowed': 'Choose an allowed model for this provider.',
  'runner-timeout': 'The relay timed out. Check the relay and provider connection.',
  'test-timeout':
    'The provider test timed out. Check the connection or try a lower thinking level.',
  'test-no-reply':
    'The provider returned no text reply. Check the model, thinking level and protocol.',
  'test-rejected': 'The provider rejected the request. Check the model and thinking level.',
  'connection-failed': 'Could not reach Hive. Check the connection and try again.',
  'invalid-thinking': 'The provider rejected the thinking setting. Check supported effort levels.',
  'invalid-tools': 'The provider rejected the tool definitions. Check model tool support.',
  'invalid-model': 'The provider rejected the model ID. Check the selected model.',
  'unexpected-provider-response':
    'Expected a streaming response. Check the provider protocol and route.',
  'provider-response-too-large':
    'The provider stream exceeded the size limit. Check the trace before retrying.',
  'provider-stream-error': 'The provider interrupted the stream. Check the trace before retrying.',
  'provider-rejected': 'The provider rejected the request. Check the server logs for details.',
  'provider-authentication':
    'The provider rejected the selected key. Check its access or rotate it.',
  'authorize-denied': 'Provider access changed. Check the grant, selected key and connection.',
  'relay-unavailable': 'The provider relay is unavailable. Check the relay on the Hive host.',
  'provider-rate-limit': 'The provider rate limit was reached. Check capacity before retrying.',
  'unexpected-tools':
    'Hive rejected the outgoing tool list. Check the runner version and assignment permissions before retrying.',
  'invalid-provider-response':
    'The provider returned an unsupported response. Check the selected streaming protocol.',
  'provider-unavailable': 'The provider is unavailable. Check the selected service.',
  'provider-model-withdrawn':
    'The saved model is no longer available. Review the binding and save an available model.',
  'provider-effort-withdrawn':
    'Automation stopped after a past thinking level change. Review and save to enable it again.',
  'provider-destination-changed':
    'The saved provider destination changed. Review the binding before enabling automation.',
  'unsupported-model': 'The provider does not support the selected model.',
  'unsupported-parameter': 'The provider rejected a request parameter.',
  'missing-tool-support': 'The provider must support function calls.',
  'usage-unconfirmed': 'Usage could not be confirmed. Check charges before retrying.',
  'session-access-denied': 'Check the runner enrollment and session secret before granting access.',
  'missing-usage': 'The provider omitted usage. Check charges before retrying.',
  'invalid-usage':
    'The provider returned inconsistent token counts. Check charges before retrying.',
  'provider-transport': 'Could not reach the provider. Check the connection and TLS.',
  'provider-redirect': 'The provider returned a redirect. Verify the saved destination.',
  'turn-limit':
    'The run reached its turn limit. Check saved progress and the agent’s Maximum turns setting before retrying.',
  'pending-write': 'Hive is still checking this change. Check its status again.',
  'cancelled-write': 'Hive cancelled the change. Refresh before editing again.',
  'recovery-storage': 'Allow session storage to confirm changes in this tab.',
  'reconciliation-required': 'Use Reconnect to check the previous change first.',
  unauthenticated: 'Sign in again to manage provider settings.',
};
export function explain(code: string) {
  return messages[code] ?? code.replaceAll('-', ' ');
}

const portableMessages: Readonly<Record<string, string>> = {
  'invalid-url':
    'Enter an explicit HTTP or HTTPS base URL without credentials, a query or a fragment.',
  'invalid-input': 'Check the provider settings and try again.',
  'invalid-provider': 'Check the protocol and enter a valid API key.',
  'replacement-key-required': 'Enter the API key for this URL and protocol.',
  'config-changed': 'The provider file changed outside Hive. Reconcile it before trying again.',
  'not-found': 'This saved provider is not available. Refresh settings before trying again.',
  'owner-required': 'Sign in as the owner to manage provider settings.',
  'providers-disabled': 'Provider settings are unavailable during recovery.',
  'provider-not-found': 'GET returned 404. Check the base URL and protocol.',
  'provider-method-not-allowed': 'GET returned 405. Check the base URL and protocol.',
  'provider-redirect': 'GET returned a redirect. Enter the final base URL instead.',
  'provider-rejected': 'GET was rejected by the provider. Check its status and base URL.',
  'provider-timeout': 'The provider did not finish listing models in time. Check its connection.',
  'invalid-model-page': 'The provider returned an invalid model list. Check the URL and protocol.',
  'invalid-model-cursor': 'The provider returned invalid pagination. No partial list was loaded.',
  'model-page-limit': 'The provider returned too much model data. No partial list was loaded.',
  'invalid-model-list': 'The provider returned invalid model IDs. Check its model list.',
  'model-credential-echo':
    'The provider returned sensitive data instead of safe model IDs. Check the endpoint.',
  'invalid-response': 'Hive could not verify the response. Refresh settings before retrying.',
  'connection-failed': 'Hive did not return a response. Check your connection to Hive.',
};

export function explainPortable(code: string) {
  const known = Object.hasOwn(portableMessages, code) ? portableMessages : messages;
  return (
    (Object.hasOwn(known, code) ? known[code] : undefined) ??
    'Could not complete this provider request. Check the settings and try again.'
  );
}

export const credentialEchoWarning =
  'Hive blocked sensitive data in the MCP response. Check the server and rotate exposed credentials before retrying.';

function explainRegistry(code: string) {
  switch (code) {
    case 'cancelled-write':
      return 'The change was cancelled. Refresh the registry before editing again.';
    case 'secret-name-conflict':
      return 'A secret already uses this name.';
    case 'credential-echo':
      return credentialEchoWarning;
    case 'connection-credential-required':
      return 'Edit the restored connection and enter fresh credentials before retrying.';
    case 'registry-key-unavailable':
      return 'The registry key is unavailable. Restore the matching key before using secrets.';
    case 'stale-revision':
      return 'Registry settings changed. Refresh the registry and review the current permissions before saving.';
    case 'invalid-input':
      return 'Check the settings, secret destinations and credentials.';
    case 'unauthenticated':
      return 'Sign in again to manage the registry.';
    default:
      return 'Hive could not save the registry change. Check the connection, credentials and permissions.';
  }
}

const readFailure = 'Hive could not load these settings. Refresh to try again.';
const Receipt = z.object({ operationId: z.uuid(), revision: z.int().positive() });
const RuntimeTarget = z.object({ id: z.uuid(), generation: z.int().positive() });
const Pending = z.object({
  operationId: z.uuid(),
  expectedRevision: z.int().nonnegative().nullable(),
  runtimeTarget: RuntimeTarget.optional(),
  section: z.enum([...portableSections, ...relaySections]).optional(),
});
type Pending = z.infer<typeof Pending> & { onRecovered?: () => void };

function readPending(key: string): Pending | null | 'unavailable' {
  try {
    const raw = sessionStorage.getItem(key);
    return raw === null ? null : Pending.parse(JSON.parse(raw) as unknown);
  } catch {
    return 'unavailable' as const;
  }
}

export function useControls<T>(
  companyId: CompanyId,
  path: '/api/providers' | '/api/tool-policy' | '/api/runtime' | '/api/registry',
  schema: z.ZodType<T>,
  readQuery = '',
  { keepData = false, observe = false } = {},
) {
  const key = 'hive.operation.' + companyId + path;
  const [pending, setPending] = useState(() => readPending(key));
  const activeSettings = useContext(ActiveSettings);
  const latest = useContext(LatestWrite);
  // A save can outlive navigation to another section. Record its section alongside the operation ID.
  const [writing, setWriting] = useState<boolean | SettingsSection>(false);
  const busy = writing !== false;
  const [error, setError] = useState('');
  const [confirmed, setConfirmed] = useState<{
    operationId: string;
    revision: number;
    section: SettingsSection | undefined;
    displaySection: SettingsSection | undefined;
  }>();
  const [generation, setGeneration] = useState(0);
  const readKey = path + '?' + readQuery;
  const [snapshot, setSnapshot] = useState<{ key: string; value: T }>();
  const [confirming, setConfirming] = useState(false);
  const data = snapshot?.key === readKey ? snapshot.value : undefined;
  function refresh() {
    setError('');
    setGeneration((n) => n + 1);
  }
  useEffect(() => {
    let active = true;
    let timer = 0;
    window.addEventListener('hive:reconnected', refresh);
    window.addEventListener('hive:owner-controls-changed', refresh);
    function visibilityChanged() {
      if (document.hidden) window.clearTimeout(timer);
      else refresh();
    }
    if (observe) document.addEventListener('visibilitychange', visibilityChanged);
    async function load() {
      if (observe && document.hidden) return;
      try {
        const value = await request(path, schema, undefined, readQuery);
        if (active) {
          setSnapshot({ key: readKey, value });
          setError((previous) => (previous === readFailure ? '' : previous));
          setConfirming(false);
        }
      } catch {
        if (active) {
          if (observe) setSnapshot(undefined);
          setError((previous) => previous || readFailure);
        }
      } finally {
        if (active && observe && !document.hidden)
          timer = window.setTimeout(() => void load(), 4_000);
      }
    }
    void load();
    return () => {
      active = false;
      window.clearTimeout(timer);
      if (observe) document.removeEventListener('visibilitychange', visibilityChanged);
      window.removeEventListener('hive:reconnected', refresh);
      window.removeEventListener('hive:owner-controls-changed', refresh);
    };
  }, [path, schema, generation, readQuery, readKey, observe]);

  async function run(operation: Pending, payload?: Record<string, unknown>, cancel = false) {
    const { operationId, expectedRevision } = operation;
    const filePath =
      path !== '/api/providers'
        ? undefined
        : payload?.kind === 'file'
          ? '/api/providers/file'
          : payload?.kind === 'share'
            ? '/api/providers/shares/use'
            : undefined;
    const confirmation = Receipt.refine(
      (value) =>
        value.operationId === operationId &&
        (expectedRevision === null || value.revision === expectedRevision + 1),
    );
    try {
      const receipt = payload
        ? await request(filePath ?? path, confirmation, {
            ...payload,
            ...(filePath ? { kind: undefined } : {}),
            operationId,
            ...(expectedRevision === null ? {} : { expectedRevision }),
          })
        : await request(
            (path === '/api/registry' ? path : '/api/providers') + '/operations/' + operationId,
            confirmation,
            cancel ? {} : undefined,
          );
      sessionStorage.removeItem(key);
      setPending(null);
      if (!keepData) setSnapshot(undefined);
      setConfirming(true);
      // Legacy recoveries lack an origin. Display the receipt where checked,
      // without treating that editor as the author of the revision.
      setConfirmed({
        operationId,
        revision: receipt.revision,
        section: operation.section,
        displaySection: activeSettings ? (operation.section ?? activeSettings.section) : undefined,
      });
      if (path === '/api/runtime') {
        window.dispatchEvent(
          new CustomEvent('hive:runtime-confirmed', {
            detail: { companyId, revision: receipt.revision },
          }),
        );
      }
      window.dispatchEvent(new Event('hive:owner-controls-changed'));
      return true;
    } catch (error) {
      // Refresh may have paused the connection before discovery failed. Read
      // the last complete catalog again without clearing the specific error.
      if (path === '/api/registry' && payload?.action === 'refresh') {
        setConfirming(true);
        setGeneration((current) => current + 1);
      }
      if (
        error instanceof AccessFailure &&
        (error.code === 'cancelled-write' ||
          (payload && path === '/api/providers' && error.code === 'runner-offline') ||
          (payload && !error.unconfirmed && error.code !== 'pending-write'))
      ) {
        sessionStorage.removeItem(key);
        setPending(null);
        setError(
          path === '/api/registry'
            ? explainRegistry(error.code)
            : filePath
              ? explainPortable(error.code)
              : explain(error.code),
        );
      } else {
        setPending(operation);
        setError(
          error instanceof AccessFailure &&
            (error.code === 'pending-write' || error.code === 'unauthenticated')
            ? explain(error.code)
            : 'Change unconfirmed. Check the original operation before trying again.',
        );
      }
      return false;
    }
  }

  async function save(
    build: (operationId: string) => Promise<Record<string, unknown>> | Record<string, unknown>,
    expectedRevision: number | null = null,
    onRecovered?: () => void,
  ) {
    if (busy || pending || confirming) return false;
    setWriting(activeSettings?.section ?? true);
    setError('');
    setConfirmed(undefined);
    try {
      if (unconfirmedWrite()) throw new AccessFailure('reconciliation-required', false);
      const operationId = randomUUID();
      latest?.[1](operationId);
      const payload = await build(operationId);
      const runtimeTarget =
        path === '/api/runtime'
          ? RuntimeTarget.safeParse({
              id: payload.attemptId,
              generation: payload.expectedGeneration,
            })
          : null;
      const operation = {
        operationId,
        expectedRevision,
        ...(activeSettings ? { section: activeSettings.section } : {}),
        ...(runtimeTarget?.success ? { runtimeTarget: runtimeTarget.data } : {}),
      };
      if (readPending(key) !== null) throw new AccessFailure('recovery-storage', false);
      sessionStorage.setItem(key, JSON.stringify(operation));
      // Only the open editor can resume after a lost response. Keep its callback out of storage.
      return await run(onRecovered ? { ...operation, onRecovered } : operation, payload);
    } catch (error) {
      setError(
        error instanceof AccessFailure
          ? explain(error.code)
          : 'Could not prepare this change. Check encryption and session storage.',
      );
      return false;
    } finally {
      setWriting(false);
    }
  }
  async function check(cancel = false) {
    if (!pending || pending === 'unavailable' || busy) return;
    latest?.[1](pending.operationId);
    setWriting(true);
    setError('');
    setConfirmed(undefined);
    try {
      if (await run(pending, undefined, cancel)) pending.onRecovered?.();
    } finally {
      setWriting(false);
    }
  }
  return {
    data,
    save,
    refresh,
    busy,
    savingSection: typeof writing === 'string' ? writing : null,
    locked: busy || !!pending || confirming,
    error: pending === 'unavailable' ? explain('recovery-storage') : error,
    confirmed,
    notice:
      confirmed &&
      confirmed.displaySection === activeSettings?.section &&
      (!latest || latest[0] === confirmed.operationId)
        ? (!activeSettings && confirmed.section ? settingsLabels[confirmed.section] + ' · ' : '') +
          'Confirmed revision ' +
          String(confirmed.revision) +
          '.'
        : '',
    pending: pending && pending !== 'unavailable' ? pending.operationId : null,
    pendingRuntimeTarget: pending && pending !== 'unavailable' ? pending.runtimeTarget : undefined,
    check,
  };
}
