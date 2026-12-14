import { once } from 'node:events';
import { createConnection } from 'node:net';
import { lstatSync, unlinkSync } from 'node:fs';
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
export async function parse(message: IncomingMessage, max?: number): Promise<unknown> {
  return JSON.parse((await read(message, max)).toString('utf8'));
}

export async function checkSocket(socket: string) {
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
