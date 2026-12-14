import { basename } from 'node:path';
import { z } from 'zod';
import { RunFailure, type Start } from './contract.ts';
import { hive } from './hive.ts';
import { read } from './http.ts';
import { runTool, readWorkspace, copyWorkspace } from './tools.ts';

const publish = z.strictObject({ path: z.string(), operationId: z.uuid() });
const copy = z.strictObject({ path: z.string(), attachmentId: z.uuid() });
const receipt = z.object({
  id: z.uuid(),
  size: z.int().nonnegative(),
  digest: z.hash('sha256'),
  replayed: z.boolean(),
});

async function transfer(
  socket: string,
  job: Start,
  signal: AbortSignal,
  body: object,
): Promise<unknown> {
  const response = await hive(
    socket,
    job.token,
    signal,
    'POST',
    '/v1/attachments',
    Buffer.from(JSON.stringify(body)),
  );
  if (response.statusCode !== 200) {
    response.destroy();
    throw new RunFailure(
      response.statusCode === 409
        ? 'operation-id-conflict'
        : response.statusCode === 413
          ? 'attachment-limit'
          : 'attachment-denied',
    );
  }
  return JSON.parse((await read(response, 12 * 1024 * 1024)).toString('utf8'));
}

export async function localTool(
  socket: string,
  job: Start,
  signal: AbortSignal,
  name: string,
  input: unknown,
) {
  try {
    if (name === 'attachment_publish') {
      const { path, operationId } = publish.parse(input);
      const data = await readWorkspace(socket, job, signal, path);
      const result = receipt.parse(
        await transfer(socket, job, signal, {
          kind: 'publish',
          operationId,
          name: basename(path),
          data: data.toString('base64'),
        }),
      );
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
        structuredContent: result,
      };
    }
    if (name === 'attachment_copy') {
      const { path, attachmentId } = copy.parse(input);
      const { data } = z
        .object({ data: z.base64() })
        .parse(await transfer(socket, job, signal, { kind: 'copy', attachmentId }));
      await copyWorkspace(socket, job, signal, path, Buffer.from(data, 'base64'));
      return { content: [{ type: 'text', text: 'File saved.' }] };
    }
    return await runTool(socket, job, signal, name, input);
  } catch (error) {
    const reason =
      error instanceof RunFailure
        ? error.message
        : error instanceof z.ZodError
          ? 'invalid-input'
          : 'tool-unconfirmed';
    return { isError: true, content: [{ type: 'text', text: reason }] };
  }
}
