import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { constants } from 'node:fs';
import {
  chmod,
  chown,
  copyFile,
  link,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  statfs,
  symlink,
} from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { checkSocket, json, read } from './http.ts';
import {
  executableNames,
  MAX_FILE,
  MAX_OUTPUT,
  off,
  permitted,
  workspaceRequest,
  type Work,
  type WorkspaceResult,
} from './tool-policy.ts';

const root = process.env.HIVE_WORKSPACE_ROOT ?? '/scratch';
const socketPath = process.env.HIVE_TOOL_SOCKET ?? '/run/hive-tools/tools.sock';
const shell = process.env.HIVE_TOOL_MODE !== 'files';
const leases = new Map<string, NodeJS.Timeout>();
const uid = 18001;

function failed(error: unknown): WorkspaceResult {
  switch ((error as NodeJS.ErrnoException).code) {
    case 'ENOENT':
      return { reason: 'not-found' };
    case 'EEXIST':
      return { reason: 'file-exists' };
    case 'ELOOP':
    case 'ENOTDIR':
      return { reason: 'unsafe-file' };
    case 'ENOSPC':
      return { reason: 'size-limit' };
    default:
      return { reason: 'workspace-unavailable' };
  }
}

async function release(id: string) {
  const timer = leases.get(id);
  if (!timer) return;
  const base = join(root, id);
  try {
    await rm(base, { recursive: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENAMETOOLONG') throw error;
    // GNU rm walks relative to directory descriptors when a shell-created path exceeds PATH_MAX.
    await promisify(execFile)('/bin/rm', ['-r', '--', base], { env: {} });
  }
  clearTimeout(timer);
  leases.delete(id);
}

async function acquire({ id, seconds }: Work) {
  const base = join(root, id);
  if (!leases.has(id)) {
    await mkdir(base, { mode: 0o755 });
    try {
      await mkdir(join(base, 'work'), { mode: 0o700 });
      if (shell) {
        // BusyBox opens /dev/null for background stdin. Supply an empty file without exposing devices.
        await mkdir(join(base, 'dev'));
        await (await open(join(base, 'dev', 'null'), 'wx', 0o444)).close();
        await mkdir(join(base, 'bin'));
        await copyFile('/bin/busybox', join(base, 'bin', 'busybox'));
        await chmod(join(base, 'bin', 'busybox'), 0o555);
        for (const name of [...executableNames, 'sh'])
          await symlink('busybox', join(base, 'bin', name));
      }
    } catch (error) {
      await rm(base, { recursive: true });
      throw error;
    }
    leases.set(id, setTimeout(() => enqueue(() => release(id)), seconds * 1000).unref());
  }
  return base;
}

async function existing(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

async function publish(base: string, target: string, data: Buffer, fresh: boolean) {
  const temporary = join(base, randomUUID());
  const handle = await open(temporary, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(data);
    } finally {
      await handle.close();
    }
    if (fresh) await link(temporary, target);
    else await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}

// The sidecar is the only writer. File operations and whole shell process groups share one queue.
async function file(
  work: Work,
  base: string,
  usage: { count: number; size: number },
): Promise<WorkspaceResult> {
  const { policy, task } = work;
  if (task.tool === 'shell_run') throw new Error('invalid-input');
  const write = task.tool === 'file_write';
  if (policy.files === 'off' || (write && policy.files !== 'read_write'))
    return { reason: 'files-denied' };
  const parts = task.path.split('/');
  if (
    Buffer.byteLength(task.path) > 512 ||
    parts.length > 32 ||
    parts.some(
      (part) => part === '' || part === '.' || part === '..' || /[\\\x00-\x1f\x7f]/.test(part),
    )
  )
    return { reason: 'path-escape' };
  let parent = join(base, 'work');
  const name = parts.pop()!;
  const missing: string[] = [];
  for (const part of parts) {
    parent = join(parent, part);
    const info = await existing(parent);
    if (!info && write) missing.push(parent);
    else if (!info) return { reason: 'not-found' };
    else if (!info.isDirectory()) return { reason: 'unsafe-file' };
  }
  const target = join(parent, name);
  if (write) {
    const old = await existing(target);
    if (old && (!old.isFile() || old.nlink !== 1)) return { reason: 'unsafe-file' };
    if (old && task.fresh) return { reason: 'file-exists' };
    const data = Buffer.from(task.data, 'base64');
    if (
      data.length > MAX_FILE ||
      usage.size - (old?.size ?? 0) + data.length > MAX_BYTES ||
      usage.count + missing.length + (old ? 0 : 1) > MAX_ENTRIES
    )
      return { reason: 'size-limit' };
    for (const dir of missing) await mkdir(dir, { mode: 0o700 });
    if ((await realpath(parent)) !== parent) return { reason: 'path-escape' };
    await publish(base, target, data, task.fresh);
    return { reason: 'ok' };
  }
  if ((await realpath(parent)) !== parent) return { reason: 'path-escape' };
  const handle = await open(
    target,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1) return { reason: 'unsafe-file' };
    if (info.size > MAX_FILE) return { reason: 'size-limit' };
    return { reason: 'ok', data: (await handle.readFile()).toString('base64') };
  } finally {
    await handle.close();
  }
}

const MAX_BYTES = 32 * 1024 * 1024;
const MAX_ENTRIES = 1024;

async function enforceTree(dir: string, mode: Work['policy']['files']) {
  let size = 0;
  let count = 0;
  async function visit(path: string, depth: number): Promise<boolean> {
    const info = await lstat(path);
    if (
      depth > 32 ||
      ++count > MAX_ENTRIES ||
      (!info.isDirectory() && (!info.isFile() || info.nlink !== 1))
    )
      return false;
    if (info.isFile()) size += info.size;
    if (info.size > MAX_FILE || size > MAX_BYTES) return false;
    if (shell) {
      const owner = mode === 'read_write' ? uid : 0;
      await chown(path, owner, owner);
      await chmod(
        path,
        (info.isDirectory() ? 0o700 : 0o600) |
          (mode === 'read_only' ? (info.isDirectory() ? 0o055 : 0o044) : 0),
      );
    }
    if (info.isDirectory()) {
      for (const entry of await readdir(path))
        if (!(await visit(join(path, entry), depth + 1))) return false;
    }
    return true;
  }
  return (await visit(dir, 0)) ? { size, count } : undefined;
}

async function command(work: Work, base: string, signal: AbortSignal): Promise<WorkspaceResult> {
  const { task, policy } = work;
  if (!shell || task.tool !== 'shell_run' || !permitted(policy, task))
    return { reason: 'command-denied' };
  if (signal.aborted) return { reason: 'cancelled' };
  const events = async () =>
    (await readFile('/sys/fs/cgroup/memory.events', 'utf8')).match(/^oom_kill (\d+)$/m)?.[1];
  const before = await events();
  if (before === undefined) return { reason: 'isolation-failed' };
  if (signal.aborted) return { reason: 'cancelled' };
  const child = spawn('/bin/sh', ['sandbox/start.sh', base, '/bin/' + task.command, ...task.args], {
    env: { PATH: '/usr/local/bin:/usr/bin:/bin' },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  let failure: WorkspaceResult['reason'] | undefined;
  let bytes = 0;
  const output: Buffer[] = [];
  const terminate = () => {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  };
  function stop(reason: WorkspaceResult['reason']) {
    failure ??= reason;
    terminate();
  }
  const abort = () => stop('cancelled');
  const timeout = setTimeout(() => stop('timeout'), Math.min(10000, work.seconds * 1000));
  signal.addEventListener('abort', abort, { once: true });
  const collect = (data: Buffer) => {
    bytes += data.length;
    if (bytes > MAX_OUTPUT) stop('size-limit');
    else output.push(data);
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  child.once('exit', terminate);
  const exitStatus = await new Promise<number>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve(code ?? 137));
  }).finally(() => {
    clearTimeout(timeout);
    signal.removeEventListener('abort', abort);
  });
  if ((await events()) !== before) failure = 'oom';
  return {
    exitStatus,
    reason: failure ?? (exitStatus === 0 ? 'ok' : 'command-failed'),
    ...(failure ? {} : { data: Buffer.concat(output).toString('base64') }),
  };
}

async function run(work: Work, signal: AbortSignal): Promise<WorkspaceResult> {
  signal.throwIfAborted();
  const base = await acquire(work);
  const dir = join(base, 'work');
  const usage = await enforceTree(dir, work.policy.files);
  if (!usage) return { reason: 'unsafe-file' };
  signal.throwIfAborted();
  const result =
    work.task.tool === 'shell_run'
      ? await command(work, base, signal)
      : await file(work, base, usage);
  if (!(await enforceTree(dir, work.policy.files))) {
    await release(work.id);
    return { reason: 'size-limit' };
  }
  return result;
}

let previous = Promise.resolve();
function enqueue(action: () => Promise<void>) {
  previous = previous.then(action).catch(() => {
    // A cleanup failure makes the service unsafe for more work.
    process.exitCode = 1;
    process.exit(1);
  });
}

async function verify() {
  const info = await lstat(root);
  if (
    !info.isDirectory() ||
    info.uid !== process.getuid?.() ||
    (info.mode & 0o077) !== 0 ||
    (await realpath(root)) !== root
  )
    throw new Error('workspace-root');
  if ((await readdir(root)).length) throw new Error('workspace-occupied');
  if (!shell) return;
  const limit = Number(await readFile('/sys/fs/cgroup/memory.max', 'utf8'));
  const pids = Number(await readFile('/sys/fs/cgroup/pids.max', 'utf8'));
  const [quota, period] = (await readFile('/sys/fs/cgroup/cpu.max', 'utf8'))
    .trim()
    .split(' ')
    .map(Number);
  const storage = await statfs(root);
  if (
    process.getuid?.() !== 0 ||
    Object.keys(networkInterfaces()).some((name) => name !== 'lo') ||
    !(quota && period && quota > 0 && quota <= period) ||
    !(limit > 0 && limit <= 384 * 1024 * 1024 && pids > 0 && pids <= 64) ||
    storage.type !== 0x01021994 ||
    storage.blocks * storage.bsize > 128 * 1024 * 1024
  )
    throw new Error('sandbox-limits');
  const id = randomUUID();
  try {
    const result = await run(
      {
        id,
        seconds: 5,
        policy: { ...off, files: 'read_only', shell: 'sandboxed' },
        task: {
          tool: 'shell_run',
          command: 'sh',
          args: ['-c', 'test ! -w /work && test ! -e /run && test ! -e /proc && echo ready'],
        },
      },
      new AbortController().signal,
    );
    if (result.reason !== 'ok' || Buffer.from(result.data ?? '', 'base64').toString() !== 'ready\n')
      throw new Error('sandbox-self-check');
  } finally {
    await release(id);
  }
}

function startup(error?: unknown) {
  const failure =
    error === undefined
      ? undefined
      : error instanceof Error &&
          [
            'workspace-root',
            'workspace-occupied',
            'sandbox-limits',
            'sandbox-self-check',
            'socket-occupied',
            'socket-active',
            'socket-timeout',
          ].includes(error.message)
        ? error.message
        : 'workspace-unavailable';
  const output = failure ? process.stderr : process.stdout;
  output.write(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level: failure ? 'ERROR' : 'INFO',
      event: failure ? 'workspace.start' : 'workspace.ready',
      target: 'hive-tools',
      instanceId: randomUUID(),
      sequence: 1,
      shell,
      reason: failure,
    }) + '\n',
  );
}

async function serve() {
  await verify();
  await checkSocket(socketPath);
  const server = createServer({ requestTimeout: 15000, headersTimeout: 5000 }, async (req, res) => {
    if (req.method === 'GET' && req.url === '/status')
      return json(res, 200, { files: true, shell });
    if (req.method !== 'POST' || !['/run', '/release'].includes(req.url ?? ''))
      return json(res, 404);
    if (req.url === '/release') {
      try {
        const { id } = z
          .strictObject({ id: z.uuid() })
          .parse(JSON.parse((await read(req, 256)).toString('utf8')));
        enqueue(async () => {
          await release(id);
          if (!res.destroyed) json(res, 200, { reason: 'ok' });
        });
      } catch {
        json(res, 422, { reason: 'invalid-input' });
      }
      return;
    }
    const abort = new AbortController();
    res.once('close', () => abort.abort());
    enqueue(async () => {
      if (abort.signal.aborted) return;
      let body;
      try {
        body = JSON.parse((await read(req, 12 * 1024 * 1024)).toString('utf8'));
      } catch {
        return json(res, 422, { reason: 'invalid-input' });
      }
      const work = workspaceRequest.safeParse(body);
      if (!work.success) return json(res, 422, { reason: 'invalid-input' });
      try {
        json(res, 200, await run(work.data, abort.signal));
      } catch (error) {
        json(res, 200, failed(error));
      }
    });
  });
  server.listen(socketPath);
  await once(server, 'listening');
  try {
    await chmod(socketPath, 0o600);
  } catch (error) {
    server.close();
    throw error;
  }
  process.once('SIGTERM', () => {
    server.close();
    server.closeAllConnections();
    enqueue(async () => {
      for (const id of leases.keys()) await release(id);
    });
  });
}

if (process.argv[2] === '--health') {
  const req = request({ socketPath, path: '/status', timeout: 1500 }, (res) => {
    res.resume();
    process.exitCode = res.statusCode === 200 ? 0 : 1;
  });
  req.on('timeout', () => req.destroy(new Error('workspace-timeout')));
  req.on('error', () => {
    process.exitCode = 1;
  });
  req.end();
} else {
  try {
    await serve();
    startup();
  } catch (error) {
    startup(error);
    process.exitCode = 1;
  }
}
