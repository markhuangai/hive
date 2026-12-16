import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';

const [server, runner, network, certificate] = process.argv.slice(2);
assert.ok(server && runner && network && certificate, 'Run through tests/self-host/local.mjs');
const project = 'boot-' + randomUUID();
const dir = mkdtempSync(join(tmpdir(), project));
const hive = 'hive-server';
const worker = 'hive-runner';
const user = '10001:10001';
const config = '/etc/hive/config.yaml';
const origin = 'http://127.0.0.1:4183';
const hidden = [];
function run(program, args, input, expected = 0) {
  const result = spawnSync(program, args, {
    input,
    encoding: 'utf8',
    timeout: 180000,
    maxBuffer: 8388608,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, expected, program + ' ' + args[0] + ' failed');
  return result.stdout.trim();
}
const base = [
  'compose',
  '--env-file',
  '/dev/null',
  '-p',
  project,
  '-f',
  join(dir, 'docker-compose.yml'),
  '-f',
  join(dir, 'test.yaml'),
];
const compose = (...args) => run('docker', [...base, ...args]);
const exec = (...args) => compose('exec', '-T', '-u', user, hive, ...args);
const fixture = (script) =>
  run('docker', [
    'run',
    '--rm',
    '--network',
    'none',
    '--user',
    '0',
    '-v',
    join(dir, 'data') + ':/fixture',
    '--entrypoint',
    'sh',
    server,
    '-ec',
    script,
  ]);
function collect(lines) {
  assert.ok(!hidden.some((value) => lines.includes(value)), 'private data in diagnostics');
  const capture = join(dir, randomUUID());
  run('python3', ['scripts/collect-logs.py', capture], lines + '\n');
  const result = spawnSync('python3', ['scripts/collect-logs.py', '--read', capture], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 0);
  const { instances } = JSON.parse(result.stderr);
  assert.ok(Object.keys(instances).length);
  for (const { gaps, truncated } of Object.values(instances)) {
    assert.deepEqual(gaps, []);
    assert.equal(truncated, false);
  }
  return result.stdout.trim().split('\n').map(JSON.parse);
}
function refused(reason, ...args) {
  const result = spawnSync('docker', [...base, 'run', '--rm', '--no-deps', '-T', ...args], {
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.equal(result.status, 1, 'expected startup refusal');
  const records = collect(
    (result.stdout + '\n' + result.stderr)
      .split('\n')
      .filter((l) => l.startsWith('{'))
      .join('\n'),
  );
  assert.ok(
    records.some(
      (e) =>
        e.level === 'ERROR' &&
        e.outcome !== 'ready' &&
        ['container.prepare', 'runner.status'].includes(e.event) &&
        reason.test(e.reason) &&
        e.instanceId &&
        e.elapsedMs >= 0 &&
        (e.operationId || e.runnerCapacity === 0),
    ),
    String(reason),
  );
  assert.ok(!records.some((e) => e.event === 'startup' && e.outcome === 'ready'));
}

let port, cookie;
function api(path, body) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path: '/api/' + path,
        method: body ? 'POST' : 'GET',
        headers: {
          host: '127.0.0.1:4183',
          origin,
          'content-type': 'application/json',
          ...(cookie ? { cookie } : {}),
          ...(body?.operationId ? { 'x-operation-id': body.operationId } : {}),
        },
      },
      async (res) => {
        try {
          assert.equal(res.statusCode, 200, path);
          if (res.headers['set-cookie']) cookie = res.headers['set-cookie'][0].split(';')[0];
          let raw = '';
          for await (const chunk of res) raw += chunk;
          resolve(JSON.parse(raw));
        } catch (error) {
          reject(error);
        }
      },
    );
    req.on('error', reject);
    req.end(body && JSON.stringify(body));
  });
}

async function start() {
  compose('up', '-d', '--wait', '--wait-timeout', '60');
  port = compose('port', hive, '4183').split(':').at(-1);
  const password = exec('awk', '/^  secret:/ {print $2; exit}', config).replace(/^['"]|['"]$/g, '');
  assert.ok(/^[A-Za-z0-9_-]{43}$/.test(password));
  const identity = exec('cat', '/run/workers/identity');
  assert.ok(identity.length === 43);
  if (hidden.length) assert.ok(password === hidden[0] && identity === hidden[1]);
  else hidden.push(password, identity);
  cookie = undefined;
  const { ownerId } = await api('sign-in', { password });
  assert.ok(ownerId);
  for (let n = 0; n < 240; n++) {
    const { runners } = await api('runners');
    if (runners.length === 1 && runners[0].available) return { ownerId, runnerId: runners[0].id };
    await wait(500);
  }
  throw new Error('Local Claude offline');
}

try {
  copyFileSync('docker-compose.yml', join(dir, 'docker-compose.yml'));
  copyFileSync(certificate, join(dir, 'download.pem'));
  writeFileSync(
    join(dir, 'test.yaml'),
    `services:
  hive-server:
    image: ${server}
    pull_policy: never
    ports: !override ["127.0.0.1::4183"]
  hive-runner:
    image: ${runner}
    pull_policy: never
    environment: { CURL_CA_BUNDLE: /download.pem }
    volumes: ["./download.pem:/download.pem:ro"]
networks:
  default: { external: true, name: ${network} }
`,
  );
  const rendered = JSON.parse(compose('config', '--format', 'json'));
  for (const [service, paths] of [
    [hive, ['company', 'config', 'workers']],
    [worker, ['cli', 'workers']],
  ]) {
    const mounts = rendered.services[service].volumes;
    for (const path of paths) assert.ok(mounts.some((m) => m.source === join(dir, 'data', path)));
  }
  const first = await start();
  assert.equal(
    exec('stat', '-c', '%u:%g:%a', '/data', '/etc/hive', '/run/workers', config),
    [700, 700, 700, 600].map((mode) => user + ':' + mode).join('\n'),
  );
  const statuses = exec('sh', '-ec', 'cat /proc/1/task/*/status');
  for (const field of ['Uid', 'Gid', 'CapEff', 'CapPrm', 'NoNewPrivs']) {
    const values = statuses.split('\n').filter((l) => l.startsWith(field + ':'));
    assert.ok(
      values.length > 1 &&
        values.every((l) =>
          l
            .split(/\s+/)
            .slice(1)
            .every(
              (v) =>
                Number(v) === (field.startsWith('Cap') ? 0 : field === 'NoNewPrivs' ? 1 : 10001),
            ),
        ),
      field,
    );
  }
  const { organization } = await api('company', {
    operationId: randomUUID(),
    companyName: 'Northstar Studio',
    rootManagerName: 'Rowan',
  });
  const { ticket } = await api('tickets', {
    operationId: randomUUID(),
    body: 'Persist this ticket.',
  });
  refused(/stop-hive-before-recovery/, hive);
  refused(/conflicting-portable-configuration/, '-e', 'HIVE_WORKER_SOCKET=/conflict', worker);
  const logs = () => collect(compose('logs', '--no-log-prefix', '--no-color', hive, worker));
  const events = logs();
  const prep = events.find((e) => e.event === 'container.prepare' && e.decision === 'created');
  assert.ok(
    prep?.operationId &&
      prep.level === 'INFO' &&
      prep.committed &&
      events.some(
        (e) => e.event === 'startup' && e.outcome === 'ready' && e.operationId === prep.operationId,
      ),
  );
  const cache = () => fixture('stat -c %i /fixture/cli/2.1.347/claude');
  const inode = cache();
  compose('down');
  assert.deepEqual(await start(), first);
  assert.equal(cache(), inode);
  assert.equal(
    (await api('organization')).snapshot.organization.rootAgentId,
    organization.rootAgentId,
  );
  assert.deepEqual((await api('tickets/NS-1')).ticket, ticket);
  assert.ok(logs().some((e) => e.event === 'container.prepare' && e.decision === 'reused'));
  compose('down');
  const helper = ['run', '--rm', '-T', '--no-deps'];
  compose(...helper, hive, 'check-config', '--config', config);
  fixture('mkdir -m 700 /fixture/archive && chown 10001:10001 /fixture/archive');
  const archive = join(dir, 'data/archive') + ':/snapshots';
  const snapshot = JSON.parse(
    compose(
      ...helper,
      '-v',
      archive,
      hive,
      '--config',
      config,
      'backup',
      '--output',
      '/snapshots/company',
    ),
  );
  assert.match(snapshot.manifestSha256, /^[a-f0-9]{64}$/);
  const readOnly = join(dir, 'read-only.yaml');
  writeFileSync(readOnly, 'services:\n  hive-server:\n    volumes: ["./data/config:/etc/hive:ro"]\n');
  base.push('-f', readOnly);
  try {
    const mounts = JSON.parse(compose('config', '--format', 'json')).services[hive].volumes;
    assert.ok(mounts.some((mount) => mount.target === '/etc/hive' && mount.read_only));
    refused(/read-only-directory/, hive);
  } finally {
    base.splice(-2);
  }
  fixture('cd /fixture/config && mv config.yaml ../saved');
  refused(/missing-config-with-existing-state/, hive);
  refused(/config-unreadable/, hive, 'check-config', '--config', config);
  fixture('cd /fixture/config && test ! -e config.yaml && ln -s ../saved config.yaml');
  refused(/single-link/, hive);
  fixture(
    "cd /fixture/config && unlink config.yaml && printf 'broken: [' > config.yaml && chown 10001:10001 config.yaml && chmod 600 config.yaml",
  );
  refused(/invalid-yaml/, hive);
  fixture('cd /fixture/config && mv ../saved config.yaml && chmod 755 /fixture/workers');
  refused(/0700/, hive);
  fixture(
    "chmod 700 /fixture/workers && sed -i 's/level: info/level: error/' /fixture/config/config.yaml && chown 10001:10001 /fixture/config/config.yaml",
  );
  compose('up', '-d', '--wait', '--wait-timeout', '60', hive);
  assert.ok(!compose('logs', '--no-log-prefix', hive).includes('container.prepare'));
  compose('down');
  fixture('cd /fixture && mv company previous && mkdir company');
  refused(/missing-database-with-existing-state/, hive);
  fixture('cd /fixture && mv workers previous-workers && mkdir workers');
  compose('up', '-d', '--wait', '--wait-timeout', '60', hive);
  assert.ok(exec('cat', config).includes(hidden[0]));
  assert.ok(!compose('logs', '--no-log-prefix', hive).includes('container.prepare'));
  compose('down');
  fixture('cd /fixture && mv company seeded && mkdir -m 700 company && chown 10001:10001 company');
  compose(
    ...helper,
    '-v',
    archive + ':ro',
    hive,
    '--config',
    config,
    'restore',
    '--input',
    '/snapshots/company',
    '--manifest-sha256',
    snapshot.manifestSha256,
  );
  const next = randomUUID();
  run(
    'docker',
    [
      ...base,
      ...helper,
      '--user',
      user,
      '--entrypoint',
      'sh',
      hive,
      '-ec',
      'cat > /etc/hive/config.yaml',
    ],
    'portal:\n  secret: "' + next + '"\nproviders: []\n',
  );
  run('docker', [...base, ...helper, hive, '--config', config, 'recover-owner'], next + '\n');
  console.log('Fresh Hive boot, isolated runner, recreation and startup refusals passed');
} finally {
  compose('down');
  fixture('chown -R ' + process.getuid() + ':' + process.getgid() + ' /fixture');
  rmSync(dir, { recursive: true });
}
