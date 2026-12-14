import { setTimeout as delay } from 'node:timers/promises';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { join } from 'node:path';

type Step = {
  capabilities?: unknown;
  delayMs?: number;
  tool?: string;
  input?: unknown;
  text?: string;
  status?: number;
  param?: string;
  arguments?: string;
  calls?: unknown[];
  usage?: unknown;
  location?: string;
  oversizedStream?: boolean;
  stall?: boolean;
  hold?: boolean;
  stopReason?: string;
};
const dir = process.argv[2];
if (!dir) throw new Error('provider.ts requires a private fixture directory');
const host = process.env.PROVIDER_HOST ?? '127.0.0.1';
const name = process.env.PROVIDER_NAME ?? '127.0.0.1';
const cert = join(dir, 'ca.pem');
const key = join(dir, 'tls.pem');
const requests = join(dir, 'requests.jsonl');
const expected = join(dir, 'expected-key');
const modelKeys = join(dir, 'expected-by-model.json');
const scriptFile = join(dir, 'script.json');
execFileSync(
  'openssl',
  [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-days',
    '1',
    '-keyout',
    key,
    '-out',
    cert,
    '-subj',
    '/CN=Hive controlled HTTPS provider',
    '-addext',
    'subjectAltName=IP:127.0.0.1,DNS:localhost,DNS:models.dev,DNS:' + name,
  ],
  { stdio: 'ignore' },
);
appendFileSync(requests, '', { mode: 0o600 });
let script = '',
  next = 0;
function step(): Step {
  const data = existsSync(scriptFile) ? readFileSync(scriptFile, 'utf8') : '[]';
  if (data !== script) {
    script = data;
    next = 0;
  }
  return JSON.parse(script)[next++] ?? {};
}
function fill(
  input: unknown,
  messages: { role: string; content: string | { text?: string }[] }[],
): unknown {
  const texts = messages
    .filter((m) => m.role === 'user')
    .flatMap((m) =>
      typeof m.content === 'string' ? [m.content] : m.content.map((block) => block.text),
    );
  const prompt = texts.find((text) => text?.trim().startsWith('{') && text.includes('"claimId"'));
  const action = prompt ? JSON.parse(prompt) : {};
  const ticket = action.ticket?.ticket;
  const placeholders: Record<string, unknown> = {
    $ticketKey: action.ticketKey,
    $agentId: action.agentId,
    $claimId: action.claimId,
    $actionId: action.actionId,
    $orgRevision: action.orgRevision,
    $activityCount: ticket?.activityCount,
    $messageCount: ticket?.messageCount,
    $revisionId: ticket?.state?.revisionId,
    $revisionNumber: ticket?.state?.revisionNumber,
  };
  return JSON.parse(JSON.stringify(input), (_, value) => {
    if (value === '$operationId') return randomUUID();
    if (typeof value === 'string' && value.startsWith('$')) return placeholders[value] ?? value;
    return value;
  });
}
const server = createServer(
  { cert: readFileSync(cert), key: readFileSync(key) },
  async (req, res) => {
    const path = new URL(req.url!, 'https://fixture').pathname;
    if (req.headers.host === 'models.dev') {
      if (
        req.method !== 'GET' ||
        req.url !== '/api.json' ||
        req.headers.authorization ||
        req.headers['x-api-key']
      ) {
        res.writeHead(403).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          vendor: {
            id: 'vendor',
            models: {
              legacy: {
                id: 'legacy',
                cost: { input: 1, output: 2, context_over_200k: { input: 3, output: 6 } },
              },
              'actual-model': {
                id: 'actual-model',
                cost: {
                  input: 2,
                  output: 15,
                  cache_read: 0.3,
                  context_over_200k: { input: 5, output: 23 },
                  tiers: [{ tier: { type: 'context', size: 272000 }, input: 5, output: 23 }],
                },
              },
            },
          },
        }),
      );
      return;
    }
    const chat = path.endsWith('/chat/completions');
    const lookup = req.method === 'GET' && path.includes('/v1/models/');
    let body = '';
    req.setEncoding('utf8');
    for await (const chunk of req) body += chunk;
    const data = body ? JSON.parse(body) : {};
    const model = lookup ? decodeURIComponent(path.split('/').at(-1)!) : data.model;
    const provided = chat
      ? req.headers.authorization?.match(/^Bearer (.+)$/)?.[1]
      : req.headers['x-api-key'];
    const mapped = existsSync(modelKeys)
      ? JSON.parse(readFileSync(modelKeys, 'utf8'))[model]
      : undefined;
    const keyMatched = mapped
      ? provided === mapped
      : existsSync(expected)
        ? provided === readFileSync(expected, 'utf8').trim()
        : Boolean(provided);
    appendFileSync(
      requests,
      JSON.stringify({
        path,
        model,
        effort: (chat ? data.reasoning_effort : data.output_config?.effort) ?? null,
        tools: (data.tools ?? []).map((tool: { name: string; function?: { name: string } }) =>
          chat ? tool.function?.name : tool.name,
        ),
        keyMatched,
        ...(chat && data.messages?.at(-1)?.content === 'invalid-input'
          ? { rejectedCall: data.messages.at(-1).tool_call_id }
          : {}),
      }) + '\n',
    );
    const current = step();
    if (current.stall) return;
    if (current.hold) {
      while (!res.destroyed && !existsSync(join(dir, 'release'))) await delay(20);
      if (res.destroyed) return;
    }
    if (current.delayMs) await delay(current.delayMs);
    const status = current.status ?? 200;
    if (status !== 200) {
      if (current.location) res.setHeader('location', current.location);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          type: 'error',
          error: {
            type:
              status === 401
                ? 'authentication_error'
                : status === 429
                  ? 'rate_limit_error'
                  : status >= 500
                    ? 'api_error'
                    : 'invalid_request_error',
            param: current.param,
            message: current.text ?? 'output_config.effort is not supported by this model',
          },
        }),
      );
      return;
    }
    if (lookup) {
      const effort = Object.fromEntries(
        ['low', 'medium', 'high', 'xhigh', 'max'].map((level) => [level, { supported: true }]),
      );
      res.writeHead(200, { 'content-type': 'application/json' });
      const capabilities =
        'capabilities' in current
          ? current.capabilities
          : { effort: { supported: true, ...effort } };
      res.end(JSON.stringify({ id: model, type: 'model', capabilities }));
      return;
    }
    if (path.endsWith('/count_tokens')) {
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ input_tokens: 15 }));
      return;
    }
    const tool = current.tool;
    if (chat) {
      const message = tool
        ? {
            role: 'assistant',
            content: null,
            tool_calls: current.calls ?? [
              {
                id: 'call_' + randomUUID(),
                type: 'function',
                function: {
                  name: tool,
                  arguments:
                    current.arguments ?? JSON.stringify(fill(current.input ?? {}, data.messages)),
                },
              },
            ],
          }
        : { role: 'assistant', content: current.text ?? 'Done.' };
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          id: 'chatcmpl-' + randomUUID(),
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [{ index: 0, message, finish_reason: tool ? 'tool_calls' : 'stop' }],
          usage:
            'usage' in current
              ? current.usage
              : { prompt_tokens: 15, completion_tokens: 8, total_tokens: 23 },
        }),
      );
      return;
    }
    const block = tool
      ? {
          type: 'tool_use',
          id: 'toolu_' + randomUUID().replaceAll('-', ''),
          name: 'mcp__hive__' + tool,
          input: fill(current.input ?? {}, data.messages),
        }
      : { type: 'text', text: current.text ?? 'The request is complete.' };
    const message = {
      id: 'msg_' + randomUUID().replaceAll('-', ''),
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 15, output_tokens: 0 },
    };
    const stop_reason = current.stopReason ?? (tool ? 'tool_use' : 'end_turn');
    if (!data.stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ...message,
          content: [block],
          stop_reason,
          usage: { input_tokens: 15, output_tokens: 8 },
        }),
      );
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    function event(type: string, content: object = {}) {
      res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...content }) + '\n\n');
    }
    if (current.oversizedStream) {
      for (let index = 0; index < 257; index++) res.write(': ' + 'x'.repeat(65536) + '\n\n');
      return;
    }
    event('message_start', { message });
    event('content_block_start', {
      index: 0,
      content_block: tool ? { ...block, input: {} } : { type: 'text', text: '' },
    });
    event('content_block_delta', {
      index: 0,
      delta: tool
        ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) }
        : { type: 'text_delta', text: block.text },
    });
    event('content_block_stop', { index: 0 });
    event('message_delta', {
      delta: { stop_reason, stop_sequence: null },
      usage: { output_tokens: 8 },
    });
    event('message_stop');
    res.end();
  },
);
server.listen(0, host, () => {
  const address = server.address();
  if (address && typeof address !== 'string') console.log('https://' + name + ':' + address.port);
});
process.once('SIGTERM', () => {
  server.close();
  server.closeAllConnections();
});
