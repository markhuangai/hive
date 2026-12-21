import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { decision } from '../src/hive.ts';
import { createSession, probe, runCli } from '../src/session.ts';
import { readFile } from 'node:fs/promises';
const completed = new Set();
// Wire observations only: this fixture has no provider account, its server is loopback, and
// the isolated Docker job has no external network. Do not request or execute tools in these cases.
const wireCases = new Map();
const server = createServer(async (req, res) => {
  let data = '';
  for await (const chunk of req) data += chunk;
  const json = JSON.parse(data || '{}');
  const { pathname } = new URL(req.url, 'http://127.0.0.1');
  const isWireFixture = pathname.startsWith('/effort/');
  const wireCase = isWireFixture && wireCases.get(pathname.split('/')[2]);
  const claude = pathname.endsWith('/v1/messages');
  if (isWireFixture) {
    // An unknown route/key MUST NOT fall through into the unrelated legacy tool smoke.
    const credential = claude
      ? req.headers['x-api-key']
      : req.headers.authorization?.replace(/^Bearer /, '');
    if (
      !wireCase ||
      req.method !== 'POST' ||
      pathname !== wireCase.path ||
      credential !== wireCase.key
    ) {
      res.writeHead(404).end();
      return;
    }
    wireCase.observed.push({
      model: json.model,
      effort: claude ? json.output_config?.effort : json.reasoning?.effort,
    });
  }
  const first = !isWireFixture && !JSON.stringify(json).includes('hive-check-output');
  if (!first && !isWireFixture) completed.add(json.model);
  const command = 'printf done > result; echo hive-check-output';
  const id = 'rsp_' + randomUUID();
  const call = 'call_' + randomUUID();
  const usage = { input_tokens: 15, output_tokens: 8, total_tokens: 23 };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const event = (type, data = {}) =>
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
  if (claude) {
    event('message_start', {
      message: {
        id,
        type: 'message',
        role: 'assistant',
        model: json.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 15, output_tokens: 0 },
      },
    });
    event('content_block_start', {
      index: 0,
      content_block: first
        ? { type: 'tool_use', name: 'Bash', id: call, input: {} }
        : { type: 'text', text: '' },
    });
    event('content_block_delta', {
      index: 0,
      delta: first
        ? {
            type: 'input_json_delta',
            partial_json: JSON.stringify({ command }),
          }
        : { type: 'text_delta', text: 'OK' },
    });
    event('content_block_stop', { index: 0 });
    event('message_delta', {
      delta: {
        stop_reason: first ? 'tool_use' : 'end_turn',
        stop_sequence: null,
      },
      usage: { output_tokens: 8 },
    });
    event('message_stop');
  } else {
    const item = first
      ? {
          id: 'fc_' + id,
          type: 'function_call',
          name: 'exec_command',
          arguments: JSON.stringify({ cmd: command }),
          call_id: call,
        }
      : {
          type: 'message',
          id: 'msg_' + id,
          role: 'assistant',
          content: [{ type: 'output_text', text: 'OK' }],
        };
    event('response.created', {
      response: { id, status: 'in_progress', output: [] },
    });
    event('response.output_item.done', { output_index: 0, item });
    event('response.completed', {
      response: { id, status: 'completed', output: [item], usage },
    });
  }
  res.end();
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const url = 'http://127.0.0.1:' + server.address().port;
try {
  await Promise.all(
    (process.env.HIVE_HARNESS ? [process.env.HIVE_HARNESS] : ['codex', 'claude']).map(
      async (harness, index) => {
        const { version } = await probe(harness, index + 1);
        const s = await createSession(index + 1);
        const model = harness === 'codex' ? 'gpt-5.4' : 'claude-sonnet-4-6';
        try {
          const result = await runCli(
            s,
            {
              model,
              prompt: 'Exercise the local tools.',
              effort: null,
              provider: harness === 'codex' ? 'openai' : 'claude',
            },
            { url, apiKey: randomUUID() },
            AbortSignal.timeout(25000),
          );
          assert.equal(result.kind, 'result');
          assert.ok(completed.has(model));
          assert.equal(await readFile(s.root + '/work/result', 'utf8'), 'done');
          console.log(version, 'completed a native shell turn');
        } finally {
          await s.cleanup();
        }
        const fresh = await createSession(index + 1);
        await assert.rejects(readFile(fresh.root + '/work/result'), {
          code: 'ENOENT',
        });
        // A grant withdrawn while replacing scratch must prevent a second process.
        const previous = { kind: 'result', reason: 'cli-completed' };
        const socket = fresh.root + '/decision.sock';
        const relay = createServer((req, res) => {
          req.resume();
          if (harness === 'claude') req.socket.destroy();
          else res.writeHead(403).end();
        });
        relay.listen(socket);
        await once(relay, 'listening');
        let checks = 0;
        try {
          const outcome = await runCli(
            fresh,
            {
              model,
              prompt: 'This reminder must never launch.',
              effort: null,
              provider: harness === 'codex' ? 'openai' : 'claude',
            },
            { url, apiKey: randomUUID(), mcpToken: randomUUID() },
            AbortSignal.timeout(25000),
            { PROJECT_TOKEN: randomUUID() },
            {
              previous,
              admit: async () => {
                const config = harness === 'codex' ? 'config.toml' : 'mcp.json';
                await readFile(fresh.root + '/config/' + config);
                checks++;
                const response = await decision(
                  socket,
                  { token: randomUUID(), attemptId: randomUUID() },
                  AbortSignal.timeout(5000),
                  'clarification',
                );
                return response.ok === true;
              },
            },
          );
          assert.equal(checks, 1, 'check the grant after preparing fresh CLI configuration');
          assert.equal(outcome, previous);
        } finally {
          relay.close();
          await fresh.cleanup();
          assert.equal(fresh.reapedCount, 0, 'denial must prevent process launch');
        }
        const wireModel = harness === 'claude' ? 'claude-opus-4-7' : 'gpt-5.4';
        const levels =
          harness === 'claude'
            ? ['low', 'medium', 'high', 'xhigh', 'max']
            : ['low', 'medium', 'high', 'xhigh'];
        for (const effort of [null, ...levels]) {
          const session = await createSession(index + 1);
          const apiKey = randomUUID();
          const fixture = randomUUID();
          const prefix = '/effort/' + fixture;
          const path = prefix + (harness === 'claude' ? '/v1/messages' : '/responses');
          const entry = { key: apiKey, path, observed: [] };
          wireCases.set(fixture, entry);
          try {
            const result = await runCli(
              session,
              {
                model: wireModel,
                prompt: 'Reply OK. Do not call any tools.',
                effort,
                provider: harness === 'claude' ? 'claude' : 'openai',
              },
              { url: url + prefix, apiKey },
              AbortSignal.timeout(25000),
            );
            assert.equal(result.kind, 'result', `${version}, ${wireModel}, ${effort}`);
            const observed = entry.observed;
            assert.equal(observed.length, 1, 'Exactly one synthetic model request');
            assert.equal(observed[0].model, wireModel);
            if (effort === null) {
              // Default belongs to the vendor. Record what the pinned CLI actually selected;
              // do not assert that it must omit an API field it can fill in on its own.
              const defaults =
                harness === 'claude' ? ['auto', ...levels] : ['none', 'minimal', ...levels];
              const actual = observed[0].effort;
              assert.ok(actual == null || defaults.includes(actual), 'Unrecognized native default');
              console.log(version, wireModel, 'native default:', actual ?? 'omitted');
            } else {
              assert.equal(observed[0].effort, effort, `CLI wire contract: ${wireModel}/${effort}`);
            }
          } finally {
            wireCases.delete(fixture);
            await session.cleanup();
          }
        }
      },
    ),
  );
} finally {
  server.close();
  server.closeAllConnections();
}
