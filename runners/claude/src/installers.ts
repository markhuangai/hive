import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { log, RunFailure, type Start } from './contract.ts';

const id = z.enum(['git', 'gh']);
const catalog = z.array(
  z.strictObject({
    id,
    version: z.string().regex(/^[0-9][0-9a-z.+-]+$/),
    platform: z.literal('linux-x64'),
    dependencies: z.array(id),
    source: z.url({ protocol: /^https$/ }),
    sha256: z.hash('sha256'),
    installedSha256: z.hash('sha256'),
    script: z.literal('debian.sh'),
    check: z.string().min(1),
  }),
);
type Entry = z.infer<typeof catalog>[number];

async function install(entry: Entry, signal: AbortSignal) {
  signal.throwIfAborted();
  const child = spawn(
    '/bin/bash',
    [
      '/opt/hive/installers/' + entry.script,
      entry.id,
      entry.version,
      entry.source,
      entry.sha256,
      entry.installedSha256,
      entry.check,
    ],
    {
      // Exclude enrollment, callback, CLI and attempt credentials.
      env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent' },
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  );
  let outcome = '';
  child.stdout.setEncoding('utf8').on('data', (s: string) => {
    outcome += s;
  });
  const stop = () => {
    if (child.pid && child.exitCode === null && !child.signalCode) {
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill();
      }
    }
  };
  signal.addEventListener('abort', stop, { once: true });
  try {
    const [code] = await once(child, 'close');
    signal.throwIfAborted();
    if (code === 69) throw new RunFailure('installer-download-failed');
    if (code !== 0 || !/^(installed|reused)\n$/.test(outcome))
      throw new RunFailure('installer-integrity-failed');
    return outcome.trim();
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

export async function installTools(job: Start, signal: AbortSignal) {
  const selected = new Map<Entry['id'], string>();
  if (!job.installers?.length) return selected;
  if (!job.direct || process.platform !== 'linux' || process.arch !== 'x64')
    throw new RunFailure('unsupported-installer');
  const entries = catalog.parse(
    JSON.parse(await readFile('/opt/hive/installers/catalog.json', 'utf8')),
  );
  const pending = new Set<Entry['id']>();
  async function ensure(id: Entry['id']) {
    if (selected.has(id)) return;
    const entry = entries.find((item) => item.id === id);
    if (!entry || pending.has(id)) throw new RunFailure('invalid-installer');
    pending.add(id);
    for (const dependency of entry.dependencies) await ensure(dependency);
    const started = performance.now();
    const fields = { installer: id, version: entry.version };
    log('info', 'runner.install', { ...fields, outcome: 'started' }, job);
    try {
      const outcome = await install(entry, signal);
      selected.set(id, id + '-' + entry.version);
      log(
        'info',
        'runner.install',
        { ...fields, outcome, durationMs: Math.round(performance.now() - started) },
        job,
      );
    } catch (error) {
      const reason = error instanceof RunFailure ? error.message : 'installer-interrupted';
      log(
        'error',
        'runner.install',
        {
          ...fields,
          reason,
          outcome: 'failed',
          durationMs: Math.round(performance.now() - started),
        },
        job,
      );
      throw error;
    }
  }
  for (const id of job.installers) await ensure(id);
  return selected;
}
