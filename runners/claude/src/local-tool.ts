import { createHash } from 'node:crypto';
import type { Session } from './session.ts';
import { basename } from 'node:path';
import { z } from 'zod';
import { RunFailure, type Start } from './contract.ts';
import { hive } from './hive.ts';
import { read } from './http.ts';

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
    switch (response.statusCode) {
      case 401:
      case 403:
        throw new RunFailure('attachment-denied');
      case 404:
        throw new RunFailure('not-found');
      case 409:
        throw new RunFailure('operation-id-conflict');
      case 413:
        throw new RunFailure('attachment-limit');
      case 422:
        throw new RunFailure('invalid-input');
      default:
        throw new RunFailure('tool-unconfirmed');
    }
  }
  return JSON.parse((await read(response, 12 * 1024 * 1024)).toString('utf8'));
}

export async function localTool(
  socket: string,
  job: Start,
  signal: AbortSignal,
  name: string,
  input: unknown,
  session?: Session,
) {
  try {
    if (!session) throw new RunFailure('workspace-unavailable');
    if (name === 'attachment_publish') {
      const args = publish.safeParse(input);
      if (!args.success) throw new RunFailure('invalid-input');
      const { path, operationId } = args.data;
      const data = await session.transfer(path, signal);
      const result = receipt.parse(
        await transfer(socket, job, signal, {
          kind: 'publish',
          operationId,
          name: basename(path),
          data: data.toString('base64'),
        }),
      );
      if (
        result.size !== data.length ||
        result.digest !== createHash('sha256').update(data).digest('hex')
      )
        throw new RunFailure('tool-unconfirmed');
      const published =
        job.actionKind === 'assignment' && job.tools.includes('ticket_submit')
          ? {
              ...result,
              submissionFields: {
                ticketKey: job.ticketKey,
                expectedAttemptId: job.claimId,
                attachmentIds: [result.id],
              },
            }
          : result;
      return {
        content: [{ type: 'text', text: JSON.stringify(published) }],
        structuredContent: published,
      };
    }
    if (name === 'attachment_copy') {
      const args = copy.safeParse(input);
      if (!args.success) throw new RunFailure('invalid-input');
      const { path, attachmentId } = args.data;
      const { data } = z
        .object({ data: z.base64() })
        .parse(await transfer(socket, job, signal, { kind: 'copy', attachmentId }));
      const bytes = Buffer.from(data, 'base64');
      await session.transfer(path, signal, bytes);
      return { content: [{ type: 'text', text: 'File saved.' }] };
    }
    throw new RunFailure('unexpected-tools');
  } catch (error) {
    const reason = error instanceof RunFailure ? error.message : 'tool-unconfirmed';
    const text =
      reason === 'invalid-input'
        ? 'invalid-input. Use a workspace-relative path such as report.md, without a leading slash, empty segments, . or .. components. ' +
          (name === 'attachment_publish'
            ? 'Check the operationId UUID and that the regular file exists in this attempt.'
            : 'Check the attachmentId UUID and choose a new file in an existing directory.')
        : reason;
    return {
      isError: true,
      content: [{ type: 'text', text }],
      ...(reason === 'tool-unconfirmed' ? { structuredContent: { reason } } : {}),
    };
  }
}
