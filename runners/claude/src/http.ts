import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

export function matches(value: string | undefined, expected: string) {
  const actual = Buffer.from(value ?? '');
  const wanted = Buffer.from(expected);
  return actual.length === wanted.length && timingSafeEqual(actual, wanted);
}
export function json(res: ServerResponse, status: number, body: unknown = {}) {
  res
    .writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    .end(JSON.stringify(body));
}
export async function read(message: IncomingMessage, max = 1024 * 1024) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of message) {
    size += chunk.length;
    if (size > max) throw new Error('body_limit');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
export async function parse(message: IncomingMessage): Promise<unknown> {
  return JSON.parse((await read(message)).toString('utf8'));
}
