import { execFileSync } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import type { ChildProcess } from 'node:child_process';

interface Exit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface MonitoredProcess {
  child: ChildProcess;
  closed: Promise<Exit>;
  failed: Promise<Error>;
  error: () => Error | null;
}

export function monitorProcess(child: ChildProcess, name: string): MonitoredProcess {
  let failure: Error | null = null;
  let report!: (error: Error) => void;
  const failed = new Promise<Error>((resolve) => {
    report = resolve;
  });
  const capture = (error: Error) => {
    if (failure) return;
    failure = new Error(`${name}: ${error.message}`, { cause: error });
    report(failure);
  };
  child.on('error', capture);
  child.stdin?.on('error', capture);
  child.stderr?.on('error', capture);
  const closed = new Promise<Exit>((resolve) => {
    child.once('close', (code, signal) => {
      resolve({ code, signal });
    });
  });
  return { child, closed, failed, error: () => failure };
}

export async function waitForService(
  service: MonitoredProcess,
  collector: MonitoredProcess,
): Promise<string> {
  const stderr = service.child.stderr;
  if (!stderr) throw new Error('Missing Hive diagnostic pipe');
  let buffer = '';
  let handleData: (chunk: Buffer) => void = () => {};
  const listening = new Promise<string>((resolve, reject) => {
    handleData = (chunk) => {
      buffer += chunk.toString();
      let end: number;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        try {
          const event: { event?: string; address?: string } = JSON.parse(line) as {
            event?: string;
            address?: string;
          };
          if (event.event === 'listening' && event.address) resolve(`http://${event.address}`);
        } catch {
          reject(new Error('Hive startup output was not valid diagnostic JSON'));
        }
      }
    };
    stderr.on('data', handleData);
  });
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error('Hive readiness timed out'));
    }, 10_000);
    timer.unref();
  });
  try {
    return await Promise.race([
      listening,
      timeout,
      service.failed.then((error): never => {
        throw error;
      }),
      collector.failed.then((error): never => {
        throw error;
      }),
      service.closed.then((): never => {
        throw new Error('Hive exited before readiness');
      }),
      collector.closed.then((): never => {
        throw new Error('Diagnostic collector exited before readiness');
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    stderr.off('data', handleData);
  }
}

async function finish(process: MonitoredProcess, signal?: NodeJS.Signals): Promise<void> {
  const child = process.child;
  if (!child.pid) throw process.error() ?? (await process.failed);
  if (signal && child.pid && child.exitCode === null && child.signalCode === null)
    child.kill(signal);
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error('Subprocess shutdown timed out'));
    }, 10_000);
    timer.unref();
  });
  try {
    const exit = await Promise.race([process.closed, timeout]);
    const error = process.error();
    if (error) throw error;
    if (exit.code !== 0 || exit.signal)
      throw new Error(`Subprocess exited with ${exit.signal ?? String(exit.code)}`);
  } catch (error) {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      const forced = await Promise.race([
        process.closed,
        new Promise<void>((resolve) => {
          setTimeout(resolve, 2_000).unref();
        }),
      ]);
      if (!forced) throw new Error('Forced subprocess exit was not confirmed', { cause: error });
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function stopProcesses(
  service: MonitoredProcess | null,
  collector: MonitoredProcess | null,
): Promise<PromiseSettledResult<void>[]> {
  const results: PromiseSettledResult<void>[] = [];
  if (service) results.push(...(await Promise.allSettled([finish(service, 'SIGTERM')])));
  if (collector) results.push(...(await Promise.allSettled([finish(collector)])));
  return results;
}

export async function capturedLogs(directory: string, collector: string) {
  const entries = await readdir(directory, { withFileTypes: true }).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
    throw error;
  });
  const files = entries.filter((entry) => /^service\.jsonl(?:\.[1-3])?$/.test(entry.name));
  if (!files.length) return [];
  if (files.some((entry) => !entry.isFile())) throw new Error('Invalid diagnostic file');
  try {
    execFileSync('python3', [collector, '--read', directory], { stdio: 'ignore', timeout: 5000 });
  } catch (cause) {
    throw new Error('Invalid diagnostic capture', { cause });
  }
  return files.map((entry) => entry.name);
}
