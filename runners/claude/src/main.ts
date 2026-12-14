import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createConnection } from 'node:net';
import { readFileSync, chmodSync, lstatSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { attempts } from './attempts.ts';
import { start, cancel, instanceId, log } from './contract.ts';
import { json, matches, parse } from './http.ts';
import { lookup, capabilities, ProviderFailure } from './provider.ts';
import { loadVault, validate } from './vault.ts';

async function checkSocket(socket: string) {
  const previous = lstatSync(socket, { throwIfNoEntry: false });
  if (!previous) return;
  if (!previous.isSocket() || previous.uid !== process.getuid?.())
    throw new Error('socket-occupied');
  const client = createConnection(socket);
  client.setTimeout(1000, () => client.destroy(new Error('socket-timeout')));
  try {
    await once(client, 'connect');
    throw new Error('socket-active');
  } catch (error) {
    const current = lstatSync(socket, { throwIfNoEntry: false });
    if (
      (error as NodeJS.ErrnoException).code !== 'ECONNREFUSED' ||
      !current?.isSocket() ||
      current.dev !== previous.dev ||
      current.ino !== previous.ino
    )
      throw error;
    unlinkSync(socket);
  } finally {
    client.destroy();
  }
}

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
  const jobs = attempts(join(dir, 'hive.sock'), vault);
  const server = createServer({ requestTimeout: 8000, headersTimeout: 5000 }, async (req, res) => {
    const requestId = randomUUID();
    if (!matches(req.headers.authorization, 'Bearer ' + service)) return json(res, 401);
    try {
      if (req.method === 'GET') {
        if (req.url === '/v1/status') return json(res, 200, status);
        const match = /^\/v1\/status\/([A-Za-z0-9_.:-]{1,160})(?:\?after=(\d+))?$/.exec(req.url!);
        if (match) return json(res, 200, jobs.status(match[1]!, Number(match[2] ?? 0)));
      }
      if (req.method === 'POST') {
        const data = await parse(req);
        switch (req.url) {
          case '/v1/start': {
            const state = jobs.begin(start.parse(data));
            if (state === 'full') return json(res, 503);
            return state ? json(res, 200, { status: state }) : json(res, 409);
          }
          case '/v1/cancel':
            return json(res, 200, { status: jobs.stop(cancel.parse(data).attemptId) });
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
          case '/v1/model': {
            const input = lookup.parse(data);
            const { operationId, agentId, connectionId, destinationRevision, model, context } =
              input;
            const fields = {
              requestId,
              operationId,
              agentId,
              connectionId,
              destinationRevision,
              model,
              companyId: context.companyId,
              keyId: context.secretId,
              keyVersion: context.version,
            };
            try {
              const levels = await capabilities(vault, input);
              log('info', 'provider.discovery', { ...fields, outcome: 'accepted' });
              return json(res, 200, { levels });
            } catch (error) {
              const failed = error instanceof ProviderFailure;
              log(failed ? 'error' : 'warn', 'provider.discovery', {
                ...fields,
                outcome: 'denied',
                reason: failed ? error.message : 'invalid-envelope',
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
    server.close();
    server.closeAllConnections();
    jobs.close();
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
