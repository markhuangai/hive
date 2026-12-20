import { appendFileSync } from 'node:fs';
import { spawn, execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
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
  | { status: number; location?: string; text?: string }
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

export async function startRunner({ startRelay = true } = {}) {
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
  let catalogPort = '';
  let runner: MonitoredProcess | null = null;
  let provider: MonitoredProcess | null = null;

  const env = { PATH: process.env.PATH, HOME: path };
  async function start() {
    const child = spawn(
      process.execPath,
      ['--import', join(import.meta.dirname, 'catalog-https.mjs'), join(root, 'src/main.ts')],
      {
        stdio: ['ignore', 'ignore', 'pipe'],
        env: {
          ...env,
          ...environment,

          CATALOG_FIXTURE_PORT: catalogPort,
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
  async function launch(token: string, harness: 'claude' | 'codex') {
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
        '-e',
        'HIVE_WORKER_SOCKET=/worker/worker.sock',
        'node:24-bookworm-slim',
        'node',
        '/app/src/remote.ts',
      ],
      { stdio: 'pipe' },
    );
    running = true;
  }
  async function close() {
    stopWorker();
    await worker.remove();
    const closed = await Promise.allSettled([pause(), stop(provider)]);
    await directory.remove();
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
    catalogPort = new URL(url).port;
    if (startRelay) await start();
    return {
      url,
      ca: join(path, 'ca.pem'),
      key,
      environment,
      expectKey,
      launch,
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
