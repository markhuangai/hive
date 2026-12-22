import { execFileSync, spawn } from 'node:child_process';
import { chmod, chown, lstat, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { z } from 'zod';
import { stringify } from 'smol-toml';
import { log, RunFailure, type Start, type Result } from './contract.ts';

export const helper = '/bin/hive-session';
export async function verifyScratch() {
  try {
    const root = await lstat('/scratch');
    if (!root.isDirectory() || root.uid !== 0 || (root.mode & 0o022) !== 0)
      throw new RunFailure('scratch-unverified');
    // No ownership record survives a supervisor restart. Only a fresh mount proves reuse safe.
    if ((await readdir('/scratch')).length) throw new RunFailure('scratch-unverified');
  } catch {
    log('error', 'runner.slot', {
      outcome: 'stopped',
      reason: 'scratch-unverified',
      runnerCapacity: 0,
      admitted: false,
    });
    throw new RunFailure('scratch-unverified');
  }
}

export async function createSession(slot: number) {
  if (!Number.isInteger(slot) || slot < 1 || slot > 256) throw new Error('invalid-slot');
  const uid = 19999 + slot;
  const root = '/scratch/' + uid;
  // An existing root may belong to an attempt that outlived the supervisor.
  await mkdir(root, { mode: 0o700 });
  const transfers = new Set<Promise<Buffer>>();
  let closing = false;
  let unsafe = false;
  async function cleanup() {
    closing = true;
    await Promise.allSettled(transfers);
    if (unsafe) throw new RunFailure('unconfirmed-cleanup');
    await rm(root, { recursive: true, maxRetries: 2 });
  }
  async function transfer(path: string, signal: AbortSignal, data?: Buffer, bind = false) {
    if (closing || unsafe || transfers.size >= 4 || !path || path.includes('\0'))
      throw new RunFailure('invalid-input');
    signal.throwIfAborted();
    const operation = async () => {
      const child = spawn(
        helper,
        [String(uid), bind ? '--bind' : data ? '--write' : '--read', path],
        {
          env: {},
          stdio: ['pipe', 'pipe', 'ignore'],
          timeout: 10000,
        },
      );
      const stopped = once(child, 'close');
      const stop = () => child.kill('SIGTERM');
      signal.addEventListener('abort', stop, { once: true });
      const chunks: Buffer[] = [];
      child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
      child.stdin.on('error', stop);
      child.stdin.end(data);
      try {
        const [code] = await stopped;
        if (code !== 0 && code !== 2) {
          unsafe = true;
          throw new RunFailure('tool-unconfirmed');
        }
        if (code !== 0) throw new RunFailure('invalid-input');
        signal.throwIfAborted();
        return Buffer.concat(chunks);
      } finally {
        signal.removeEventListener('abort', stop);
      }
    };
    const task = operation();
    transfers.add(task);
    try {
      return await task;
    } finally {
      transfers.delete(task);
    }
  }
  try {
    for (const dir of ['work', 'home', 'config', 'cache', 'tmp']) {
      const path = root + '/' + dir;
      await mkdir(path, { mode: 0o700 });
      await chown(path, uid, uid);
    }
    await chown(root, 0, uid);
    await chmod(root, 0o710);
    return {
      root,
      reapedCount: 0,
      uid,
      cleanup,
      transfer,
      env: {
        PATH: '/usr/local/bin:/usr/bin:/bin',
        HOME: root + '/home',
        XDG_CONFIG_HOME: root + '/config',
        XDG_CACHE_HOME: root + '/cache',
        TMPDIR: root + '/tmp',
        CODEX_HOME: root + '/config',
        CLAUDE_CONFIG_DIR: root + '/config',
      } as Record<string, string>,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

export function claudeVersion(args = process.argv.slice(2), env = process.env): string | undefined {
  const [mode, version, ...extra] = args;
  if (mode === '--portable-container') {
    if (
      version !== undefined ||
      env.HIVE_HARNESS !== 'claude' ||
      [
        'HIVE_RUNNER_URL',
        'HIVE_WORKER_SOCKET',
        'HIVE_RUNNER_FILE',
        'HIVE_RUNNER_NAME',
        'HIVE_CLAUDE_SHA256',
      ].some((key) => env[key] !== undefined)
    )
      throw new RunFailure('conflicting-portable-configuration');
    return '2.1.347';
  }
  if (mode !== '--claude-version') return undefined;
  if (extra.length) throw new RunFailure('invalid-worker-configuration');
  return z
    .string()
    .regex(/^\d+\.\d+\.\d+$/)
    .parse(version);
}

export function claudePath(args = process.argv.slice(2), env = process.env) {
  const version = claudeVersion(args, env);
  return version ? '/usr/local/share/hive-cli/' + version + '/claude' : '/usr/local/bin/claude';
}
export async function probe(harness: 'codex' | 'claude', slot = 1) {
  const session = await createSession(slot);
  try {
    const run = (program: string, args: string[]) =>
      execFileSync(helper, [String(session.uid), program, ...args], {
        encoding: 'utf8',
        env: session.env,
        timeout: 10000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    try {
      run('/bin/bash', ['-ec', 'echo ok > probe && test "$(cat probe)" = ok']);
    } catch {
      log('error', 'runner.slot', {
        outcome: 'stopped',
        reason: 'isolation-unavailable',
        runnerCapacity: 0,
        admitted: false,
      });
      throw new RunFailure('isolation-unavailable');
    }
    try {
      return {
        version: run(harness === 'claude' ? claudePath() : harness, ['--version']).trim(),
        help: run(
          harness === 'claude' ? claudePath() : harness,
          harness === 'codex' ? ['exec', '--help'] : ['--help'],
        ),
      };
    } catch {
      throw new RunFailure('incompatible-cli');
    }
  } finally {
    await session.cleanup();
  }
}

export type Session = Awaited<ReturnType<typeof createSession>>;
type Bridge = { url: string; apiKey: string; mcpToken?: string };

export async function prepareSession(
  session: Session,
  tools: Map<'git' | 'gh', string>,
  files: { path: string; value: string }[],
  environment: Record<string, string>,
  signal: AbortSignal,
) {
  const { env, uid, root } = session;
  const cache = '/var/lib/hive-tools/';
  let total = 0;
  for (const file of files) {
    const data = Buffer.from(file.value, 'base64');
    total += data.length;
    if (!data.length || data.length > 256 * 1024 || total > 512 * 1024)
      throw new RunFailure('invalid-binding');
    await session.transfer(file.path, signal, data, true);
  }
  if (!tools.size) return;
  const dirs = [...tools.values()];
  env.HIVE_TOOL_DIRS = dirs.join(':');
  const prefix = dirs.map((id) => cache + id + '/bin').join(':');
  env.PATH = prefix + ':' + env.PATH;
  // Debian's /etc/profile resets PATH in the login shells started by the CLIs.
  const profile = root + '/home/.profile';
  await writeFile(profile, 'export PATH=' + prefix + ':"$PATH"\n', { mode: 0o600, flag: 'wx' });
  await chown(profile, uid, uid);
  const git = tools.get('git');
  if (git) {
    env.GIT_EXEC_PATH = cache + git + '/libexec';
    env.GIT_TEMPLATE_DIR = cache + git + '/templates';
    if (tools.has('gh') && environment.GH_TOKEN) {
      // Never put the token in a remote URL, helper command line or config file.
      env.GIT_CONFIG_COUNT = '1';
      env.GIT_CONFIG_KEY_0 = 'credential.https://github.com.helper';
      env.GIT_CONFIG_VALUE_0 = '!gh auth git-credential';
      env.GIT_TERMINAL_PROMPT = '0';
      env.GH_PROMPT_DISABLED = '1';
      env.GH_NO_UPDATE_NOTIFIER = '1';
    }
  }
}

export async function runSetup(
  session: Session,
  script: string,
  bindings: Record<string, string>,
  signal: AbortSignal,
  recheck?: () => Promise<void>,
) {
  signal.throwIfAborted();
  // Keep commands that read stdin from consuming the rest of the script.
  // The private tmp directory is fresh and cannot receive user file bindings.
  const path = session.root + '/tmp/setup.bash';
  await writeFile(path, script, { mode: 0o400, flag: 'wx' });
  try {
    await chown(path, session.uid, session.uid);
    signal.throwIfAborted();
    if (recheck) await recheck();
    signal.throwIfAborted();
    await runChild(
      session,
      ['/bin/bash', '-eu', '-o', 'pipefail', path],
      { ...bindings, ...session.env },
      signal,
    );
  } finally {
    await rm(path, { force: true }).catch(() => {
      throw new RunFailure('unconfirmed-cleanup');
    });
  }
}

export async function runCli(
  session: Session,
  job: Pick<Start, 'provider' | 'model' | 'effort' | 'prompt'>,
  bridge: Bridge,
  signal: AbortSignal,
  bindings: Record<string, string> = {},
  followUp?: { previous: Result; admit: () => Promise<boolean> },
  recheck?: () => Promise<void>,
): Promise<Result> {
  const { root, uid } = session;
  const env: NodeJS.ProcessEnv = { ...bindings, ...session.env };
  const claude = job.provider === 'claude';
  const config = async (name: string, data: string) => {
    const path = root + '/config/' + name;
    await writeFile(path, data, { mode: 0o600, flag: 'wx' });
    await chown(path, uid, uid);
    return path;
  };
  let args: string[];
  if (claude) {
    Object.assign(env, {
      ANTHROPIC_BASE_URL: bridge.url,
      ANTHROPIC_API_KEY: bridge.apiKey,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_AUTOUPDATER: '1',
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
      ENABLE_TOOL_SEARCH: 'false',
      CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: '1',
      CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: '1',
    });
    // Provider default means no Hive-supplied override, not a synthetic effort called "auto".
    if (job.effort === null) delete env.CLAUDE_CODE_EFFORT_LEVEL;
    else env.CLAUDE_CODE_EFFORT_LEVEL = job.effort;
    args = [
      claudePath(),
      '-p',
      '--verbose',
      '--output-format',
      'stream-json',
      '--no-session-persistence',
      '--dangerously-skip-permissions',
      '--strict-mcp-config',
      '--model',
      job.model,
    ];
    if (bridge.mcpToken) {
      const path = await config(
        'mcp.json',
        JSON.stringify({
          mcpServers: {
            hive: {
              type: 'http',
              url: bridge.url + '/mcp',
              headers: { Authorization: 'Bearer ' + bridge.mcpToken },
              alwaysLoad: true,
            },
          },
        }),
      );
      args.push('--mcp-config', path);
    }
  } else {
    env.HIVE_LOCAL_HANDLE = bridge.apiKey;
    if (bridge.mcpToken) env.HIVE_LOCAL_MCP = bridge.mcpToken;
    await config(
      'config.toml',
      stringify({
        model_provider: 'hive',
        model_reasoning_effort: job.effort ?? undefined,
        model_providers: {
          hive: {
            name: 'Hive',
            base_url: bridge.url,
            wire_api: 'responses',
            env_key: 'HIVE_LOCAL_HANDLE',
            request_max_retries: 0,
            stream_max_retries: 0,
          },
        },
        ...(bridge.mcpToken
          ? {
              mcp_servers: {
                hive: {
                  url: bridge.url + '/mcp',
                  bearer_token_env_var: 'HIVE_LOCAL_MCP',
                  required: true,
                },
              },
            }
          : {}),
      }),
    );
    args = [
      'codex',
      'exec',
      '--skip-git-repo-check',
      '--json',
      '--ephemeral',
      '--dangerously-bypass-approvals-and-sandbox',
      '-m',
      job.model,
      '-',
    ];
  }
  // Check the original grants after all asynchronous scratch and CLI setup.
  // Never await another operation between admission and handing off the environment.
  signal.throwIfAborted();
  if (followUp && !(await followUp.admit())) return followUp.previous;
  signal.throwIfAborted();
  if (recheck) await recheck();
  signal.throwIfAborted();
  await runChild(session, args, env, signal, job.prompt, claude);
  return { kind: 'result', reason: 'cli-completed' };
}

// Both phases use the same Landlock sandbox, process reaper and cancellation path.
// Ignore setup output, including anything echoed by shell tracing.
async function runChild(
  session: Session,
  args: string[],
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  input?: string,
  claude?: boolean,
) {
  const setup = claude === undefined;
  const child = spawn(helper, [String(session.uid), ...args], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let pendingStop = false;
  let count = '';
  child.stderr.setEncoding('utf8').on('data', (value: string) => {
    count += value;
    if (pendingStop && count.includes('ready\n')) child.kill('SIGTERM');
  });
  const stopped = once(child, 'close');
  const stop = () => {
    pendingStop = true;
    if (count.includes('ready\n')) child.kill('SIGTERM');
  };
  signal.addEventListener('abort', stop, { once: true });
  let completed = false;
  let invalid = false;
  let fragment = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (data: string) => {
    if (setup || invalid) return;
    const lines = (fragment + data).split('\n');
    fragment = lines.pop()!;
    try {
      if (fragment.length > 16 * 1024 * 1024) throw new Error('event-limit');
      for (const line of lines) {
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        if (
          claude
            ? event.type === 'result'
            : event.type === 'turn.completed' || event.type === 'turn.failed'
        )
          completed = claude ? event.is_error === false : event.type === 'turn.completed';
      }
    } catch {
      invalid = true;
      stop();
    }
  });
  child.stdin.on('error', () => {
    invalid = true;
    stop();
  });
  child.stdin.end(input === undefined ? undefined : input + '\n');
  try {
    const [code] = await stopped;
    const receipt = /(?:^|\n)reaped=([1-9][0-9]{0,9})\n$/.exec(count);
    if (!receipt) throw new RunFailure('unconfirmed-cleanup');
    session.reapedCount += Number(receipt[1]);
    if (code === 78) throw new RunFailure('isolation-unavailable');
    if (code !== 0 && code !== 2) throw new RunFailure('unconfirmed-cleanup');
    // The supervisor records Bash's exit before reaping descendants. A stop
    // during reaping must preserve that result, including a successful exit.
    const failed = code !== 0 || invalid;
    if (setup && failed) throw new RunFailure('setup-failed');
    signal.throwIfAborted();
    if (!setup && (failed || fragment.trim() || !completed)) throw new RunFailure('cli-failed');
  } finally {
    signal.removeEventListener('abort', stop);
  }
}
