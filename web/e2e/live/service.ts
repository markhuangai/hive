import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { test as base, expect } from '@playwright/test';

async function finish(child: ChildProcess, signal?: NodeJS.Signals) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit', { signal: AbortSignal.timeout(10_000) });
  if (signal) child.kill(signal);
  try {
    await exited;
  } catch (error) {
    child.kill('SIGKILL');
    throw error;
  }
}

export class LiveService {
  readonly binary = resolve('../server/target/release/hive');
  url = '';
  child: ChildProcess | null = null;
  collector: ChildProcess | null = null;
  constructor(readonly directory: string) {}

  async start() {
    this.collector = spawn(
      'python3',
      [resolve('../scripts/collect-logs.py'), join(this.directory, 'logs')],
      { stdio: ['pipe', 'ignore', 'pipe'] },
    );
    let collectorError = '';
    this.collector.stderr?.on('data', (value: Buffer) => {
      collectorError += value.toString();
    });
    this.child = spawn(
      this.binary,
      [
        'serve',
        '--data-dir',
        this.directory,
        '--listen',
        this.url ? new URL(this.url).host : '127.0.0.1:0',
      ],
      { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, HIVE_LOG: 'info' } },
    );
    if (!this.child.stderr || !this.collector.stdin) throw new Error('Missing diagnostic pipes');
    this.child.stderr.pipe(this.collector.stdin);
    let lines = '';
    const ready = new Promise<void>((accept, reject) => {
      this.child?.once('error', reject);
      this.child?.once('exit', () => {
        reject(new Error('Hive exited before readiness'));
      });
      this.child?.stderr?.on('data', (value: Buffer) => {
        lines += value.toString();
        let end: number;
        while ((end = lines.indexOf('\n')) >= 0) {
          const line = lines.slice(0, end);
          lines = lines.slice(end + 1);
          let parsed: { event?: string; address?: string };
          try {
            parsed = JSON.parse(line) as typeof parsed;
          } catch {
            reject(new Error('Hive startup output was not valid diagnostic JSON'));
            return;
          }
          if (parsed.event === 'listening' && parsed.address) {
            this.url = `http://${parsed.address}`;
            accept();
          }
        }
      });
    });
    await Promise.race([
      ready,
      new Promise<never>((_, reject) => {
        const timer = setTimeout(() => {
          reject(new Error('Hive readiness timed out'));
        }, 10_000);
        timer.unref();
      }),
    ]);
    if (collectorError) throw new Error('Diagnostic collector failed');
  }

  code(seconds = 600) {
    return execFileSync(
      this.binary,
      ['enroll-code', '--data-dir', this.directory, '--valid-seconds', String(seconds)],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
  }

  async stop() {
    const child = this.child;
    const collector = this.collector;
    const stopped = await Promise.allSettled([
      ...(child ? [finish(child, 'SIGTERM')] : []),
      ...(collector ? [finish(collector)] : []),
    ]);
    this.child = null;
    this.collector = null;
    for (const result of stopped) if (result.status === 'rejected') throw result.reason;
    if ((child && child.exitCode !== 0) || (collector && collector.exitCode !== 0))
      throw new Error('Hive or diagnostic collector did not complete successfully');
  }

  async logs() {
    return readFile(join(this.directory, 'logs', 'service.jsonl'), 'utf8');
  }
}

export const test = base.extend<{ live: LiveService }>({
  live: async ({ browserName }, runFixture, info) => {
    if (browserName !== 'chromium') throw new Error('Live acceptance requires Chromium');
    const live = new LiveService(await mkdtemp(join(tmpdir(), 'hive-owner-access-')));
    try {
      await live.start();
      await runFixture(live);
    } finally {
      let stopped = false;
      try {
        await live.stop();
        stopped = true;
      } finally {
        if (!stopped || info.status !== info.expectedStatus) {
          for (const file of await readdir(join(live.directory, 'logs'))) {
            if (/^service\.jsonl(?:\.[1-3])?$/.test(file)) {
              await info.attach('service-log', {
                path: join(live.directory, 'logs', file),
                contentType: 'application/jsonl',
              });
            }
          }
        }
      }
    }
  },
});
export { expect };
