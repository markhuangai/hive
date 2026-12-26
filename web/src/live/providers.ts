import { CompactEncrypt, importSPKI } from 'jose';
import { z } from 'zod';
import { AgentIdSchema, Harness, type AgentId } from '../features/agents/agent';
import { CompanyIdSchema } from '../features/organization/company';
import { AccessFailure, request } from './api';
import type { OptionalStartModeEdit } from './start';

const Revision = z.int().nonnegative();
const Id = z.uuid();
const Name = z.string().trim().min(1);
const URLText = z
  .string()
  .max(2048)
  .refine((value) => !/[?#\s\\]/u.test(value));
export const Destination = URLText.regex(/^https:\/\/[^/@]+(?:\/|$)/iu).pipe(
  z.url({ protocol: /^https$/ }),
);
export const PortableDestination = URLText.regex(/^https?:\/\/[^/@]+(?:\/|$)/u)
  .refine((value) => !/\p{Cc}/u.test(value) && new TextEncoder().encode(value).byteLength <= 2048)
  .pipe(z.url({ protocol: /^https?$/ }));
export type PortableProtocol = 'messages' | 'responses';
export type PortableAuth = 'bearer' | 'x-api-key';

export function discoveryTarget(baseUrl: string, protocol: PortableProtocol) {
  const parsed = PortableDestination.safeParse(baseUrl);
  if (!parsed.success) return null;
  const suffix = protocol === 'messages' ? '/v1/models' : '/models';
  return new URL(parsed.data.replace(/\/+$/u, '') + suffix).href;
}

export const Provider = z.enum(['claude', 'openai']);
export const Protocol = z.enum(['messages', 'responses', 'chat_completions']);
export { Harness };
const ConnectionSchema = z.object({
  id: Id,
  name: Name,
  provider: Provider,
  protocol: Protocol,
  baseUrl: z.string(),
  enabled: z.boolean(),
  revision: Revision,
  destinationRevision: Revision,
  sharedKeyId: Id.nullable(),
});
const KeySchema = z.object({
  id: Id,
  name: Name,
  privateOwner: AgentIdSchema.nullable(),
  version: z.int().positive(),
  revoked: z.boolean(),
  grants: z.array(AgentIdSchema),
  approved: z.array(z.object({ connectionId: Id, destinationRevision: Revision })),
});
export const Levels = {
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  openai: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'],
} as const;
const Effort = z.enum([...Levels.claude, ...Levels.openai]);
const BindingSchema = z.object({
  harness: Harness.nullable(),
  agentId: AgentIdSchema,
  connectionId: Id,
  keyId: Id,
  model: Name,
  effort: Effort.nullable(),
  maxTurns: z.int().positive(),
  seconds: z.int().positive(),
  budget: z.number().positive().nullable(),
  enabled: z.boolean(),
  destinationRevision: Revision,
  levels: z.array(Effort),
  reason: z.string().nullable(),
});
const Rate = z.number().nonnegative();
const TextRates = z.object({
  input: Rate,
  output: Rate,
  cacheRead: Rate.optional(),
  cacheWrite: Rate.optional(),
  reasoning: Rate.optional(),
});
const Rates = TextRates.extend({ tiers: z.array(TextRates.extend({ size: Revision })).max(64) });
const Quote = z.object({
  catalogProvider: Name,
  catalogModel: Name,
  fetchedAt: Revision,
  rates: Rates,
});
export const Preview = z.object({ quoteId: Id, catalog: Quote });
export type RateSheet = z.infer<typeof Rates>;
const Match = z.object({ connectionId: Id, destinationRevision: Revision, model: Name });
const ModelList = z.object({ models: z.array(Name).max(4096) });
export const CatalogSchema = z
  .object({
    portable: z.boolean().optional(),
    configured: z
      .array(
        z.object({
          id: Id,
          auth: z.enum(['bearer', 'x-api-key']),
          keyHint: z
            .string()
            .regex(/^(?:\*{5}|[!-~]{2}\*{5}[!-~]{4})$/u)
            .optional(),
          allowedModels: z.array(z.string()),
          models: z.array(z.string()).nullable(),
          eligibleModels: z.array(Name).max(4096).optional(),
        }),
      )
      .optional(),
    environment: z.array(z.object({ id: Id, name: Name, version: Revision })).optional(),
    environmentGrants: z
      .array(z.object({ id: Id, agentId: AgentIdSchema, runnerId: Id, variable: Name }))
      .optional(),
    enrolled: z.array(z.object({ id: Id, name: Name })).optional(),
    catalogs: z
      .array(
        ModelList.extend({
          connectionId: Id,
          keyId: Id,
          stale: z.boolean(),
          staleReason: z.string().nullish(),
        }),
      )
      .optional(),
    capabilities: z.array(
      Match.extend({
        levels: z.array(Effort),
        verified: z.boolean(),
        source: z.enum(['provider', 'known-model', 'unknown-model', 'needs-refresh']).optional(),
      }),
    ),
    prices: z.array(
      Match.extend({
        catalog: Quote.nullable(),
        price: z.object({
          source: z.enum(['models.dev', 'override', 'manual']),
          revision: Revision,
          rates: Rates,
        }),
      }),
    ),

    revision: Revision,
    companyId: CompanyIdSchema,
    vaultId: z.string().regex(/^[0-9a-f]{32}$/u),
    publicKey: Name.nullable(),
    recoveryKeyId: z
      .string()
      .regex(/^[0-9a-f]{64}$/u)
      .nullable(),
    runnerAvailable: z.boolean(),
    paused: z.boolean(),
    connections: z.array(ConnectionSchema),
    keys: z.array(KeySchema),
    bindings: z.array(BindingSchema),
  })
  .superRefine((catalog, ctx) => {
    const destination = catalog.portable ? PortableDestination : Destination;
    catalog.connections.forEach((connection, index) => {
      if (!destination.safeParse(connection.baseUrl).success)
        ctx.addIssue({
          code: 'custom',
          path: ['connections', index, 'baseUrl'],
          message: 'Invalid provider base URL',
        });
    });
  });
export type Catalog = z.infer<typeof CatalogSchema>;
export type Connection = z.infer<typeof ConnectionSchema>;
export type ProviderKey = z.infer<typeof KeySchema>;
export type Binding = z.infer<typeof BindingSchema>;
export type Effort = z.infer<typeof Effort>;
type NewKey = Pick<ProviderKey, 'id' | 'name' | 'version' | 'privateOwner'> & { value: string };
export type ProviderChange =
  | {
      kind: 'share';
      action: 'add';
      shareId: string;
      previewReceipt: string;
      name: string;
      allowedModels: string[];
    }
  | { kind: 'file'; removeId: string }
  | ({
      kind: 'file';
      id: string | null;
      name: string;
      protocol: PortableProtocol;
      baseUrl: string;
      apiKey?: string;
      auth: PortableAuth;
      allowedModels: string[];
    } & (
      { previewReceipt: string; draftId?: string } | { previewReceipt?: never; draftId?: never }
    ))
  | ({ kind: 'direct'; enabled?: boolean } & OptionalStartModeEdit &
      Pick<Binding, 'agentId' | 'connectionId' | 'model' | 'effort' | 'maxTurns' | 'seconds'>)
  | ({ kind: 'connection'; key?: NewKey } & Omit<Connection, 'revision' | 'destinationRevision'>)
  | { kind: 'remove' | 'revoke'; id: string }
  | { kind: 'key' | 'environment'; key: NewKey }
  | { kind: 'environmentRevoke'; id: string }
  | {
      kind: 'environmentGrant';
      id: string;
      agentId: AgentId;
      runnerId: string;
      variable: string;
      grant: boolean;
    }
  | { kind: 'grant'; id: string; agentId: AgentId; grant: boolean }
  | { kind: 'approve'; id: string; connectionId: string; destinationRevision: number }
  | ({ kind: 'binding' } & OptionalStartModeEdit & Omit<Binding, 'reason' | 'destinationRevision'>)
  | { kind: 'support'; connectionId: string; model: string; levels: Effort[] }
  | ({ kind: 'price'; connectionId: string; model: string } & (
      { quoteId: string } | { rates: z.infer<typeof TextRates> } | { reset: true }
    ))
  | { kind: 'off'; agentId: AgentId };
export type SaveProvider = (
  change: ProviderChange,
  expectedRevision?: number,
  onRecovered?: () => void,
) => Promise<boolean>;

export function approved(key: ProviderKey, connection: Connection) {
  return key.approved.some(
    (a) =>
      a.connectionId === connection.id && a.destinationRevision === connection.destinationRevision,
  );
}

export function eligible(key: ProviderKey, agentId: AgentId) {
  return (
    !key.revoked &&
    (key.privateOwner === null ? key.grants.includes(agentId) : key.privateOwner === agentId)
  );
}

export function canEncrypt(catalog: Catalog) {
  return (
    window.isSecureContext &&
    catalog.runnerAvailable &&
    !!catalog.publicKey &&
    !!catalog.recoveryKeyId &&
    !catalog.paused
  );
}

export async function encodeChange(catalog: Catalog, change: ProviderChange, operationId: string) {
  if (!('key' in change)) return change;
  if (!canEncrypt(catalog) || !catalog.publicKey || !catalog.recoveryKeyId)
    throw new AccessFailure('runner-offline', false);
  const { value, ...key } = change.key;
  const context = {
    ...(change.kind === 'environment' ? { purpose: 'session-environment' } : {}),
    vaultId: catalog.vaultId,
    companyId: catalog.companyId,
    secretId: key.id,
    privateOwner: key.privateOwner,
    version: key.version,
    operationId,
    recoveryKeyId: catalog.recoveryKeyId,
  };
  const publicKey = await importSPKI(catalog.publicKey, 'RSA-OAEP-256');
  const ciphertext = await new CompactEncrypt(new TextEncoder().encode(value))
    .setProtectedHeader({
      alg: 'RSA-OAEP-256',
      enc: 'A256GCM',
      kid: catalog.recoveryKeyId,
      hive: context,
    })
    .encrypt(publicKey);
  const encrypted = { ...key, ciphertext };
  return change.kind === 'key' || change.kind === 'environment'
    ? { kind: change.kind, ...encrypted }
    : { ...change, key: encrypted };
}

export type ProviderTest = Pick<Binding, 'agentId' | 'connectionId' | 'model' | 'effort'> & {
  keyId?: string;
  expectedRevision: number;
};

export function testProvider(selection: ProviderTest) {
  return request('/api/providers/test', z.object({ replied: z.literal(true) }), selection);
}

export async function modelLevels(
  input: Pick<Binding, 'agentId' | 'keyId' | 'connectionId' | 'model'>,
) {
  const metadata = await request(
    '/api/providers/model',
    z.object({ levels: z.array(Effort) }),
    input,
  );
  return Levels.claude.filter((level) => metadata.levels.includes(level));
}

export function refreshModels(input: Pick<Binding, 'agentId' | 'keyId' | 'connectionId'>) {
  return request('/api/providers/models', ModelList, input);
}

type Discovery = { expectedRevision: number } & (
  | { id: string }
  | {
      draft: {
        id?: string;
        baseUrl: string;
        protocol: PortableProtocol;
        auth: PortableAuth;
        apiKey?: string;
      };
    }
);
const PortableIDs = z
  .array(
    z
      .string()
      .max(200)
      .regex(/^[A-Za-z0-9_.:/@][A-Za-z0-9_.:/@-]*$/u)
      .refine((id) => id !== '.' && id !== '..'),
  )
  .max(4096)
  .refine((ids) => new Set(ids).size === ids.length);

export type PreviewHandle = { previewReceipt: string; draftId?: string };
export type PortableListing = { models: string[]; revision: number } & (
  PreviewHandle | { previewReceipt?: never; draftId?: never }
);

export function discoverPortable(input: Discovery): Promise<PortableListing> {
  const preview = 'draft' in input;
  const result = {
    models: PortableIDs,
    revision: z.literal(input.expectedRevision + (preview ? 0 : 1)),
  };
  if (!preview) return request('/api/providers/discover', z.strictObject(result), input);
  const withHandle = { ...result, previewReceipt: z.uuid() };
  return request(
    '/api/providers/discover',
    input.draft.id
      ? z.strictObject(withHandle)
      : z.strictObject({ ...withHandle, draftId: z.uuid() }),
    input,
  );
}
