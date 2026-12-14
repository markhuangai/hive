import { createHash } from 'node:crypto';
import { z } from 'zod';
import { decision } from './hive.ts';
import {
  log,
  adapterVersion,
  RunFailure,
  type Receipt,
  type Result,
  type Start,
} from './contract.ts';
import type { Vault } from './vault.ts';
import { execute } from './sdk.ts';

type Job = {
  digest: string;
  status: 'running' | 'exited';
  events: Receipt[];
  abort?: AbortController;
};

export function attempts(socket: string, vault: Vault | undefined, capacity = 4096) {
  const jobs = new Map<string, Job>();
  function status(attemptId: string, after = 0) {
    const job = jobs.get(attemptId);
    return { status: job?.status ?? 'unknown', events: job?.events.slice(after) ?? [] };
  }
  async function run(input: Start, job: Job, controller: AbortController, remaining?: number) {
    const { signal } = controller;
    const deadline =
      remaining ?? (input.leaseUntil ? input.leaseUntil * 1000 - Date.now() : Infinity);
    const timer = setTimeout(
      () => controller.abort('timeout'),
      Math.max(1, Math.min(deadline, input.seconds * 1000)),
    );
    let result: Result;
    try {
      const response = await decision(socket, input, signal, 'launch');
      if (!z.object({ ok: z.literal(true) }).safeParse(response).success)
        throw new RunFailure('launch-unconfirmed');
      signal.throwIfAborted();
      result = await execute(socket, input, vault, controller);
    } catch (error) {
      const reason =
        signal.aborted &&
        typeof signal.reason === 'string' &&
        ['cancelled', 'timeout', 'runner-stopping', 'mcp-unavailable'].includes(signal.reason)
          ? signal.reason
          : error instanceof RunFailure
            ? error.message
            : 'runner-error';
      result = { kind: 'failure', reason };
    }
    clearTimeout(timer);
    if (
      process.env.HIVE_TOOL_SOCKET &&
      (input.toolPolicy.files !== 'off' || input.toolPolicy.shell !== 'off')
    ) {
      try {
        await (await import('./tools.ts')).releaseWorkspace(input);
      } catch {
        log('error', 'runner.workspace', { outcome: 'failed', reason: 'cleanup-failed' }, input);
        result = {
          ...result,
          kind: 'failure',
          reason: 'workspace-cleanup-failed',
        };
      }
    }
    const sdkVersion = adapterVersion(input);
    job.events.push(
      { ...result, sequence: 1, sdkVersion },
      { kind: 'exit', reason: 'exited', sequence: 2, sdkVersion },
    );
    job.status = 'exited';
    delete job.abort;
    // Map order determines eviction, so a long-running attempt gets a fresh place on exit.
    jobs.delete(input.attemptId);
    jobs.set(input.attemptId, job);
    const { kind, ...detail } = result;
    log(
      kind === 'result' ? 'info' : result.reason === 'cancelled' ? 'warn' : 'error',
      'runner.' + kind,
      { outcome: kind, ...detail },
      input,
    );
    log('info', 'runner.exit', { outcome: 'exited' }, input);
  }
  function begin(input: Start, remaining?: number) {
    const digest = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    const prior = jobs.get(input.attemptId);
    if (prior) {
      const duplicate = prior.digest === digest;
      log('warn', 'runner.start', { outcome: duplicate ? 'replayed' : 'conflict' }, input);
      return duplicate ? prior.status : null;
    }
    if (jobs.size >= capacity) {
      for (const [id, job] of jobs)
        if (job.status === 'exited') {
          jobs.delete(id);
          break;
        }
      if (jobs.size >= capacity) return 'full';
    }
    const abort = new AbortController();
    const job: Job = { digest, status: 'running', events: [], abort };
    jobs.set(input.attemptId, job);
    log(
      'info',
      'runner.start',
      {
        outcome: 'received',
        seconds: input.seconds,
        budget: input.budget,
        maxTurns: input.maxTurns,
      },
      input,
    );
    void run(input, job, abort, remaining);
    return job.status;
  }
  function stop(attemptId: string) {
    const job = jobs.get(attemptId);
    job?.abort?.abort('cancelled');
    return job?.status ?? 'unknown';
  }
  function close() {
    for (const current of jobs.values()) current.abort?.abort('runner-stopping');
  }
  return { status, begin, stop, close };
}
