import { z } from 'zod';

const SessionSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('enrollment-required') }),
  z.object({ status: z.literal('sign-in-required') }),
  z.object({ status: z.literal('authenticated'), ownerId: z.uuid(), company: z.null() }),
]);
const CredentialSchema = z.object({
  credential: z.object({ id: z.uuid(), operationId: z.uuid() }).nullable(),
});
const MintSchema = z.object({ id: z.uuid(), token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });

export type LiveSession = z.infer<typeof SessionSchema>;
export type Credential = z.infer<typeof CredentialSchema>['credential'];
export type MintedCredential = z.infer<typeof MintSchema> & { operationId: string };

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
export function unconfirmedWrite() {
  return unconfirmedOperation;
}
export function confirmReconciliation(expected: string | undefined) {
  if (unconfirmedOperation === expected) unconfirmedOperation = undefined;
}
async function request(path: string, schema: z.ZodType, body?: Record<string, string>) {
  if (body && unconfirmedWrite()) throw new AccessFailure('reconciliation-required', true);
  const operationId = body?.operationId ?? crypto.randomUUID();
  const parentOperationId = unconfirmedOperation;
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
    response = await fetch(path, {
      method: body ? 'POST' : 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
      headers: {
        'content-type': 'application/json',
        'x-operation-id': operationId,
        ...(parentOperationId ? { 'x-parent-operation-id': parentOperationId } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch {
    if (body) unconfirmedOperation = operationId;
    event('unconfirmed', 'warn', 'connection-failed');
    throw new AccessFailure('connection-failed', Boolean(body));
  }
  if (!response.ok) {
    const parsed = z
      .object({ code: z.string() })
      .safeParse(await response.json().catch(() => null));
    const code = parsed.success ? parsed.data.code : `http-${String(response.status)}`;
    if (body && response.status >= 500) unconfirmedOperation = operationId;
    event('rejected', 'warn', code);
    throw new AccessFailure(code, response.status >= 500 && Boolean(body));
  }
  const parsed = schema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) {
    if (body) unconfirmedOperation = operationId;
    event('unconfirmed', 'warn', 'invalid-response');
    throw new AccessFailure('invalid-response', Boolean(body));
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
export async function mintCredential(): Promise<MintedCredential> {
  const operationId = crypto.randomUUID();
  return {
    ...MintSchema.parse(await request('/api/credential', MintSchema, { operationId })),
    operationId,
  };
}
export async function revokeCredential(credentialId: string): Promise<void> {
  await request('/api/credential/revoke', z.object({ status: z.literal('revoked') }), {
    credentialId,
  });
}
