import type { IncomingMessage } from 'node:http';
import { request } from 'node:https';
import { z } from 'zod';
import { envelope, id, type Vault } from './vault.ts';

export const effort = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);
export const model = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[a-zA-Z0-9_@./:-]+$/)
  .refine((value) => !value.startsWith('-') && value !== '.' && value !== '..');
const destination = z.url({ protocol: /^https$/ }).refine((value) => {
  const url = new URL(value);
  return value.length <= 2048 && !url.username && !url.password && !/[?#\\\s]/.test(value);
});
export const authorization = envelope.extend({ baseUrl: destination });
export const lookup = authorization
  .extend({
    model,
    operationId: z.uuid(),
    agentId: id,
    connectionId: id,
    destinationRevision: z.int().positive(),
  })
  .refine(
    (input) => input.context.privateOwner === null || input.context.privateOwner === input.agentId,
  );
const flag = z.object({ supported: z.boolean() }).nullish();
const metadata = z.object({
  id: z.string(),
  capabilities: z
    .object({
      effort: z
        .object({
          supported: z.boolean().optional(),
          low: flag,
          medium: flag,
          high: flag,
          xhigh: flag,
          max: flag,
        })
        .nullish(),
    })
    .nullish(),
});
export class ProviderFailure extends Error {
  status: number;
  category?: string;
  diagnostic?: { responseBody: string; truncated: boolean };
  constructor(reason: string, status = 0) {
    super(reason);
    this.status = status;
  }
}

export class ResponseCapture {
  private bytes = Buffer.alloc(8192);
  private length = 0;
  truncated = false;
  push(chunk: Buffer) {
    const copied = chunk.copy(this.bytes, this.length);
    this.length += copied;
    this.truncated ||= copied < chunk.length;
  }
  event(data: string) {
    this.length = 0;
    this.truncated = false;
    this.push(Buffer.from(data));
  }
  text() {
    return this.bytes.toString('utf8', 0, this.length);
  }
  fields(key: string) {
    let text = this.text();
    if (text.includes('\\u') || text.includes('\\/')) {
      try {
        text = JSON.stringify(JSON.parse(text));
        if (text.includes('\\\\u') || text.includes('\\\\/')) {
          return { responseBody: '[REDACTED]', truncated: this.truncated };
        }
      } catch {
        return { responseBody: '[REDACTED]', truncated: this.truncated };
      }
    }
    const hidden = new Uint8Array(text.length);
    for (const value of new Set([key, JSON.stringify(key).slice(1, -1)])) {
      if (!value) continue;
      for (
        let start = text.indexOf(value);
        start !== -1;
        start = text.indexOf(value, start + value.length)
      ) {
        hidden.fill(1, start, start + value.length);
      }
      if (this.truncated) {
        for (let n = Math.min(value.length - 1, text.length); n > 0; n--) {
          if (!text.endsWith(value.slice(0, n))) continue;
          hidden.fill(1, text.length - n);
          break;
        }
      }
    }
    let responseBody = '';
    for (let i = 0; i < text.length; i++) {
      if (!hidden[i]) responseBody += text.charAt(i);
      else if (!hidden[i - 1]) responseBody += '[REDACTED]';
    }
    return { responseBody, truncated: this.truncated };
  }
}

async function rejection(response: IncomingMessage, key: string, failure: ProviderFailure) {
  const capture = new ResponseCapture();
  const timer = setTimeout(() => response.destroy(), 2000);
  try {
    for await (const chunk of response) {
      capture.push(chunk);
      if (capture.truncated) break;
    }
  } catch {
    capture.truncated = true;
  } finally {
    clearTimeout(timer);
  }
  failure.diagnostic = capture.fields(key);
  if (failure.status >= 500) failure.category = 'provider-unavailable';
  if ([400, 422].includes(failure.status)) {
    try {
      const { error } = JSON.parse(capture.text());
      if (
        typeof error?.message === 'string' &&
        error.message.includes('Function tools with reasoning_effort are not supported')
      ) {
        failure.category = 'tools-with-reasoning';
      } else if (error?.param === 'model') failure.category = 'invalid-model';
      else if (error?.param === 'tools') failure.category = 'invalid-tools';
      else if (
        ['reasoning_effort', 'reasoning.effort', 'output_config.effort', 'thinking'].includes(
          error?.param,
        )
      )
        failure.category = 'invalid-thinking';
    } catch {
      failure.category = 'provider-rejected';
    }
  }
  return failure;
}

type CaptureLog = (fields: ReturnType<ResponseCapture['fields']>, status: number) => void;
async function readProviderJson<T>(
  response: IncomingMessage,
  key: string,
  validate: (value: unknown) => T,
  log?: CaptureLog,
  kind: 'listing' | 'test' = 'listing',
) {
  const capture = new ResponseCapture();
  const limit = kind === 'test' ? 256 * 1024 : 1024 * 1024;
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response) {
      capture.push(chunk);
      size += chunk.length;
      if (size > limit) throw new ProviderFailure('model-page-limit');
      chunks.push(chunk);
    }
    const parsed = validate(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    log?.(capture.fields(key), response.statusCode ?? 0);
    return parsed;
  } catch (cause) {
    capture.truncated ||= !response.complete;
    const error = new ProviderFailure(
      kind === 'test'
        ? 'test-no-reply'
        : cause instanceof ProviderFailure
          ? cause.message
          : 'invalid-model-metadata',
      response.statusCode,
    );
    error.diagnostic = capture.fields(key);
    throw error;
  }
}

export function send(
  { baseUrl }: z.infer<typeof authorization>,
  key: string,
  path: string,
  signal: AbortSignal,
  body?: Buffer,
  {
    beta,
    after,
    responseType = 'text/event-stream',
  }: {
    beta?: string | undefined;
    after?: string | undefined;
    responseType?: 'text/event-stream' | 'application/json';
  } = {},
): Promise<IncomingMessage> {
  const url = new URL(baseUrl);
  url.pathname = url.pathname.replace(/\/$/, '') + path;
  if (after) url.searchParams.set(path === '/models' ? 'after' : 'after_id', after);
  return new Promise((resolve, reject) => {
    let rejectedHeaders = false;
    const req = request(
      url,
      {
        method: body ? 'POST' : 'GET',
        signal,
        agent: false,
        headers: {
          ...(path === '/responses' || path === '/models'
            ? { authorization: 'Bearer ' + key }
            : { 'x-api-key': key, 'anthropic-version': '2023-06-01' }),
          ...(body ? { 'content-type': 'application/json', 'content-length': body.length } : {}),
          ...(beta ? { 'anthropic-beta': beta } : {}),
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const success = status >= 200 && status < 300;
        if (
          success &&
          (!body ||
            res.headers['content-type']?.split(';')[0]?.trim().toLowerCase() === responseType)
        ) {
          resolve(res);
          return;
        }
        const failure = new ProviderFailure(
          success
            ? 'unexpected-provider-response'
            : status === 401 || status === 403
              ? 'provider-authentication'
              : status >= 300 && status < 400
                ? 'provider-redirect'
                : status === 429
                  ? 'provider-rate-limit'
                  : 'provider-rejected',
          status,
        );
        rejectedHeaders = true;
        void rejection(res, key, failure).then(reject, reject);
      },
    );
    req.on('error', () => {
      if (rejectedHeaders) return;
      reject(
        new ProviderFailure(
          signal.aborted
            ? signal.reason?.name === 'TimeoutError'
              ? 'timeout'
              : 'cancelled'
            : 'provider-transport',
        ),
      );
    });
    req.end(body);
  });
}

export async function capabilities(vault: Vault, input: z.infer<typeof lookup>, log?: CaptureLog) {
  const key = await vault.open(input);
  const response = await send(
    input,
    key,
    '/v1/models/' + encodeURIComponent(input.model),
    AbortSignal.timeout(5000),
  );
  const data = await readProviderJson(
    response,
    key,
    (value) => {
      const parsed = metadata.parse(value);
      if (parsed.id !== input.model) throw new ProviderFailure('unexpected-model');
      return parsed;
    },
    log,
  );
  const levels = data.capabilities?.effort;
  if (!levels || levels.supported === false) return [];
  return effort.options.filter((level) => levels[level]?.supported);
}

export const catalogRequest = authorization
  .extend({
    agentId: id,
    protocol: z.enum(['messages', 'responses']),
    cursor: model.nullable(),
  })
  .refine((v) => v.context.privateOwner === null || v.context.privateOwner === v.agentId);

const page = z.object({
  data: z.array(z.object({ id: model })).max(4096),
  has_more: z.boolean().optional(),
  last_id: model.nullish(),
});

export async function listModels(vault: Vault, raw: unknown, log?: CaptureLog) {
  const input = catalogRequest.parse(raw);
  const key = await vault.open(input);
  const messages = input.protocol === 'messages';
  const response = await send(
    input,
    key,
    messages ? '/v1/models' : '/models',
    AbortSignal.timeout(5000),
    undefined,
    { after: input.cursor ?? undefined },
  );
  return readProviderJson(
    response,
    key,
    (value) => {
      const data = page.parse(value);
      const models = data.data.map((entry) => entry.id);
      if (
        (messages && data.has_more === undefined) ||
        (data.has_more &&
          (!data.last_id || data.last_id !== models.at(-1) || data.last_id === input.cursor))
      ) {
        throw new ProviderFailure('invalid-pagination');
      }
      return { models, next: data.has_more ? data.last_id : null };
    },
    log,
  );
}

const testRequest = authorization
  .extend({
    agentId: id,
    operationId: z.uuid(),
    connectionId: z.uuid(),
    protocol: z.enum(['messages', 'responses']),
    model,
    effort: z.enum([...effort.options, 'none', 'minimal']).nullable(),
  })
  .refine((v) => v.context.privateOwner === null || v.context.privateOwner === v.agentId)
  .refine((v) =>
    v.protocol === 'messages'
      ? v.effort === null || effort.safeParse(v.effort).success
      : v.effort !== 'max',
  );

const assistantMessage = z.object({
  type: z.literal('message'),
  role: z.literal('assistant'),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
});

function hasReply(data: unknown, messages: boolean) {
  const text = (item: unknown) => {
    const message = assistantMessage.safeParse(item);
    return (
      message.success &&
      message.data.content.some(
        (block) => block.type === (messages ? 'text' : 'output_text') && block.text?.trim(),
      )
    );
  };
  if (messages) return text(data);
  const response = z
    .object({ status: z.literal('completed'), output: z.array(z.unknown()) })
    .safeParse(data);
  return response.success && response.data.output.some(text);
}

// Keep the greeting fixed and return only a result code over the private socket.
export async function testProvider(
  vault: Vault,
  raw: unknown,
  log: (level: 'info' | 'debug' | 'error', fields: Record<string, unknown>) => void,
) {
  const input = testRequest.parse(raw);
  const key = await vault.open(input);
  const messages = input.protocol === 'messages';
  const greeting = [{ role: 'user', content: 'Hi' }];
  const body = {
    model: input.model,
    stream: false,
    ...(messages
      ? { messages: greeting, max_tokens: 1024 }
      : { input: greeting, max_output_tokens: 1024, store: false }),
    ...(input.effort === null
      ? {}
      : { [messages ? 'output_config' : 'reasoning']: { effort: input.effort } }),
  };
  const signal = AbortSignal.timeout(15000);
  const { operationId, connectionId, protocol } = input;
  const start = performance.now();
  const fields = (providerStatus: number) => ({
    operationId,
    connectionId,
    protocol,
    providerStatus,
    durationMs: Math.round(performance.now() - start),
  });
  log('info', { operationId, connectionId, protocol, outcome: 'dispatched' });
  try {
    const response = await send(
      input,
      key,
      messages ? '/v1/messages' : '/responses',
      signal,
      Buffer.from(JSON.stringify(body)),
      { responseType: 'application/json' },
    );
    await readProviderJson(
      response,
      key,
      (data) => {
        if (!hasReply(data, messages)) throw new ProviderFailure('test-no-reply');
      },
      (capture, status) => log('debug', { ...fields(status), ...capture, outcome: 'captured' }),
      'test',
    );
    log('info', { ...fields(response.statusCode ?? 0), outcome: 'replied' });
    return 'replied';
  } catch (error) {
    const failure = error instanceof ProviderFailure ? error : undefined;
    const reason = signal.aborted
      ? 'test-timeout'
      : !failure || failure.message === 'unexpected-provider-response'
        ? 'test-no-reply'
        : (failure.category ?? failure.message);
    log('error', {
      ...fields(failure?.status ?? 0),
      ...failure?.diagnostic,
      reason,
      outcome: 'failed',
    });
    return reason;
  }
}
