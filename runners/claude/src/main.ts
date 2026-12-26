import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, chmodSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { z } from 'zod';
import { assignment, instanceId, log } from './contract.ts';
import { checkSocket, json, matches, parse } from './http.ts';
import {
  testProvider,
  catalogRequest,
  listModels,
  lookup,
  capabilities,
  ProviderFailure,
} from './provider.ts';
import { environmentEnvelope, loadVault, validate } from './vault.ts';
import { pricing } from './pricing.ts';
import { providerSession } from './gateway.ts';

async function listen() {
  const dir = process.env.HIVE_SOCKET_DIR!;
  const socket = join(dir, 'runner.sock');
  const service = readFileSync(process.env.HIVE_SERVICE_KEY_FILE!, 'utf8').trim();
  if (!/^[!-~]{32,4096}$/.test(service)) throw new Error('invalid-service-credential');
  if (!['0', '1'].includes(process.env.HIVE_PROVIDER_RETRIES ?? '1'))
    throw new Error('invalid-retries');
  const vault = loadVault(process.env.HIVE_RECOVERY_KEY_FILE!);
  const status = { instanceId, publicKey: vault.publicKey, keyId: vault.keyId };
  await checkSocket(socket);
  const hiveSocket = join(dir, 'hive.sock');
  const sessions = new Map<
    string,
    {
      timer: NodeJS.Timeout;
      digest: string;
      abort: AbortController;
      session: ReturnType<typeof providerSession>;
    }
  >();
  const releaseIds = z.array(z.uuid()).max(4096);
  function release(id: string) {
    const entry = sessions.get(id);
    if (!entry) return;
    sessions.delete(id);
    clearTimeout(entry.timer);
    entry.abort.abort();
  }
  const server = createServer({ requestTimeout: 8000, headersTimeout: 5000 }, async (req, res) => {
    const requestId = randomUUID();
    if (!matches(req.headers.authorization, 'Bearer ' + service)) return json(res, 401);
    try {
      if (req.method === 'GET') {
        if (req.url === '/v1/status') {
          return json(res, 200, { ...status, relaySessions: sessions.size });
        }
      }
      if (req.method === 'POST') {
        if (req.url === '/v1/relay') {
          const id = req.headers['x-hive-attempt'];
          const entry = typeof id === 'string' && sessions.get(id);
          if (!entry) return json(res, 403, { reason: 'relay-unavailable' });
          return await entry.session.serve(req, res);
        }
        const assignmentRequest = req.url === '/v1/reserve';
        const data = await parse(req, assignmentRequest ? 16 * 1024 * 1024 : undefined);
        switch (req.url) {
          case '/v1/reserve': {
            const job = assignment.parse(data);
            if (job.direct || !job.harness || !job.runnerId || !job.instance) return json(res, 422);
            const digest = createHash('sha256').update(JSON.stringify(job)).digest('hex');
            const prior = sessions.get(job.attemptId);
            if (prior)
              return prior.digest === digest ? json(res, 200, { ok: true }) : json(res, 409);
            if (sessions.size >= 4096) return json(res, 503);
            const abort = new AbortController();
            const ms = Math.min(
              job.seconds * 1000,
              job.leaseUntil ? job.leaseUntil * 1000 - Date.now() : Infinity,
            );
            if (ms <= 0) return json(res, 409);
            const session = providerSession(
              hiveSocket,
              { ...job, prompt: '' },
              vault,
              abort.signal,
            );
            const timer = setTimeout(release, ms, job.attemptId).unref();
            sessions.set(job.attemptId, { timer, digest, abort, session });
            return json(res, 200, { ok: true });
          }
          case '/v1/release':
            for (const id of releaseIds.parse(data)) release(id);
            return json(res, 200, { ok: true });
          case '/v1/pricing':
            return json(res, 200, await pricing(data));
          case '/v1/environment': {
            const entries = z
              .array(
                environmentEnvelope.extend({
                  variable: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/),
                }),
              )
              .min(1)
              .max(16)
              .parse(data);
            const values = new Map<string, string>();
            for (const entry of entries) {
              if (values.has(entry.variable)) return json(res, 422);
              values.set(entry.variable, await vault.open(entry));
            }
            return json(res, 200, Object.fromEntries(values));
          }
          case '/v1/validate': {
            const body = validate.parse(data);
            await vault.open(body);
            log('info', 'runner.validate', {
              requestId,
              operationId: body.context.operationId,
              installationId: body.installationId,
              keyId: body.context.secretId,
              keyVersion: body.context.version,
              outcome: 'verified',
            });
            return json(res, 200, {
              installationId: body.installationId,
              operationId: body.context.operationId,
              digest: createHash('sha256').update(body.ciphertext).digest('hex'),
            });
          }
          case '/v1/test': {
            const result = await testProvider(vault, data, (level, fields) => {
              log(level, 'provider.test', { requestId, ...fields });
            });
            return json(res, 200, result);
          }
          case '/v1/models': {
            const input = catalogRequest.parse(data);
            const metadata = z
              .object({
                operationId: z.uuid(),
                connectionId: z.uuid(),
                page: z.int().positive(),
                expectedRevision: z.int().nonnegative(),
              })
              .parse(data);
            const started = performance.now();
            let providerStatus = 0;
            const fields = () => ({
              providerStatus,
              durationMs: Math.round(performance.now() - started),
              ...metadata,
              requestId,
              agentId: input.agentId,
              protocol: input.protocol,
              keyId: input.context.secretId,
              keyVersion: input.context.version,
            });
            try {
              const result = await listModels(vault, input, (body, status) => {
                providerStatus = status;
                log('debug', 'provider.discovery', { ...fields(), ...body, outcome: 'captured' });
              });
              log('info', 'provider.discovery', {
                ...fields(),
                modelCount: result.models.length,
                outcome: 'accepted',
              });
              return json(res, 200, result);
            } catch (error) {
              log(error instanceof ProviderFailure ? 'error' : 'warn', 'provider.discovery', {
                ...fields(),
                modelCount: 0,
                outcome: 'denied',
                reason: error instanceof ProviderFailure ? error.message : 'invalid-catalog',
                ...(error instanceof ProviderFailure ? error.diagnostic : undefined),
                providerStatus: error instanceof ProviderFailure ? error.status : 0,
              });
              return json(res, 502);
            }
          }
          case '/v1/model': {
            const input = lookup.parse(data);
            const { operationId, agentId, connectionId, destinationRevision, context } = input;
            const started = performance.now();
            let providerStatus = 0;
            const fields = () => ({
              providerStatus,
              durationMs: Math.round(performance.now() - started),
              requestId,
              operationId,
              agentId,
              connectionId,
              destinationRevision,
              omittedModelCount: 1,
              companyId: context.companyId,
              keyId: context.secretId,
              keyVersion: context.version,
            });
            try {
              const levels = await capabilities(vault, input, (body, status) => {
                providerStatus = status;
                log('debug', 'provider.discovery', { ...fields(), ...body, outcome: 'captured' });
              });
              log('info', 'provider.discovery', { ...fields(), outcome: 'accepted' });
              return json(res, 200, { levels });
            } catch (error) {
              const failed = error instanceof ProviderFailure;
              log(failed ? 'error' : 'warn', 'provider.discovery', {
                ...fields(),
                outcome: 'denied',
                reason: failed ? error.message : 'invalid-envelope',
                ...(failed ? error.diagnostic : undefined),
                providerStatus: failed ? error.status : 0,
              });
              return json(res, failed ? 502 : 422);
            }
          }
        }
      }
      json(res, 404);
    } catch {
      log('warn', 'runner.request', { requestId, outcome: 'denied', reason: 'invalid-request' });
      json(res, 422);
    }
  });
  server.on('error', () => {
    log('error', 'runner.startup', { reason: 'socket-unavailable' });
    process.exitCode = 1;
  });
  server.listen(socket, () => {
    chmodSync(socket, 0o660);
    log('info', 'runner.listening', { outcome: 'ready', recoveryKeyId: vault.keyId });
  });
  const stop = () => {
    for (const id of sessions.keys()) release(id);
    server.close();
    server.closeAllConnections();
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}
try {
  await listen();
} catch {
  log('error', 'runner.startup', { reason: 'invalid-configuration' });
  process.exitCode = 1;
}
