import type { IncomingMessage } from 'node:http';
import { request } from 'node:https';
import { z } from 'zod';
import { parse } from './http.ts';
import { envelope, id, type Vault } from './vault.ts';

export const effort = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);
export const model = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[a-zA-Z0-9_@./:-]+$/)
  .refine((value) => value !== '.' && value !== '..');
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
  constructor(reason: string, status = 0) {
    super(reason);
    this.status = status;
  }
}

export function send(
  { baseUrl }: z.infer<typeof authorization>,
  key: string,
  path: string,
  signal: AbortSignal,
  body?: Buffer,
  beta?: string,
): Promise<IncomingMessage> {
  const url = new URL(baseUrl);
  url.pathname = url.pathname.replace(/\/$/, '') + path;
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: body ? 'POST' : 'GET',
        signal,
        agent: false,
        headers: {
          'x-api-key': key,
          'anthropic-version': '2023-06-01',
          ...(body ? { 'content-type': 'application/json', 'content-length': body.length } : {}),
          ...(beta ? { 'anthropic-beta': beta } : {}),
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 200 && status < 300) {
          resolve(res);
          return;
        }
        res.destroy();
        reject(
          new ProviderFailure(
            status === 401 || status === 403
              ? 'provider-authentication'
              : status >= 300 && status < 400
                ? 'provider-redirect'
                : status === 429
                  ? 'provider-rate-limit'
                  : 'provider-rejected',
            status,
          ),
        );
      },
    );
    req.on('error', () =>
      reject(new ProviderFailure(signal.aborted ? 'timeout' : 'provider-transport')),
    );
    req.end(body);
  });
}

export async function capabilities(vault: Vault, input: z.infer<typeof lookup>) {
  const key = await vault.open(input);
  const response = await send(
    input,
    key,
    '/v1/models/' + encodeURIComponent(input.model),
    AbortSignal.timeout(5000),
  );
  let data;
  try {
    data = metadata.parse(await parse(response));
  } catch {
    throw new ProviderFailure('invalid-model-metadata');
  }
  if (data.id !== input.model) throw new ProviderFailure('unexpected-model');
  const levels = data.capabilities?.effort;
  if (!levels || levels.supported === false) return [];
  return effort.options.filter((level) => levels[level]?.supported);
}
