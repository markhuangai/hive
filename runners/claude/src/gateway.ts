import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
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
  id: z.union([z.string(), z.number()]),
  method: z.literal('tools/call'),
  params: z.object({
    name: z.string(),
    arguments: z.record(z.string(), z.unknown()).optional(),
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
  approved: (name: string, input: unknown) => boolean,
) {
  const method = req.method!;
  if (!['POST', 'GET', 'DELETE'].includes(method)) return json(res, 405);
  const body = method === 'POST' ? await read(req, 16 * 1024 * 1024) : undefined;
  const raw = body ? JSON.parse(body.toString('utf8')) : undefined;
  if (Array.isArray(raw)) return json(res, 400);
  const invocation = raw?.method === 'tools/call' ? toolCall.parse(raw) : undefined;
  const call = invocation?.params;
  if (call && invocation) {
    const args = call.arguments ?? {};
    if (!job.tools.includes(call.name) || !approved(call.name, args)) return json(res, 403);
    if (
      !call.name.startsWith('ticket_') &&
      !['attachment_list', 'attachment_read'].includes(call.name)
    ) {
      const { localTool } = await import('./local-tool.ts');
      const result = await localTool(socket, job, signal, call.name, args);
      json(res, 200, { jsonrpc: '2.0', id: invocation.id, result });
      if (
        'isError' in result &&
        result.isError &&
        result.structuredContent?.reason === 'tool-unconfirmed'
      )
        return 'tool-unconfirmed';
      return;
    }
  }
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
        operationId: z.uuid().safeParse(call.arguments?.operationId).data ?? job.operationId,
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

const relayError = z.object({
  error: z.object({
    type: z.literal('invalid_request_error'),
    message: z.enum([
      'authorize-denied',
      'authorize-unconfirmed',
      'envelope-mismatch',
      'budget-limit',
      'unexpected-retry',
      'unexpected-model',
      'unexpected-effort',
      'unexpected-tools',
      'unexpected-provider-response',
      'provider-authentication',
      'provider-redirect',
      'provider-rejected',
      'provider-rate-limit',
      'provider-transport',
      'gateway-failed',
      'timeout',
      'cancelled',
    ]),
  }),
});

const responseLimit = 16 * 1024 * 1024;
const limitComment = 'hive:provider-response-too-large';
const limitMarker = ': ' + limitComment + '\n';

async function claudeStream(
  job: Start,
  upstream: IncomingMessage,
  res: ServerResponse,
  side: 'host' | 'local' | 'worker',
  fail: (reason: string) => void,
  stop?: (reason: string) => void,
) {
  res.writeHead(upstream.statusCode!, headers(upstream, ['content-type']));
  res.once('close', () => upstream.destroy());
  // Closing an oversized provider response must not abort the downstream failure notification.
  await pipeline(
    claudeChunks(upstream, side, (reason, byteCount) => {
      if (byteCount !== undefined) {
        log('warn', 'provider.stream', {
          stage: side, byteCount, limitBytes: responseLimit, reason, outcome: 'stopped',
        }, job);
      }
      fail(reason);
    }, stop),
    res,
  );
}

export async function* claudeChunks(
  upstream: AsyncIterable<Buffer>,
  side: 'host' | 'local' | 'worker',
  fail: (reason: string, byteCount?: number) => void,
  stop?: (reason: string) => void,
) {
  // Observe stop reasons before the SDK can initiate an implicit refusal fallback.
  const parser = createParser({
    maxBufferSize: 1024 * 1024,
    onComment(comment) {
      if (side === 'worker' && comment === limitComment) {
        fail('provider-response-too-large');
        throw new RunFailure('provider-response-too-large');
      }
    },
    onEvent(event) {
      const data = JSON.parse(event.data);
      if (data.type === 'error') fail('provider-stream-error');
      if (data.type === 'message_delta' && data.delta?.stop_reason) {
        stop?.(data.delta.stop_reason);
        if (data.delta.stop_reason === 'refusal') fail('refusal');
      }
    },
    onError() {
      throw new RunFailure('invalid-event-stream');
    },
  });
  let received = 0;
  let fragment = '';
  // A partial relay comment would count against the worker's buffered event until its LF arrives.
  let markerPrefix: string | null = '';
  let pendingCR = false;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for await (const chunk of upstream) {
    received += chunk.length;
    if (received > responseLimit) {
      fail('provider-response-too-large', received);
      if (side !== 'host') throw new RunFailure('provider-response-too-large');
      // An extra blank line would dispatch any incomplete multiline event before the marker.
      yield Buffer.from(limitMarker);
      return;
    }
    const text = decoder.decode(chunk, { stream: true });
    if (side === 'worker') {
      let input: string = (markerPrefix ?? '') + text;
      if (markerPrefix && !limitMarker.startsWith(input) && !input.startsWith(limitMarker)) {
        parser.feed(markerPrefix);
        markerPrefix = null;
        input = text;
      }
      const start = Math.max(input.lastIndexOf('\n'), input.lastIndexOf('\r')) + 1;
      const tail = input.slice(start);
      const atLineStart: boolean = start > 0 || markerPrefix !== null;
      markerPrefix = atLineStart && limitMarker.startsWith(tail) ? tail : null;
      const complete = markerPrefix ? input.slice(0, start) : input;
      if (complete) pendingCR = complete.endsWith('\r');
      // A withheld colon confirms a bare CR, including one buffered in the previous chunk.
      if (markerPrefix && pendingCR) {
        parser.feed(complete + '\n');
        pendingCR = false;
      } else if (complete) {
        parser.feed(complete);
      }
    } else {
      parser.feed(text);
    }
    if (side !== 'host') {
      yield chunk;
      continue;
    }
    const end = Math.max(text.lastIndexOf('\n'), text.lastIndexOf('\r')) + 1;
    if (end) {
      yield Buffer.from(fragment + text.slice(0, end));
      fragment = text.slice(end);
    } else {
      fragment += text;
    }
  }
  if (markerPrefix) parser.feed(markerPrefix);
  if (fragment) yield Buffer.from(fragment);
}

export function providerSession(socket: string, job: Start, vault: Vault, parent: AbortSignal) {
  let spent = 0;
  let failure: string | undefined;
  let calls = 0;
  let turns = 0;
  let inFlight = false;
  let terminal = false;
  let retries = process.env.HIVE_PROVIDER_RETRIES === '0' ? 0 : 1;
  async function serve(req: IncomingMessage, res: ServerResponse) {
    const closed = new AbortController();
    const signal = AbortSignal.any([parent, closed.signal]);
    res.once('close', () => closed.abort());
    const requestId = randomUUID();
    let submitting = false;
    try {
      const body = await read(req, 16 * 1024 * 1024);
      if (failure || signal.aborted) throw new RunFailure(failure ?? 'cancelled');
      if (job.provider === 'claude') verify(job, body);
      if (spent >= job.budget) throw new RunFailure('budget-limit');
      if (inFlight || terminal || turns >= job.maxTurns) throw new RunFailure('unexpected-retry');
      inFlight = true;
      submitting = true;
      for (;;) {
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
        if (job.provider === 'openai') {
          const { chatCompletion } = await import('./openai.ts');
          const started = performance.now();
          try {
            const { completion, usage, details } = await chatCompletion(
              job,
              access.baseUrl,
              key,
              JSON.parse(body.toString('utf8')),
              signal,
            );
            turns++;
            spent += usage.costUsd;
            terminal = completion.choices[0]!.finish_reason !== 'tool_calls';
            log(
              'info',
              'provider.use',
              {
                requestId,
                attempt: calls,
                providerStatus: 200,
                durationMs: Math.round(performance.now() - started),
                effectiveEffort: job.effort ?? 'default',
                companyId: access.context.companyId,
                scope: access.context.privateOwner === null ? 'organization' : 'private',
                admitted: true,
                outcome: 'accepted',
                ...usage,
                ...details,
                budget: job.budget,
                maxTurns: job.maxTurns,
              },
              job,
            );
            return json(res, 200, { completion, usage });
          } catch (error) {
            if (
              !(error instanceof ProviderFailure) ||
              retries === 0 ||
              (error.status !== 429 && error.status < 500)
            )
              throw error;
            retries--;
            log(
              'warn',
              'provider.use',
              {
                requestId,
                attempt: calls,
                providerStatus: error.status,
                effectiveEffort: job.effort ?? 'default',
                durationMs: Math.round(performance.now() - started),
                outcome: 'retryable',
                reason: error.message,
              },
              job,
            );
            await delay(1000, undefined, { signal });
            continue;
          }
        }
        const upstream = await send(
          access,
          key,
          '/v1/messages',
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
        await claudeStream(
          job,
          upstream,
          res,
          job.runnerId ? 'host' : 'local',
          (reason) => {
            failure ??= reason;
          },
          (stop) => {
            terminal = stop !== 'tool_use';
          },
        );
        break;
      }
    } catch (error) {
      if (closed.signal.aborted && !parent.aborted && !(error instanceof RunFailure)) {
        terminal = true;
        log(
          'warn',
          'provider.use',
          { requestId, attempt: calls, outcome: 'interrupted', reason: 'client-disconnected' },
          job,
        );
        return;
      }
      const reason =
        error instanceof RunFailure || error instanceof ProviderFailure
          ? error.message
          : 'gateway-failed';
      const status = error instanceof ProviderFailure ? error.status : 0;
      if (job.provider === 'claude' && retries > 0 && (status === 429 || status >= 500)) {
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
        {
          requestId,
          attempt: calls,
          providerStatus: status,
          outcome: 'denied',
          reason,
          effectiveEffort: job.effort ?? 'default',
          priceSource: job.price?.source,
          priceRevision: job.price?.revision,
          budget: job.budget,
          maxTurns: job.maxTurns,
        },
        job,
      );
      if (job.provider === 'openai' && !res.headersSent) return json(res, 400, { reason });
      if (!res.headersSent)
        json(res, status === 401 ? 401 : 400, {
          type: 'error',
          error: { type: 'invalid_request_error', message: reason },
        });
      else res.destroy();
    } finally {
      if (submitting) inFlight = false;
    }
  }
  return { serve, failure: () => failure };
}

export async function gateway(
  socket: string,
  job: Start,
  vault: Vault | undefined,
  parent: AbortSignal,
) {
  const lifetime = new AbortController();
  const signal = AbortSignal.any([parent, lifetime.signal]);
  const apiKey = randomBytes(32).toString('base64url');
  const mcpToken = randomBytes(32).toString('base64url');
  const local = vault ? providerSession(socket, job, vault, signal) : undefined;
  let failure: string | undefined;
  const pending: { name: string; input: unknown }[] = [];
  function approved(name: string, input: unknown) {
    if (failure) return false;
    if (job.provider === 'openai') return true;
    const index = pending.findIndex(
      (item) => item.name === name && isDeepStrictEqual(input, item.input),
    );
    if (index < 0) return false;
    pending.splice(index, 1);
    return true;
  }
  const server = createServer({ requestTimeout: 10000, headersTimeout: 5000 }, async (req, res) => {
    try {
      if (req.url === '/mcp') {
        if (!matches(req.headers.authorization, 'Bearer ' + mcpToken)) return json(res, 401);
        const reason = await mcp(socket, job, signal, req, res, approved);
        if (reason) failure ??= reason;
        return;
      }
      if (!matches(req.headers['x-api-key']?.toString(), apiKey)) return json(res, 401);
      const path = job.provider === 'openai' ? '/chat/completions' : '/v1/messages';
      if (req.method !== 'POST' || req.url?.replace(/\?beta=true$/, '') !== path)
        return json(res, 404);
      if (failure)
        return json(res, 400, {
          type: 'error',
          error: { type: 'invalid_request_error', message: failure },
        });
      if (local) return await local.serve(req, res);
      const body = await read(req, 16 * 1024 * 1024);
      const response = await hive(
        socket,
        job.token,
        signal,
        'POST',
        '/v1/relay',
        body,
        headers(req, ['anthropic-beta']),
      );
      if (job.provider === 'claude') {
        if (response.headers['content-type']?.startsWith('text/event-stream')) {
          return await claudeStream(job, response, res, 'worker', (reason) => {
            failure ??= reason;
          });
        }
        if (!response.headers['retry-after']) {
          const body = await read(response);
          const status = response.statusCode!;
          const error = relayError.safeParse(
            body.length ? JSON.parse(body.toString('utf8')) : null,
          );
          failure = error.success
            ? error.data.error.message
            : !body.length && (status === 401 || status === 403)
              ? 'authorize-denied'
              : 'relay-unavailable';
          res.writeHead(status, headers(response, ['content-type'])).end(body);
          return;
        }
      }
      res.writeHead(response.statusCode!, headers(response, ['content-type', 'retry-after']));
      await pipeline(response, res);
    } catch {
      if (!res.headersSent) json(res, 502, { reason: 'relay-unavailable' });
      else res.destroy();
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
    authorize(name: string, input: unknown) {
      if (!job.tools.includes(name) || pending.length >= 128) return false;
      pending.push({ name, input: structuredClone(input) });
      return true;
    },
    failure: () => failure ?? local?.failure(),
    close: () => {
      lifetime.abort();
      server.close();
      server.closeAllConnections();
    },
  };
}
