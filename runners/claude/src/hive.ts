import type { IncomingMessage } from 'node:http';
import { parse } from './http.ts';
import { request, type OutgoingHttpHeaders } from 'node:http';
import { instanceId, RunFailure, type Start } from './contract.ts';

export function hive(
  socketPath: string,
  token: string,
  signal: AbortSignal,
  method: string,
  path: string,
  body?: Buffer,
  headers: OutgoingHttpHeaders = {},
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const upstream = request(
      {
        socketPath,
        path,
        method,
        signal,
        agent: false,
        headers: {
          ...headers,
          authorization: 'Bearer ' + token,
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
    upstream.on('error', reject);
    upstream.end(body);
  });
}
export async function decision(
  socket: string,
  job: Start,
  signal: AbortSignal,
  action: 'launch' | 'authorize' | 'clarification' | 'prepare',
  followUp?: boolean,
) {
  let failure = action + '-denied';
  try {
    const response = await hive(
      socket,
      job.token,
      AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      'POST',
      '/v1/' + action,
      Buffer.from(
        JSON.stringify(
          action === 'prepare'
            ? {}
            : {
                attemptId: job.attemptId,
                instanceId: job.instance ?? instanceId,
                followUp,
              },
        ),
      ),
    );
    if (response.statusCode === 200)
      return await parse(response, action === 'launch' ? 3 * 1024 * 1024 : undefined);
    response.destroy();
  } catch {
    failure = action + '-unconfirmed';
  }
  // Only the reminder is optional. Keep the first turn and its confirmed usage.
  if (action === 'clarification' && !signal.aborted) return { ok: false };
  throw new RunFailure(failure);
}
