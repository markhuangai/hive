import { isUtf8 } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { request, type IncomingMessage } from 'node:http';
import { request as secureRequest } from 'node:https';
import { RequestFilteringHttpAgent, RequestFilteringHttpsAgent } from 'request-filtering-agent';
import { z } from 'zod';
import { log, RunFailure, type Start } from './contract.ts';
import { hive } from './hive.ts';
import { parse, read } from './http.ts';
import {
  argv,
  MAX_FILE,
  MAX_OUTPUT,
  permitted,
  toolPolicy,
  workspaceResult,
  type Task,
  type ToolPolicy,
  type Work,
} from './tool-policy.ts';

const capabilities = z.strictObject({ files: z.boolean(), shell: z.boolean() });
const admission = z.strictObject({
  decision: z.enum(['allow', 'deny']),
  reason: z.enum([
    'authorized',
    'files-denied',
    'path-escape',
    'web-denied',
    'host-not-allowed',
    'invalid-url',
    'command-denied',
    'not-assigned',
  ]),
  policy: toolPolicy,
});
const receipt = z.strictObject({ outcome: z.enum(['completed', 'denied', 'failed']) });
const filePath = z.strictObject({ path: z.string() });
const textFile = filePath.extend({ content: z.string() });
const web = z.strictObject({ url: z.string() });
type Call = Task | { tool: 'web_read'; url: string };
type Result = {
  reason: string;
  data?: Buffer;
  exitStatus?: number | undefined;
  hop?: number;
  addressClass?: 'public' | 'non-public' | 'invalid';
};

async function workspace(path: string, signal: AbortSignal, body?: object): Promise<unknown> {
  const socketPath = process.env.HIVE_TOOL_SOCKET;
  if (!socketPath) throw new RunFailure('workspace-unavailable');
  const res = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = request(
      { socketPath, path, method: body ? 'POST' : 'GET', agent: false, signal },
      resolve,
    );
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
  if (res.statusCode !== 200) {
    res.destroy();
    throw new RunFailure('workspace-unavailable');
  }
  return JSON.parse((await read(res, 12 * 1024 * 1024)).toString('utf8'));
}

let unavailable = false;
export async function workspaceCapabilities() {
  if (!process.env.HIVE_TOOL_SOCKET) return { files: false, shell: false };
  try {
    const status = capabilities.parse(await workspace('/status', AbortSignal.timeout(2000)));
    unavailable = false;
    return status;
  } catch {
    if (!unavailable) log('warn', 'runner.workspace', { reason: 'workspace-unavailable' });
    unavailable = true;
    return { files: false, shell: false };
  }
}

export async function releaseWorkspace(job: Start) {
  z.strictObject({ reason: z.literal('ok') }).parse(
    await workspace('/release', AbortSignal.timeout(15000), { id: job.attemptId }),
  );
}

function canRead(policy: ToolPolicy, url: URL) {
  return (
    policy.web === 'public_web' ||
    (policy.web === 'allowlist' && policy.hosts.includes(url.hostname))
  );
}

export async function readWeb(
  address: string,
  policy: ToolPolicy,
  signal: AbortSignal,
  assigned: ToolPolicy = policy,
): Promise<Result> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
  let url = URL.parse(address);
  for (let hop = 0; ; hop++) {
    if (
      !url ||
      url.href.length > 2048 ||
      !['https:', 'http:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      !url.hostname
    )
      return { reason: hop ? 'redirect-denied' : 'invalid-url', hop, addressClass: 'invalid' };
    if (!canRead(policy, url) || !canRead(assigned, url))
      return {
        reason: hop ? 'redirect-denied' : policy.web === 'off' ? 'web-denied' : 'host-not-allowed',
        hop,
      };
    if (hop > 3) return { reason: 'redirect-limit', hop };
    const secure = url.protocol === 'https:';
    const agent = secure
      ? new RequestFilteringHttpsAgent({ keepAlive: false })
      : new RequestFilteringHttpAgent({ keepAlive: false });
    try {
      // The filtering agent validates every address in the socket's own lookup, including literals.
      const target: URL = url;
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        const options = {
          agent,
          autoSelectFamily: true,
          signal: deadline,
          rejectUnauthorized: true,
        };
        const req = (secure ? secureRequest : request)(target, options, resolve);
        req.on('error', reject);
        req.end();
      });
      const status = response.statusCode ?? 0;
      if ([301, 302, 303, 307, 308].includes(status)) {
        response.destroy();
        const location = response.headers.location;
        url = location ? URL.parse(location, url) : null;
        if (secure && url?.protocol !== 'https:')
          return { reason: 'redirect-denied', hop: hop + 1, addressClass: 'invalid' };
        continue;
      }
      if (status < 200 || status >= 300) {
        response.destroy();
        return { reason: 'http-error', hop, addressClass: 'public' };
      }
      const data = await read(response, MAX_OUTPUT);
      return { reason: 'ok', data, hop, addressClass: 'public' };
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('DNS lookup '))
        return {
          reason: hop ? 'redirect-denied' : 'non-public-address',
          hop,
          addressClass: 'non-public',
        };
      if (error instanceof Error && error.message === 'body_limit')
        return { reason: 'size-limit', hop, addressClass: 'public' };
      return {
        reason: signal.aborted ? 'cancelled' : deadline.aborted ? 'timeout' : 'network-error',
        hop,
      };
    } finally {
      agent.destroy();
    }
  }
}

async function execute(
  job: Start,
  signal: AbortSignal,
  task: Call,
  policy: ToolPolicy,
): Promise<Result> {
  if (!job.tools.includes(task.tool)) return { reason: 'invalid-input' };
  if (task.tool === 'web_read') return readWeb(task.url, policy, signal, job.toolPolicy);
  if (task.tool === 'shell_run') {
    if (!permitted(policy, task) || !permitted(job.toolPolicy, task))
      return { reason: 'command-denied' };
  } else {
    if (
      [policy, job.toolPolicy].some(
        (p) => p.files === 'off' || (task.tool === 'file_write' && p.files !== 'read_write'),
      )
    )
      return { reason: 'files-denied' };
    if (task.tool === 'file_write' && Buffer.byteLength(task.data, 'base64') > MAX_FILE)
      return { reason: 'size-limit' };
  }
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
  try {
    const work: Work = { id: job.attemptId, seconds: job.seconds, policy, task };
    const { data, ...result } = workspaceResult.parse(await workspace('/run', deadline, work));
    return data === undefined ? result : { ...result, data: Buffer.from(data, 'base64') };
  } catch {
    return {
      reason: signal.aborted ? 'cancelled' : deadline.aborted ? 'timeout' : 'workspace-unavailable',
    };
  }
}

async function audited(
  socket: string,
  job: Start,
  signal: AbortSignal,
  task: Call,
  binary = false,
): Promise<Buffer> {
  const callId = randomUUID();
  const started = performance.now();
  const fields = { callId, tool: task.tool, workspaceId: job.attemptId };
  async function record(body: { stage: 'start' | 'result' }) {
    try {
      const response = await hive(
        socket,
        job.token,
        AbortSignal.any([signal, AbortSignal.timeout(5000)]),
        'POST',
        '/v1/tool',
        Buffer.from(JSON.stringify({ callId, ...body })),
      );
      if (response.statusCode === 200) {
        // Six intersecting command lists can exceed one MiB after JSON escaping.
        return await parse(response, body.stage === 'start' ? 2 * 1024 * 1024 : undefined);
      }
      response.destroy();
      if (body.stage === 'result') throw new RunFailure('tool-unconfirmed');
    } catch {
      log(
        'error',
        'runner.tool',
        { ...fields, outcome: 'uncertain', reason: 'tool-unconfirmed' },
        job,
      );
      throw new RunFailure('tool-unconfirmed');
    }
    log('warn', 'runner.tool', { ...fields, outcome: 'denied', reason: 'tool-denied' }, job);
    throw new RunFailure('tool-denied');
  }
  const intent = task.tool === 'file_write' ? { tool: task.tool, path: task.path } : task;
  const { decision, reason, policy } = admission.parse(await record({ stage: 'start', ...intent }));
  if (decision === 'deny') {
    log('warn', 'runner.tool', { ...fields, decision, reason, outcome: 'denied' }, job);
    throw new RunFailure(reason);
  }
  const result = await execute(job, signal, task, policy);
  const data = result.data ?? Buffer.alloc(0);
  if (!binary && result.reason === 'ok') {
    if (data.length > MAX_OUTPUT) result.reason = 'size-limit';
    else if (!isUtf8(data) || data.includes(0)) result.reason = 'invalid-text';
  }
  const detail = {
    reason: result.reason,
    durationMs: Math.round(performance.now() - started),
    exitStatus: result.exitStatus,
    byteCount: task.tool === 'file_write' ? Buffer.byteLength(task.data, 'base64') : data.length,
    hop: result.hop ?? 0,
    addressClass: result.addressClass,
  };
  const { outcome } = receipt.parse(await record({ stage: 'result', ...detail }));
  log(
    outcome === 'completed' ? 'info' : outcome === 'denied' ? 'warn' : 'error',
    'runner.tool',
    { ...fields, ...detail, outcome, decision: outcome === 'denied' ? 'deny' : 'allow' },
    job,
  );
  if (result.reason !== 'ok' || outcome !== 'completed') throw new RunFailure(result.reason);
  return data;
}

export function readWorkspace(socket: string, job: Start, signal: AbortSignal, path: string) {
  return audited(socket, job, signal, { tool: 'file_read', path }, true);
}

export async function copyWorkspace(
  socket: string,
  job: Start,
  signal: AbortSignal,
  path: string,
  data: Buffer,
) {
  await audited(
    socket,
    job,
    signal,
    { tool: 'file_write', path, data: data.toString('base64'), fresh: true },
    true,
  );
}

function taskFor(tool: string, input: unknown): Call {
  switch (tool) {
    case 'file_read':
      return { tool, ...filePath.parse(input) };
    case 'file_write': {
      const { path, content } = textFile.parse(input);
      return { tool, path, data: Buffer.from(content).toString('base64'), fresh: false };
    }
    case 'shell_run':
      return { tool, ...argv.parse(input) };
    case 'web_read':
      return { tool, ...web.parse(input) };
    default:
      throw new RunFailure('unknown-tool');
  }
}

export function invalidToolInput() {
  return {
    isError: true,
    content: [{ type: 'text', text: 'invalid-input' }],
    structuredContent: { reason: 'invalid-input' },
  };
}

export async function runTool(
  socket: string,
  job: Start,
  signal: AbortSignal,
  name: string,
  input: unknown,
) {
  let task;
  try {
    task = taskFor(name, input);
  } catch (error) {
    if (error instanceof z.ZodError) return invalidToolInput();
    throw error;
  }
  const data = await audited(socket, job, signal, task);
  return {
    content: [
      { type: 'text', text: task.tool === 'file_write' ? 'File saved.' : data.toString('utf8') },
    ],
  };
}
