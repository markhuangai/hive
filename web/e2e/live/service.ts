import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { test as base, expect } from '@playwright/test';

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
      { stdio: ['ignore', 'ignore', 'pipe'] },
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
          const parsed = JSON.parse(line) as { event?: string; address?: string };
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
    if (child && child.exitCode === null) {
      const exited = new Promise<void>((accept) => {
        child.once('exit', () => {
          accept();
        });
      });
      child.kill('SIGTERM');
      await exited;
    }
    this.child = null;
    const collector = this.collector;
    if (collector && collector.exitCode === null)
      await new Promise<void>((accept) => {
        collector.once('exit', () => {
          accept();
        });
      });
    if (collector && collector.exitCode !== 0)
      throw new Error('Diagnostic collector did not complete');
    this.collector = null;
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
      await live.stop();
      if (info.status !== info.expectedStatus) {
        await info.attach('service-log', {
          body: await live.logs(),
          contentType: 'application/jsonl',
        });
      }
    }
  },
});
export { expect };
