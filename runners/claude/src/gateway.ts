import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { createParser } from 'eventsource-parser';
import { log, RunFailure, type Start } from './contract.ts';
import { decision, hive } from './hive.ts';
import { json, matches, read } from './http.ts';
import { authorization, send, ProviderFailure } from './provider.ts';
import type { Vault } from './vault.ts';

const toolCall = z.object({
  method: z.literal('tools/call'),
  params: z.object({
    name: z.string(),
    arguments: z.object({ operationId: z.uuid().optional() }).optional(),
  }),
});
const message = z.object({
  model: z.string(),
  output_config: z.object({ effort: z.unknown().optional() }).optional(),
  tools: z.array(z.object({ name: z.string(), type: z.string().optional() })),
  mcp_servers: z.unknown().optional(),
});

export function exactTools(actual: string[], expected: string[]) {
  return actual.length === expected.length && expected.every((name) => actual.includes(name));
}
function verify(job: Start, body: Buffer) {
  const data = message.parse(JSON.parse(body.toString('utf8')));
  if (data.model !== job.model) throw new RunFailure('unexpected-model');
  if (data.output_config?.effort !== (job.effort ?? undefined))
    throw new RunFailure('unexpected-effort');
  if (
    data.mcp_servers !== undefined ||
    data.tools.some((tool) => tool.type !== undefined && tool.type !== 'custom') ||
    !exactTools(
      data.tools.map((t) => t.name),
      job.tools.map((t) => 'mcp__hive__' + t),
    )
  )
    throw new RunFailure('unexpected-tools');
}

function headers(message: IncomingMessage, names: string[]) {
  const result: Record<string, string> = {};
  for (const name of names) {
    const value = message.headers[name];
    if (typeof value === 'string') result[name] = value;
  }
  return result;
}

async function mcp(
  socket: string,
  job: Start,
  signal: AbortSignal,
  req: IncomingMessage,
  res: ServerResponse,
) {
  const method = req.method!;
  if (!['POST', 'GET', 'DELETE'].includes(method)) return json(res, 405);
  const body = method === 'POST' ? await read(req) : undefined;
  const invocation = body ? toolCall.safeParse(JSON.parse(body.toString('utf8'))) : null;
  const call = invocation?.success ? invocation.data.params : undefined;
  if (call && !job.tools.includes(call.name)) return json(res, 403);
  const requestId = randomUUID();
  const upstream = await hive(
    socket,
    job.token,
    signal,
    method,
    '/mcp',
    body,
    headers(req, ['accept', 'mcp-session-id', 'mcp-protocol-version', 'last-event-id']),
  );
  if (call) {
    log(
      upstream.statusCode === 200 ? 'info' : 'warn',
      'runner.tool',
      {
        requestId,
        tool: call.name,
        status: upstream.statusCode,
        operationId: call.arguments?.operationId ?? job.operationId,
        parentOperationId: job.operationId,
        outcome: 'response',
      },
      job,
    );
  }
  res.writeHead(
    upstream.statusCode!,
    headers(upstream, ['content-type', 'mcp-session-id', 'mcp-protocol-version']),
  );
  await pipeline(upstream, res);
}

export async function gateway(socket: string, job: Start, vault: Vault, parent: AbortSignal) {
  const lifetime = new AbortController();
  const signal = AbortSignal.any([parent, lifetime.signal]);
  const apiKey = randomBytes(32).toString('base64url');
  const mcpToken = randomBytes(32).toString('base64url');
  let failure: string | undefined;
  let calls = 0;
  let turns = 0;
  let inFlight = false;
  let terminal = false;
  let retries = process.env.HIVE_PROVIDER_RETRIES === '0' ? 0 : 1;
  const server = createServer({ requestTimeout: 10000, headersTimeout: 5000 }, async (req, res) => {
    const requestId = randomUUID();
    let submitting = false;
    try {
      if (req.url === '/mcp') {
        if (!matches(req.headers.authorization, 'Bearer ' + mcpToken)) return json(res, 401);
        await mcp(socket, job, signal, req, res);
        return;
      }
      if (!matches(req.headers['x-api-key']?.toString(), apiKey)) return json(res, 401);
      const path = req.url?.replace(/\?beta=true$/, '');
      if (req.method !== 'POST' || path !== '/v1/messages') return json(res, 404);
      const body = await read(req, 16 * 1024 * 1024);
      if (failure || signal.aborted) throw new RunFailure(failure ?? 'cancelled');
      verify(job, body);
      if (inFlight || terminal || turns >= job.maxTurns) throw new RunFailure('unexpected-retry');
      inFlight = true;
      submitting = true;
      const access = authorization.parse(await decision(socket, job, signal, 'authorize'));
      if (
        access.context.secretId !== job.keyId ||
        access.context.version !== job.keyVersion ||
        (access.context.privateOwner !== null && access.context.privateOwner !== job.agentId)
      )
        throw new RunFailure('envelope-mismatch');
      const key = await vault.open(access);
      signal.throwIfAborted();
      calls++;
      const upstream = await send(
        access,
        key,
        path,
        signal,
        body,
        req.headers['anthropic-beta']?.toString(),
      );
      log(
        'info',
        'provider.use',
        {
          requestId,
          attempt: calls,
          providerStatus: upstream.statusCode,
          effectiveEffort: job.effort ?? 'default',
          companyId: access.context.companyId,
          scope: access.context.privateOwner === null ? 'organization' : 'private',
          admitted: true,
          outcome: 'accepted',
        },
        job,
      );
      turns++;
      if (!upstream.headers['content-type']?.startsWith('text/event-stream')) {
        upstream.destroy();
        throw new RunFailure('unexpected-provider-response');
      }
      // Observe the stop reason before the SDK can initiate an implicit refusal fallback.
      const parser = createParser({
        maxBufferSize: 1024 * 1024,
        onEvent(event) {
          const data = JSON.parse(event.data);
          if (data.type === 'error') failure = 'provider-stream-error';
          if (data.type === 'message_delta' && data.delta?.stop_reason) {
            terminal = data.delta.stop_reason !== 'tool_use';
            if (data.delta.stop_reason === 'refusal') failure = 'refusal';
          }
        },
        onError() {
          throw new RunFailure('invalid-event-stream');
        },
      });
      res.writeHead(upstream.statusCode!, headers(upstream, ['content-type']));
      const decoder = new TextDecoder('utf-8', { fatal: true });
      await pipeline(
        upstream,
        async function* (stream) {
          for await (const chunk of stream) {
            parser.feed(decoder.decode(chunk, { stream: true }));
            yield chunk;
          }
        },
        res,
      );
    } catch (error) {
      if (req.url === '/mcp') {
        if (!res.headersSent) json(res, 502);
        else res.destroy();
        return;
      }
      const reason =
        error instanceof RunFailure || error instanceof ProviderFailure
          ? error.message
          : 'gateway-failed';
      const status = error instanceof ProviderFailure ? error.status : 0;
      if (retries > 0 && (status === 429 || status >= 500)) {
        retries--;
        log(
          'warn',
          'provider.use',
          { requestId, attempt: calls, providerStatus: status, outcome: 'retryable', reason },
          job,
        );
        res.setHeader('retry-after', '1');
        return json(res, status, {
          type: 'error',
          error: { type: status === 429 ? 'rate_limit_error' : 'api_error', message: reason },
        });
      }
      failure ??= reason;
      log(
        reason === 'authorize-denied' ? 'warn' : 'error',
        'provider.use',
        { requestId, attempt: calls, providerStatus: status, outcome: 'denied', reason },
        job,
      );
      if (!res.headersSent)
        json(res, status === 401 ? 401 : 400, {
          type: 'error',
          error: { type: 'invalid_request_error', message: reason },
        });
      else res.destroy();
    } finally {
      if (submitting) inFlight = false;
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new RunFailure('gateway-unavailable');
  return {
    apiKey,
    mcpToken,
    url: 'http://127.0.0.1:' + address.port,
    failure: () => failure,
    close: () => {
      lifetime.abort();
      server.close();
      server.closeAllConnections();
    },
  };
}
