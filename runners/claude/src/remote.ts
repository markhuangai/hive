import { once } from 'node:events';
import { mkdtempDisposable, readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { attempts } from './attempts.ts';
import { assignment, instanceId, log, type Receipt } from './contract.ts';
import { json, read } from './http.ts';
import { workspaceCapabilities } from './tools.ts';

const config = z.object({
  HIVE_RUNNER_URL: z
    .url({ protocol: /^https$/ })
    .transform((raw) => new URL(raw))
    .refine(
      (url) => !url.username && !url.password && url.pathname === '/' && !url.hash && !url.search,
    ),
  HIVE_RUNNER_FILE: z.string().min(1),
  HIVE_RUNNER_CAPACITY: z.coerce.number().int().min(0).max(256).default(1),
  HIVE_RUNNER_PROVIDERS: z
    .string()
    .default('claude,openai')
    .transform((s) => s.split(','))
    .pipe(z.array(z.enum(['claude', 'openai'])).min(1)),
});
const reply = z.object({
  runnerId: z.uuid(),
  epoch: z.int().positive(),
  leaseSeconds: z.int().positive().max(60),
  cancel: z.array(z.uuid()).max(256),
  job: assignment.safeExtend({ remainingMs: z.int().nonnegative() }).nullable(),
});
const callbacks = new Set(['/mcp', '/v1/launch', '/v1/relay', '/v1/tool', '/v1/attachments']);
const headers = (message: IncomingMessage, names: string[]) =>
  Object.fromEntries(
    names.flatMap((name) => {
      const value = message.headers[name];
      return typeof value === 'string' ? [[name, value]] : [];
    }),
  );

async function remote() {
  const settings = config.parse(process.env);
  const {
    HIVE_RUNNER_URL: origin,
    HIVE_RUNNER_CAPACITY: capacity,
    HIVE_RUNNER_PROVIDERS: providers,
  } = settings;
  const credential = z
    .string()
    .regex(/^[A-Za-z0-9_-]{43}$/)
    .parse((await readFile(settings.HIVE_RUNNER_FILE, 'utf8')).trim());
  const directory = await mkdtempDisposable(join(tmpdir(), 'hive-worker-'));
  const socket = join(directory.path, 'link.sock');
  const jobs = attempts(socket, undefined);
  const running = new Map<string, number>();
  const lifetime = new AbortController();
  let epoch = 0;
  let lease: NodeJS.Timeout | undefined;
  let runnerId: string | undefined;
  function send(
    path: string,
    signal: AbortSignal,
    body?: Buffer,
    incoming?: IncomingMessage,
  ): Promise<IncomingMessage> {
    return new Promise((resolve, reject) => {
      const req = request(
        new URL('/runner' + path, origin),
        {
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
    const path = req.url ?? '';
    if (!epoch || !callbacks.has(path)) return json(res, 403);
    const abort = new AbortController();
    res.on('close', () => abort.abort());
    try {
      const body = req.method === 'POST' ? await read(req, 16 * 1024 * 1024) : undefined;
      const response = await send(path, abort.signal, body, req);
      res.writeHead(
        response.statusCode!,
        headers(response, [
          'content-type',
          'mcp-session-id',
          'mcp-protocol-version',
          'retry-after',
        ]),
      );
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
      outcome: 'offline',
      reason,
    });
    clearTimeout(lease);
    epoch = 0;
    running.clear();
    jobs.close();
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
        const capabilities = await workspaceCapabilities();
        const started = performance.now();
        const expected = epoch;
        const response = await send(
          '/v1/poll',
          AbortSignal.timeout(7000),
          Buffer.from(
            JSON.stringify({
              capacity,
              workspace: capabilities.files,
              shell: capabilities.shell,
              claude: providers.includes('claude'),
              openai: providers.includes('openai'),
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
        if (failures || !epoch)
          log('info', 'runner.status', {
            runnerId,
            runnerEpoch: data.epoch,
            runnerCapacity: capacity,
            activeCount: active.length,
            outcome: 'online',
          });
        failures = 0;
        epoch = data.epoch;
        clearTimeout(lease);
        lease = setTimeout(() => invalidate('heartbeat-lost'), remaining);
        for (const report of reports) running.delete(report.attemptId);
        for (const id of data.cancel) jobs.stop(id);
        const job = data.job;
        if (job) {
          if (
            job.instance !== instanceId ||
            job.runnerId !== runnerId ||
            job.runnerEpoch !== epoch ||
            running.size >= capacity ||
            !providers.includes(job.provider ?? 'claude')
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
    jobs.close();
    bridge.close();
    bridge.closeAllConnections();
    await directory.remove();
  }
}

try {
  await remote();
} catch {
  log('error', 'runner.status', {
    reason: 'invalid-worker-configuration',
    outcome: 'stopped',
  });
  process.exitCode = 1;
}
