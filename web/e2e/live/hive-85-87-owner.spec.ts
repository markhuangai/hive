import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { createServer, request } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Browser, Page } from '@playwright/test';
import { z } from 'zod';
import { fixtureMcpReply, fixtureMcpReplyLimit, fixtureMcpTimeout } from './mcp-response';
import {
  capturedLogs,
  monitorProcess,
  stopProcesses,
  waitForService,
  type MonitoredProcess,
} from './process';
import {
  approveNative,
  createShared,
  enrollNative,
  grant,
  priceClaude,
  profile,
  runtimeTest,
} from './providers';
import { expect, test } from './service';
import { company } from './workflow';

const originKey = 'NS-1';
const record = z.record(z.string(), z.unknown());
const buildRevision = 'web-test';
const model = 'claude-sonnet-4-6';
const providerPath = '/fixture-provider';
type Restored = { password: string; pendingAttempts: string[]; installationId: string };
type Remote = {
  page: Page;
  origin: URL;
  ca: Buffer;
  password: string;
  logs: () => Promise<string>;
  restore: () => Promise<Restored>;
};

// RC.4 supports portable workers on its public HTTPS origin, behind a TLS terminator.
// Unlike the legacy relay path, this fixture needs no Unix-domain socket or model service.
const remoteTest = test.extend<{ remote: Remote }>({
  remote: async ({ playwright, browserName, launchOptions }, runFixture, info) => {
    if (browserName !== 'chromium') throw new Error('Live acceptance requires Chromium');
    const directory = await mkdtempDisposable(join(tmpdir(), 'hive-reply-'));
    const certFile = join(directory.path, 'fixture.pem');
    const keyFile = join(directory.path, 'fixture.key');
    const config = join(directory.path, 'portable.yaml');
    const logDirectories: string[] = [];
    const logCollector = resolve('../scripts/collect-logs.py');
    let service: MonitoredProcess | null = null;
    let collector: MonitoredProcess | null = null;
    let browser: Browser | undefined;
    let proxy: ReturnType<typeof createServer> | undefined;
    let backend: URL | undefined;
    let providerCalls = 0;
    let primary: Error | undefined;
    try {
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
          '-subj',
          '/CN=Hive reply fixture',
          '-addext',
          'subjectAltName=IP:127.0.0.1',
          '-keyout',
          keyFile,
          '-out',
          certFile,
        ],
        { stdio: 'ignore', timeout: 10_000 },
      );
      const ca = await readFile(certFile);
      const certKey = new X509Certificate(ca).publicKey.export({ type: 'spki', format: 'der' });
      const pinned = createHash('sha256').update(certKey).digest('base64');
      proxy = createServer({ cert: ca, key: await readFile(keyFile) }, (incoming, outgoing) => {
        const path = incoming.url;
        if (path === providerPath || path?.startsWith(providerPath + '/')) {
          providerCalls++;
          outgoing.writeHead(503).end();
          return;
        }
        if (!backend || !path?.startsWith('/') || path.startsWith('//')) {
          outgoing.writeHead(502).end();
          return;
        }
        // Preserve the real public Host, Origin, cookie or bearer, and worker/MCP headers.
        const upstream = httpRequest(
          backend,
          {
            path,
            method: incoming.method ?? 'GET',
            headers: incoming.headers,
            agent: false,
          },
          (response) => {
            outgoing.writeHead(response.statusCode ?? 502, response.headers);
            response.on('error', (error) => outgoing.destroy(error));
            response.pipe(outgoing);
          },
        );
        upstream.on('error', () => outgoing.destroy());
        outgoing.on('close', () => upstream.destroy());
        incoming.pipe(upstream);
      });
      const listening = once(proxy, 'listening');
      proxy.listen(0, '127.0.0.1');
      await listening;
      const address = proxy.address();
      if (!address || typeof address === 'string') throw new Error('Missing loopback TLS address');
      const origin = new URL('https://127.0.0.1:' + String(address.port));
      const password = randomUUID();
      // The allowlist is local fixture configuration. Any actual inference request is a setup error.
      await writeFile(
        config,
        [
          'portal:',
          '  secret: ' + password,
          'providers:',
          '  - name: Controlled',
          '    protocol: messages',
          '    base_url: ' + origin.origin + providerPath,
          '    api_key: ' + randomUUID(),
          '    allowed_models: [' + model + ']',
          '',
        ].join('\n'),
        { mode: 0o600 },
      );
      const hive = resolve('../server/target/release/hive');
      const initialData = join(directory.path, 'data');
      const env = {
        PATH: process.env.PATH,
        HOME: directory.path,
        HIVE_BUILD_REVISION: buildRevision,
        SSL_CERT_FILE: certFile,
      };
      function cli(args: string[], input = '') {
        return execFileSync(hive, args, { env, input, encoding: 'utf8', timeout: 10_000 });
      }
      async function start(data: string, settings: string) {
        const logDirectory = join(directory.path, 'logs-' + String(logDirectories.length));
        logDirectories.push(logDirectory);
        collector = monitorProcess(
          spawn('python3', [logCollector, logDirectory], { stdio: ['pipe', 'ignore', 'pipe'] }),
          'Reply fixture diagnostic collector',
        );
        collector.child.stderr?.resume();
        service = monitorProcess(
          spawn(
            hive,
            [
              '--config',
              settings,
              'serve',
              '--data-dir',
              data,
              '--listen',
              '127.0.0.1:0',
              '--public-origin',
              origin.origin,
            ],
            { stdio: ['ignore', 'ignore', 'pipe'], env },
          ),
          'Portable reply fixture service',
        );
        if (!service.child.stderr || !collector.child.stdin)
          throw new Error('Missing diagnostic pipes');
        const ready = waitForService(service, collector);
        service.child.stderr.pipe(collector.child.stdin);
        backend = new URL(await ready);
      }
      await start(initialData, config);

      async function restore() {
        const snapshot = join(directory.path, 'snapshot');
        const data = join(directory.path, 'restored');
        const settings = join(directory.path, 'recovered.yaml');
        const backup = z
          .object({ manifestSha256: z.hash('sha256') })
          .parse(
            JSON.parse(cli(['backup', '--data-dir', initialData, '--output', snapshot])) as unknown,
          );
        const results = await stopProcesses(service, collector);
        service = null;
        collector = null;
        backend = undefined;
        for (const result of results) if (result.status === 'rejected') throw result.reason;
        await mkdir(data, { mode: 0o700 });
        const receipt = z
          .object({
            installationId: z.uuid(),
            paused: z.literal(true),
            pendingAttempts: z.array(z.uuid()),
          })
          .parse(
            JSON.parse(
              cli([
                'restore',
                '--data-dir',
                data,
                '--input',
                snapshot,
                '--manifest-sha256',
                backup.manifestSha256,
              ]),
            ) as unknown,
          );
        const replacement = randomUUID();
        const old = await readFile(config, 'utf8');
        await writeFile(settings, old.replace('secret: ' + password, 'secret: ' + replacement), {
          mode: 0o600,
        });
        cli(['--config', settings, 'recover-owner', '--data-dir', data], replacement + '\n');
        await start(data, settings);
        return {
          password: replacement,
          pendingAttempts: receipt.pendingAttempts,
          installationId: receipt.installationId,
        };
      }

      browser = await playwright.chromium.launch({
        ...launchOptions,
        args: [...(launchOptions.args ?? []), '--ignore-certificate-errors-spki-list=' + pinned],
      });
      await runFixture({
        page: await browser.newPage(),
        origin,
        ca,
        password,
        restore,
        logs: async () =>
          (
            await Promise.all(
              logDirectories.map((dir) => readFile(join(dir, 'service.jsonl'), 'utf8')),
            )
          ).join('\n'),
      });
    } catch (cause) {
      primary = cause instanceof Error ? cause : new Error('Reply fixture failed', { cause });
    }

    const stopped = await Promise.allSettled([
      (async () => {
        await browser?.close();
      })(),
      (async () => {
        if (!proxy) return;
        const stop = proxy[Symbol.asyncDispose]();
        proxy.closeAllConnections();
        await stop;
      })(),
    ]);
    const errors = stopped.flatMap((item) =>
      item.status === 'rejected' ? [item.reason as unknown] : [],
    );
    try {
      for (const item of await stopProcesses(service, collector)) {
        if (item.status === 'rejected') errors.push(item.reason as unknown);
      }
    } catch (error) {
      errors.push(error);
    }
    try {
      expect(providerCalls, 'the synthetic provider receives no requests').toBe(0);
    } catch (error) {
      errors.push(error);
    }
    if (primary || errors.length || info.status !== info.expectedStatus) {
      try {
        for (const logDirectory of logDirectories) {
          for (const file of await capturedLogs(logDirectory, logCollector)) {
            await info.attach('service-log', {
              path: join(logDirectory, file),
              contentType: 'application/jsonl',
            });
          }
        }
      } catch (error) {
        errors.push(error);
      }
    }
    try {
      await directory.remove();
    } catch (error) {
      errors.push(error);
    }
    if (primary) {
      if (errors.length)
        console.error('Reply fixture also reported teardown errors:', errors.length);
      throw primary;
    }
    if (errors.length) throw new AggregateError(errors, 'Reply fixture teardown failed');
  },
});

async function linkedReply({ page, origin, ca, password }: Remote) {
  async function api(path: string, input?: Record<string, unknown>, agent?: string) {
    const operationId = randomUUID();
    const reply = await page.evaluate(
      async ({ path, input, agent, operationId }) => {
        const headers = new Headers();
        if (input) {
          headers.set('content-type', 'application/json');
          headers.set('x-operation-id', operationId);
        }
        if (agent) headers.set('authorization', 'Bearer ' + agent);
        const response = await fetch('/api/' + path, {
          method: input ? 'POST' : 'GET',
          credentials: agent ? 'omit' : 'same-origin',
          redirect: 'error',
          headers,
          ...(input ? { body: JSON.stringify({ ...input, operationId }) } : {}),
        });
        return { status: response.status, data: (await response.json()) as unknown };
      },
      { path, input: input ?? null, agent: agent ?? null, operationId },
    );
    expect(reply.status, 'fixture API ' + path).toBe(200);
    return record.parse(reply.data);
  }
  await page.goto(origin.href);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByLabel('Company name')).toBeVisible();
  const setup = await api('company', { companyName: 'Northstar Studio', rootManagerName: 'Rowan' });
  const { rootAgentId } = z.object({ rootAgentId: z.string() }).parse(setup.organization);
  const rootCredential = z
    .string()
    .parse((await api('agent-credential', { agentId: rootAgentId })).token);
  await api('tickets', { body: 'Quote request' });
  // Page zero cannot hold the entire original conversation.
  for (let i = 0; i < 9; i++) {
    await api('tickets/' + originKey + '/messages', { body: 'Fixture note ' + String(i) });
  }
  const claim = await api('tickets/claim', { ticketKey: originKey }, rootCredential);
  const asked = await api(
    'tickets/' + originKey + '/clarify',
    {
      expectedAttemptId: claim.executionAttemptId,
      routeKind: 'escalation', // Independent escalation, NOT a question about the owner's brief.
      blocking: true,
      question: 'Which travel budget should the team use?',
    },
    rootCredential,
  );
  const clarificationId = z.string().parse(asked.clarificationId);
  const links = z.array(z.object({ id: z.string(), ownerThreadTicketKey: z.string() }));
  const linkKey = links
    .parse(asked.clarifications)
    .find((q) => q.id === clarificationId)?.ownerThreadTicketKey;
  if (!linkKey || linkKey === originKey) throw new Error('Fixture needs an independent owner link');
  const reply = await api('tickets/' + linkKey + '/messages', { body: 'Use the spring budget.' });
  const firstSource = z.string().parse(reply.messageId);

  const catalog = z
    .object({
      revision: z.number(),
      configured: z.array(z.object({ id: z.uuid(), allowedModels: z.array(z.string()) })),
    })
    .parse(await api('providers'));
  expect(catalog.configured).toHaveLength(1);
  const provider = catalog.configured[0];
  if (!provider) throw new Error('Missing configured fixture provider');
  expect(provider.allowedModels).toEqual([model]);
  await api('providers', {
    kind: 'direct',
    agentId: rootAgentId,
    connectionId: provider.id,
    model,
    enabled: true,
    seconds: 60,
    maxTurns: 2,
    expectedRevision: catalog.revision,
  });

  const name = 'Clarification fixture';
  const registered = z
    .object({ id: z.uuid(), token: z.string() })
    .parse(await api('runners', { action: 'enroll', name }));
  const instance = randomUUID();
  let epoch = 0;
  // Exercise the public enrolled-worker protocol with real TLS and attempt credentials.
  // The fixture claims, launches and reports; it never starts a model or a Docker worker.
  async function worker(
    path: string,
    value: unknown,
    headers: Record<string, string> = {},
    expectedMcpId?: number,
  ) {
    const mcp = path === '/mcp';
    const body = Buffer.from(JSON.stringify(value));
    return new Promise<{ data: Record<string, unknown>; session?: string }>((resolve, reject) => {
      const req = request(
        new URL('/runner' + path, origin),
        {
          method: 'POST',
          ca,
          rejectUnauthorized: true,
          ...(mcp ? { signal: AbortSignal.timeout(fixtureMcpTimeout) } : {}),
          headers: {
            origin: origin.origin,
            'content-type': 'application/json',
            'content-length': body.length,
            'x-hive-runner': registered.token,
            'x-hive-instance': instance,
            'x-hive-epoch': String(epoch),
            ...headers,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          let bytes = 0;
          res.on('data', (chunk: Buffer) => {
            bytes += chunk.byteLength;
            if (mcp && bytes > fixtureMcpReplyLimit) {
              req.destroy(new Error('Fixture MCP reply exceeded its size limit'));
              return;
            }
            chunks.push(chunk);
          });
          res.on('error', reject);
          res.on('end', () => {
            const status = res.statusCode ?? 0;
            if (status < 200 || status >= 300) {
              reject(new Error('Fixture worker ' + path + ': HTTP ' + String(status)));
              return;
            }
            try {
              const payload = Buffer.concat(chunks);
              const session = res.headers['mcp-session-id'];
              let data: Record<string, unknown>;
              if (mcp && expectedMcpId !== undefined) {
                data = record.parse(
                  fixtureMcpReply(status, res.headers['content-type'], payload, expectedMcpId),
                );
              } else if (mcp) {
                if (status !== 202 || payload.byteLength !== 0)
                  throw new Error('Fixture MCP notification did not receive an empty HTTP 202');
                data = {};
              } else {
                data = payload.byteLength
                  ? record.parse(JSON.parse(payload.toString('utf8')) as unknown)
                  : {};
              }
              resolve({ data, ...(typeof session === 'string' ? { session } : {}) });
            } catch (cause) {
              reject(new Error('Invalid fixture worker response for ' + path, { cause }));
            }
          });
        },
      );
      req.on('error', reject);
      req.setTimeout(8000, () => req.destroy(new Error('Fixture worker timed out')));
      req.end(body);
    });
  }
  async function poll(reports: unknown[] = []) {
    const { data } = await worker('/v1/poll', {
      name,
      capacity: 1,
      occupied: 0,
      quarantined: 0,
      harness: 'claude',
      cliVersion: '2.1.347',
      buildRevision,
      protocolVersion: 2,
      active: [],
      reports,
    });
    expect(data.runnerId, 'poll belongs to the owner-enrolled worker').toBe(registered.id);
    epoch = z.number().int().positive().parse(data.epoch);
    return data.job;
  }
  expect(await poll(), 'an enrolled worker without binding approval gets no prompt').toBeNull();
  await api('tool-policy', {
    kind: 'approveRuntime',
    expectedRevision: (await api('tool-policy')).revision,
    runnerId: registered.id,
    agentId: rootAgentId,
    harness: 'claude',
    mode: 'native_networked',
  });
  const jobSchema = z.object({
    attemptId: z.uuid(),
    // Fresh legacy installations use 32 hex digits; recovery rotates to a UUID.
    installationId: z.union([z.uuid(), z.string().regex(/^[0-9a-f]{32}$/)]),
    operationId: z.uuid(),
    claimId: z.string(),
    actionId: z.string(),
    ticketKey: z.string(),
    actionKind: z.string(),
    generation: z.number().int().positive(),
    prompt: z.string(),
    token: z.string(),
    tools: z.array(z.string()),
  });
  async function claimAndLaunch() {
    const job = jobSchema.parse(await poll());
    expect([job.ticketKey, job.actionKind, job.actionId]).toEqual([
      originKey,
      'clarification',
      clarificationId,
    ]);
    expect(job.tools).toContain('ticket_direction');
    expect(job.tools).not.toContain('ticket_clarification_answer');
    const launch = await worker(
      '/v1/launch',
      { attemptId: job.attemptId, instanceId: instance },
      { authorization: 'Bearer ' + job.token },
    );
    expect(launch.data.ok, 'fixture worker received real launch admission').toBe(true);
    return job;
  }
  const job = await claimAndLaunch();

  async function scopedTool(
    current: z.infer<typeof jobSchema>,
    name: 'ticket_read' | 'ticket_direction',
    inputs: Record<string, unknown>,
  ) {
    const headers: Record<string, string> = {
      authorization: 'Bearer ' + current.token,
      accept: 'application/json, text/event-stream',
    };
    const init = await worker(
      '/mcp',
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'reply-fixture', version: '1' },
        },
      },
      headers,
      1,
    );
    const protocol = z.object({ protocolVersion: z.string() }).parse(init.data.result);
    headers['mcp-protocol-version'] = protocol.protocolVersion;
    if (init.session) headers['mcp-session-id'] = init.session;
    await worker('/mcp', { jsonrpc: '2.0', method: 'notifications/initialized' }, headers);
    const response = await worker(
      '/mcp',
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name, arguments: inputs },
      },
      headers,
      2,
    );
    return response.data;
  }
  async function resolveThroughClaim(
    current: z.infer<typeof jobSchema>,
    inputs: Record<string, unknown>,
    operationId = randomUUID(),
  ) {
    const response = await scopedTool(current, 'ticket_direction', { ...inputs, operationId });
    return z.object({ structuredContent: record }).parse(response.result).structuredContent;
  }
  return {
    api,
    poll,
    job,
    clarificationId,
    linkKey,
    firstSource,
    claimAndLaunch,
    resolveThroughClaim,
    rootCredential,
    scopedTool,
  };
}

const direction = z.object({
  ticketKey: z.string(),
  clarificationId: z.string(),
  expectedAttemptId: z.string(),
  action: z.literal('resolve'),
});
const linkedReplyPrompt = z.object({
  tool: z.literal('ticket_direction'),
  sourceMessageId: z.string(),
  arguments: direction,
});
const linkedView = z.object({
  ticket: z.object({
    state: z.object({ status: z.string() }),
    escalationLink: z.object({
      handoff: z
        .object({
          status: z.string(),
          claimId: z.string().optional(),
          attemptId: z.uuid().optional(),
          generation: z.number().int().positive().optional(),
          attemptProvenance: z.enum(['current', 'restored']).optional(),
          retryBlockedReason: z
            .enum(['ticket-restricted', 'paused', 'pending-write', 'stale-attempt'])
            .optional(),
        })
        .optional(),
    }),
  }),
  messages: z.array(z.object({ id: z.string(), body: z.string() })),
});
const runtimeHistory = z.object({
  attempts: z.array(
    z.object({
      id: z.uuid(),
      generation: z.number().int().positive(),
      status: z.string(),
      reason: z.string(),
    }),
  ),
});

function logEntries(log: string) {
  // The collector writes complete JSON lines; its current final partial line is not a receipt.
  return log
    .split('\n')
    .slice(0, -1)
    .filter(Boolean)
    .map((line) => record.parse(JSON.parse(line) as unknown));
}

remoteTest(
  'Hive #85 Root can import the latest saved reply from the claimed origin prompt',
  async ({ remote }) => {
    remoteTest.setTimeout(60_000);
    const { api, job, clarificationId, linkKey, firstSource, resolveThroughClaim } =
      await linkedReply(remote);
    const prompt = record.parse(JSON.parse(job.prompt) as unknown);
    const ticket = record.parse(prompt.ticket);
    expect(ticket.nextHistoryPage, 'fixture actually paginates the origin').toBe(1);
    // Ignore the paged, untrusted ticket history; do not read the linked ticket as Root.
    const history = new Set([
      'messages',
      'activities',
      'revisions',
      'clarifications',
      'children',
      'assistanceRequests',
      'deliveries',
    ]);
    const stable = {
      ...prompt,
      ticket: Object.fromEntries(Object.entries(ticket).filter(([field]) => !history.has(field))),
    };
    const printed = JSON.stringify(stable);
    expect(printed, 'claimed Root linking prompt names the resolve tool').toContain(
      'ticket_direction',
    );
    expect(printed).toContain(firstSource);
    expect(printed).toMatch(/fresh.{0,24}(UUID|operationId)/i);
    const guidance = linkedReplyPrompt.parse(prompt.linkedOwnerReply);
    expect(guidance, 'ready-to-use arguments outside paginated history').toEqual({
      tool: 'ticket_direction',
      sourceMessageId: firstSource,
      arguments: {
        ticketKey: originKey,
        clarificationId,
        expectedAttemptId: job.claimId,
        action: 'resolve',
      },
    });
    expect(job.prompt).not.toContain('Use the spring budget.');
    // A follow-up after pickup replaces the source, without asking the worker to invent a decision.
    const later = await api('tickets/' + linkKey + '/messages', {
      body: 'Use the autumn budget.',
    });
    expect(later.messageId).not.toBe(firstSource);
    const result = await resolveThroughClaim(job, guidance.arguments);
    expect(result.ticket).toMatchObject({ state: { status: 'todo' } });
    expect(result.clarifications).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: clarificationId,
          resolution: expect.objectContaining({
            decision: 'Use the autumn budget.',
            sourceMessageId: later.messageId,
          }),
        }),
      ]),
    );
    const linked = linkedView.parse(await api('tickets/' + linkKey));
    expect(linked.ticket.state.status).toBe('done');
    expect(linked.ticket.escalationLink.handoff).toEqual({ status: 'resolved' });
    expect(linked.messages.map((m) => m.id).slice(-2)).toEqual([firstSource, later.messageId]);
  },
);

// Uses the existing isolated --network none worker and the pinned real Claude binary.
// Run this positive parity case only in a host that supports the normal worker isolation.
runtimeTest(
  'Hive #85 pinned CLI consumes the paginated linked-reply instruction',
  async ({ page, live, runner }) => {
    runtimeTest.setTimeout(75_000);
    const c = await company(page, live);
    const omittedMessage = 'Omitted origin note ' + randomUUID();
    await c.post('tickets/' + originKey + '/messages', { body: omittedMessage });
    for (let i = 0; i < 9; i++) {
      await c.post('tickets/' + originKey + '/messages', { body: 'Context note ' + String(i) });
    }
    const claimed = await c.act('Rowan', 'claim', originKey);
    const requested = await c.act('Rowan', 'clarify', originKey, {
      expectedAttemptId: claimed.executionAttemptId,
      routeKind: 'escalation',
      blocking: true,
      question: 'Which fictional project budget?',
    });
    const clarificationId = z.string().parse(requested.clarificationId);
    const links = z.array(z.object({ id: z.string(), ownerThreadTicketKey: z.string() }));
    const linkKey = links
      .parse(requested.clarifications)
      .find((q) => q.id === clarificationId)?.ownerThreadTicketKey;
    if (!linkKey) throw new Error('Expected an independent owner link');

    const privateReply = 'Original fixture reply ' + randomUUID();
    const replyPath = 'tickets/' + linkKey + '/messages';
    const reply = await c.post(replyPath, { body: privateReply });
    const sourceMessageId = z.string().parse(reply.messageId);
    await runner.script([
      {
        resolveLinkedReply: {
          agentId: c.ids.Rowan,
          ticketKey: originKey,
          clarificationId,
          sourceMessageId,
          omittedMessage,
          privateReply,
        },
        hold: true,
      },
      { text: 'The linked reply is recorded.' },
    ]);
    await page.goto(live.url);
    await createShared(page, runner);
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await button('Approve Company Claude').click();
    await grant(page, 'Rowan');
    await priceClaude(page);
    const runnerId = await enrollNative(page, live, runner, 'claude');
    await profile(page, 'Rowan');
    await approveNative(page, live, runnerId, c.ids.Rowan, 'claude');
    const enrollment = await page.request.get(live.url + '/api/runners');
    expect(enrollment.ok()).toBe(true);
    expect(
      z
        .object({
          runners: z.array(z.object({ id: z.uuid(), cliVersion: z.string(), harness: z.string() })),
        })
        .parse(await enrollment.json())
        .runners.find((r) => r.id === runnerId),
    ).toMatchObject({
      cliVersion: '2.1.347',
      harness: 'claude',
    });
    await page.getByLabel('Saved connection').selectOption({ label: 'Company Claude' });
    await page.getByLabel('Agent key').selectOption({ label: 'Company key · Organization' });
    await page.getByLabel('Model ID').fill(model);
    await page.getByLabel('Enable automation').check();
    await button('Save provider settings').click();
    await expect(page.getByText('Automation enabled', { exact: true })).toBeVisible();

    await expect
      .poll(async () => (await runner.linkedReplies()).length, { timeout: 20_000 })
      .toBe(1);
    const [wireReceipt] = await runner.linkedReplies();
    if (!wireReceipt) throw new Error('Missing controlled provider receipt');
    expect(wireReceipt).toMatchObject({
      ticketKey: originKey,
      clarificationId,
      sourceMessageId,
      nextHistoryPage: 1,
    });
    const before = await page.request.get(live.url + '/api/tickets/' + linkKey);
    expect(before.ok()).toBe(true);
    const active = linkedView.parse(await before.json()).ticket.escalationLink.handoff;
    expect(active).toMatchObject({ status: 'running', claimId: wireReceipt.claimId });
    if (!active?.attemptId || !active.generation) throw new Error('Missing exact active attempt');

    // The provider received the first saved source and the real scoped inputs. Restore neither
    // from a canned placeholder nor stale prompt text if a later owner reply has already committed.
    const lastReply = 'Latest fixture reply ' + randomUUID();
    const later = await c.post(replyPath, { body: lastReply });
    await runner.releaseProvider();
    await expect
      .poll(
        async () => {
          const response = await page.request.get(live.url + '/api/tickets/' + originKey);
          expect(response.ok()).toBe(true);
          return z
            .object({
              clarifications: z.array(
                z.object({
                  id: z.string(),
                  resolution: z
                    .object({ sourceMessageId: z.string(), decision: z.string() })
                    .optional(),
                }),
              ),
            })
            .parse(await response.json())
            .clarifications.find((q) => q.id === clarificationId)?.resolution;
        },
        { timeout: 20_000 },
      )
      .toEqual({ sourceMessageId: later.messageId, decision: lastReply });

    await page.goto(live.url + '/owner/tickets/' + linkKey);
    await page.getByRole('tab', { name: 'Overview' }).click();
    const handoff = page.getByRole('region', { name: 'Reply handoff' });
    await expect(
      handoff.getByText('The owner’s direction was recorded on the origin ticket.', {
        exact: true,
      }),
    ).toBeVisible();
    await expect(handoff.getByRole('link', { name: /run · generation/i })).toHaveCount(0);
    // Scope generation evidence to this fixture's only clarification, not any
    // separate assignment that can legitimately become eligible after this release.
    await expect
      .poll(
        async () => {
          const response = await page.request.get(live.url + '/api/runtime?ticketKey=' + originKey);
          expect(response.ok()).toBe(true);
          return z
            .object({
              attempts: z.array(
                z.object({
                  id: z.uuid(),
                  generation: z.int().positive(),
                  actionKind: z.string(),
                  status: z.string(),
                }),
              ),
            })
            .parse(await response.json())
            .attempts.filter((attempt) => attempt.actionKind === 'clarification');
        },
        { timeout: 20_000 },
      )
      .toEqual([
        {
          id: active.attemptId,
          generation: active.generation,
          actionKind: 'clarification',
          status: 'completed',
        },
      ]);

    await expect
      .poll(async () =>
        logEntries(await live.logs()).some(
          (row) =>
            row.event === 'runtime.tool' &&
            row.operationId === wireReceipt.operationId &&
            row.executionAttemptId === active.attemptId &&
            row.generation === active.generation &&
            row.tool === 'ticket_direction' &&
            row.committed === true,
        ),
      )
      .toBe(true);
    const capture = await live.logs();
    expect(
      logEntries(capture).find(
        (row) =>
          row.event === 'ticket.direction' &&
          row.committed === true &&
          row.operationId === wireReceipt.operationId,
      ),
    ).toMatchObject({
      level: 'INFO',
      ticketKey: originKey,
      clarificationId,
      expectedAttemptId: wireReceipt.claimId,
      sourceMessageId: later.messageId,
      beforeCount: 1,
      afterCount: 0,
    });
    for (const marker of [runner.key, omittedMessage, lastReply, privateReply]) {
      expect(capture.includes(marker), 'strict logs do not retain prompt or credential data').toBe(
        false,
      );
    }
    expect(await runner.linkedReplies()).toHaveLength(1);
  },
);

remoteTest(
  'Hive #86 linked owner history leads to the exact timed-out Root attempt and its retry',
  async ({ remote }) => {
    remoteTest.setTimeout(60_000);
    const { page, origin } = remote;
    const {
      api,
      job,
      poll,
      linkKey,
      clarificationId,
      firstSource,
      claimAndLaunch,
      resolveThroughClaim,
      rootCredential,
      scopedTool,
    } = await linkedReply(remote);
    const view = async () =>
      linkedView.parse(await api('tickets/' + linkKey)).ticket.escalationLink.handoff;
    expect(await view()).toEqual({
      status: 'running',
      claimId: job.claimId,
      attemptId: job.attemptId,
      generation: job.generation,
      attemptProvenance: 'current',
    });
    const agent = linkedView.parse(await api('tickets/' + linkKey, undefined, rootCredential));
    expect(agent.ticket.escalationLink.handoff).toBeUndefined();
    const denied = await scopedTool(job, 'ticket_read', { ticketKey: linkKey });
    expect(denied.error).toMatchObject({ message: 'ticket-access-denied' });
    expect(denied.result).toBeUndefined();
    // A denied read is a separate event, not the cause of the controlled timeout below.
    const timedOut = await poll([
      {
        attemptId: job.attemptId,
        generation: job.generation,
        events: [
          { sequence: 1, kind: 'failure', reason: 'timeout', sdkVersion: '2.1.347' },
          { sequence: 2, kind: 'exit', reason: 'exited', sdkVersion: '2.1.347' },
        ],
      },
    ]);
    expect(timedOut, 'timeout does not restart a claim by itself').toBeNull();
    const history = async () =>
      runtimeHistory.parse(await api('runtime?ticketKey=' + originKey)).attempts;
    expect(await history()).toContainEqual({
      id: job.attemptId,
      generation: job.generation,
      status: 'cancelled',
      reason: 'timeout',
    });
    expect(await view()).toEqual({
      status: 'timeout',
      claimId: job.claimId,
      attemptId: job.attemptId,
      generation: job.generation,
      attemptProvenance: 'current',
    });

    await page.goto(new URL('/owner/tickets/' + linkKey, origin).href);
    await expect(page.getByTestId('ticket-state')).toHaveText('Waiting');
    await expect(
      page.locator('main'),
      'the linked thread explains the origin timeout',
    ).toContainText(/timed out|timeout/i);
    const safeCapture = await remote.logs();
    const records = logEntries(safeCapture);
    expect(records).toContainEqual(
      expect.objectContaining({
        event: 'config.loaded',
        level: 'INFO',
        effectiveLevel: 'info',
        outcome: 'ready',
      }),
    );
    const rejection = records.find(
      (row) =>
        row.event === 'ticket.read' &&
        row.operationId === job.operationId &&
        row.requestedKey === linkKey &&
        row.outcome === 'rejected',
    );
    expect(rejection).toMatchObject({
      level: 'WARN',
      reason: 'ticket-access-denied',
      principalKind: 'agent',
    });
    const exit = records.find(
      (row) => row.event === 'runtime.exit' && row.executionAttemptId === job.attemptId,
    );
    expect(exit).toMatchObject({
      level: 'INFO',
      generation: job.generation,
      operationId: job.operationId,
      reason: 'timeout',
      outcome: 'cancelled',
      committed: true,
    });
    expect(z.number().parse(rejection?.sequence)).toBeLessThan(z.number().parse(exit?.sequence));
    const matched = records.find(
      (row) =>
        row.event === 'runtime.history' &&
        row.rule === 'linked-owner' &&
        row.executionAttemptId === job.attemptId &&
        row.status === 'timeout',
    );
    expect(matched).toMatchObject({
      level: 'INFO',
      ticketKey: originKey,
      requestedKey: linkKey,
      clarificationId,
      expectedAttemptId: job.claimId,
      generation: job.generation,
    });
    expect(safeCapture).not.toContain(job.token);
    expect(safeCapture).not.toContain('Use the spring budget.');
    const deepLink = page.locator(
      'a[href*="/owner/tickets/' + originKey + '"][href*="' + job.attemptId + '"]',
    );
    await expect(deepLink).toBeVisible();
    await deepLink.click();
    await expect(page).toHaveURL(
      (url) =>
        url.searchParams.get('attemptId') === job.attemptId &&
        url.searchParams.get('generation') === String(job.generation),
    );
    const run = page.getByRole('article').filter({ hasText: job.attemptId });
    await expect(run).toContainText(/timed out|timeout/i);
    const retry = run.getByRole('button', { name: /retry/i });
    await expect(retry).toBeEnabled();
    await retry.click();
    await expect
      .poll(async () => (await history()).find((a) => a.id === job.attemptId)?.status)
      .toBe('retry');
    const next = await claimAndLaunch();
    expect(next.claimId).toBe(job.claimId);
    expect(next.attemptId).not.toBe(job.attemptId);
    expect(next.generation).toBe(job.generation + 1);
    expect(await view()).toEqual({
      status: 'running',
      claimId: next.claimId,
      attemptId: next.attemptId,
      generation: next.generation,
      attemptProvenance: 'current',
    });
    const guidance = linkedReplyPrompt.parse(
      record.parse(JSON.parse(next.prompt) as unknown).linkedOwnerReply,
    );
    expect(guidance.sourceMessageId, 'retry requires no additional owner reply').toBe(firstSource);
    const resolutionOp = randomUUID();
    const resolved = await resolveThroughClaim(next, guidance.arguments, resolutionOp);
    expect(resolved.clarifications).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: clarificationId,
          resolution: expect.objectContaining({
            sourceMessageId: firstSource,
            decidedBy: { kind: 'owner' },
          }),
        }),
      ]),
    );
    expect(await view()).toEqual({ status: 'resolved' });
    const after = logEntries(await remote.logs());
    expect(
      after.find(
        (row) =>
          row.event === 'runtime.control' &&
          row.executionAttemptId === job.attemptId &&
          row.outcome === 'retry',
      ),
    ).toMatchObject({
      level: 'INFO',
      stage: 'retry',
      ticketKey: originKey,
      actionId: clarificationId,
      expectedAttemptId: job.claimId,
      generation: job.generation,
      observedGeneration: job.generation,
      beforeState: 'cancelled',
      afterState: 'retry',
      committed: true,
    });
    expect(after).toContainEqual(
      expect.objectContaining({
        event: 'runtime.tool',
        operationId: resolutionOp,
        executionAttemptId: next.attemptId,
        generation: next.generation,
        tool: 'ticket_direction',
        committed: true,
      }),
    );
    expect(
      after.find(
        (row) =>
          row.event === 'ticket.direction' &&
          row.operationId === resolutionOp &&
          row.committed === true,
      ),
    ).toMatchObject({
      level: 'INFO',
      sourceMessageId: firstSource,
      clarificationId,
      ticketKey: originKey,
      expectedAttemptId: job.claimId,
      beforeState: 'waiting',
      afterState: 'todo',
      beforeCount: 1,
      afterCount: 0,
    });
  },
);

remoteTest(
  'Hive #86 restored exact linked claim remains visible without worker authority',
  async ({ remote }) => {
    remoteTest.setTimeout(60_000);
    const { page, origin } = remote;
    const { api, job, linkKey } = await linkedReply(remote);
    const restore = await remote.restore();
    expect(restore.pendingAttempts).toContain(job.attemptId);
    expect(restore.installationId).not.toBe(job.installationId);
    await page.context().clearCookies();
    await page.goto(origin.href);
    await page.getByLabel('Password', { exact: true }).fill(restore.password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Rowan’s board' })).toBeVisible();
    const view = async () =>
      linkedView.parse(await api('tickets/' + linkKey)).ticket.escalationLink.handoff;
    expect(await view()).toEqual({
      status: 'uncertain',
      claimId: job.claimId,
      attemptId: job.attemptId,
      generation: job.generation,
      attemptProvenance: 'restored',
    });
    const inventory = z
      .object({ runners: z.array(z.object({ revoked: z.boolean(), available: z.boolean() })) })
      .parse(await api('runners')).runners;
    expect(inventory).toEqual([{ revoked: true, available: false }]);

    await page.goto(new URL('/owner/tickets/' + linkKey, origin).href);
    await page
      .locator('a[href*="/owner/tickets/' + originKey + '"][href*="' + job.attemptId + '"]')
      .click();
    await expect(page).toHaveURL(
      (url) =>
        url.searchParams.get('attemptId') === job.attemptId &&
        url.searchParams.get('generation') === String(job.generation),
    );
    const run = page.getByRole('article').filter({ hasText: job.attemptId });
    await expect(run.getByRole('button', { name: 'Record resolution' })).toBeVisible();
    await expect(run.getByRole('button', { name: /retry/i })).toHaveCount(0);
    await run.getByLabel('Reconciliation note').fill('Synthetic source produced no tool receipt.');
    await run.getByRole('button', { name: 'Record resolution' }).click();
    await expect.poll(view).toEqual({
      status: 'retry-blocked',
      claimId: job.claimId,
      attemptId: job.attemptId,
      generation: job.generation,
      attemptProvenance: 'restored',
      retryBlockedReason: 'paused',
    });
    await expect(run.getByText('resolved', { exact: true })).toBeVisible();
    await expect(run.getByRole('button', { name: 'Retry work', exact: true })).toBeDisabled();
    await expect(
      run.getByText('Retry unavailable until the owner finishes recovery.', { exact: true }),
    ).toBeVisible();
    await page.goto(new URL('/owner/tickets/' + linkKey, origin).href);
    await page.getByRole('tab', { name: 'Overview' }).click();
    const handoff = page.getByRole('region', { name: 'Reply handoff' });
    await expect(
      handoff.getByText('The origin run’s outcome was recorded.', { exact: true }),
    ).toBeVisible();
    await expect(
      handoff.getByText('Retry unavailable until the owner finishes recovery.', { exact: true }),
    ).toBeVisible();
    await expect(
      handoff.getByRole('link', {
        name: 'Open ' + originKey + ' run · generation ' + String(job.generation),
      }),
    ).toBeVisible();
    const history = z
      .object({ paused: z.literal(true), attempts: runtimeHistory.shape.attempts })
      .parse(await api('runtime?ticketKey=' + originKey));
    expect(history.attempts).toEqual([
      {
        id: job.attemptId,
        generation: job.generation,
        status: 'resolved',
        reason: 'owner-decision',
      },
    ]);
  },
);

test('Hive #87 the owner answers a direct Root brief in its original conversation', async ({
  page,
  live,
}) => {
  const c = await company(page, live);
  const claim = await c.act('Rowan', 'claim', originKey);
  const question = 'Which quarter should the quote cover?';
  const opened = await c.act('Rowan', 'clarify', originKey, {
    expectedAttemptId: claim.executionAttemptId,
    routeKind: 'brief',
    blocking: true,
    question,
  });
  const clarificationId = z.string().parse(opened.clarificationId);
  expect(opened.ticket).toMatchObject({
    state: { status: 'waiting' },
    nextActor: { kind: 'owner' },
  });
  await page.goto(live.url);
  await page.getByRole('button', { name: 'Talk to Rowan' }).click();
  const threads = page.getByRole('list', { name: 'Threads with Rowan' });
  await expect(threads.getByRole('link', { name: 'Open ' + originKey, exact: true })).toBeVisible();
  await expect(
    threads.getByRole('link'),
    'direct brief must not create a second ticket',
  ).toHaveCount(1);
  await threads.getByRole('button', { name: new RegExp(originKey) }).click();
  await expect(page.locator('ol.message-list')).toContainText(question);

  // Only a targeted answer is eligible, not the separate ordinary chat composer.
  const answer = page.getByRole('textbox', { name: /answer/i });
  if (!(await answer.isVisible())) await page.getByRole('button', { name: /answer/i }).click();
  await answer.fill('Use the third quarter.');
  const requests: { operationId: string; clarificationId: string; body: string }[] = [];
  await page.route('**/api/tickets/' + originKey + '/clarification_answer', async (route) => {
    const posted = z
      .object({ operationId: z.uuid(), clarificationId: z.string(), body: z.string() })
      .parse(route.request().postDataJSON());
    expect(route.request().headers()['x-operation-id']).toBe(posted.operationId);
    requests.push(posted);
    const response = await route.fetch({ maxRetries: 0 });
    expect(response.ok()).toBe(true);
    if (requests.length === 1) {
      // The real owner operation committed; only its browser confirmation is lost.
      await route.abort('connectionreset');
    } else {
      await route.fulfill({ response });
    }
  });
  await page.getByRole('button', { name: 'Send answer', exact: true }).click();
  const retry = page.getByRole('button', { name: 'Retry send' });
  await expect(retry).toBeVisible();
  await page.reload();
  await expect(retry).toBeVisible();
  await retry.click();
  await expect(retry).toHaveCount(0);
  expect(requests).toHaveLength(2);
  const original = requests[0];
  expect(original).toMatchObject({ clarificationId, body: 'Use the third quarter.' });
  expect(requests[1]).toEqual(original);
  // The pending send may restore the board rather than leave the drawer open on reload.
  await page.goto(live.url + '/owner/tickets/' + originKey);
  const overview = page.getByRole('tabpanel', { name: 'Overview' });
  await expect(overview).toBeVisible();
  expect((await overview.innerText()).split('\n')).not.toContain('0');
  await expect(overview).not.toContainText(question);
  await expect(overview).not.toContainText('Use the third quarter.');
  await expect(overview).not.toContainText('Activity & route');
  await expect(overview).not.toContainText('Owner opened NS-1');
  await page.getByRole('tab', { name: 'History', exact: true }).click();
  const history = page.getByRole('tabpanel', { name: 'History', exact: true });
  await expect(history).toContainText('/owner/tickets/NS-1');
  await expect(history.getByText(/Owner opened NS-1/)).toHaveCount(1);
  await expect(history.getByText(question, { exact: true })).toBeVisible();
  await expect(history.getByText('Use the third quarter.', { exact: true })).toBeVisible();
  await expect(history).toContainText('Direct owner reply');
  await page.getByRole('tab', { name: 'Conversation' }).click();
  await expect(page.locator('ol.message-list')).toContainText('Use the third quarter.');
  await page.reload();
  const saved = await page.request.get(live.url + '/api/tickets/' + originKey);
  expect(saved.ok()).toBe(true);
  const detail = z
    .object({
      ticket: z.object({ state: z.object({ status: z.string() }) }),
      messages: z.array(
        z.object({ id: z.string(), body: z.string(), actor: z.object({ kind: z.string() }) }),
      ),
      clarifications: z.array(
        z.object({ id: z.string(), resolution: z.object({ sourceMessageId: z.string() }) }),
      ),
    })
    .parse(await saved.json());
  const messages = detail.messages.filter(
    (m) => m.body === 'Use the third quarter.' && m.actor.kind === 'owner',
  );
  expect(messages).toHaveLength(1);
  expect(detail.clarifications).toContainEqual({
    id: clarificationId,
    resolution: { sourceMessageId: messages[0]?.id },
  });
  expect(detail.ticket.state.status).toBe('todo');
});
