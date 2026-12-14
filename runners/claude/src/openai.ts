import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import OpenAI from 'openai';
import { z } from 'zod';
import { log, RunFailure, type Result, type Start } from './contract.ts';
import { exactTools } from './gateway.ts';
import { estimate } from './pricing.ts';
import { ProviderFailure } from './provider.ts';

const object = z.record(z.string(), z.unknown());
const name = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const callId = z.string().regex(/^[!-~]{1,256}$/);
const call = z.object({
  id: callId,
  type: z.literal('function'),
  function: z.object({ name, arguments: z.string() }),
});
const assistant = z.object({
  role: z.literal('assistant'),
  content: z
    .string()
    .nullish()
    .transform((text) => text ?? null),
  tool_calls: z
    .array(call)
    .max(64)
    .nullish()
    .transform((calls) => calls ?? []),
});
const message = z.discriminatedUnion('role', [
  z.object({ role: z.literal('user'), content: z.string() }),
  assistant,
  z.object({ role: z.literal('tool'), tool_call_id: callId, content: z.string() }),
]);
const request = z.strictObject({
  model: z.string(),
  reasoning_effort: z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh']).optional(),
  messages: z.array(message).min(1),
  tools: z.array(
    z.strictObject({
      type: z.literal('function'),
      function: z.strictObject({ name, description: z.string().optional(), parameters: object }),
    }),
  ),
});
const completion = z.object({
  choices: z.array(z.object({ message: assistant, finish_reason: z.string() })).length(1),
});
const reply = z.object({
  completion,
  usage: z.object({
    inputTokens: z.int().nonnegative(),
    outputTokens: z.int().nonnegative(),
    costUsd: z.number().nonnegative(),
  }),
});

function rejection(error: unknown) {
  if (!(error instanceof OpenAI.APIError) || !error.status)
    return new ProviderFailure('provider-transport');
  const { status, param, code } = error;
  if (status === 401 || status === 403)
    return new ProviderFailure('provider-authentication', status);
  if (status >= 300 && status < 400) return new ProviderFailure('provider-redirect', status);
  if (status === 429) return new ProviderFailure('provider-rate-limit', status);
  if (status >= 500) return new ProviderFailure('provider-unavailable', status);
  if (param === 'model' || code === 'model_not_found' || status === 404)
    return new ProviderFailure('unsupported-model', status);
  if (param === 'reasoning_effort') return new ProviderFailure('unsupported-effort', status);
  if (param === 'tools' || param === 'tool_choice' || code === 'unsupported_tools')
    return new ProviderFailure('missing-tool-support', status);
  return new ProviderFailure('unsupported-parameter', status);
}

export async function chatCompletion(
  job: Start,
  baseUrl: string,
  key: string,
  body: unknown,
  signal: AbortSignal,
) {
  if (!job.price || job.provider !== 'openai') throw new ProviderFailure('price-required');
  const parsed = request.safeParse(body);
  if (!parsed.success) throw new ProviderFailure('invalid-request');
  const { model, reasoning_effort, tools, messages } = parsed.data;
  if (model !== job.model) throw new ProviderFailure('unexpected-model');
  if (reasoning_effort !== (job.effort ?? undefined))
    throw new ProviderFailure('unexpected-effort');
  if (
    !exactTools(
      tools.map((tool) => tool.function.name),
      job.tools,
    ) ||
    messages.some(
      (item) =>
        item.role === 'assistant' &&
        item.tool_calls.some((c) => !job.tools.includes(c.function.name)),
    )
  )
    throw new ProviderFailure('unexpected-tools');
  const baseURL = baseUrl.replace(/\/$/, '');
  const destination = new URL(baseURL + '/chat/completions');
  if (
    destination.protocol !== 'https:' ||
    destination.username ||
    destination.password ||
    destination.search ||
    destination.hash
  )
    throw new ProviderFailure('invalid-request');
  let malformed = false;
  const client = new OpenAI({
    apiKey: key,
    baseURL,
    adminAPIKey: null,
    organization: null,
    project: null,
    webhookSecret: null,
    maxRetries: 0,
    logLevel: 'off',
    // The SDK accepts ambient custom headers. Rebuild the wire request solely from this admission.
    fetch: async (url, init) => {
      if (
        String(url) !== destination.href ||
        init?.method !== 'POST' ||
        typeof init.body !== 'string'
      )
        throw new ProviderFailure('invalid-request');
      const response = await fetch(String(url), {
        method: 'POST',
        body: init.body,
        signal,
        redirect: 'manual',
        headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
      });
      const chunks: Uint8Array[] = [];
      let length = 0;
      if (response.body)
        for await (const chunk of response.body) {
          length += chunk.byteLength;
          if (length > 4 * 1024 * 1024) {
            malformed = true;
            throw new ProviderFailure('invalid-provider-response');
          }
          chunks.push(chunk);
        }
      return new Response(length ? Buffer.concat(chunks) : null, {
        status: response.status,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  const response = await client.chat.completions
    .create(
      {
        model,
        messages,
        tools: tools.map(({ type, function: fn }) => ({
          type,
          function: {
            name: fn.name,
            parameters: fn.parameters,
            ...(fn.description ? { description: fn.description } : {}),
          },
        })),
        ...(reasoning_effort !== undefined ? { reasoning_effort } : {}),
      },
      { signal },
    )
    .catch((error: unknown) => {
      if (malformed || error instanceof SyntaxError)
        throw new ProviderFailure('invalid-provider-response');
      throw rejection(error);
    });
  const result = completion.safeParse(response);
  if (!result.success) throw new ProviderFailure('invalid-provider-response', 200);
  let cost;
  try {
    cost = estimate(job.price, response.usage);
  } catch (error) {
    if (error instanceof ProviderFailure) throw new ProviderFailure(error.message, 200);
    throw error;
  }
  return { completion: result.data, ...cost };
}

function argumentsFor(value: string) {
  try {
    return object.parse(JSON.parse(value));
  } catch {
    throw new RunFailure('invalid-tool-arguments');
  }
}

export async function runOpenAI(
  job: Start,
  bridge: { url: string; mcpToken: string; apiKey: string },
  signal: AbortSignal,
): Promise<Result> {
  const mcp = new Client({ name: 'hive-openai', version: '1' });
  const usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
  let completeUsage = false;
  let stage = 'mcp-unavailable';
  try {
    const transport = new StreamableHTTPClientTransport(new URL(bridge.url + '/mcp'), {
      requestInit: { headers: { authorization: 'Bearer ' + bridge.mcpToken }, redirect: 'error' },
      reconnectionOptions: {
        initialReconnectionDelay: 0,
        maxReconnectionDelay: 0,
        reconnectionDelayGrowFactor: 1,
        maxRetries: 0,
      },
    });
    await mcp.connect(transport, { signal });
    const available = await mcp.listTools(undefined, { signal });
    if (
      available.nextCursor ||
      !exactTools(
        available.tools.map((tool) => tool.name),
        job.tools,
      )
    )
      throw new RunFailure('mcp-unexpected-tools');
    const tools = available.tools.map(({ name, description, inputSchema }) => ({
      type: 'function',
      function: { name, description, parameters: inputSchema },
    }));
    log('info', 'runner.mcp', { outcome: 'ready', activeCount: tools.length }, job);
    const messages: z.infer<typeof message>[] = [{ role: 'user', content: job.prompt }];
    const seen = new Set<string>();
    for (let turn = 0; turn < job.maxTurns; turn++) {
      signal.throwIfAborted();
      stage = 'relay-unavailable';
      const body = JSON.stringify({
        model: job.model,
        messages,
        tools,
        ...(job.effort === null ? {} : { reasoning_effort: job.effort }),
      });
      if (Buffer.byteLength(body) > 16 * 1024 * 1024) throw new RunFailure('context-limit');
      const priorUsage = completeUsage;
      completeUsage = false;
      const response = await fetch(bridge.url + '/chat/completions', {
        method: 'POST',
        body,
        signal,
        redirect: 'error',
        headers: { 'content-type': 'application/json', 'x-api-key': bridge.apiKey },
      });
      if (response.status === 401 || response.status === 403) {
        stage = 'authorize-denied';
        completeUsage = priorUsage;
      }
      const raw: unknown = await response.json();
      if (!response.ok) {
        const error = z.object({ reason: z.string().regex(/^[a-z0-9_-]{1,80}$/) }).safeParse(raw);
        if (error.success && error.data.reason === 'authorize-denied') completeUsage = priorUsage;
        throw new RunFailure(error.success ? error.data.reason : stage);
      }
      const result = reply.parse(raw);
      usage.inputTokens += result.usage.inputTokens;
      usage.outputTokens += result.usage.outputTokens;
      usage.costUsd += result.usage.costUsd;
      if (
        !Number.isSafeInteger(usage.inputTokens) ||
        !Number.isSafeInteger(usage.outputTokens) ||
        !Number.isFinite(usage.costUsd)
      )
        throw new RunFailure('invalid-usage');
      completeUsage = true;
      const choice = result.completion.choices[0]!;
      if (choice.finish_reason === 'stop' && !choice.message.tool_calls.length)
        return { kind: 'result', reason: 'provider-completed', usage };
      if (choice.finish_reason !== 'tool_calls' || !choice.message.tool_calls.length)
        throw new RunFailure('invalid-provider-response');
      const calls = choice.message.tool_calls.map((entry) => {
        if (!job.tools.includes(entry.function.name)) throw new RunFailure('unexpected-tools');
        if (seen.has(entry.id)) throw new RunFailure('duplicate-tool-call');
        seen.add(entry.id);
        return {
          id: entry.id,
          name: entry.function.name,
          arguments: argumentsFor(entry.function.arguments),
        };
      });
      stage = 'mcp-call-failed';
      messages.push(choice.message);
      for (const { id, name, arguments: args } of calls) {
        signal.throwIfAborted();
        const output = await mcp.callTool({ name, arguments: args }, undefined, { signal });
        if (output.isError) {
          const error = z
            .strictObject({ reason: z.enum(['invalid-input', 'tool-unconfirmed']) })
            .safeParse(output.structuredContent);
          if (!error.success) throw new RunFailure('tool-rejected');
          if (error.data.reason === 'tool-unconfirmed') throw new RunFailure(error.data.reason);
          messages.push({ role: 'tool', tool_call_id: id, content: 'invalid-input' });
          continue;
        }
        if (
          z.object({ attemptFinished: z.literal(true) }).safeParse(output.structuredContent).success
        )
          return { kind: 'result', reason: 'tool-committed', usage };
        const content = JSON.stringify(output.structuredContent ?? output.content);
        if (Buffer.byteLength(content) > 1024 * 1024) throw new RunFailure('tool-result-limit');
        messages.push({ role: 'tool', tool_call_id: id, content });
      }
      if (usage.costUsd >= job.budget) throw new RunFailure('budget-limit');
    }
    throw new RunFailure('turn-limit');
  } catch (error) {
    if (signal.aborted) throw new RunFailure('cancelled');
    return {
      kind: 'failure',
      reason: error instanceof RunFailure ? error.message : stage,
      ...(completeUsage ? { usage } : {}),
    };
  } finally {
    await mcp.close();
  }
}
