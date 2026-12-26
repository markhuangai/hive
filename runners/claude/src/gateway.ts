import { setTimeout as delay } from 'node:timers/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import type { Session } from './session.ts';
import { nativeStream } from './native-stream.ts';
import { log, RunFailure, type Start } from './contract.ts';
import { decision, hive } from './hive.ts';
import { json, matches, read } from './http.ts';
import { authorization, send, ProviderFailure, ResponseCapture } from './provider.ts';
import type { Vault } from './vault.ts';

const toolCall = z.object({
  id: z.union([z.string(), z.number()]),
  method: z.literal('tools/call'),
  params: z.object({
    name: z.string(),
    arguments: z.record(z.string(), z.unknown()).optional(),
  }),
});
export function exactTools(actual: string[], expected: string[]) {
  return actual.length === expected.length && expected.every((name) => actual.includes(name));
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
  session?: Session,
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
      !['attachment_list', 'attachment_read', 'search_tools', 'call_tool'].includes(call.name)
    ) {
      const { localTool } = await import('./local-tool.ts');
      const result = await localTool(socket, job, signal, call.name, args, session);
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
      'missing-usage',
      'invalid-usage',
      'usage-unconfirmed',
      'envelope-mismatch',
      'budget-limit',
      'turn-limit',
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

export function providerSession(socket: string, job: Start, vault: Vault, parent: AbortSignal) {
  let spent = 0;
  let confirmedInputTokens = 0,
    confirmedOutputTokens = 0,
    retryCount = 0;
  let failure: string | undefined;
  let calls = 0;
  let turns = 0;
  let inFlight = false;
  let terminal = false;
  let retries = process.env.HIVE_PROVIDER_RETRIES === '0' ? 0 : 1;
  async function serve(req: IncomingMessage, res: ServerResponse) {
    const closed = new AbortController();
    const signal = AbortSignal.any([parent, closed.signal]);
    res.once('close', () => {
      if (!res.writableFinished) closed.abort();
    });
    const requestId = randomUUID();
    let sent = 0;
    const duration = () => Math.round(performance.now() - sent);
    let streamBody: (() => ReturnType<ResponseCapture['fields']>) | undefined;
    const reportFailure = async (status: number, reason: string) => {
      try {
        const receipt = await hive(
          socket,
          job.token,
          AbortSignal.timeout(2000),
          'POST',
          '/v1/provider-failure',
          Buffer.from(
            JSON.stringify({
              requestId,
              status: status || null,
              durationMs: duration(),
              reason,
            }),
          ),
        );
        receipt.resume();
        if (receipt.statusCode === 204) return;
      } catch {
        // Preserve the provider failure even if the diagnostic callback is unavailable.
      }
      log(
        'warn',
        'provider.use',
        { requestId, reason: 'diagnostic-unconfirmed', outcome: 'failed' },
        job,
      );
    };
    let submitting = false;
    let toolCount = 0,
      hiveToolCount = 0,
      streamStage = 'validation',
      providerStatus = 0;
    const evidence = () => ({
      routeFamily: job.harness === 'codex' ? 'responses' : 'messages',
      toolCount,
      hiveToolCount,
      streamStage,
      retryCount,
      providerStatus,
      priceSource: job.price?.source,
      priceRevision: job.price?.revision,
      rates: job.price?.rates,
      confirmedInputTokens,
      confirmedOutputTokens,
      confirmedCostUsd: spent,
    });
    try {
      const body = await read(req, 16 * 1024 * 1024);
      if (failure || signal.aborted) throw new RunFailure(failure ?? 'cancelled');
      if (job.harness) {
        const data = JSON.parse(body.toString('utf8'));
        if (data.model !== job.model || data.stream !== true)
          throw new RunFailure('unexpected-model');
        const effort =
          job.harness === 'claude' ? data.output_config?.effort : data.reasoning?.effort;
        if (job.effort !== null && effort !== job.effort) throw new RunFailure('unexpected-effort');
        if (data.mcp_servers || !Array.isArray(data.tools))
          throw new RunFailure('unexpected-tools');
        const hiveTools: string[] = [];
        for (const tool of data.tools) {
          if (tool.type === 'mcp') throw new RunFailure('unexpected-tools');
          if (tool.name === 'mcp__hive' && tool.type === 'namespace' && Array.isArray(tool.tools)) {
            for (const entry of tool.tools) hiveTools.push(entry.name);
          } else if (tool.name?.startsWith('mcp__')) {
            if (!tool.name.startsWith('mcp__hive__')) throw new RunFailure('unexpected-tools');
            hiveTools.push(tool.name.slice('mcp__hive__'.length));
          }
        }
        toolCount = data.tools.length;
        hiveToolCount = hiveTools.length;
        if (!exactTools(hiveTools, job.tools)) throw new RunFailure('unexpected-tools');
      } else throw new RunFailure('invalid-assignment');
      if (job.budget === null || spent >= job.budget) throw new RunFailure('budget-limit');
      if (inFlight || (terminal && job.actionKind !== 'clarification') || turns >= job.maxTurns)
        throw new RunFailure('unexpected-retry');
      inFlight = true;
      submitting = true;
      for (;;) {
        streamStage = 'authorization';
        const access = authorization.parse(
          await decision(socket, job, signal, 'authorize', terminal || undefined),
        );
        if (
          access.context.secretId !== job.keyId ||
          access.context.version !== job.keyVersion ||
          (access.context.privateOwner !== null && access.context.privateOwner !== job.agentId)
        )
          throw new RunFailure('envelope-mismatch');
        terminal = false;
        const key = await vault.open(access);
        signal.throwIfAborted();
        calls++;
        streamStage = 'send';
        sent = performance.now();
        let upstream;
        try {
          upstream = await send(
            access,
            key,
            job.harness === 'codex' ? '/responses' : '/v1/messages',
            signal,
            body,
            { beta: req.headers['anthropic-beta']?.toString() },
          );
        } catch (error) {
          if (
            !(error instanceof ProviderFailure) ||
            retries === 0 ||
            (error.status !== 429 && error.status < 500)
          )
            throw error;
          log(
            'error',
            'provider.use',
            {
              ...evidence(),
              requestId,
              providerStatus: error.status,
              durationMs: duration(),
              ...error.diagnostic,
              reason: error.message,
              outcome: 'rejected',
            },
            job,
          );
          await reportFailure(error.status, error.category ?? error.message);
          retries--;
          retryCount++;
          log(
            'warn',
            'provider.use',
            {
              ...evidence(),
              requestId,
              attempt: calls,
              providerStatus: error.status,
              outcome: 'retryable',
              reason: error.message,
            },
            job,
          );
          streamStage = 'backoff';
          await delay(1000, undefined, { signal });
          continue;
        }
        turns++;
        providerStatus = upstream.statusCode ?? 0;
        streamStage = 'stream';
        const capture = new ResponseCapture();
        streamBody = () => {
          capture.truncated ||= !upstream.complete;
          return capture.fields(key);
        };
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.flushHeaders();
        await pipeline(
          nativeStream(
            upstream,
            job,
            async ({ usage, details }, done) => {
              streamStage = 'usage';
              const receipt = await hive(
                socket,
                job.token,
                AbortSignal.timeout(4000),
                'POST',
                '/v1/usage',
                Buffer.from(
                  JSON.stringify({
                    requestId,
                    usage,
                    ...(job.actionKind === 'clarification' ? { terminal: done } : {}),
                    status: providerStatus,
                    durationMs: duration(),
                  }),
                ),
              );
              receipt.resume();
              if (receipt.statusCode !== 204) throw new RunFailure('usage-unconfirmed');
              if (usage.costUsd === null) throw new RunFailure('price-required');
              spent += usage.costUsd;
              confirmedInputTokens += usage.inputTokens;
              confirmedOutputTokens += usage.outputTokens;
              streamStage = 'confirmed';
              log(
                'debug',
                'provider.use',
                { requestId, ...capture.fields(key), outcome: 'captured' },
                job,
              );
              terminal = done;
              log(
                'info',
                'provider.use',
                {
                  ...evidence(),
                  requestId,
                  attempt: calls,
                  ...usage,
                  ...details,
                  providerStatus,
                  durationMs: duration(),
                  budget: job.budget,
                  admitted: true,
                  outcome: 'accepted',
                },
                job,
              );
            },
            capture,
          ),
          res,
          { signal },
        );
        break;
      }
    } catch (error) {
      const providerError = error instanceof ProviderFailure ? error : undefined;
      if (
        closed.signal.aborted &&
        !parent.aborted &&
        !(error instanceof RunFailure) &&
        !providerError?.status
      ) {
        if (streamStage !== 'confirmed') terminal = true;
        const interrupted = streamStage === 'stream';
        log(
          interrupted ? 'error' : 'warn',
          'provider.use',
          {
            ...evidence(),
            requestId,
            attempt: calls,
            durationMs: sent ? duration() : undefined,
            ...(interrupted ? streamBody?.() : undefined),
            outcome: 'interrupted',
            reason: 'client-disconnected',
          },
          job,
        );
        if (interrupted) await reportFailure(providerStatus, 'provider-transport');
        return;
      }
      const reason =
        error instanceof RunFailure || error instanceof ProviderFailure
          ? error.message
          : 'gateway-failed';
      const status = providerError?.status || providerStatus;
      const streamFailure =
        streamStage === 'stream' || (streamStage === 'confirmed' && error instanceof RunFailure);
      failure ??= reason;
      log(
        reason === 'authorize-denied' ? 'warn' : 'error',
        'provider.use',
        {
          ...evidence(),
          requestId,
          attempt: calls,
          providerStatus: status,
          ...(providerError?.diagnostic ?? (streamFailure ? streamBody?.() : undefined)),
          durationMs: sent ? duration() : undefined,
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
      if (streamStage === 'send' || streamFailure) {
        await reportFailure(
          status,
          providerError?.status
            ? (providerError.category ?? providerError.message)
            : [
                  'provider-stream-error',
                  'invalid-event-stream',
                  'missing-usage',
                  'invalid-usage',
                  'unexpected-provider-response',
                  'provider-response-too-large',
                ].includes(reason)
              ? reason
              : 'provider-transport',
        );
      }
      if (res.destroyed) return;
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

export async function gateway(socket: string, job: Start, parent: AbortSignal, session?: Session) {
  const lifetime = new AbortController();
  const signal = AbortSignal.any([parent, lifetime.signal]);
  const apiKey = randomBytes(32).toString('base64url');
  const mcpToken = randomBytes(32).toString('base64url');
  let failure: string | undefined;
  const totals = {
    inputTokens: 0,
    outputTokens: 0,
    costUsd: job.direct ? null : 0,
  };
  let readOnly = job.actionKind === 'clarification';
  let ended = false;
  let pending = 0;
  const approved = (name: string) => {
    readOnly &&= name === 'ticket_read';
    return !failure;
  };
  const server = createServer({ requestTimeout: 10000, headersTimeout: 5000 }, async (req, res) => {
    let outstanding = false;
    try {
      if (job.harness)
        log(
          'info',
          'runner.bridge',
          {
            stage: req.url === '/mcp' ? 'mcp' : 'inference',
            outcome: 'received',
          },
          job,
        );
      if (req.url === '/mcp') {
        if (!matches(req.headers.authorization, 'Bearer ' + mcpToken)) return json(res, 401);
        const reason = await mcp(socket, job, signal, req, res, approved, session);
        if (reason === 'tool-unconfirmed') failure = reason;
        return;
      }
      const codex = job.harness === 'codex';
      if (
        !(codex
          ? matches(req.headers.authorization, 'Bearer ' + apiKey)
          : matches(req.headers['x-api-key']?.toString(), apiKey))
      )
        return json(res, 401);
      const path = codex ? '/responses' : '/v1/messages';
      if (req.method !== 'POST' || req.url?.replace(/\?beta=true$/, '') !== path)
        return json(res, 404);
      if (failure)
        return json(res, 400, {
          type: 'error',
          error: { type: 'invalid_request_error', message: failure },
        });
      const body = await read(req, 16 * 1024 * 1024);
      if (job.harness) {
        const wire = JSON.parse(body.toString('utf8'));
        const names = (wire.tools ?? []).map((v: { name?: string }) => v.name);
        log(
          'info',
          'runner.bridge',
          {
            stage: 'inventory',
            outcome: 'checked',
            activeCount: names.length,
            capabilities: job.tools.map((t) => [t, names.includes('mcp__hive__' + t)]),
            callCount: names.filter((n?: string) => n === 'mcp__hive').length,
          },
          job,
        );
      }
      pending++;
      outstanding = true;
      const response = await hive(
        socket,
        job.token,
        signal,
        'POST',
        job.direct ? (codex ? '/v1/responses' : '/v1/messages') : '/v1/relay',
        body,
        headers(req, ['anthropic-beta']),
      );
      if (job.harness)
        log(
          response.statusCode === 200 ? 'info' : 'warn',
          'provider.use',
          {
            stage: 'worker',
            status: response.statusCode,
            outcome: 'response',
          },
          job,
        );
      if (job.harness && response.statusCode === 200) {
        let confirmed = false;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        try {
          await pipeline(
            nativeStream(response, job, ({ usage }, terminal, safe) => {
              readOnly &&= safe;
              ended = terminal;
              // The CLI can exit on the terminal event, before pipeline observes EOF.
              // Count confirmed exchanges before yielding that event to the client.
              pending--;
              outstanding = false;
              confirmed = true;
              if (totals.costUsd !== null && usage.costUsd !== null)
                totals.costUsd += usage.costUsd;
              totals.inputTokens += usage.inputTokens;
              totals.outputTokens += usage.outputTokens;
            }),
            res,
            { signal },
          );
        } catch (error) {
          const disconnected =
            error instanceof Error &&
            'code' in error &&
            (error.code === 'ERR_STREAM_PREMATURE_CLOSE' ||
              error.code === 'ECONNRESET' ||
              error.code === 'EPIPE');
          if (confirmed && disconnected) {
            log(
              'warn',
              'provider.use',
              {
                stage: 'worker',
                streamStage: 'confirmed',
                outcome: 'interrupted',
                reason: 'client-disconnected',
              },
              job,
            );
          } else {
            failure ??= 'missing-usage';
            log(
              'error',
              'provider.use',
              {
                stage: 'worker',
                streamStage: confirmed ? 'confirmed' : 'stream',
                outcome: 'interrupted',
                reason: failure,
              },
              job,
            );
          }
          res.destroy();
        }
        return;
      }
      if (response.statusCode === 502 || response.statusCode === 504) {
        response.resume();
        failure ??= 'missing-usage';
        log(
          'error',
          'provider.use',
          {
            stage: 'worker',
            status: response.statusCode,
            outcome: 'interrupted',
            reason: failure,
          },
          job,
        );
        return json(res, 400, {
          error: { type: 'invalid_request_error', message: failure },
        });
      }
      {
        if (!response.headers['retry-after']) {
          const body = await read(response);
          const status = response.statusCode!;
          let payload: unknown;
          try {
            if (body.length) payload = JSON.parse(body.toString('utf8'));
          } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
          }
          const error = relayError.safeParse(payload);
          failure ??= error.success
            ? error.data.error.message
            : !body.length && (status === 401 || status === 403)
              ? 'authorize-denied'
              : 'relay-unavailable';
          log(
            'warn',
            'provider.use',
            { stage: 'worker', status, outcome: 'denied', reason: failure },
            job,
          );
          res.writeHead(status, headers(response, ['content-type'])).end(body);
          return;
        }
      }
      // A rate rejection is definitive. A transport failure may have lost a receipt.
      if (response.statusCode === 429) {
        pending--;
        outstanding = false;
      }
      res.writeHead(response.statusCode!, headers(response, ['content-type', 'retry-after']));
      await pipeline(response, res);
    } catch {
      if (!res.headersSent) json(res, 502, { reason: 'relay-unavailable' });
      else res.destroy();
    } finally {
      if (outstanding) {
        pending--;
        readOnly = false;
      }
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new RunFailure('gateway-unavailable');
  return {
    apiKey,
    totals,
    mcpToken,
    url: 'http://127.0.0.1:' + address.port,
    failure: () => failure,
    canFollowUp: () => !failure && readOnly && ended && pending === 0 && !signal.aborted,
    close: () => {
      lifetime.abort();
      server.close();
      server.closeAllConnections();
    },
  };
}
