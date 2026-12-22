import { randomUUID } from 'node:crypto';

// One controlled provider response for the pinned native CLIs.
export function nativeTurn(res, json, claude, command) {
  const first = command !== undefined;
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
}
