import { execFileSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { claudeVersion, probe, verifyScratch } from './session.ts';
import { once } from 'node:events';
import { mkdtempDisposable, readFile } from 'node:fs/promises';
import { request as localRequest, createServer, type IncomingMessage } from 'node:http';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { attempts } from './attempts.ts';
import {
  assignment,
  instanceId,
  log,
  RunFailure,
  setCliVersion,
  type Receipt,
} from './contract.ts';
import { json, read } from './http.ts';

const config = z
  .object({
    HIVE_RUNNER_NAME: z.string().min(1).max(80).optional(),
    HIVE_RUNNER_URL: z
      .url({ protocol: /^https$/ })
      .transform((raw) => new URL(raw))
      .refine(
        (url) => !url.username && !url.password && url.pathname === '/' && !url.hash && !url.search,
      )
      .optional(),
    HIVE_WORKER_SOCKET: z.string().startsWith('/').optional(),
    HIVE_RUNNER_FILE: z.string().min(1),
    HIVE_RUNNER_CAPACITY: z.coerce.number().int().min(0).max(256).default(1),
    HIVE_HARNESS: z.enum(['claude', 'codex']),
    HIVE_BUILD_REVISION: z.string().min(1).max(128),
  })
  .refine((c) => Boolean(c.HIVE_RUNNER_URL) !== Boolean(c.HIVE_WORKER_SOCKET));
const reply = z.object({
  runnerId: z.uuid(),
  epoch: z.int().positive(),
  leaseSeconds: z.int().positive().max(60),
  cancel: z.array(z.uuid()).max(256),
  job: assignment.safeExtend({ remainingMs: z.int().nonnegative() }).nullable(),
});
const headers = (message: IncomingMessage, names: string[]) =>
  Object.fromEntries(
    names.flatMap((name) => {
      const value = message.headers[name];
      return typeof value === 'string' ? [[name, value]] : [];
    }),
  );

let knownCliVersion: string | undefined;
async function remote() {
  const revision = await readFile(new URL('../revision', import.meta.url), 'utf8').catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return process.env.HIVE_BUILD_REVISION;
      throw error;
    },
  );
  const pin = claudeVersion();
  knownCliVersion = pin;
  const local = pin && !process.env.HIVE_RUNNER_URL && !process.env.HIVE_WORKER_SOCKET;
  const settings = config.parse({
    ...process.env,
    ...(local
      ? {
          HIVE_RUNNER_NAME: 'Local Claude',
          HIVE_RUNNER_FILE: '/run/workers/identity',
          HIVE_WORKER_SOCKET: '/run/workers/hive.sock',
        }
      : {}),
    HIVE_BUILD_REVISION: revision,
  });
  const {
    HIVE_RUNNER_CAPACITY: capacity,
    HIVE_HARNESS: harness,
    HIVE_BUILD_REVISION: buildRevision,
    HIVE_WORKER_SOCKET: workerSocket,
  } = settings;
  const origin = settings.HIVE_RUNNER_URL ?? new URL('https://localhost');
  await verifyScratch();
  const direct = settings.HIVE_RUNNER_NAME !== undefined;
  const base = workerSocket ? 'http://localhost' : origin;
  const poll = new URL('/runner/v1/poll', base);
  const callbacks = new Map<string, { url: URL; stream: boolean }>();
  for (const path of ['/mcp', '/v1/launch', '/v1/clarification', '/v1/tool', '/v1/attachments']) {
    callbacks.set(path, {
      url: new URL('/runner' + path, base),
      stream: false,
    });
  }
  if (direct) {
    callbacks.set('/v1/prepare', { url: new URL('/runner/v1/prepare', base), stream: false });
    for (const path of ['/v1/messages', '/v1/responses']) {
      callbacks.set(path, { url: new URL(path, base), stream: true });
    }
  } else {
    callbacks.set('/v1/relay', {
      url: new URL('/runner/v1/relay', base),
      stream: true,
    });
  }
  if (pin) {
    if (harness !== 'claude' || !direct) throw new RunFailure('invalid-worker-configuration');
    try {
      log('info', 'runner.install', {
        stage: 'verification',
        buildRevision,
        cliVersion: pin,
        outcome: 'started',
      });
      execFileSync(
        '/bin/bash',
        ['/opt/hive/install-claude.sh', pin, '/usr/local/share/hive-cli', '--cache'],
        { stdio: 'ignore', timeout: 1600000 },
      );
      log('info', 'runner.install', {
        stage: 'verification',
        buildRevision,
        cliVersion: pin,
        outcome: 'verified',
      });
    } catch (error) {
      if (error instanceof Error && 'status' in error && error.status === 69)
        throw new RunFailure('claude-download-failed');
      throw new RunFailure('claude-integrity-failed');
    }
  } else if (harness === 'claude') {
    try {
      const expected = z.hash('sha256').parse(process.env.HIVE_CLAUDE_SHA256);
      const hash = createHash('sha256');
      await pipeline(createReadStream('/usr/local/bin/claude'), hash);
      if (hash.digest('hex') !== expected) throw new Error('digest mismatch');
    } catch {
      throw new RunFailure('claude-integrity-failed');
    }
  }
  const { version, help } = await probe(harness);
  const cliVersion = (
    harness === 'codex' ? /^codex-cli (\d+\.\d+\.\d+)$/ : /^(\d+\.\d+\.\d+) \(Claude Code\)$/
  ).exec(version)?.[1];
  knownCliVersion = cliVersion ?? pin;
  const required =
    harness === 'codex'
      ? ['--ephemeral', '--json', '--dangerously-bypass-approvals-and-sandbox']
      : ['--strict-mcp-config', '--no-session-persistence', '--dangerously-skip-permissions'];
  if ((pin && pin !== cliVersion) || !cliVersion || !required.every((flag) => help.includes(flag)))
    throw new RunFailure('incompatible-cli');
  setCliVersion(cliVersion);
  const credential = z
    .string()
    .regex(/^[A-Za-z0-9_-]{43}$/)
    .parse((await readFile(settings.HIVE_RUNNER_FILE, 'utf8')).trim());
  const directory = await mkdtempDisposable(join(tmpdir(), 'hive-worker-'));
  const socket = join(directory.path, 'link.sock');
  const jobs = attempts(socket, capacity);
  const running = new Map<string, number>();
  const lifetime = new AbortController();
  let epoch = 0;
  let lease: NodeJS.Timeout | undefined;
  let leaseUntil = 0;
  let runnerId: string | undefined;
  function send(
    url: URL,
    signal: AbortSignal,
    body?: Buffer,
    incoming?: IncomingMessage,
  ): Promise<IncomingMessage> {
    return new Promise((resolve, reject) => {
      const transport = workerSocket ? localRequest : request;
      const req = transport(
        url,
        {
          ...(workerSocket ? { socketPath: workerSocket, agent: false } : {}),
          method: incoming?.method ?? 'POST',
          signal: AbortSignal.any([signal, lifetime.signal]),
          rejectUnauthorized: true,
          headers: {
            origin: origin.origin,
            'x-hive-runner': credential,
            'x-hive-instance': instanceId,
            'x-hive-epoch': String(epoch),
            ...(incoming
              ? headers(incoming, [
                  'authorization',
                  'accept',
                  'mcp-session-id',
                  'mcp-protocol-version',
                  'last-event-id',
                  'anthropic-beta',
                ])
              : {}),
            ...(body
              ? {
                  'content-type': 'application/json',
                  'content-length': body.length,
                }
              : {}),
          },
        },
        resolve,
      );
      req.on('error', reject);
      req.end(body);
    });
  }
  const bridge = createServer({ requestTimeout: 15000 }, async (req, res) => {
    const callback = callbacks.get(req.url ?? '');
    if (!epoch || !callback) return json(res, 403);
    const abort = new AbortController();
    res.on('close', () => abort.abort());
    try {
      const body = req.method === 'POST' ? await read(req, 16 * 1024 * 1024) : undefined;
      const response = await send(callback.url, abort.signal, body, req);
      res.writeHead(
        response.statusCode!,
        headers(response, [
          'content-type',
          'mcp-session-id',
          'mcp-protocol-version',
          'retry-after',
        ]),
      );
      if (callback.stream && response.statusCode === 200) res.flushHeaders();
      await pipeline(response, res);
    } catch {
      if (!res.headersSent) json(res, 502);
      else res.destroy();
    }
  });
  function invalidate(reason: string) {
    if (!epoch) return;
    log('warn', 'runner.status', {
      runnerId,
      runnerEpoch: epoch,
      leaseUntil,
      outcome: 'offline',
      reason,
    });
    clearTimeout(lease);
    epoch = 0;
    running.clear();
    void jobs.close();
    bridge.closeAllConnections();
  }
  function stop() {
    lifetime.abort();
  }
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  try {
    bridge.listen(socket);
    await once(bridge, 'listening');
    let failures = 0;
    while (!lifetime.signal.aborted) {
      const reports: {
        attemptId: string;
        generation: number;
        events: Receipt[];
      }[] = [];
      const active: string[] = [];
      for (const [id, generation] of running) {
        const status = jobs.status(id);
        if (status.status === 'running') active.push(id);
        else reports.push({ attemptId: id, generation, events: status.events });
      }
      try {
        const started = performance.now();
        const expected = epoch;
        const response = await send(
          poll,
          AbortSignal.timeout(7000),
          Buffer.from(
            JSON.stringify({
              capacity,
              name: settings.HIVE_RUNNER_NAME,
              harness,
              cliVersion,
              buildRevision,
              protocolVersion: direct ? 2 : 1,
              ...jobs.inventory(),
              active,
              reports,
            }),
          ),
        );
        if (response.statusCode !== 200) {
          response.destroy();
          if (response.statusCode === 401 || response.statusCode === 403) {
            invalidate('runner-revoked');
            log('error', 'runner.status', {
              runnerId,
              reason: 'runner-denied',
              outcome: 'stopped',
            });
            return;
          }
          if (response.statusCode === 409) invalidate('runner-fenced');
          throw new Error('poll-rejected');
        }
        const data = reply.parse(
          JSON.parse((await read(response, 16 * 1024 * 1024)).toString('utf8')),
        );
        const elapsed = performance.now() - started;
        const remaining = data.leaseSeconds * 1000 - elapsed - 1000;
        if (
          expected !== epoch ||
          (epoch !== 0 && data.epoch !== epoch) ||
          remaining <= 0 ||
          (runnerId && data.runnerId !== runnerId)
        ) {
          invalidate('runner-expired');
          continue;
        }
        runnerId = data.runnerId;
        leaseUntil = Math.floor((Date.now() + remaining) / 1000);
        if (failures || !epoch)
          log('info', 'runner.status', {
            runnerId,
            runnerEpoch: data.epoch,
            leaseUntil,
            buildRevision,
            cliVersion,
            protocolVersion: direct ? 2 : 1,
            ...jobs.inventory(),
            runnerCapacity: capacity,
            activeCount: active.length,
            outcome: 'online',
          });
        failures = 0;
        epoch = data.epoch;
        clearTimeout(lease);
        lease = setTimeout(() => invalidate('heartbeat-lost'), remaining);
        for (const report of reports) {
          jobs.acknowledge(report.attemptId);
          running.delete(report.attemptId);
        }
        for (const id of data.cancel) jobs.stop(id);
        const job = data.job;
        if (job) {
          if (
            job.harness !== harness ||
            job.instance !== instanceId ||
            job.runnerId !== runnerId ||
            job.runnerEpoch !== epoch ||
            running.size >= capacity ||
            Boolean(job.direct) !== direct ||
            (harness === 'claude') !== (job.provider === 'claude')
          ) {
            throw new Error('invalid-assignment');
          }
          // Deduct the full round trip so network delay cannot extend the host lease.
          const state = jobs.begin(job, job.remainingMs - elapsed);
          if (state !== 'running' && state !== 'exited') throw new Error('runner-full');
          running.set(job.attemptId, job.generation);
        }
      } catch (error) {
        if (lifetime.signal.aborted) break;
        if (++failures === 1 || failures % 30 === 0) {
          log('warn', 'runner.status', {
            runnerId,
            runnerEpoch: epoch,
            attempt: failures,
            reason: error instanceof z.ZodError ? 'invalid-runner-response' : 'poll-unavailable',
            outcome: 'retrying',
          });
        }
      }
      await delay(failures ? 1500 : 750);
    }
  } finally {
    clearTimeout(lease);
    await jobs.close();
    bridge.close();
    bridge.closeAllConnections();
    await directory.remove();
  }
}

try {
  await remote();
} catch (error) {
  log('error', 'runner.status', {
    reason: error instanceof RunFailure ? error.message : 'invalid-worker-configuration',
    cliVersion: knownCliVersion,
    runnerCapacity: 0,
    admitted: false,
    outcome: 'stopped',
  });
  process.exitCode = 1;
}
