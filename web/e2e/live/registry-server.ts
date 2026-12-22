import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { text } from 'node:stream/consumers';
import { z } from 'zod';

const message = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
});
const call = z.object({ name: z.string(), arguments: z.record(z.string(), z.unknown()) });
const inputSchema = {
  type: 'object',
  properties: { query: { type: 'string' } },
  required: ['query'],
  additionalProperties: false,
};

export async function startSearch(extraTools = 0) {
  const token = randomUUID();
  const receipt = randomUUID();
  const calls: z.infer<typeof call>[] = [];
  const scenario = {
    losePublishResponse: false,
    failSecondPage: false,
    description: 'Look up the latest newsroom figure.',
    added: false,
    remove: false,
  };
  const server = createServer((req, res) => {
    if (req.url !== '/mcp' || req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    if (req.headers.authorization !== 'Bearer ' + token && req.headers['x-news-key'] !== token) {
      res.writeHead(401).end();
      return;
    }
    void text(req)
      .then((body) => {
        const { id, method, params } = message.parse(JSON.parse(body));
        if (id === undefined) {
          res.writeHead(202).end();
          return;
        }
        let result: unknown;
        if (method === 'initialize') {
          result = {
            protocolVersion: params?.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'Search', version: '1' },
          };
        } else if (method === 'tools/list') {
          if (params?.cursor === 'next') {
            if (scenario.failSecondPage) {
              res.writeHead(503).end();
              return;
            }
            result = {
              tools: [
                { name: 'publish', description: 'Publish a newsroom story.', inputSchema },
                ...(scenario.added
                  ? [{ name: 'archive', description: 'Archive a newsroom story.', inputSchema }]
                  : []),
                ...Array.from({ length: extraTools }, (_, index) => ({
                  name: 'reference_' + String(index),
                  description: 'Check a reference.',
                  inputSchema,
                })),
              ],
            };
          } else {
            result = {
              tools: scenario.remove
                ? []
                : [{ name: 'lookup', description: scenario.description, inputSchema }],
              nextCursor: 'next',
            };
          }
        } else if (method === 'tools/call') {
          const requested = call.parse(params);
          calls.push(requested);
          if (scenario.losePublishResponse && requested.name === 'publish') {
            res.destroy();
            return;
          }
          result = {
            content: [{ type: 'text', text: receipt + ' figure=42' }],
            structuredContent: {
              receipt,
              figure: 42,
              ...(scenario.losePublishResponse
                ? {
                    published: calls.some(
                      (c) =>
                        c.name === 'publish' && c.arguments.query === requested.arguments.query,
                    ),
                  }
                : {}),
            },
          };
        } else {
          res.writeHead(400).end();
          return;
        }
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ jsonrpc: '2.0', id, result }));
      })
      .catch(() => {
        res.writeHead(400).end();
      });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Search did not bind a TCP port');
  const close = () => server[Symbol.asyncDispose]();
  return {
    url: 'http://127.0.0.1:' + String(address.port) + '/mcp',
    token,
    calls,
    receipt,
    scenario,
    close,
    [Symbol.asyncDispose]: close,
  };
}
