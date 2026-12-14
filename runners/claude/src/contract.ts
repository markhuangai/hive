import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { model, effort } from './provider.ts';
import { id } from './vault.ts';
import manifest from '../package.json' with { type: 'json' };

export const sdkVersion = manifest.dependencies['@anthropic-ai/claude-agent-sdk'];
export const instanceId = randomUUID();
export const start = z.object({
  attemptId: id,
  operationId: z.uuid(),
  installationId: id,
  agentId: id,
  ticketKey: id,
  actionId: id,
  actionKind: id,
  claimId: id,
  model,
  effort: effort.nullable(),
  slot: z.int().positive(),
  generation: z.int().positive(),
  maxTurns: z.int().positive().max(10000),
  seconds: z.int().positive().max(86400),
  budget: z.number().positive(),
  tools: z
    .array(z.string().regex(/^ticket_[a-z_]+$/))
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
export const cancel = start.pick({ attemptId: true });
export type Result = {
  kind: 'result' | 'failure';
  reason: string;
  subtype?: string;
  usage?: { inputTokens: number; outputTokens: number; costUsd: number };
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
        destinationRevision: job.destinationRevision,
        keyId: job.keyId,
        keyVersion: job.keyVersion,
        model: job.model,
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
      adapter: 'claude',
      appVersion: manifest.version,
      sdkVersion,
      ...ids,
      ...fields,
    }) + '\n',
  );
}
