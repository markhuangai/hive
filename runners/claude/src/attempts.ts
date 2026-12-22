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
import { createSession, prepareSession, runSetup, runCli, type Session } from './session.ts';
import { installTools } from './installers.ts';
import { gateway, exactTools } from './gateway.ts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

type Job = {
  digest: string;
  status: 'running' | 'exited';
  events: Receipt[];
  abort?: AbortController;
};

export function attempts(socket: string, capacity: number) {
  const jobs = new Map<string, Job>();
  const slots = new Map<number, 'running' | 'cleaning' | 'quarantined'>();
  const pending = new Set<Promise<void>>();
  function inventory() {
    const quarantined = [...slots.values()].filter((state) => state === 'quarantined').length;
    return { occupied: slots.size - quarantined, quarantined };
  }
  function transition(
    input: Start,
    physicalSlot: number,
    state: 'running' | 'cleaning' | 'quarantined' | 'free',
    reason?: string,
    started = performance.now(),
    reapedCount = 0,
  ) {
    const previous = slots.get(physicalSlot) ?? 'free';
    if (state === 'free') slots.delete(physicalSlot);
    else slots.set(physicalSlot, state);
    log(
      state === 'quarantined' ? 'error' : 'info',
      'runner.slot',
      {
        physicalSlot,
        durationMs: Math.round(performance.now() - started),
        reapedCount,
        previous,
        outcome: state,
        freeCount: capacity - slots.size,
        ...inventory(),
        leaseUntil: input.leaseUntil,
        reason,
      },
      input,
    );
  }
  function status(attemptId: string, after = 0) {
    const job = jobs.get(attemptId);
    return {
      status: job?.status ?? 'unknown',
      events: job?.events.slice(after) ?? [],
    };
  }
  async function run(
    input: Start,
    job: Job,
    controller: AbortController,
    physicalSlot: number,
    remaining?: number,
  ) {
    const started = performance.now();
    const { signal } = controller;
    const deadline =
      remaining ?? (input.leaseUntil ? input.leaseUntil * 1000 - Date.now() : Infinity);
    const timer = setTimeout(
      () => controller.abort('timeout'),
      Math.max(1, Math.min(deadline, input.seconds * 1000)),
    );
    let result: Result;
    let session: Session | undefined;
    let quarantine: string | undefined;
    let inSetup = false;
    try {
      if (input.harness) {
        quarantine = 'scratch-unverified';
        session = await createSession(physicalSlot);
        quarantine = undefined;
        signal.throwIfAborted();
      }
      const tools = await installTools(input, signal);
      signal.throwIfAborted();
      const response = await decision(socket, input, signal, 'launch');
      const admission = z
        .object({
          ok: z.literal(true),
          setup: z.string().max(65536).default(''),
          files: z
            .array(z.object({ path: z.string().min(1).max(4096), value: z.base64() }))
            .max(16)
            .default([]),
          environment: z
            .record(z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/), z.string().min(1).max(8192))
            .default({}),
        })
        .safeParse(response);
      if (!admission.success) throw new RunFailure('launch-unconfirmed');
      signal.throwIfAborted();
      if (!session) throw new RunFailure('invalid-assignment');
      const { setup, files, environment } = admission.data;
      if ((setup || files.length) && !input.installers) throw new RunFailure('invalid-assignment');
      const recheck = input.installers
        ? async () => {
            const value = await decision(socket, input, signal, 'prepare');
            if (!z.object({ ok: z.literal(true) }).safeParse(value).success)
              throw new RunFailure('prepare-denied');
          }
        : undefined;
      await prepareSession(session, tools, files, environment, signal);
      if (setup && recheck) {
        await recheck();
        const setupStarted = performance.now();
        log('info', 'runner.setup', { outcome: 'started' }, input);
        try {
          inSetup = true;
          await runSetup(session, setup, environment, signal);
          inSetup = false;
        } finally {
          log(
            'info',
            'runner.setup',
            { outcome: 'ended', durationMs: Math.round(performance.now() - setupStarted) },
            input,
          );
        }
      }
      signal.throwIfAborted();
      let bridge = await gateway(socket, input, signal, session);
      try {
        const client = new Client({ name: 'hive', version: '1' });
        try {
          const transport = new StreamableHTTPClientTransport(new URL(bridge.url + '/mcp'), {
            requestInit: {
              headers: { authorization: 'Bearer ' + bridge.mcpToken },
              redirect: 'error',
            },
          });
          await client.connect(transport, { signal });
          const inventory = await client.listTools(undefined, { signal });
          if (
            inventory.nextCursor ||
            !exactTools(
              inventory.tools.map((t) => t.name),
              input.tools,
            )
          )
            throw new RunFailure('mcp-unexpected-tools');
        } finally {
          await client.close();
        }
        log('info', 'runner.mcp', { outcome: 'ready', activeCount: input.tools.length }, input);
        let outcome = await runCli(session, input, bridge, signal, environment, undefined, recheck);
        if (!setup && bridge.canFollowUp()) {
          const prompt = JSON.parse(input.prompt);
          if (!prompt.linkedOwnerReply) {
            // The first process and descendants have exited cleanly. Never reuse
            // writable CLI state. The attempt, timer, slot and provider ledger stay live.
            const totals = bridge.totals;
            bridge.close();
            quarantine = 'cleanup-failed';
            await session.cleanup();
            quarantine = 'scratch-unverified';
            session = await createSession(physicalSlot);
            quarantine = undefined;
            signal.throwIfAborted();
            await prepareSession(session, tools, files, environment, signal);
            bridge = await gateway(socket, input, signal, session);
            Object.assign(bridge.totals, totals);
            prompt.clarificationFollowUp =
              'Your previous turn ended without a committed direction. Finish this same clarification with ticket_direction. Decide whether to resolve or escalate within your authority. Do not repeat external work or invent an owner decision.';
            outcome = await runCli(
              session,
              { ...input, prompt: JSON.stringify(prompt) },
              bridge,
              signal,
              admission.data.environment,
              {
                previous: outcome,
                admit: async () => {
                  const response = await decision(socket, input, signal, 'clarification');
                  if (!z.object({ ok: z.literal(true) }).safeParse(response).success) return false;
                  log('info', 'runner.followup', { outcome: 'admitted' }, input);
                  return true;
                },
              },
            );
          }
        }
        const failure = bridge.failure();
        result = failure
          ? { kind: 'failure', reason: failure, usage: bridge.totals }
          : { ...outcome, usage: bridge.totals };
      } catch (error) {
        const failure = bridge.failure();
        if (
          error instanceof RunFailure &&
          ['unconfirmed-cleanup', 'isolation-unavailable'].includes(error.message)
        )
          quarantine = error.message;
        if (
          !failure ||
          (!['missing-usage', 'usage-unconfirmed', 'invalid-usage', 'tool-unconfirmed'].includes(
            failure,
          ) &&
            (signal.aborted || !(error instanceof RunFailure) || error.message !== 'cli-failed'))
        )
          throw error;
        result = { kind: 'failure', reason: failure, usage: bridge.totals };
      } finally {
        bridge.close();
      }
    } catch (error) {
      if (
        error instanceof RunFailure &&
        ['unconfirmed-cleanup', 'isolation-unavailable'].includes(error.message)
      )
        quarantine = error.message;
      const reason =
        !quarantine &&
        signal.aborted &&
        typeof signal.reason === 'string' &&
        ['cancelled', 'timeout', 'runner-stopping', 'mcp-unavailable'].includes(signal.reason)
          ? signal.reason
          : error instanceof RunFailure
            ? error.message
            : 'runner-error';
      // A script can make a remote change and then hang before the CLI starts.
      result = {
        kind: 'failure',
        reason: inSetup && reason === 'timeout' ? 'setup-failed' : reason,
      };
    }
    clearTimeout(timer);
    const sdkVersion = adapterVersion(input);
    job.events.push(
      { ...result, sequence: 1, sdkVersion },
      { kind: 'exit', reason: 'exited', sequence: 2, sdkVersion },
    );
    transition(input, physicalSlot, 'cleaning', result.reason, started, session?.reapedCount);
    job.status = 'exited';
    delete job.abort;
    const { kind, ...detail } = result;
    log(
      kind === 'result' ? 'info' : result.reason === 'cancelled' ? 'warn' : 'error',
      'runner.' + kind,
      { outcome: kind, ...detail },
      input,
    );
    if (session && !quarantine) {
      try {
        await session.cleanup();
      } catch {
        quarantine = 'cleanup-failed';
      }
    }
    if (quarantine) {
      transition(input, physicalSlot, 'quarantined', quarantine, started, session?.reapedCount);
      return;
    }
    transition(input, physicalSlot, 'free', result.reason, started, session?.reapedCount);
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
    if (slots.size >= capacity) return 'full';
    let physicalSlot = 1;
    while (slots.has(physicalSlot)) physicalSlot++;
    if (jobs.size >= capacity) return 'full';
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
    transition(input, physicalSlot, 'running');
    const task = run(input, job, abort, physicalSlot, remaining);
    pending.add(task);
    void task.finally(() => pending.delete(task));
    return job.status;
  }
  function stop(attemptId: string) {
    const job = jobs.get(attemptId);
    job?.abort?.abort('cancelled');
    return job?.status ?? 'unknown';
  }
  function acknowledge(id: string) {
    if (jobs.get(id)?.status === 'exited') jobs.delete(id);
  }
  async function close() {
    const fenced = [...jobs.keys()];
    for (const current of jobs.values()) current.abort?.abort('runner-stopping');
    await Promise.all(pending);
    for (const id of fenced) acknowledge(id);
  }
  return { status, begin, stop, close, inventory, acknowledge };
}
