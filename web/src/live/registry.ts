import { v4 as randomUUID } from 'uuid';
import { z } from 'zod';
import { AgentIdSchema, type AgentId } from '../features/agents/agent';
import { request } from './api';

const Target = z.object({ secretId: z.uuid(), target: z.string() });
const Profile = z.object({
  agentId: AgentIdSchema,
  connections: z.array(z.object({ id: z.uuid(), excluded: z.array(z.string()) })),
  installers: z.array(z.enum(['git', 'gh'])),
  bindings: z.array(Target),
  setup: z.string(),
});
export type Profile = z.infer<typeof Profile>;
const Secret = z.object({
  id: z.uuid(),
  name: z.string(),
  kind: z.enum(['string', 'file']),
  version: z.int().positive(),
  revoked: z.boolean(),
});
export type Secret = z.infer<typeof Secret>;
export const AuthKind = z.enum(['bearer', 'headers', 'oauth', 'clientCredentials']);
const Tool = z.object({
  name: z.string().min(1),
  description: z.string(),
  inputSchema: z.record(z.string(), z.unknown()),
  enabled: z.boolean(),
});
export type Tool = z.infer<typeof Tool>;
const Connection = z.object({
  id: z.uuid(),
  name: z.string(),
  url: z.url({ protocol: /^https?$/ }),
  auth: AuthKind,
  enabled: z.boolean(),
  stale: z.boolean(),
  tools: z.array(Tool),
});
export type Connection = z.infer<typeof Connection>;
export const Registry = z.object({
  revision: z.int().nonnegative(),
  agents: z.array(z.object({ id: AgentIdSchema, name: z.string() })),
  secrets: z.array(Secret),
  profiles: z.array(Profile),
  connections: z.array(Connection),
});
export type Registry = z.infer<typeof Registry>;
export type Credential =
  | { kind: 'bearer'; token: string }
  | { kind: 'headers'; headers: Record<string, string> }
  | { kind: 'oauth'; grantId: string }
  | {
      kind: 'clientCredentials';
      clientId: string;
      clientSecret: string;
      tokenUrl: string;
      scope: string;
    };
export type Destination = { id?: string; name: string; url: string; credential: Credential };
export type RegistryChange =
  | { action: 'secret'; id?: string; name: string; kind: Secret['kind']; value: string }
  | { action: 'revoke' | 'refresh'; id: string }
  | { action: 'profile'; profile: Profile }
  | { action: 'tool'; id: string; tool: string; enabled: boolean; affected: AgentId[] }
  | { action: 'enable'; id: string; enabled: boolean; affected: AgentId[] }
  | ({ action: 'connection' } & Destination);
export type Save = (change: RegistryChange, onRecovered?: () => void) => Promise<boolean>;

export function testConnection(destination: Destination, expectedRevision: number) {
  return request('/api/registry', z.object({ tools: z.array(Tool) }), {
    ...destination,
    expectedRevision,
    action: 'test',
    operationId: randomUUID(),
  });
}

const CallbackUrl = z.url({ protocol: /^https?$/ }).nullable();
export const OAuth = z
  .object({
    callbackUrl: CallbackUrl,
    browserCallbackUrl: CallbackUrl.optional(),
    loopbackAvailable: z.boolean().default(false),
    clients: z.array(z.object({ id: z.string(), createdAt: z.int() })),
  })
  // Older servers only supported browser sign-in at the Codex issuer.
  .transform(({ callbackUrl, browserCallbackUrl = callbackUrl, loopbackAvailable, clients }) => ({
    callbackUrl: browserCallbackUrl,
    codexAvailable: callbackUrl !== null,
    loopbackAvailable,
    clients,
  }));
export function revokeClient(id: string) {
  return request('/api/oauth/revoke', z.object({ ok: z.literal(true) }), { id });
}

const OAuthDestinations = z.object({
  issuer: z.url({ protocol: /^https$/ }),
  tokenUrl: z.url({ protocol: /^https$/ }),
});
export type OAuthDestinations = z.infer<typeof OAuthDestinations>;

export function previewOAuth(url: string, expectedRevision: number, clientId: string) {
  return request('/api/oauth/sign-in', OAuthDestinations, {
    url,
    expectedRevision,
    clientId,
    preview: true,
  });
}

export function signIn(
  url: string,
  expectedRevision: number,
  clientId: string,
  clientSecret: string,
  scope: string,
  destinations?: OAuthDestinations,
) {
  return request(
    '/api/oauth/sign-in',
    z.object({ authorizationUrl: z.url({ protocol: /^https$/ }), nonce: z.string().min(1) }),
    {
      url,
      expectedRevision,
      clientId: clientId || undefined,
      clientSecret: clientSecret || undefined,
      scope: scope || undefined,
      confirmedIssuer: destinations?.issuer,
      confirmedTokenUrl: destinations?.tokenUrl,
    },
  );
}
export const GrantMessage = z.object({
  type: z.literal('hive-oauth'),
  nonce: z.string(),
  grantId: z.uuid(),
});
