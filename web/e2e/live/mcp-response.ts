import { isJSONRPCResponse, parseJSONRPCMessage } from '@modelcontextprotocol/client';
import { createParser } from 'eventsource-parser';

export const fixtureMcpReplyLimit = 1024 * 1024;
export const fixtureMcpTimeout = 8_000;

// These isolated test clients issue one JSON-RPC request per HTTP exchange. Hive's
// Streamable HTTP endpoint can reply as JSON or as a single substantive SSE event.
export function fixtureMcpReply(
  status: number,
  contentType: string | undefined,
  body: Uint8Array,
  expectedId: number,
) {
  if (status !== 200) throw new Error('Fixture MCP reply was not HTTP 200');
  if (body.byteLength > fixtureMcpReplyLimit)
    throw new Error('Fixture MCP reply exceeded its size limit');
  const media = contentType?.split(';', 1)[0]?.trim().toLowerCase();
  let payload = new TextDecoder('utf-8', { fatal: true }).decode(body);
  if (media === 'text/event-stream') {
    const data: string[] = [];
    const parser = createParser({
      maxBufferSize: fixtureMcpReplyLimit,
      onEvent(event) {
        // Match the pinned Streamable HTTP client: only default or explicit message
        // events carry JSON-RPC, and rmcp may prime the stream with an empty event.
        const messageEvent = !event.event || event.event === 'message';
        if (!messageEvent || event.data === '') return;
        if (data.length) throw new Error('Fixture MCP sent more than one substantive reply event');
        data.push(event.data);
      },
      onError() {
        throw new Error('Fixture MCP emitted an invalid event stream');
      },
    });
    parser.feed(payload);
    const [response] = data;
    if (response === undefined) throw new Error('Fixture MCP stream ended without a reply');
    payload = response;
  } else if (media !== 'application/json') {
    throw new Error('Fixture MCP reply has an unsupported content type');
  }

  let result: unknown;
  try {
    result = parseJSONRPCMessage(JSON.parse(payload) as unknown);
  } catch {
    throw new Error('Fixture MCP reply was not valid JSON-RPC');
  }
  if (!isJSONRPCResponse(result) || result.id !== expectedId) {
    throw new Error('Fixture MCP reply did not correspond to the exact request');
  }
  return result;
}
