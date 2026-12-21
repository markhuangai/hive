import { createParser } from 'eventsource-parser';
import type { ResponseCapture } from './provider.ts';
import { z } from 'zod';
import { estimate } from './pricing.ts';
import { RunFailure, type Start } from './contract.ts';

const count = z.int().nonnegative();
const messages = z.object({
  input_tokens: count,
  cache_read_input_tokens: count.nullish().transform((value) => value ?? 0),
  cache_creation_input_tokens: count.nullish().transform((value) => value ?? 0),
});
const responses = z.object({
  input_tokens: count,
  output_tokens: count,
  total_tokens: count,
  input_tokens_details: z.object({ cached_tokens: count.nullish() }).nullish(),
  output_tokens_details: z.object({ reasoning_tokens: count.nullish() }).nullish(),
});

function parseUsage<T>(schema: z.ZodType<T>, value: unknown): T {
  if (value == null) throw new RunFailure('missing-usage');
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new RunFailure('invalid-usage');
  return parsed.data;
}

export async function* nativeStream(
  source: AsyncIterable<Buffer>,
  job: Start,
  record: (
    cost: ReturnType<typeof estimate>,
    terminal: boolean,
    readOnly: boolean,
  ) => void | Promise<void>,
  capture?: ResponseCapture,
) {
  if (!job.price && !job.direct) throw new RunFailure('price-required');
  const price = job.price;
  let bytes = 0;
  let start: z.infer<typeof messages> | undefined;
  let complete = false;
  let terminal = false;
  // Inspect streamed calls as well as the final inventory. Even an unsuccessful
  // command or write may have effects outside the ticket transaction.
  let readOnly = true;
  let read = false;
  function inspect(item: { type?: string; namespace?: string; name?: string } | undefined) {
    if (item?.type === 'message' || item?.type === 'reasoning') return;
    if (
      item?.type === 'function_call' &&
      item.namespace === 'mcp__hive' &&
      item.name === 'ticket_read'
    )
      read = true;
    else readOnly = false;
  }
  let usage: ReturnType<typeof estimate> | undefined;
  const parser = createParser({
    maxBufferSize: 1024 * 1024,
    onError() {
      throw new RunFailure('invalid-event-stream');
    },
    onEvent(event) {
      if (event.data === '[DONE]' && complete) return;
      if (complete) throw new RunFailure('invalid-event-stream');
      let data;
      try {
        data = JSON.parse(event.data);
        if (typeof data?.type !== 'string') throw new RunFailure('invalid-event-stream');
      } catch {
        capture?.event(event.data);
        throw new RunFailure('invalid-event-stream');
      }
      if (data.type === 'error' || data.type === 'response.failed') {
        capture?.event(event.data);
        throw new RunFailure('provider-stream-error');
      }
      if (job.harness === 'codex') {
        if (data.type === 'response.output_item.added' || data.type === 'response.output_item.done')
          inspect(data.item);
        if (data.type !== 'response.completed' && data.type !== 'response.incomplete') return;
        const v = parseUsage(responses, data.response?.usage);
        usage = estimate(price, {
          prompt_tokens: v.input_tokens,
          completion_tokens: v.output_tokens,
          total_tokens: v.total_tokens,
          prompt_tokens_details: v.input_tokens_details,
          completion_tokens_details: v.output_tokens_details,
        });
        const output = data.response.output ?? [];
        if (!Array.isArray(output) || output.some((item) => typeof item?.type !== 'string')) {
          throw new RunFailure('invalid-event-stream');
        }
        for (const item of output) inspect(item);
        readOnly &&=
          data.type === 'response.completed' &&
          data.response.status === 'completed' &&
          output.length > 0;
        terminal =
          data.type === 'response.incomplete' ||
          !output.some((item) => item.type.endsWith('_call'));
        complete = true;
      } else if (data.type === 'message_start') {
        start = parseUsage(messages, data.message?.usage);
      } else if (data.type === 'content_block_start') {
        const block = data.content_block;
        if (block?.type === 'tool_use' && block.name === 'mcp__hive__ticket_read') read = true;
        else if (!['text', 'thinking', 'redacted_thinking'].includes(block?.type)) readOnly = false;
      } else if (data.type === 'message_delta' && start && data.delta?.stop_reason) {
        readOnly &&= data.delta.stop_reason === 'end_turn' || data.delta.stop_reason === 'tool_use';
        const v = parseUsage(messages, {
          input_tokens: data.usage?.input_tokens ?? start.input_tokens,
          cache_read_input_tokens:
            data.usage?.cache_read_input_tokens ?? start.cache_read_input_tokens,
          cache_creation_input_tokens:
            data.usage?.cache_creation_input_tokens ?? start.cache_creation_input_tokens,
        });
        const cache = v.cache_read_input_tokens,
          write = v.cache_creation_input_tokens;
        usage = estimate(price, {
          prompt_tokens: v.input_tokens + cache + write,
          completion_tokens: parseUsage(count, data.usage?.output_tokens),
          prompt_tokens_details: {
            cached_tokens: cache,
            cache_write_tokens: write,
          },
        });
        terminal = data.delta.stop_reason !== 'tool_use';
      } else if (data.type === 'message_stop') complete = true;
      if (complete) {
        if (!usage) throw new RunFailure('missing-usage');
      }
    },
  });
  const decoder = new TextDecoder('utf-8', { fatal: true });
  function decode(chunk?: Buffer) {
    try {
      return decoder.decode(chunk, { stream: chunk !== undefined });
    } catch {
      throw new RunFailure('invalid-event-stream');
    }
  }
  for await (const chunk of source) {
    capture?.push(chunk);
    bytes += chunk.length;
    if (bytes > 16 * 1024 * 1024) throw new RunFailure('provider-response-too-large');
    parser.feed(decode(chunk));
    if (complete && usage) {
      await record(usage, terminal, readOnly && terminal !== read);
      usage = undefined;
    }
    yield chunk;
  }
  parser.feed(decode());
  if (complete && usage) await record(usage, terminal, readOnly && terminal !== read);
  if (!complete) {
    if (capture) capture.truncated = true;
    throw new RunFailure('missing-usage');
  }
}
