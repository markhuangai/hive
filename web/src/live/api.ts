import { v4 as randomUUID } from 'uuid';
import { z } from 'zod';
import { CompanySchema } from '../features/organization/company';
import { AgentIdSchema, type AgentId } from '../features/agents/agent';
import { OrganizationSchema } from '../features/organization/reporting';
import type { OrganizationInput } from '../features/organization/reporting';

const SessionSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('enrollment-required') }),
  z.object({ status: z.literal('sign-in-required') }),
  z.object({
    status: z.literal('authenticated'),
    hostedRoot: z.boolean().default(false),
    ownerId: z.uuid(),
    company: CompanySchema.nullable(),
  }),
]);
const SnapshotSchema = z.object({ company: CompanySchema, organization: OrganizationSchema });
const CredentialSchema = z.object({
  credential: z.object({ id: z.uuid(), operationId: z.uuid() }).nullable(),
});
const SettlementSchema = CredentialSchema.extend({
  outcome: z.enum(['committed', 'revoked', 'cancelled']),
});
const PendingMintSchema = z.object({
  subject: z.union([z.literal('owner'), AgentIdSchema]),
  operationId: z.uuid(),
});
const PENDING_MINT_KEY = 'hive.pending-owner-credential-mint';
const MintSchema = z.object({ id: z.uuid(), token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });

export type LiveSession = z.infer<typeof SessionSchema>;
export type Credential = z.infer<typeof CredentialSchema>['credential'];
export type MintedCredential = z.infer<typeof MintSchema> & { operationId: string };
export type LiveSnapshot = z.infer<typeof SnapshotSchema>;

export class AccessFailure extends Error {
  constructor(
    readonly code: string,
    readonly unconfirmed: boolean,
  ) {
    super(code);
  }
}

let sequence = 0;
let unconfirmedOperation: string | undefined;
function setUnconfirmedOperation(value: string | undefined) {
  if (value === unconfirmedOperation) return;
  unconfirmedOperation = value;
  window.dispatchEvent(new Event('hive:pending-write'));
}
function pendingMint() {
  try {
    const raw = window.sessionStorage.getItem(PENDING_MINT_KEY);
    if (raw === null) return undefined;
    return PendingMintSchema.parse(JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}
export function recoveryUnavailable() {
  return pendingMint() === null;
}
export function pendingMintOperation() {
  return pendingMint()?.operationId;
}
export function pendingMintSubject() {
  return pendingMint()?.subject;
}
export function unconfirmedWrite() {
  return pendingMintOperation() ?? unconfirmedOperation;
}
export function confirmReconciliation(expected: string | undefined, settledMint = false) {
  if (expected && pendingMintOperation() === expected) {
    if (!settledMint) return;
    window.sessionStorage.removeItem(PENDING_MINT_KEY);
    window.dispatchEvent(new Event('hive:pending-write'));
  }
  if (unconfirmedOperation === expected) setUnconfirmedOperation(undefined);
}
export async function request<T>(
  path: string,
  schema: z.ZodType<T>,
  body?: Record<string, unknown>,
  query = '',
): Promise<T> {
  const ticketWrite = path === '/api/tickets' || path.startsWith('/api/tickets/');
  const rootRequest = /^\/api\/root(?:[/?]|$)/u.test(path);
  const sessionWrite =
    body &&
    !ticketWrite &&
    !rootRequest &&
    path !== '/api/tool-policy' &&
    path !== '/api/runners' &&
    path !== '/api/providers' &&
    path !== '/api/runtime' &&
    path !== '/api/registry' &&
    !path.startsWith('/api/registry/operations/') &&
    !path.startsWith('/api/oauth/') &&
    !path.startsWith('/api/providers/') &&
    !/^\/api\/agents\/[^/]+\/start-mode$/u.test(path);
  if (body && recoveryUnavailable() && path.includes('credential'))
    throw new AccessFailure('recovery-storage', true);
  const pending = unconfirmedWrite();
  const mint = pendingMintOperation();
  const settlement = path === '/api/credential/settle';
  if (
    body &&
    pending &&
    !(
      mint === pending &&
      ((path === '/api/credential' && body.operationId === pending) ||
        (path === '/api/agent-credential' && body.operationId === pending) ||
        (settlement && body.operationId === pending) ||
        path === '/api/sign-in')
    )
  )
    throw new AccessFailure('reconciliation-required', true);
  const suppliedOperation = typeof body?.operationId === 'string' ? body.operationId : undefined;
  const operationId = settlement ? randomUUID() : (suppliedOperation ?? randomUUID());
  const parentOperationId = pending;
  const event = (outcome: string, level: 'info' | 'warn', reason = '') => {
    console[level](
      'Hive access',
      JSON.stringify({
        event: 'owner.access',
        parentOperationId,
        operationId,
        sequence: ++sequence,
        at: new Date().toISOString(),
        outcome,
        reason,
        routeFamily: path,
        transport: 'http',
      }),
    );
  };
  event('started', 'info');
  let response: Response;
  try {
    response = await fetch(query ? path + '?' + query : path, {
      method: body ? 'POST' : 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      signal: AbortSignal.timeout(
        path === '/api/providers/test' ||
          path === '/api/providers/models' ||
          path === '/api/providers/discover' ||
          path === '/api/providers/shares/use' ||
          path === '/api/registry' ||
          path === '/api/oauth/sign-in'
          ? 25_000
          : path === '/api/providers/pricing'
            ? 20_000
            : 10_000,
      ),
      headers: {
        'content-type': 'application/json',
        'x-operation-id': operationId,
        ...(parentOperationId ? { 'x-parent-operation-id': parentOperationId } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch {
    if (sessionWrite && !mint) setUnconfirmedOperation(operationId);
    event('unconfirmed', 'warn', 'connection-failed');
    throw new AccessFailure('connection-failed', Boolean(body));
  }
  if (!response.ok) {
    const parsed = z
      .object({ code: z.string() })
      .safeParse(await response.json().catch(() => null));
    const code = parsed.success ? parsed.data.code : `http-${String(response.status)}`;
    if (sessionWrite && response.status >= 500 && !mint) setUnconfirmedOperation(operationId);
    event('rejected', 'warn', code);
    if (
      rootRequest &&
      (response.status === 401 || (response.status === 403 && code === 'owner-required'))
    ) {
      window.dispatchEvent(new Event('hive:root-access-ended'));
      throw new AccessFailure('unauthenticated', false);
    }
    throw new AccessFailure(code, response.status >= 500 && Boolean(body));
  }
  const parsed = schema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) {
    if (sessionWrite && !mint) setUnconfirmedOperation(operationId);
    event('unconfirmed', 'warn', 'invalid-response');
    throw new AccessFailure('invalid-response', Boolean(body));
  }
  if (body && (ticketWrite || path === '/api/organization')) {
    try {
      const channel = new BroadcastChannel('hive:work');
      channel.postMessage(operationId);
      channel.close();
    } catch {
      event('updates-unavailable', 'warn');
    }
  }
  event('completed', 'info');
  return parsed.data;
}

export async function readSession(): Promise<LiveSession> {
  return SessionSchema.parse(await request('/api/session', SessionSchema));
}
export async function readCredential(): Promise<Credential> {
  return CredentialSchema.parse(await request('/api/credential', CredentialSchema)).credential;
}
export async function readOrganization(): Promise<LiveSnapshot | null> {
  return z
    .object({ snapshot: SnapshotSchema.nullable() })
    .parse(await request('/api/organization', z.object({ snapshot: SnapshotSchema.nullable() })))
    .snapshot;
}
export async function setupCompany(
  companyName: string,
  rootManagerName: string,
): Promise<LiveSnapshot> {
  const key = 'hive.company-setup';
  const operationId = z.uuid().parse(sessionStorage.getItem(key) ?? randomUUID());
  sessionStorage.setItem(key, operationId);
  const result = await submitSetup(companyName, rootManagerName, operationId);
  sessionStorage.removeItem(key);
  return result;
}
async function submitSetup(companyName: string, rootManagerName: string, operationId: string) {
  return SnapshotSchema.parse(
    await request('/api/company', SnapshotSchema, { operationId, companyName, rootManagerName }),
  );
}
export async function saveOrganization(input: OrganizationInput) {
  const schema = z.object({ status: z.literal('saved'), organization: OrganizationSchema });
  return schema.parse(
    await request('/api/organization', schema, {
      expectedRevision: input.expectedRevision,
      change: input.change,
    }),
  );
}
export async function enroll(code: string, password: string): Promise<void> {
  await request('/api/enroll', z.object({ status: z.literal('enrolled'), ownerId: z.uuid() }), {
    code,
    password,
  });
}
export async function signIn(password: string): Promise<LiveSession> {
  return SessionSchema.parse(await request('/api/sign-in', SessionSchema, { password }));
}
export async function signOut(): Promise<void> {
  await request('/api/sign-out', z.object({ status: z.literal('signed-out') }), {});
}
async function mintForSubject(subject: 'owner' | AgentId): Promise<MintedCredential> {
  const operationId = randomUUID();
  if (recoveryUnavailable()) throw new AccessFailure('recovery-storage', true);
  if (unconfirmedWrite()) throw new AccessFailure('reconciliation-required', true);
  try {
    window.sessionStorage.setItem(PENDING_MINT_KEY, JSON.stringify({ subject, operationId }));
    window.dispatchEvent(new Event('hive:pending-write'));
  } catch {
    throw new AccessFailure('recovery-storage', false);
  }
  try {
    const minted = MintSchema.parse(
      await request(
        subject === 'owner' ? '/api/credential' : '/api/agent-credential',
        MintSchema,
        subject === 'owner' ? { operationId } : { operationId, agentId: subject },
      ),
    );
    confirmReconciliation(operationId, true);
    return { ...minted, operationId };
  } catch (error) {
    if (error instanceof AccessFailure && !error.unconfirmed)
      confirmReconciliation(operationId, true);
    throw error;
  }
}
export async function mintCredential(): Promise<MintedCredential> {
  return mintForSubject('owner');
}
export async function mintAgentCredential(agentId: AgentId): Promise<MintedCredential> {
  return mintForSubject(agentId);
}
export async function readAgentCredential(agentId: AgentId): Promise<Credential> {
  return CredentialSchema.parse(
    await request(`/api/agent-credential?agentId=${encodeURIComponent(agentId)}`, CredentialSchema),
  ).credential;
}
export async function revokeAgentCredential(agentId: AgentId, credentialId: string): Promise<void> {
  await request('/api/agent-credential/revoke', z.object({ status: z.literal('revoked') }), {
    agentId,
    credentialId,
  });
}
export async function settleCredentialMint(
  operationId: string,
): Promise<z.infer<typeof SettlementSchema>> {
  const subject = pendingMintSubject();
  return SettlementSchema.parse(
    await request(
      '/api/credential/settle',
      SettlementSchema,
      subject && subject !== 'owner' ? { operationId, agentId: subject } : { operationId },
    ),
  );
}
export async function revokeCredential(credentialId: string): Promise<void> {
  await request('/api/credential/revoke', z.object({ status: z.literal('revoked') }), {
    credentialId,
  });
}
