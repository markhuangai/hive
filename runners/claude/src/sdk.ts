import {
  query,
  type SDKResultMessage,
  type Query,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, chown, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { log, RunFailure, type Result, type Start } from './contract.ts';
import { gateway, exactTools } from './gateway.ts';
import type { Vault } from './vault.ts';

async function ready(session: Query, job: Start, signal: AbortSignal) {
  const initial = await session.initializationResult();
  if (initial.mcp_servers_applied !== true) throw new RunFailure('mcp-unavailable');
  while (!signal.aborted) {
    const servers = await session.mcpServerStatus();
    const hive = servers[0];
    if (servers.length > 1 || (hive && hive.name !== 'hive'))
      throw new RunFailure('mcp-unexpected-server');
    if (hive?.status === 'connected') {
      const tools = hive.tools?.map((tool) => tool.name.replace(/^mcp__hive__/, '')) ?? [];
      if (!exactTools(tools, job.tools)) throw new RunFailure('mcp-unexpected-tools');
      return;
    }
    if (hive && hive.status !== 'pending') throw new RunFailure('mcp-unavailable');
    await delay(75, undefined, { signal });
  }
  throw new RunFailure('mcp-unavailable');
}

async function reap(child: ChildProcess) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  child.kill('SIGTERM');
  const hardStop = setTimeout(() => child.kill('SIGKILL'), 1500);
  await exited;
  clearTimeout(hardStop);
}

function receipt(message: SDKResultMessage): Result {
  const usage = Object.values(message.modelUsage).reduce(
    (sum, item) => ({
      inputTokens: sum.inputTokens + item.inputTokens,
      outputTokens: sum.outputTokens + item.outputTokens,
      costUsd: sum.costUsd,
    }),
    { inputTokens: 0, outputTokens: 0, costUsd: message.total_cost_usd },
  );
  const subtype = message.subtype;
  if (message.stop_reason === 'refusal')
    return { kind: 'failure', reason: 'refusal', subtype, usage };
  if (message.is_error || subtype !== 'success')
    return {
      kind: 'failure',
      reason: subtype === 'success' ? 'sdk-error' : subtype,
      subtype,
      usage,
    };
  return { kind: 'result', reason: 'sdk-completed', subtype, usage };
}

async function outcome(session: Query): Promise<Result> {
  for await (const message of session) {
    if (message.type === 'result') return receipt(message);
  }
  throw new RunFailure('sdk-no-result');
}

export async function execute(
  socket: string,
  job: Start,
  vault: Vault | undefined,
  controller: AbortController,
): Promise<Result> {
  const { signal } = controller;
  const work = await mkdtemp(join(tmpdir(), 'hive-claude-'));
  const privileged = process.getuid?.() === 0;
  const gate = Promise.withResolvers<boolean>();
  async function* prompt(): AsyncGenerator<SDKUserMessage> {
    if (await gate.promise)
      yield {
        type: 'user',
        parent_tool_use_id: null,
        message: { role: 'user', content: job.prompt },
      };
  }
  let child: ChildProcess | undefined;
  let session: Query | undefined;
  let bridge: Awaited<ReturnType<typeof gateway>> | undefined;
  let timer: NodeJS.Timeout | undefined;
  const cancelled = Promise.withResolvers<never>();
  const onAbort = () => cancelled.reject(new RunFailure('cancelled'));
  try {
    if (privileged) await chown(work, 10002, 10002);
    bridge = await gateway(socket, job, vault, signal);
    signal.throwIfAborted();
    if (job.provider === 'openai') {
      const { runOpenAI } = await import('./openai.ts');
      return await runOpenAI(job, bridge, signal);
    }
    if (job.effort === 'none' || job.effort === 'minimal')
      throw new RunFailure('unexpected-effort');
    const tools = new Set(job.tools.map((name) => 'mcp__hive__' + name));
    const env = {
      PATH: '/usr/local/bin:/usr/bin:/bin',
      HOME: work,
      TMPDIR: work,
      ANTHROPIC_BASE_URL: bridge.url,
      ANTHROPIC_API_KEY: bridge.apiKey,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: '1',
      CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: '1',
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
      ENABLE_TOOL_SEARCH: 'false',
      DISABLE_AUTOUPDATER: '1',
      ...(job.effort === null ? { CLAUDE_CODE_EFFORT_LEVEL: 'auto' } : {}),
    };
    timer = setTimeout(() => controller.abort('mcp-unavailable'), 8000);
    session = query({
      prompt: prompt(),
      options: {
        abortController: controller,
        cwd: work,
        env,
        tools: [],
        settingSources: [],
        strictMcpConfig: true,
        persistSession: false,
        permissionMode: 'default',
        mcpServersDelivery: 'initialize',
        mcpServers: {
          hive: {
            type: 'http',
            url: bridge.url + '/mcp',
            headers: { Authorization: 'Bearer ' + bridge.mcpToken },
            alwaysLoad: true,
          },
        },
        canUseTool: async (name, input) => {
          const tool = name.replace(/^mcp__hive__/, '');
          const allowed = tools.has(name) && bridge?.authorize(tool, input);
          log(
            allowed ? 'info' : 'warn',
            'runner.permission',
            { tool: tools.has(name) ? tool : 'unknown', outcome: allowed ? 'allowed' : 'denied' },
            job,
          );
          return allowed
            ? { behavior: 'allow' }
            : { behavior: 'deny', message: 'Only assigned Hive tools are available.' };
        },
        model: job.model,
        ...(job.effort !== null ? { effort: job.effort } : {}),
        maxTurns: job.maxTurns,
        maxBudgetUsd: job.budget,
        spawnClaudeCodeProcess(opts) {
          const proc = spawn(opts.command, opts.args, {
            cwd: work,
            env: opts.env,
            signal: opts.signal,
            ...(privileged ? { uid: 10002, gid: 10002 } : {}),
            stdio: ['pipe', 'pipe', 'ignore'],
          });
          child = proc;
          return proc;
        },
      },
    });
    // A stuck SDK initialization or event iterator must not postpone worker termination.
    signal.throwIfAborted();
    signal.addEventListener('abort', onAbort, { once: true });
    await Promise.race([ready(session, job, signal), cancelled.promise]);
    clearTimeout(timer);
    log('info', 'runner.mcp', { outcome: 'ready', activeCount: tools.size }, job);
    gate.resolve(true);
    const result = await Promise.race([outcome(session), cancelled.promise]);
    const failure = bridge.failure();
    return failure ? { ...result, kind: 'failure', reason: failure } : result;
  } catch (error) {
    if (error instanceof RunFailure) throw error;
    throw new RunFailure(bridge?.failure() ?? 'sdk-process-failed');
  } finally {
    signal.removeEventListener('abort', onAbort);
    clearTimeout(timer);
    gate.resolve(false);
    try {
      session?.close();
    } finally {
      bridge?.close();
      if (child) await reap(child);
      await rm(work, { recursive: true, force: true });
    }
  }
}
