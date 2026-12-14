import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import { monitorProcess, stopProcesses, type MonitoredProcess } from './process.ts';

const root = resolve(import.meta.dirname, '../../../runners/claude');
const providerCall = z.object({
  path: z.string(),
  model: z.string(),
  effort: z.string().nullable(),
  tools: z.array(z.string()),
  keyMatched: z.boolean(),
});

type Step =
  | { capabilities: null }
  | { tool: string; input: Record<string, unknown> }
  | { text: string }
  | { status: number; location?: string }
  | { stall: true };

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

export async function startRunner(withWorkspace = false) {
  const directory = await mkdtempDisposable(join(tmpdir(), 'hive-sdk-'));
  const path = directory.path;
  const service = join(path, 'service');
  const recovery = join(path, 'recovery.pem');
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const fingerprint = createHash('sha256')
    .update(publicKey.export({ type: 'spki', format: 'der' }))
    .digest('hex');
  const environment = {
    HIVE_SOCKET_DIR: path,
    HIVE_SERVICE_KEY_FILE: service,
    HIVE_RECOVERY_KEY_ID: fingerprint,
  };
  const key = randomUUID();
  let catalogPort = '';
  let runner: MonitoredProcess | null = null;
  let provider: MonitoredProcess | null = null;
  let workspace: MonitoredProcess | null = null;
  const toolSocket = join(path, 'tools.sock');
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
          ...(withWorkspace ? { HIVE_TOOL_SOCKET: toolSocket } : {}),
          CATALOG_FIXTURE_PORT: catalogPort,
          HIVE_RECOVERY_KEY_FILE: recovery,
          NODE_EXTRA_CA_CERTS: join(path, 'ca.pem'),
        },
      },
    );
    runner = monitorProcess(child, 'Claude runner');
    const first = await ready(runner, 'stderr');
    if (!first.includes('"runner.listening"')) throw new Error('Runner did not announce readiness');
  }
  async function pause() {
    await stop(runner);
    runner = null;
  }
  async function close() {
    const closed = await Promise.allSettled([pause(), stop(provider), stop(workspace)]);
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
    if (withWorkspace) {
      const scratch = join(path, 'scratch');
      await mkdir(scratch, { mode: 0o700 });
      workspace = monitorProcess(
        spawn(process.execPath, [join(root, 'src/workspace.ts')], {
          env: {
            PATH: process.env.PATH,
            HIVE_TOOL_MODE: 'files',
            HIVE_WORKSPACE_ROOT: scratch,
            HIVE_TOOL_SOCKET: toolSocket,
          },
          stdio: ['ignore', 'pipe', 'ignore'],
        }),
        'File workspace',
      );
      if (!(await ready(workspace, 'stdout')).includes('"workspace.ready"'))
        throw new Error('Workspace did not announce readiness');
    }
    const child = spawn(process.execPath, [join(root, 'test/provider.ts'), path], {
      env,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    provider = monitorProcess(child, 'Controlled provider');
    const url = await ready(provider, 'stdout');
    if (!/^https:\/\/127\.0\.0\.1:\d+$/u.test(url))
      throw new Error('Expected a loopback HTTPS provider');
    catalogPort = new URL(url).port;
    await start();
    return {
      url,
      key,
      environment,
      expectKey,
      start,
      pause,
      close,
      async script(steps: Step[]) {
        await writeFile(join(path, 'script.json'), JSON.stringify(steps));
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
