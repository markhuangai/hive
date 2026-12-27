import { setTimeout as delay } from 'node:timers/promises';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { join } from 'node:path';

type LinkedReplyFixture = {
  agentId: string;
  ticketKey: string;
  clarificationId: string;
  sourceMessageId: string;
  omittedMessage: string;
  privateReply: string;
};
type Messages = { role: string; content: string | { text?: string }[] }[];

type Step = {
  lookup?: string;
  expectedToolOutput?: string;
  newsroom?: { marker: string; receipt: string; revision: number };
  capabilities?: unknown;
  page?: unknown;
  delayMs?: number;
  tool?: string;
  resolveLinkedReply?: LinkedReplyFixture;
  questionRoute?: {
    recipientId: string | null;
    followUp?: boolean;
    resolvedBy?: string;
    colleagueId?: string;
  };
  input?: unknown;
  text?: string;
  status?: number;
  param?: string;
  arguments?: string;
  calls?: unknown[];
  usage?: unknown;
  location?: string;
  keepOpen?: boolean;
  extraEvent?: 'event' | 'utf8';
  partialStream?: boolean;
  nullEvent?: boolean;
  oversizedStream?: boolean;
  stall?: boolean;
  hold?: boolean | 'last';
  stopReason?: string;
};
const dir = process.argv[2];
if (!dir) throw new Error('provider.ts requires a private fixture directory');
const host = process.env.PROVIDER_HOST ?? '127.0.0.1';
const name = process.env.PROVIDER_NAME ?? '127.0.0.1';
const cert = join(dir, 'ca.pem');
const key = join(dir, 'tls.pem');
const requests = join(dir, 'requests.jsonl');
const linkedReplies = join(dir, 'linked-replies.jsonl');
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
    'basicConstraints=critical,CA:FALSE',
    '-addext',
    'subjectAltName=IP:127.0.0.1,DNS:localhost,DNS:models.dev,DNS:' + name,
  ],
  { stdio: 'ignore' },
);
appendFileSync(requests, '', { mode: 0o600 });
appendFileSync(linkedReplies, '', { mode: 0o600 });
let script = '',
  next = 0;
const counts = new Map<string, number>();
function step(ticket: string): Step {
  const data = existsSync(scriptFile) ? readFileSync(scriptFile, 'utf8') : '[]';
  if (data !== script) {
    script = data;
    next = 0;
    counts.clear();
  }
  const steps = JSON.parse(script);
  if (Array.isArray(steps)) return steps[next++] ?? {};
  const index = counts.get(ticket) ?? 0;
  counts.set(ticket, index + 1);
  return steps[ticket]?.[index] ?? {};
}
function userTexts(messages: Messages) {
  return messages
    .filter((m) => m.role === 'user')
    .flatMap((m) =>
      typeof m.content === 'string' ? [m.content] : m.content.map((block) => block.text),
    );
}

function fill(input: unknown, messages: Messages): unknown {
  const prompt = userTexts(messages).find(
    (text) => text?.trim().startsWith('{') && text.includes('"claimId"'),
  );
  const action = prompt ? JSON.parse(prompt) : {};
  const ticket = action.ticket?.ticket;
  const placeholders: Record<string, unknown> = {
    $ticketKey: action.ticketKey,
    $approvedCursor: action.ticket?.children?.[0]?.approvedWork?.evidenceCursor,
    $approvedResults: action.ticket?.children
      ?.map((child: { approvedWork?: { result: string } }) => child.approvedWork?.result)
      .join(', '),
    $approvedSources: action.ticket?.children
      ?.map((child: { approvedWork?: { evidence: { body?: string }[] } }) =>
        child.approvedWork?.evidence?.[0]?.body,
      )
      .join(', '),
    $agentId: action.agentId,
    $claimId: action.claimId,
    $actionId: action.actionId,
    $questionRecipientId: action.questionRecipientId,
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
// This opt-in scenario chooses the tool inputs from the trusted object on the actual
// native CLI request, not from preset claim placeholders. Keep only safe receipt IDs.
function receivedLinkedReply(
  messages: Messages,
  tools: { name?: string }[],
  expected: LinkedReplyFixture,
) {
  const candidates = userTexts(messages).filter((text): text is string =>
    Boolean(text?.trim().startsWith('{') && text.includes('"linkedOwnerReply"')),
  );
  const [wire] = candidates;
  if (
    candidates.length !== 1 ||
    !wire ||
    Buffer.byteLength(wire) > 64 * 1024 ||
    wire.includes(expected.omittedMessage) ||
    wire.includes(expected.privateReply) ||
    !tools.some((t) => t.name === 'mcp__hive__ticket_direction')
  ) {
    return;
  }
  const job = JSON.parse(wire);
  const { linkedOwnerReply: link, ticket } = job;
  const input = link?.arguments;
  if (
    job.agentId !== expected.agentId ||
    job.ticketKey !== expected.ticketKey ||
    job.actionKind !== 'clarification' ||
    job.actionId !== expected.clarificationId ||
    typeof job.claimId !== 'string' ||
    !/^activity-[a-f0-9-]{36}$/.test(job.claimId) ||
    ticket?.nextHistoryPage !== 1 ||
    !Array.isArray(ticket?.messages) ||
    ticket.messages.length !== 8 ||
    link?.tool !== 'ticket_direction' ||
    link?.sourceMessageId !== expected.sourceMessageId ||
    !input ||
    Object.keys(input).sort().join(',') !== 'action,clarificationId,expectedAttemptId,ticketKey' ||
    input.action !== 'resolve' ||
    input.ticketKey !== job.ticketKey ||
    input.clarificationId !== job.actionId ||
    input.expectedAttemptId !== job.claimId
  ) {
    return;
  }
  const operationId = randomUUID();
  appendFileSync(
    linkedReplies,
    JSON.stringify({
      ticketKey: input.ticketKey,
      clarificationId: input.clarificationId,
      claimId: input.expectedAttemptId,
      sourceMessageId: link.sourceMessageId,
      operationId,
      nextHistoryPage: ticket.nextHistoryPage,
    }) + '\n',
    { mode: 0o600 },
  );
  return {
    operationId,
    action: 'resolve',
    ticketKey: input.ticketKey,
    clarificationId: input.clarificationId,
    expectedAttemptId: input.expectedAttemptId,
  };
}
// Only advance the synthetic story when the preceding real CLI tool output proves
// each step. The provider never receives the dynamic tool ID from the test driver.
function newsroomStep(
  expected: NonNullable<Step['newsroom']>,
  data: {
    input?: { type?: string; output?: unknown }[];
    messages?: { content: string | { type?: string; content?: unknown }[] }[];
  },
  body: string,
): Step {
  const outputs = data.input
    ? data.input.filter((item) => item.type === 'function_call_output').map((item) => item.output)
    : (data.messages ?? []).flatMap(({ content }) =>
        typeof content === 'string'
          ? []
          : content.filter((block) => block.type === 'tool_result').map((block) => block.content),
      );
  const output = JSON.stringify(outputs.at(-1) ?? '').replaceAll('\\', '');
  const invalid = { status: 422, text: 'Unexpected newsroom evidence' };
  switch (outputs.length) {
    case 0:
      if (expected.revision === 2 && !body.includes('Identify the figure as synthetic.'))
        return invalid;
      return data.input
        ? { tool: 'exec_command', input: { cmd: 'cat marker' } }
        : { tool: 'Bash', input: { command: 'cat marker' } };
    case 1:
      return output.includes(expected.marker)
        ? { tool: 'search_tools', input: { query: '' } }
        : invalid;
    case 2:
      // 67 tools minus the global block and Ben's own exclusion. Confirm an
      // empty search is paged before asking for the sole allowed newsroom tool.
      if (
        !/"total"\s*:\s*65\b/.test(output) ||
        !/"nextCursor"\s*:\s*"\d+"/.test(output) ||
        output.includes('publish') ||
        output.includes('archive')
      )
        return invalid;
      return { tool: 'search_tools', input: { query: 'newsroom' } };
    case 3: {
      const toolId = /"id"\s*:\s*"([a-f0-9]{64})"/.exec(output)?.[1];
      if (
        !toolId ||
        !output.includes('lookup') ||
        output.includes('publish') ||
        output.includes('archive') ||
        !/"total"\s*:\s*1\b/.test(output)
      )
        return invalid;
      return {
        tool: 'call_tool',
        input: {
          toolId,
          arguments: { query: 'quarterly figure' },
          operationId: '$operationId',
        },
      };
    }
    case 4:
      if (!output.includes(expected.receipt) || !output.includes('42')) return invalid;
      return {
        tool: 'ticket_submit',
        input: {
          ticketKey: '$ticketKey',
          expectedAttemptId: '$claimId',
          operationId: '$operationId',
          result:
            expected.revision === 1
              ? 'Private draft with 42 units.'
              : 'Verified synthetic figure is 42 units.',
          evidence: [{ kind: 'note', body: 'Controlled quarterly source' }],
        },
      };
    default:
      return invalid;
  }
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
                cost: {
                  input: 1,
                  output: 2,
                  context_over_200k: { input: 3, output: 6 },
                },
              },
              'actual-model': {
                id: 'actual-model',
                cost: {
                  input: 2,
                  output: 15,
                  cache_read: 0.3,
                  context_over_200k: { input: 5, output: 23 },
                  tiers: [
                    {
                      tier: { type: 'context', size: 272000 },
                      input: 5,
                      output: 23,
                    },
                  ],
                },
              },
            },
          },
        }),
      );
      return;
    }
    const responses = path.endsWith('/responses');
    const chat = path.endsWith('/chat/completions');
    const modelsRoute = path.endsWith('/models');
    const listing = req.method === 'GET' && modelsRoute;
    const lookup = req.method === 'GET' && path.includes('/v1/models/');
    let body = '';
    req.setEncoding('utf8');
    for await (const chunk of req) body += chunk;
    const data = body ? JSON.parse(body) : {};
    const prompt = responses ? data.input : data.messages;
    const model = lookup ? decodeURIComponent(path.split('/').at(-1)!) : data.model;
    const authorization = req.headers.authorization;
    const bearer = authorization?.match(/^Bearer (.+)$/)?.[1];
    const apiKey = req.headers['x-api-key'];
    const auth =
      bearer && apiKey === undefined
        ? 'bearer'
        : authorization === undefined && typeof apiKey === 'string'
          ? 'x-api-key'
          : 'other';
    const provided =
      modelsRoute && auth === 'other'
        ? undefined
        : chat || responses || (modelsRoute && auth === 'bearer')
          ? bearer
          : apiKey;
    const mapped =
      model !== undefined && existsSync(modelKeys)
        ? JSON.parse(readFileSync(modelKeys, 'utf8'))[model]
        : undefined;
    const keyMatched = mapped
      ? provided === mapped
      : existsSync(expected)
        ? provided === readFileSync(expected, 'utf8').trim()
        : !modelsRoute && Boolean(provided);
    appendFileSync(
      requests,
      JSON.stringify({
        ...(modelsRoute ? { method: req.method ?? '', auth } : {}),
        path: modelsRoute ? req.url : path,
        model,
        effort:
          (chat
            ? data.reasoning_effort
            : responses
              ? data.reasoning?.effort
              : data.output_config?.effort) ?? null,
        tools: (data.tools ?? []).map(
          (tool: { name?: string; type: string; function?: { name: string } }) =>
            chat ? tool.function?.name : (tool.name ?? tool.type),
        ),
        keyMatched,
        ...(data.stream === false
          ? {
              greeting:
                req.method === 'POST' &&
                Array.isArray(prompt) &&
                prompt.length === 1 &&
                prompt[0]?.role === 'user' &&
                prompt[0]?.content === 'Hi',
              override: 'output_config' in data || 'reasoning' in data,
            }
          : {}),
        freshVerified: body.includes('fresh-session-verified'),
        sessionVerified: body.includes('session-binding-verified'),
        ...(chat && data.messages?.at(-1)?.content === 'invalid-input'
          ? { rejectedCall: data.messages.at(-1).tool_call_id }
          : {}),
      }) + '\n',
    );
    let current = step(
      String(fill('$ticketKey', data.messages ?? (Array.isArray(data.input) ? data.input : []))),
    );
    if (current.expectedToolOutput) {
      const last = data.input.findLast((item: { type: string }) => item.type === 'function_call_output');
      if (!JSON.stringify(last?.output ?? '').includes(current.expectedToolOutput))
        current = { status: 422, text: 'Missing tool result' };
    }
    if (current.lookup) {
      const outputs = data.input.filter(
        (item: { type: string }) => item.type === 'function_call_output',
      );
      const output = JSON.stringify(outputs.at(-1)?.output ?? '').replaceAll('\\', '');
      const toolId = /"id"\s*:\s*"([a-f0-9]{64})"/.exec(output)?.[1];
      if (outputs.length === 1 && toolId && output.includes('lookup')) {
        current = {
          tool: 'call_tool',
          input: { toolId, arguments: { query: 'quarterly figure' }, operationId: '$operationId' },
        };
      } else if (outputs.length === 2 && output.includes(current.lookup)) {
        current = { text: 'Source checked.' };
      } else {
        current = { status: 422, text: 'Missing lookup evidence' };
      }
    }
    if (current.newsroom) current = newsroomStep(current.newsroom, data, body);
    if (current.questionRoute) {
      const wire = userTexts(data.messages ?? data.input).find(
        (text) => text?.trim().startsWith('{') && text.includes('"claimId"'),
      );
      const job = wire && JSON.parse(wire);
      const expected = current.questionRoute;
      const instructions = job?.instructions ?? '';
      const hiveTools = data.tools.flatMap((tool: { name?: string; tools?: { name: string }[] }) =>
        tool.name === 'mcp__hive'
          ? (tool.tools?.map((t) => t.name) ?? [])
          : tool.name?.startsWith('mcp__hive__')
            ? [tool.name.slice('mcp__hive__'.length)]
            : [],
      );
      const valid =
        job &&
        !job.linkedOwnerReply &&
        (job.questionRecipientId ?? null) === expected.recipientId &&
        (expected.recipientId === null ||
          [
            'colleagues',
            'ticket_delegate',
            'orgRevision',
            'expectedActivityCount',
            'expectedMessageCount',
            'context',
          ].every((term) => instructions.includes(term))) &&
        (!expected.resolvedBy ||
          (job.ticket.latestResolution?.decidedBy?.kind === 'agent' &&
            job.ticket.latestResolution.decidedBy.agentId === expected.resolvedBy &&
            instructions.includes('latestResolution.decidedBy') &&
            instructions.includes('owner'))) &&
        (!expected.colleagueId ||
          (job.colleagues.some((a: { id: string }) => a.id === expected.colleagueId) &&
            hiveTools.includes('ticket_question') &&
            [
              'ticket_question',
              'targetAgentId',
              'ticket_clarify',
              'questionPrompt',
              'blocking',
            ].every((term) => instructions.includes(term)))) &&
        (job.actionKind !== 'clarification' ||
          (instructions.includes('ticket_direction') &&
            instructions.includes('releases this blocker') &&
            instructions.includes('ticket_question') &&
            instructions.includes('requester') &&
            hiveTools.sort().join(',') === 'ticket_direction,ticket_read')) &&
        Boolean(job.clarificationFollowUp) === !!expected.followUp;
      if (!valid) current = { status: 422 };
    }
    if (current.resolveLinkedReply) {
      const input =
        keyMatched &&
        !chat &&
        !responses &&
        req.method === 'POST' &&
        path === '/gateway/v1/messages'
          ? receivedLinkedReply(data.messages ?? [], data.tools ?? [], current.resolveLinkedReply)
          : undefined;
      if (!input) {
        res.writeHead(422, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            type: 'error',
            error: {
              type: 'invalid_request_error',
              message: 'Controlled linked prompt did not match',
            },
          }),
        );
        return;
      }
      current = { ...current, tool: 'ticket_direction', input };
    }
    if (current.stall) return;
    if (current.hold) {
      const release = join(dir, current.hold === 'last' ? 'release-last' : 'release');
      while (!res.destroyed && !existsSync(release)) await delay(20);
      if (res.destroyed) return;
    }
    if (current.delayMs) await delay(current.delayMs);
    const status = current.status ?? 200;
    if (status < 200 || status >= 300) {
      if (current.location) res.setHeader('location', current.location);
      res.writeHead(status, { 'content-type': 'application/json' });
      if (current.keepOpen) {
        res.write('incomplete rejection');
        return;
      }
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
    if (listing || current.page !== undefined) {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(current.page));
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
    if (responses) {
      const id = 'resp_' + randomUUID();
      const messages = data.input.filter((v: { role?: string }) => v.role === 'user');
      const item = tool
        ? {
            id: 'fc_' + id,
            type: 'function_call',
            ...(tool === 'exec_command' ? {} : { namespace: 'mcp__hive' }),
            name: tool,
            arguments: JSON.stringify(fill(current.input ?? {}, messages)),
            call_id: 'call_' + randomUUID(),
          }
        : {
            type: 'message',
            id: 'msg_' + id,
            role: 'assistant',
            content: [
              { type: 'output_text', text: data.stream === false ? (current.text ?? 'OK') : 'OK' },
            ],
          };
      if (data.stream === false) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id, status: 'completed', output: [item] }));
        return;
      }
      res.writeHead(status, { 'content-type': 'text/event-stream' });
      const event = (type: string, extra: object) =>
        res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...extra }) + '\n\n');
      event('response.created', {
        response: { id, status: 'in_progress', output: [] },
      });
      if (current.partialStream) return;
      if (current.nullEvent) {
        res.end('data: null\n\n');
        return;
      }
      event('response.output_item.done', { output_index: 0, item });
      event('response.completed', {
        response: {
          id,
          status: 'completed',
          output: [item],
          usage:
            'usage' in current
              ? current.usage
              : { input_tokens: 15, output_tokens: 8, total_tokens: 23 },
        },
      });
      if (current.extraEvent) {
        await delay(100);
        if (current.extraEvent === 'utf8') res.write(Buffer.from([0xff]));
        else event('response.created', {});
      }
      if (current.keepOpen) {
        const timer = setInterval(() => res.write(': keepalive\n\n'), 20);
        res.on('close', () => clearInterval(timer));
        return;
      }
      res.end();
      return;
    }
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
          name: tool === 'Bash' ? tool : 'mcp__hive__' + tool,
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
    res.writeHead(status, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
    });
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
        ? {
            type: 'input_json_delta',
            partial_json: JSON.stringify(block.input),
          }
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
