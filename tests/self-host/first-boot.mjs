import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID, randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import {
  readFileSync,
  mkdirSync,
  accessSync,
  constants,
  statSync,
  copyFileSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { request } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';

const [server, runner, network, certificate, endpoint, provider] = process.argv.slice(2);
assert.ok(server && runner && network && certificate && endpoint && provider,
  'Run through tests/self-host/local.mjs');
const project = 'boot-' + randomUUID();
const dir = mkdtempSync(join(tmpdir(), project));
const hive = 'hive-server';
const worker = 'hive-runner';
const uid = process.getuid();
const gid = process.getgid();
const user = uid + ':' + gid;
delete process.env.USER_UID;
delete process.env.USER_GID;
delete process.env.HIVE_CONFIG_DIR;
if (uid !== 1000 || gid !== 1000) {
  process.env.USER_UID = String(uid);
  process.env.USER_GID = String(gid);
}
const config = '/etc/hive/config.yaml';
const probe = createServer();
await new Promise((resolve, reject) => probe.once('error', reject).listen(0, '127.0.0.1', resolve));
const port = probe.address().port;
await new Promise((resolve) => probe.close(resolve));
const origin = 'http://127.0.0.1:' + port;
const hostConfig = join(dir, 'config/config.yaml');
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
    dir + ':/fixture',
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

let cookie, expectedPassword, firstIdentity;
function api(path, body) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path: '/api/' + path,
        method: body ? 'POST' : 'GET',
        headers: {
          host: '127.0.0.1:' + port,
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

async function pairedAttempt(agentId, runnerId) {
  const value = randomUUID();
  const encoded = Buffer.from(value + '\n').toString('base64');
  const setup = 'test "$(cat "$HOME/.ssh/check")" = "$CHECK_TOKEN"\necho "$CHECK_TOKEN"';
  hidden.push(value, encoded, 'cat "$HOME/.ssh/check"');
  const save = async (change) => api('registry', {
    operationId: randomUUID(),
    expectedRevision: (await api('registry')).revision,
    ...change,
  });
  await save({ action: 'secret', name: 'File', kind: 'file', value: encoded });
  await save({ action: 'secret', name: 'Value', kind: 'string', value });
  const { secrets } = await api('registry');
  await save({
    action: 'profile',
    profile: {
      agentId, setup, connections: [], installers: [],
      bindings: [
        { secretId: secrets.find((s) => s.name === 'File').id, target: '~/.ssh/check' },
        { secretId: secrets.find((s) => s.name === 'Value').id, target: 'CHECK_TOKEN' },
      ],
    },
  });
  const catalog = await api('providers');
  const id = catalog.configured[0].id;
  const model = 'claude-sonnet-4-6';
  const discovery = await api('providers/discover', { id, expectedRevision: catalog.revision });
  const update = await api('providers/file', {
    id, expectedRevision: discovery.revision, operationId: randomUUID(),
    protocol: 'messages', name: 'Private', baseUrl: endpoint + '/prefix', allowedModels: [model],
  });
  await api('providers', {
    operationId: randomUUID(), expectedRevision: update.revision,
    kind: 'direct', agentId, model, connectionId: id, enabled: true, seconds: 60, maxTurns: 2,
  });
  await api('tool-policy', {
    operationId: randomUUID(), expectedRevision: (await api('tool-policy')).revision,
    kind: 'approveRuntime', agentId, runnerId, harness: 'claude', mode: 'native_networked',
  });
  for (let n = 0; n < 180; n++) {
    const [attempt] = (await api('runtime')).attempts;
    if (attempt && !['starting', 'running', 'cancelling'].includes(attempt.status)) {
      assert.equal(attempt.status, 'completed', attempt.reason);
      const records = collect(compose('logs', '--no-log-prefix', '--no-color', worker));
      assert.equal(records.filter((e) => e.event === 'runner.setup' && e.outcome === 'ended').length, 1);
      // The attempt can commit before the worker has reaped its children.
      const deadline = performance.now() + 10_000;
      while (compose('exec', '-T', worker, 'ls', '-A', '/scratch') !== '') {
        if (performance.now() >= deadline) throw new Error('Worker scratch did not empty after completion');
        await wait(250);
      }
      console.log('Paired Claude used private setup bindings and cleaned scratch');
      return;
    }
    await wait(500);
  }
  throw new Error('Paired setup did not complete');
}

async function start() {
  compose('up', '-d', '--wait', '--wait-timeout', '60');
  assert.equal(compose('port', hive, '4183'), '127.0.0.1:' + port);
  const password = readFileSync(hostConfig, 'utf8').match(/^  secret: ['"]?([A-Za-z0-9_-]+)/m)?.[1];
  assert.ok(/^[A-Za-z0-9_-]{43}$/.test(password));
  const identity = readFileSync(join(dir, 'data/workers/identity'), 'utf8');
  assert.ok(identity.length === 43);
  if (expectedPassword) assert.ok(password === expectedPassword && identity === firstIdentity);
  else {
    expectedPassword = password;
    firstIdentity = identity;
    hidden.push(password, identity);
  }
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
  mkdirSync(join(dir, 'data'), { mode: 0o700 });
  copyFileSync('docker-compose.yml', join(dir, 'docker-compose.yml'));
  copyFileSync(certificate, join(dir, 'download.pem'));
  copyFileSync(join(provider, 'ca.pem'), join(dir, 'provider.pem'));
  writeFileSync(
    join(dir, 'test.yaml'),
    `services:
  hive-server:
    image: ${server}
    pull_policy: never
    ports: !override ["127.0.0.1:${port}:4183"]
    environment: { HIVE_COMPOSE_PORT: "${port}", SSL_CERT_FILE: /provider.pem }
    volumes: ["./provider.pem:/provider.pem:ro"]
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
    [hive, ['data/company', 'config', 'data/workers']],
    [worker, ['data/cli', 'data/tools', 'data/workers']],
  ]) {
    const mounts = rendered.services[service].volumes;
    for (const path of paths) assert.ok(mounts.some((m) => m.source === join(dir, path)));
  }
  assert.equal(rendered.services[hive].environment.USER_UID, String(uid));
  assert.equal(rendered.services[hive].environment.USER_GID, String(gid));
  for (const bad of ['USER_UID=0', 'USER_GID=20000', 'USER_UID=', 'USER_GID=4294967295']) {
    refused(/USER_[UG]ID/, '-e', bad, hive);
  }
  for (const role of ['data/company', 'config', 'data/workers'])
    assert.equal(statSync(join(dir, role)).uid, 0);
  compose('up', '-d', '--wait', '--wait-timeout', '60', hive);
  for (const file of ['data/company/hive.sqlite3', 'config/config.yaml', 'data/workers/identity']) {
    const path = join(dir, file);
    const parent = statSync(dirname(path));
    assert.equal(parent.uid, uid, file + ' directory must belong to the host operator');
    assert.equal(parent.gid, gid);
    accessSync(path, constants.R_OK | constants.W_OK);
  }
  const wrong = randomUUID();
  hidden.push(wrong);
  const badLogin = await fetch(origin + '/api/sign-in', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ password: wrong }),
  });
  assert.equal(badLogin.status, 401);
  assert.equal((await fetch(origin + '/assets/missing.js')).status, 404);
  assert.ok((await fetch(origin + '/')).ok);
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
                Number(v) ===
                (field.startsWith('Cap')
                  ? 0
                  : field === 'NoNewPrivs'
                    ? 1
                    : field === 'Uid'
                      ? uid
                      : gid),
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
  const before = statSync(hostConfig);
  const apiKey = readFileSync(join(provider, 'expected-key'), 'utf8');
  hidden.push(apiKey);
  const edit = {
    operationId: randomUUID(),
    expectedRevision: (await api('providers')).revision,
    protocol: 'messages',
    name: 'Private',
    baseUrl: endpoint + '/prefix',
    apiKey,
    allowedModels: [],
  };
  await api('providers/file', edit);
  const after = statSync(hostConfig);
  assert.notEqual(after.ino, before.ino);
  assert.equal(after.mode & 0o777, 0o600);
  assert.equal(after.uid, uid);
  assert.equal(after.gid, gid);
  assert.ok(readFileSync(hostConfig, 'utf8').includes(apiKey));
  await api('providers/file', edit);
  assert.equal(statSync(hostConfig).ino, after.ino);
  compose(
    'exec',
    '-T',
    '-u',
    '20000:20000',
    worker,
    'sh',
    '-ec',
    'test ! -r /run/workers/identity',
  );
  const logs = () => collect(compose('logs', '--no-log-prefix', '--no-color', hive));
  collect(compose('logs', '--no-log-prefix', '--no-color', worker));
  const events = logs();
  assert.ok(
    events.some(
      (e) =>
        e.event === 'config.save' && e.operationId === edit.operationId && e.stage === 'publish',
    ),
  );
  for (const [route, status] of [
    ['/api/sign-in', 401],
    ['/assets', 404],
  ]) {
    const failure = events.find(
      (e) => e.level === 'WARN' && e.routeFamily === route && e.status === status,
    );
    assert.ok(failure?.reason && failure.uiBuild && failure.requestId && failure.operationId);
    assert.ok(
      events.some(
        (e) =>
          e.event === 'request' &&
          e.level === 'INFO' &&
          e.operationId === failure.operationId &&
          e.requestId === failure.requestId,
      ),
    );
  }
  const build = events.find((e) => e.event === 'container.prepare');
  assert.ok(build.uiBuild && build.buildRevision);
  console.log(
    'First boot',
    build.buildRevision,
    build.uiBuild,
    'worker online',
    compose('images', '-q', hive),
    compose('images', '-q', worker),
  );
  const prep = events.find((e) => e.event === 'container.prepare' && e.decision === 'created');
  assert.ok(
    prep?.operationId &&
      prep.level === 'INFO' &&
      prep.committed &&
      events.some(
        (e) => e.event === 'startup' && e.outcome === 'ready' && e.operationId === prep.operationId,
      ),
  );
  const cache = () => fixture('stat -c %i /fixture/data/cli/2.1.347/claude');
  const inode = cache();
  compose('down');
  const rotated = randomBytes(32).toString('base64url');
  const old = expectedPassword;
  writeFileSync(hostConfig, readFileSync(hostConfig, 'utf8').replace(old, rotated));
  hidden.push(rotated);
  expectedPassword = rotated;
  const previousCookie = cookie;
  assert.deepEqual(await start(), first);
  const currentCookie = cookie;
  cookie = previousCookie;
  assert.equal((await api('session')).status, 'sign-in-required');
  cookie = currentCookie;
  assert.equal(cache(), inode);
  assert.equal(
    (await api('organization')).snapshot.organization.rootAgentId,
    organization.rootAgentId,
  );
  assert.deepEqual((await api('tickets/NS-1')).ticket, ticket);
  await pairedAttempt(organization.rootAgentId, first.runnerId);
  assert.ok(logs().some((e) => e.event === 'container.prepare' && e.decision === 'reused'));
  compose('down');
  const helper = ['run', '--rm', '-T', '--no-deps'];
  compose(...helper, hive, 'check-config', '--config', config);
  mkdirSync(join(dir, 'data/archive'), { mode: 0o700 });
  const otherUid = uid === 20256 ? 1000 : 20256;
  refused(/check USER_UID and USER_GID/, '-e', 'USER_UID=' + otherUid, hive);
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
  writeFileSync(
    readOnly,
    'services:\n  hive-server:\n    volumes: ["./config:/etc/hive:ro"]\n',
  );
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
    "cd /fixture/config && unlink config.yaml && printf 'broken: [' > config.yaml && chown " +
      user +
      ' config.yaml && chmod 600 config.yaml',
  );
  refused(/invalid-yaml/, hive);
  assert.ok(readFileSync(hostConfig, 'utf8') === 'broken: [');
  fixture('cd /fixture/config && mv ../saved config.yaml && chmod 755 /fixture/data/workers');
  refused(/0700/, hive);
  fixture(
    "chmod 700 /fixture/data/workers && sed -i 's/level: info/level: error/' /fixture/config/config.yaml && chown " +
      user +
      ' /fixture/config/config.yaml',
  );
  compose('up', '-d', '--wait', '--wait-timeout', '60', hive);
  assert.ok(!compose('logs', '--no-log-prefix', hive).includes('container.prepare'));
  compose('down');
  fixture('cd /fixture/data && mv company previous && mkdir company');
  refused(/missing-database-with-existing-state/, hive);
  fixture('cd /fixture/data && mv workers previous-workers && mkdir workers');
  compose('up', '-d', '--wait', '--wait-timeout', '60', hive);
  assert.ok(readFileSync(hostConfig, 'utf8').includes(rotated));
  assert.ok(!compose('logs', '--no-log-prefix', hive).includes('container.prepare'));
  compose('down');
  fixture('cd /fixture/data && mv company seeded && mkdir -m 700 company && chown ' + user + ' company');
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
  writeFileSync(hostConfig, readFileSync(hostConfig, 'utf8').replace(rotated, next));
  run('docker', [...base, ...helper, hive, '--config', config, 'recover-owner'], next + '\n');
  // Mount fresh company and worker directories for a separate operator-supplied configuration.
  const custom = join(dir, 'custom');
  mkdirSync(custom, { mode: 0o700 });
  const supplied = join(custom, 'config.yaml');
  const text = '# Preserve this file on boot\nportal:\n  secret: "' + next + '"\n';
  hidden.push(next);
  writeFileSync(supplied, text, { mode: 0o600 });
  process.env.HIVE_CONFIG_DIR = custom;
  const fresh = join(dir, 'fresh.yaml');
  writeFileSync(
    fresh,
    'services:\n  hive-server:\n    volumes: ["./data/other:/data", "./data/links:/run/workers"]\n',
  );
  base.push('-f', fresh);
  const sources = JSON.parse(compose('config', '--format', 'json')).services[hive].volumes.map(
    (m) => m.source,
  );
  assert.deepEqual(
    sources.sort(),
    [custom, join(dir, 'data/other'), join(dir, 'data/links'), join(dir, 'provider.pem')].sort(),
  );
  fixture(
    'cd /fixture && chown 0:0 custom custom/config.yaml && chmod 755 custom && ' +
      'chmod 644 custom/config.yaml && ln custom/config.yaml outside',
  );
  refused(/unsafe-root-owned-config/, hive);
  assert.equal(statSync(supplied).uid, 0);
  fixture('unlink /fixture/outside && chmod 666 /fixture/custom/config.yaml');
  refused(/unsafe-root-owned-config/, hive);
  fixture('chmod 644 /fixture/custom/config.yaml');
  compose('up', '-d', '--wait', '--wait-timeout', '60', hive);
  assert.equal(exec('stat', '-c', '%u:%g:%a', '/etc/hive', config), user + ':700\n' + user + ':600');
  cookie = undefined;
  assert.ok((await api('sign-in', { password: next })).ownerId);
  assert.ok(readFileSync(supplied, 'utf8') === text);
  assert.ok(logs().some((e) => e.event === 'container.prepare' && e.decision === 'reused'));
  compose('down');
  // Rehearse transfer from the original image owner without modifying the source archive.
  delete process.env.HIVE_CONFIG_DIR;
  const original = join(dir, 'data/legacy');
  mkdirSync(original, { mode: 0o700 });
  fixture('cd /fixture/data/legacy && mkdir -m 700 archive && chown 10001:10001 archive');
  writeFileSync(
    fresh,
    `services:
  hive-server:
    environment: { USER_UID: "10001", USER_GID: "10001" }
    volumes:
      - ./data/legacy/company:/data
      - ./data/legacy/config:/etc/hive
      - ./data/legacy/workers:/run/workers
`,
  );
  compose('up', '-d', '--wait', '--wait-timeout', '60', hive);
  cookie = undefined;
  const sourcePassword = compose(
    'exec',
    '-T',
    '-u',
    '10001:10001',
    hive,
    'awk',
    '/^  secret:/ {print $2; exit}',
    config,
  ).replace(/^['"]|['"]$/g, '');
  hidden.push(sourcePassword);
  await api('sign-in', { password: sourcePassword });
  await api('company', {
    operationId: randomUUID(),
    companyName: 'Archive Studio',
    rootManagerName: 'Rowan',
  });
  compose('down');
  const legacy = join(original, 'archive');
  const transfer = JSON.parse(
    compose(
      ...helper,
      '-v',
      legacy + ':/snapshots',
      hive,
      '--config',
      config,
      'backup',
      '--output',
      '/snapshots/company',
    ),
  );
  fixture('cd /fixture/data/legacy && cp -a archive transfer && chown -R ' + user + ' transfer');
  assert.equal(statSync(legacy).uid, 10001);
  process.env.HIVE_CONFIG_DIR = custom;
  writeFileSync(
    fresh,
    'services:\n  hive-server:\n    volumes: ["./data/destination:/data", "./data/recovered-workers:/run/workers"]\n',
  );
  mkdirSync(join(dir, 'data/destination'), { mode: 0o700 });
  compose(
    ...helper,
    '-v',
    join(original, 'transfer') + ':/snapshots:ro',
    hive,
    '--config',
    config,
    'restore',
    '--input',
    '/snapshots/company',
    '--manifest-sha256',
    transfer.manifestSha256,
  );
  accessSync(join(dir, 'data/destination/hive.sqlite3'), constants.R_OK | constants.W_OK);
  run('docker', [...base, ...helper, hive, '--config', config, 'recover-owner'], next + '\n');
  compose('up', '-d', '--wait', '--wait-timeout', '60', hive);
  cookie = undefined;
  await api('sign-in', { password: next });
  assert.equal((await api('organization')).snapshot.company.name, 'Archive Studio');
  assert.equal((await api('runtime')).paused, true);
  assert.equal(statSync(legacy).uid, 10001);
  console.log('Fresh Hive boot, isolated runner, recreation and startup refusals passed');
} finally {
  compose('down');
  fixture('chown -R ' + user + ' /fixture');
  rmSync(dir, { recursive: true });
}
