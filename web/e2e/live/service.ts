import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { test as base, expect } from '@playwright/test';
import {
  capturedLogs,
  monitorProcess,
  stopProcesses,
  waitForService,
  type MonitoredProcess,
} from './process';

export class LiveService {
  readonly binary = resolve('../server/target/release/hive');
  url = '';
  child: ChildProcess | null = null;
  collector: ChildProcess | null = null;
  private serviceProcess: MonitoredProcess | null = null;
  private collectorProcess: MonitoredProcess | null = null;
  constructor(
    readonly directory: string,
    readonly config?: string,
  ) {}

  private environment: NodeJS.ProcessEnv = {};
  async start(environment = this.environment) {
    this.environment = environment;
    this.collector = spawn(
      'python3',
      [resolve('../scripts/collect-logs.py'), join(this.directory, 'logs')],
      { stdio: ['pipe', 'ignore', 'pipe'] },
    );
    this.collectorProcess = monitorProcess(this.collector, 'Diagnostic collector');
    this.collector.stderr?.resume();
    this.child = spawn(
      this.binary,
      [
        'serve',
        ...(this.config ? ['--config', this.config] : []),
        '--data-dir',
        this.directory,
        '--listen',
        this.url ? new URL(this.url).host : '127.0.0.1:0',
      ],
      {
        stdio: ['ignore', 'ignore', 'pipe'],
        env: { ...process.env, ...environment, HIVE_LOG: 'info' },
      },
    );
    this.serviceProcess = monitorProcess(this.child, 'Hive service');
    if (!this.child.stderr || !this.collector.stdin) throw new Error('Missing diagnostic pipes');
    const ready = waitForService(this.serviceProcess, this.collectorProcess);
    this.child.stderr.pipe(this.collector.stdin);
    this.url = await ready;
  }

  code(seconds = 600) {
    return execFileSync(
      this.binary,
      ['enroll-code', '--data-dir', this.directory, '--valid-seconds', String(seconds)],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
  }

  async stop() {
    const stopped = await stopProcesses(this.serviceProcess, this.collectorProcess);
    this.child = null;
    this.collector = null;
    this.serviceProcess = null;
    this.collectorProcess = null;
    const failures = stopped.flatMap((result) =>
      result.status === 'rejected' ? [result.reason as unknown] : [],
    );
    if (failures.length)
      throw new AggregateError(
        failures,
        'Hive or diagnostic collector did not complete successfully',
      );
  }

  async logs() {
    return readFile(join(this.directory, 'logs', 'service.jsonl'), 'utf8');
  }
}

export const test = base.extend<{ live: LiveService }>({
  live: async ({ browserName }, runFixture, info) => {
    if (browserName !== 'chromium') throw new Error('Live acceptance requires Chromium');
    const live = new LiveService(await mkdtemp(join(tmpdir(), 'hive-owner-access-')));
    let primary: Error | undefined;
    try {
      await live.start();
      await runFixture(live);
    } catch (error) {
      primary = error instanceof Error ? error : new Error('Live fixture failed', { cause: error });
    }
    const failures: unknown[] = [];
    try {
      await live.stop();
    } catch (error) {
      failures.push(error);
    }
    if (primary || failures.length || info.status !== info.expectedStatus) {
      try {
        for (const file of await capturedLogs(
          join(live.directory, 'logs'),
          resolve('../scripts/collect-logs.py'),
        )) {
          await info.attach('service-log', {
            path: join(live.directory, 'logs', file),
            contentType: 'application/jsonl',
          });
        }
      } catch (error) {
        failures.push(error);
      }
    }
    if (primary) {
      for (const failure of failures) console.error('Live fixture cleanup failed:', failure);
      throw primary;
    }
    if (failures.length) throw new AggregateError(failures, 'Live fixture cleanup failed');
  },
});
export { expect };
