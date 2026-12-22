import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { model, effort } from './provider.ts';
import { id } from './vault.ts';
import { priceSchema } from './pricing.ts';
import { off, toolPolicy } from './tool-policy.ts';
import manifest from '../package.json' with { type: 'json' };

let installedVersion = manifest.version;
export function setCliVersion(version: string) {
  installedVersion = version;
}
export const instanceId = randomUUID();
export const start = z.object({
  harness: z.enum(['claude', 'codex']).optional(),
  provider: z.enum(['claude', 'openai']).default('claude'),
  price: priceSchema.nullable().default(null),
  toolPolicy: toolPolicy.default(off),
  instance: z.uuid().optional(),
  runnerId: z.uuid().optional(),
  runnerEpoch: z.int().positive().optional(),
  leaseUntil: z.int().positive().optional(),
  connectionRevision: z.int().positive().optional(),
  attemptId: id,
  operationId: z.uuid(),
  installationId: id,
  agentId: id,
  ticketKey: id,
  actionId: id,
  actionKind: id,
  claimId: id,
  model,
  effort: z.enum([...effort.options, 'none', 'minimal']).nullable(),
  slot: z.int().positive(),
  generation: z.int().positive(),
  maxTurns: z.int().positive().max(10000),
  seconds: z.int().positive().max(86400),
  direct: z.literal(true).optional(),
  installers: z
    .array(z.enum(['git', 'gh']))
    .max(2)
    .refine((ids) => new Set(ids).size === ids.length)
    .optional(),
  budget: z.number().positive().nullable(),
  tools: z
    .array(
      z
        .string()
        .regex(
          /^(?:ticket_[a-z_]+|search_tools|call_tool|attachment_(?:list|read|copy|publish)|file_(?:read|write)|shell_run|web_read)$/,
        ),
    )
    .min(1)
    .max(64),
  prompt: z.string().min(1),
  token: z
    .string()
    .min(32)
    .max(4096)
    .regex(/^[!-~]+$/),
  connectionId: id,
  destinationRevision: z.int().positive(),
  keyId: id,
  keyVersion: z.int().positive(),
});
export type Start = z.infer<typeof start>;
export const assignment = start.refine(
  (job) =>
    (job.direct
      ? !!job.harness && job.price === null && job.budget === null
      : job.installers === undefined && job.price !== null && job.budget !== null) &&
    new Set(job.tools).size === job.tools.length &&
    // A native assignment is pinned to its protocol's CLI, not just a similarly named model.
    (!job.harness || (job.harness === 'claude') === (job.provider === 'claude')) &&
    (job.provider === 'claude'
      ? job.effort === null || effort.safeParse(job.effort).success
      : job.effort !== 'max'),
);
export function adapterVersion(job?: Start) {
  return job?.harness ? installedVersion : manifest.version;
}
export const cancel = start.pick({ attemptId: true });
export type Result = {
  kind: 'result' | 'failure';
  reason: string;
  subtype?: string;
  usage?: { inputTokens: number; outputTokens: number; costUsd: number | null };
};
export type Receipt = (Result | { kind: 'exit'; reason: string }) & {
  sequence: number;
  sdkVersion: string;
};

export class RunFailure extends Error {}

const levels = ['error', 'warn', 'info', 'debug', 'trace'] as const;
const threshold = levels.findIndex((level) => level === process.env.HIVE_LOG?.toLowerCase());
let sequence = 0;
export function log(
  level: (typeof levels)[number],
  event: string,
  fields: Record<string, unknown> = {},
  job?: Start,
) {
  if (levels.indexOf(level) > (threshold === -1 ? 2 : threshold)) return;
  const ids = job
    ? {
        operationId: job.operationId,
        executionAttemptId: job.attemptId,
        installationId: job.installationId,
        agentId: job.agentId,
        ticketKey: job.ticketKey,
        principalKind: 'agent',
        principalId: job.agentId,
        slot: job.slot,
        generation: job.generation,
        actionKind: job.actionKind,
        actionId: job.actionId,
        expectedAttemptId: job.claimId,
        connectionId: job.connectionId,
        connectionRevision: job.connectionRevision,
        runnerId: job.runnerId,
        runnerEpoch: job.runnerEpoch,
        destinationRevision: job.destinationRevision,
        keyId: job.keyId,
        keyVersion: job.keyVersion,
        // The runner needs the executable model but cannot verify Hive's
        // private settings for telemetry. Join the server's safe claim label.
        omittedModelCount: 1,
        effort: job.effort,
      }
    : {};
  process.stderr.write(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level: level.toUpperCase(),
      target: 'hive-runner',
      instanceId,
      sequence: ++sequence,
      elapsedMs: Math.round(performance.now()),
      event,
      stage: event.split('.').at(-1),
      adapter: job?.provider ?? 'hive',
      appVersion: manifest.version,
      sdkVersion: adapterVersion(job),
      ...ids,
      ...fields,
    }) + '\n',
  );
}
