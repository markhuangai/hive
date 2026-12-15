import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createSession, probe, runCli } from '../src/session.ts';
import { readFile } from 'node:fs/promises';
const completed = new Set();
const server = createServer(async (req, res) => {
  let data = '';
  for await (const chunk of req) data += chunk;
  const json = JSON.parse(data || '{}');
  const claude = req.url.startsWith('/v1/messages');
  const first = !JSON.stringify(json).includes('hive-check-output');
  if (!first) completed.add(json.model);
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
        await fresh.cleanup();
      },
    ),
  );
} finally {
  server.close();
  server.closeAllConnections();
}
