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
    readonly publicOrigin?: string,
  ) {}

  private environment: NodeJS.ProcessEnv = {};
  private raw: Buffer[] | undefined;
  private quiet = false;

  assertRawLogsExclude(markers: readonly string[]) {
    if (!this.raw || (!this.quiet && this.raw.length === 0))
      throw new Error('No raw Hive diagnostics captured');
    const bytes = Buffer.concat(this.raw);
    if (markers.some((marker) => bytes.includes(marker)))
      throw new Error('Sensitive data in raw Hive diagnostics');
  }

  async start(environment = this.environment, { debug = false, quiet = false } = {}) {
    if (quiet && !this.url) throw new Error('Quiet startup requires a previously bound URL');
    this.quiet = quiet;
    this.raw = debug ? [] : undefined;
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
        ...(this.publicOrigin ? ['--public-origin', this.publicOrigin] : []),
        '--data-dir',
        this.directory,
        '--listen',
        this.url ? new URL(this.url).host : '127.0.0.1:0',
      ],
      {
        stdio: ['ignore', 'ignore', 'pipe'],
        env: {
          ...process.env,
          ...environment,
          HIVE_LOG: quiet ? 'error' : debug ? 'debug' : 'info',
        },
      },
    );
    this.serviceProcess = monitorProcess(this.child, 'Hive service');
    if (!this.child.stderr || !this.collector.stdin) throw new Error('Missing diagnostic pipes');
    if (debug)
      this.child.stderr.on('data', (chunk: Buffer) => {
        this.raw?.push(chunk);
      });
    const ready = quiet ? null : waitForService(this.serviceProcess, this.collectorProcess);
    this.child.stderr.pipe(this.collector.stdin);
    if (ready) this.url = await ready;
    else {
      // At ERROR the server intentionally omits the listening event.
      await expect
        .poll(
          async () => {
            const reply = await fetch(this.url + '/api/session', {
              signal: AbortSignal.timeout(1000),
            }).catch(() => null);
            await reply?.body?.cancel();
            return reply?.status;
          },
          { timeout: 10000 },
        )
        .toBe(200);
    }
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

  async allCollectedLogs() {
    const dir = join(this.directory, 'logs');
    const files = await capturedLogs(dir, resolve('../scripts/collect-logs.py'));
    if (!files.length) throw new Error('No collected Hive diagnostics');
    return (await Promise.all(files.map((file) => readFile(join(dir, file), 'utf8')))).join('');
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
