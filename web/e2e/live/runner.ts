import { appendFileSync, existsSync } from 'node:fs';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { buffer, json } from 'node:stream/consumers';
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { createServer, request, type IncomingMessage } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import { monitorProcess, stopProcesses, type MonitoredProcess } from './process.ts';

const root = resolve(import.meta.dirname, '../../../runners/claude');
const providerCall = z.object({
  method: z.string().optional(),
  path: z.string(),
  auth: z.enum(['bearer', 'x-api-key', 'other']).optional(),
  model: z.string().optional(),
  effort: z.string().nullable(),
  tools: z.array(z.string()),
  keyMatched: z.boolean(),
  greeting: z.boolean().optional(),
  override: z.boolean().optional(),
});

const linkedReplyReceipt = z.object({
  ticketKey: z.string(),
  clarificationId: z.string(),
  claimId: z.string(),
  sourceMessageId: z.string(),
  operationId: z.uuid(),
  nextHistoryPage: z.literal(1),
});
type Step =
  | { lookup: string }
  | { newsroom: { marker: string; receipt: string; revision: number } }
  | { page: { data: { id: string }[]; has_more: boolean } }
  | {
      resolveLinkedReply: {
        agentId: string;
        ticketKey: string;
        clarificationId: string;
        sourceMessageId: string;
        omittedMessage: string;
        privateReply: string;
      };
      hold: true;
    }
  | { capabilities: null }
  | { tool: string; input: Record<string, unknown> }
  | { text: string }
  | { status: number; location?: string; text?: string; param?: string }
  | { stall: true };

export async function startListingProvider(path: string, auth: 'bearer' | 'x-api-key') {
  const key = randomUUID();
  const calls: { method: string; path: string; auth: string; keyMatched: boolean }[] = [];
  const state = {
    ids: [] as string[],
    status: 200,
    count: 38,
    idLength: 200,
    replyIds: null as string[] | null,
    supportsHighEffort: false,
    wait: null as Promise<void> | null,
  };
  const server = createServer((req, res) => {
    const bearer = req.headers.authorization;
    const header = req.headers['x-api-key'];
    const received = bearer && !header ? 'bearer' : header && !bearer ? 'x-api-key' : 'other';
    const keyMatched =
      auth === received && (auth === 'bearer' ? bearer === 'Bearer ' + key : header === key);
    calls.push({
      method: req.method ?? '',
      path: req.url === path ? path : '[unexpected path]',
      auth: received,
      keyMatched,
    });
    const status =
      req.method !== 'GET' || req.url !== path ? 405 : !keyMatched ? 401 : state.status;
    if (status !== 200) {
      res.writeHead(status).end();
      return;
    }
    const respond = () => {
      const batch = randomUUID();
      state.ids =
        state.replyIds ??
        Array.from({ length: state.count }, (_, i) => {
          const prefix = i === 1 ? 'studio' : 'Studio';
          const number = state.count - (i === 1 ? 0 : i);
          return (prefix + '/' + batch + ':' + String(number) + '/').padEnd(state.idLength, 'x');
        });
      if (res.destroyed) return;
      const capabilities = { effort: { supported: true, high: { supported: true } } };
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          data: state.ids.map((id) => (state.supportsHighEffort ? { id, capabilities } : { id })),
          has_more: false,
        }),
      );
    };
    if (state.wait) void state.wait.then(respond);
    else respond();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a loopback HTTP provider');
  return {
    url: 'http://127.0.0.1:' + String(address.port),
    key,
    calls,
    state,
    close: () => server[Symbol.asyncDispose](),
  };
}

async function ready(watched: MonitoredProcess, stream: 'stdout' | 'stderr') {
  const source = watched.child[stream];
  if (!source) throw new Error('Missing readiness pipe');
  const lines = createInterface({ input: source });
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      new Promise<string>((resolve, reject) => {
        lines.once('line', resolve);
        timer = setTimeout(() => {
          reject(new Error('Runner fixture readiness timed out'));
        }, 10_000);
      }),
      watched.failed.then((error): never => {
        throw error;
      }),
      watched.closed.then((): never => {
        throw new Error('Runner fixture exited during startup');
      }),
    ]);
  } finally {
    clearTimeout(timer);
    lines.close();
    source.resume();
  }
}

async function stop(child: MonitoredProcess | null) {
  for (const result of await stopProcesses(child, null)) {
    if (result.status === 'rejected') throw result.reason;
  }
}

export async function startRunner({ startRelay = true, debug = false } = {}) {
  const directory = await mkdtempDisposable(join(tmpdir(), 'hive-sdk-'));
  const path = directory.path;
  const worker = await mkdtempDisposable(resolve(root, '../../server/target/hive-worker-'));
  const workerName = 'hive-browser-' + randomUUID();
  let running = false;
  const service = join(path, 'service');
  const recovery = join(path, 'recovery.pem');
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const fingerprint = createHash('sha256')
    .update(publicKey.export({ type: 'spki', format: 'der' }))
    .digest('hex');
  const environment = {
    HIVE_SOCKET_DIR: path,
    HIVE_WORKER_SOCKET: join(worker.path, 'worker.sock'),
    HIVE_BUILD_REVISION: 'web-test',
    HIVE_SERVICE_KEY_FILE: service,
    HIVE_RECOVERY_KEY_ID: fingerprint,
  };
  const key = randomUUID();
  let runner: MonitoredProcess | null = null;
  let provider: MonitoredProcess | null = null;

  const env = { PATH: process.env.PATH, HOME: path };
  async function start() {
    const child = spawn(
      process.execPath,
      ['--import', join(import.meta.dirname, 'no-price-lookup.mjs'), join(root, 'src/main.ts')],
      {
        stdio: ['ignore', 'ignore', 'pipe'],
        env: {
          ...env,
          ...environment,

          HIVE_RECOVERY_KEY_FILE: recovery,
          NODE_EXTRA_CA_CERTS: join(path, 'ca.pem'),
        },
      },
    );
    const events = createInterface({ input: child.stderr });
    events.on('line', (line) => {
      if (line.startsWith('{'))
        appendFileSync(join(path, 'relay.jsonl'), line + '\n', { mode: 0o600 });
    });
    runner = monitorProcess(child, 'Claude runner');
    const first = await ready(runner, 'stderr');
    if (!first.includes('"runner.listening"')) throw new Error('Runner did not announce readiness');
  }
  async function pause() {
    await stop(runner);
    runner = null;
  }
  function stopWorker() {
    if (running) {
      execFileSync('docker', ['stop', '-t', '10', workerName], { stdio: 'pipe' });
      running = false;
    }
  }
  // Tunnel raw TLS through a private socket so the worker can retain --network none.
  // Hive receives exactly the named HTTPS identity, Host and Origin of a remote worker.
  let proxy: ReturnType<typeof createTlsServer> | undefined;
  const reminders = { requested: 0, probes: [] as boolean[], prepared: false };
  async function launchDirect(
    token: string,
    url: string,
    name: string,
    harness: 'codex' | 'claude',
    probeAtTurn?: number,
  ) {
    let turns = 0;
    const cert = await readFile(join(path, 'ca.pem'));
    await writeFile(join(worker.path, 'ca.pem'), cert);
    // Build destinations from the same fixed routes as the direct worker.
    // Only use the incoming request target as an exact lookup key.
    const routes = new Map<string, URL>();
    for (const route of [
      '/runner/v1/poll',
      '/runner/mcp',
      '/runner/v1/launch',
      '/runner/v1/prepare',
      '/runner/v1/clarification',
      '/runner/v1/tool',
      '/runner/v1/attachments',
      '/v1/messages',
      '/v1/responses',
    ]) {
      routes.set(route, new URL(route, url));
    }
    proxy = createTlsServer({ cert, key: await readFile(join(path, 'tls.pem')) }, (req, res) => {
      const destination = routes.get(req.url ?? '');
      if (!destination) {
        res.writeHead(404).end();
        return;
      }
      if (req.url === '/runner/v1/clarification') reminders.requested++;
      const probe = req.url === '/v1/responses' && ++turns === probeAtTurn;
      const upstream = request(
        destination,
        { method: req.method ?? 'POST', headers: req.headers },
        (reply) => {
          res.writeHead(reply.statusCode ?? 502, reply.headers);
          if (!probe) return reply.pipe(res);
          // Wait until Hive has recorded terminal usage. Keep the worker from
          // completing the attempt until we independently check the server gate.
          void buffer(reply)
            .then(async (body) => {
              reminders.prepared =
                execFileSync(
                  'docker',
                  [
                    'exec',
                    workerName,
                    'find',
                    '/scratch',
                    '-path',
                    '*/work/prepared',
                    '-print',
                    '-quit',
                  ],
                  { encoding: 'utf8', stdio: 'pipe' },
                ).trim().length > 0;
              const response = await new Promise<IncomingMessage>((resolve, reject) => {
                const check = request(
                  new URL('/runner/v1/clarification', url),
                  {
                    method: 'POST',
                    headers: { ...req.headers, 'content-length': 2 },
                  },
                  resolve,
                );
                check.on('error', reject);
                check.end('{}');
              });
              reminders.probes.push(z.object({ ok: z.boolean() }).parse(await json(response)).ok);
              res.end(body);
            })
            .catch(() => res.destroy());
        },
      );
      upstream.on('error', () => res.destroy());
      res.on('close', () => upstream.destroy());
      req.pipe(upstream);
    });
    proxy.listen(join(worker.path, 'https.sock'));
    await once(proxy, 'listening');
    await launch(token, harness, name);
    return join(worker.path, 'https.sock');
  }
  async function launch(token: string, harness: 'claude' | 'codex', directName?: string) {
    const binary =
      harness === 'claude'
        ? process.env.HIVE_TEST_CLAUDE
        : join(
            root,
            'node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex',
          );
    if (!binary) throw new Error('Set HIVE_TEST_CLAUDE to the verified deployment binary');
    await writeFile(join(worker.path, 'identity'), token, { mode: 0o600 });
    execFileSync(
      'docker',
      [
        'run',
        '--rm',
        '-d',
        '--init',
        '--name',
        workerName,
        '--network',
        'none',
        '--ipc=none',
        '--read-only',
        '--security-opt=no-new-privileges',
        '--cap-drop=ALL',
        '--cap-add=CHOWN',
        '--cap-add=DAC_OVERRIDE',
        '--cap-add=SETUID',
        '--cap-add=SETGID',
        '--cap-add=KILL',
        '--pids-limit=2048',
        '--tmpfs',
        '/tmp:mode=0700',
        '--tmpfs',
        '/scratch:mode=0711',
        '-v',
        root + ':/app:ro',
        '-v',
        worker.path + ':/worker:ro',
        '-v',
        resolve(root, '../../server/target/release/hive-session') + ':/bin/hive-session:ro',
        '-v',
        binary + ':/usr/local/bin/' + harness + ':ro',
        '-e',
        'HIVE_HARNESS=' + harness,
        ...(debug ? ['-e', 'HIVE_LOG=debug'] : []),
        ...(harness === 'claude'
          ? [
              '-e',
              'HIVE_CLAUDE_SHA256=' +
                createHash('sha256')
                  .update(await readFile(binary))
                  .digest('hex'),
            ]
          : []),
        '-e',
        'HIVE_BUILD_REVISION=web-test',
        '-e',
        'HIVE_RUNNER_FILE=/worker/identity',
        ...(directName
          ? [
              '-e',
              'HIVE_RUNNER_NAME=' + directName,
              '-e',
              'HIVE_RUNNER_URL=https://127.0.0.1:9443',
              '-e',
              'NODE_EXTRA_CA_CERTS=/worker/ca.pem',
            ]
          : ['-e', 'HIVE_WORKER_SOCKET=/worker/worker.sock']),
        'node:24-bookworm-slim',
        'node',
        ...(directName
          ? [
              '--input-type=module',
              '-e',
              `
          import {createServer,connect} from 'node:net';
          import {once} from 'node:events';
          const relay=createServer(socket=>{
            const target=connect('/worker/https.sock');
            target.on('error',()=>socket.destroy());
            socket.on('error',()=>target.destroy());
            socket.pipe(target).pipe(socket);
          }).listen(9443,'127.0.0.1');
          await once(relay,'listening');
          relay.unref();
          await import('/app/src/remote.ts');
        `,
            ]
          : ['/app/src/remote.ts']),
      ],
      { stdio: 'pipe' },
    );
    running = true;
  }
  function workerLogs() {
    const log = spawnSync('docker', ['logs', workerName], {
      encoding: 'utf8',
      timeout: 5000,
      maxBuffer: 4 * 1024 * 1024,
    });
    if (log.status !== 0) throw new Error('Could not read worker diagnostics');
    return log.stdout + log.stderr;
  }
  function collectWorkerLogs(markers: readonly string[]) {
    const raw = workerLogs();
    if (!raw || markers.some((value) => raw.includes(value)))
      throw new Error('Missing or sensitive raw worker diagnostics');
    const dir = join(path, 'worker-logs');
    const script = resolve('../scripts/collect-logs.py');
    const collected = spawnSync('python3', [script, dir], { input: raw, timeout: 5000 });
    if (collected.status !== 0) throw new Error('Worker diagnostics failed collection');
    const read = spawnSync('python3', [script, '--read', dir], {
      encoding: 'utf8',
      timeout: 5000,
      maxBuffer: 4 * 1024 * 1024,
    });
    if (read.status !== 0 || markers.some((value) => read.stdout.includes(value)))
      throw new Error('Invalid or sensitive collected worker diagnostics');
    return read.stdout;
  }
  async function close() {
    stopWorker();
    proxy?.closeAllConnections();
    proxy?.close();
    await worker.remove();
    const closed = await Promise.allSettled([pause(), stop(provider)]);
    const lookup = existsSync(join(path, 'unexpected-catalog-request'));
    await directory.remove();
    if (lookup) throw new Error('Unexpected external catalog request');
    const failures = closed.filter((result) => result.status === 'rejected');
    if (failures.length)
      throw new AggregateError(
        failures.map((result) => result.reason as unknown),
        'Runner fixture failed to stop',
      );
  }
  async function expectKey(value: string) {
    await writeFile(join(path, 'expected-key'), value, { mode: 0o600 });
  }
  try {
    await writeFile(service, randomBytes(32).toString('base64url'), { mode: 0o600 });
    await writeFile(recovery, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    await expectKey(key);
    const child = spawn(process.execPath, [join(root, 'test/provider.ts'), path], {
      env,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    provider = monitorProcess(child, 'Controlled provider');
    const url = await ready(provider, 'stdout');
    if (!/^https:\/\/127\.0\.0\.1:\d+$/u.test(url))
      throw new Error('Expected a loopback HTTPS provider');
    if (startRelay) await start();
    return {
      url,
      ca: join(path, 'ca.pem'),
      key,
      environment,
      expectKey,
      launch,
      launchDirect,
      reminders,
      collectWorkerLogs,
      workerExits: () =>
        workerLogs()
          .split('\n')
          .filter((line) => line.includes('"runner.exit"')).length,
      stopWorker,
      start,
      pause,
      close,
      async script(steps: Step[]) {
        await writeFile(join(path, 'script.json'), JSON.stringify(steps));
      },
      async linkedReplies() {
        const data = await readFile(join(path, 'linked-replies.jsonl'), 'utf8');
        return data.trim()
          ? data
              .trim()
              .split('\n')
              .map((line) => linkedReplyReceipt.parse(JSON.parse(line) as unknown))
          : [];
      },
      async releaseProvider() {
        await writeFile(join(path, 'release'), '', { mode: 0o600 });
      },
      async calls() {
        const data = await readFile(join(path, 'requests.jsonl'), 'utf8');
        return data.trim()
          ? data
              .trim()
              .split('\n')
              .map((line) => providerCall.parse(JSON.parse(line) as unknown))
          : [];
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
