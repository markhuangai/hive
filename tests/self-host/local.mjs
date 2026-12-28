import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { randomUUID, randomBytes } from 'node:crypto';
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  copyFileSync,
  mkdirSync,
  rmSync,
  chmodSync,
  statSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { resolve, join, dirname } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';

const { chromium } = createRequire(resolve('web/package.json'))('@playwright/test');
const revision = process.argv[2];
const name = 'portable-' + randomUUID();

const files = dirname(resolve(process.env.HIVE_TEST_CLAUDE));
for (const file of ['claude', 'signer.asc', 'manifest.json', 'manifest.json.sig']) {
  if (!statSync(join(files, file), { throwIfNoEntry: false })?.isFile())
    throw new Error('Run the signed Claude installer first. Missing fixture ' + file);
}
const dir = mkdtempSync(join(tmpdir(), name));
const fixture = join(dir, 'fixture');
const secret = () => randomBytes(24).toString('hex');
const password = secret(),
  key = secret(),
  next = secret();
const probe = createServer();
await new Promise((resolve, reject) => probe.once('error', reject).listen(0, '127.0.0.1', resolve));
const forward = probe.address().port;
await new Promise((resolve) => probe.close(resolve));
const url = 'http://127.0.0.1:' + forward;
const env = { ...process.env, HIVE_RELEASE: 'fixture' };
class CacheRefusal extends Error {}
class DownloadFailure extends Error {}
function run(program, args, input) {
  try {
    return execFileSync(program, args, {
      env,
      input,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 * 1024,
    }).trim();
  } catch (e) {
    if (
      program === 'docker' &&
      args.at(-1) === 'hive-runner' &&
      args.includes('run') &&
      e.status === 1
    ) {
      for (const line of (e.stdout + '\n' + e.stderr).split('\n')) {
        if (!line.startsWith('{')) continue;
        const record = JSON.parse(line);
        if (record.event !== 'runner.status' || record.runnerCapacity !== 0) continue;
        if (record.reason === 'claude-integrity-failed') throw new CacheRefusal();
        if (record.reason === 'claude-download-failed') throw new DownloadFailure();
      }
    }
    throw new Error(program + ' ' + args[0] + ' failed with exit ' + String(e.status));
  }
}
const docker = (...args) => run('docker', args);
const compose = (...args) =>
  docker(
    'compose',
    '--env-file',
    '/dev/null',
    '-p',
    name,
    '-f',
    join(dir, 'compose.yaml'),
    '-f',
    join(dir, 'test.json'),
    '-f',
    join(dir, 'tunnel.yaml'),
    ...args,
  );
const up = (...args) =>
  compose('up', ...(revision ? ['--no-build', '--pull', 'never'] : []), ...args);
async function until(fn, reason) {
  for (let n = 0; n < 240; n++) {
    if (await fn()) return;
    await wait(500);
  }
  throw new Error(reason);
}
let browser,
  tunnel,
  created = false;
const images = [];
const image = (variant) =>
  revision ? 'hive-check-' + revision + ':' + variant : name + ':' + variant;
const config = join(dir, 'config', 'config.yaml');
const requests = () =>
  readFileSync(join(fixture, 'requests.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((v) => JSON.parse(v));
const script = (steps) => writeFileSync(join(fixture, 'script.json'), JSON.stringify(steps));
let failure;
try {
  if (revision) {
    for (const variant of ['server', 'claude', 'codex']) {
      const metadata = docker(
        'image',
        'inspect',
        '--format',
        '{{index .Config.Labels "ai.hive.variant"}} {{index .Config.Labels "org.opencontainers.image.revision"}}',
        image(variant),
      );
      assert.equal(metadata, variant + ' ' + revision, 'Missing or mismatched shared image ' + image(variant));
    }
  }
  for (const variant of ['server', 'claude', 'codex']) {
    if (revision) continue;
    docker(
      'buildx',
      'build',
      '--load',
      '--target',
      variant,
      '--build-arg',
      'HIVE_BUILD_REVISION=' + name,
      '-t',
      image(variant),
      '.',
    );
    images.push(image(variant));
  }
  execFileSync('bash', ['tests/self-host/installer-smoke.sh', image('codex'), image('claude')], { stdio: 'inherit' });
  mkdirSync(fixture);
  mkdirSync(join(dir, 'data'), { mode: 0o700 });
  mkdirSync(join(dir, 'config'), { mode: 0o700 });
  copyFileSync('compat/compose.local.yaml', join(dir, 'compose.yaml'));
  writeFileSync(join(dir, 'tunnel.yaml'), 'services:\n  hive-server:\n    ports: !reset []\n');
  copyFileSync('runners/claude/test/provider.ts', join(dir, 'provider.ts'));
  writeFileSync(
    config,
    'portal:\n  secret: "' + password + '"\nlogging:\n  level: info\nproviders: []\n',
    { mode: 0o600 },
  );
  writeFileSync(join(fixture, 'expected-key'), key, { mode: 0o600 });
  const trusted =
    'node:24-bookworm@sha256:2eff7bfe375e165896a9398f15ec98647a1882909c9fb31fca16dd3e1dfe3624';
  run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(dir, 'client')]);
  run(
    'docker',
    ['build', '-t', name + ':tunnel', '-'],
    `FROM ${trusted}
RUN apt-get update && apt-get install -y --no-install-recommends openssh-server && mkdir -p /run/sshd
CMD ["sh","-ec","install -m 0600 /client.pub /authorized_keys && ssh-keygen -A && exec /usr/sbin/sshd -D -e -o PasswordAuthentication=no -o PermitRootLogin=prohibit-password -o AuthorizedKeysFile=/authorized_keys -o PermitOpen=hive-server:4183"]
`,
  );
  images.push(name + ':tunnel');
  run('openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-days',
    '1',
    '-subj',
    '/CN=downloads.claude.ai',
    '-addext',
    'subjectAltName=DNS:downloads.claude.ai',
    '-keyout',
    join(dir, 'tls.key'),
    '-out',
    join(dir, 'download.pem'),
  ]);
  const download = `const fs=require('node:fs');require('node:https').createServer({key:fs.readFileSync('/tls.key'),cert:fs.readFileSync('/download.pem')},(req,res)=>{
    const file={'/keys/claude-code.asc':'signer.asc','/claude-code-releases/2.1.347/manifest.json':'manifest.json','/claude-code-releases/2.1.347/manifest.json.sig':'manifest.json.sig','/claude-code-releases/2.1.347/linux-x64/claude':'claude'}[req.url];
    if (!file) return res.writeHead(404).end();
    fs.createReadStream('/signed/'+file).pipe(res);
  }).listen(443)`;
  const overrides = {
    services: {
      'hive-server': {
        image: image('server'),
        command: [
          'serve',
          '--container',
          '--config',
          '/etc/hive/config.yaml',
          '--compose-port',
          String(forward),
        ],
        healthcheck: { test: ['CMD', 'hive', 'health', '--compose-port', String(forward)] },
        environment: { SSL_CERT_FILE: '/test-ca.pem' },
        volumes: ['./fixture/ca.pem:/test-ca.pem:ro'],
      },
      'hive-runner': {
        image: image('claude'),
        environment: { CURL_CA_BUNDLE: '/download.pem' },
        volumes: ['./download.pem:/download.pem:ro'],
      },
      provider: {
        image: trusted,
        user: process.getuid() + ':' + process.getgid(),
        environment: { PROVIDER_HOST: '0.0.0.0', PROVIDER_NAME: 'provider' },
        volumes: ['./provider.ts:/provider.ts:ro', './fixture:/fixture'],
        command: ['node', '/provider.ts', '/fixture'],
      },
      download: {
        image: trusted,
        command: ['node', '-e', download],
        volumes: [
          './tls.key:/tls.key:ro',
          './download.pem:/download.pem:ro',
          files + ':/signed:ro',
        ],
        networks: { default: { aliases: ['downloads.claude.ai'] } },
      },
      tunnel: {
        image: name + ':tunnel',
        volumes: ['./client.pub:/client.pub:ro'],
        ports: ['127.0.0.1::22'],
      },
    },
  };
  const save = () => writeFileSync(join(dir, 'test.json'), JSON.stringify(overrides));
  save();
  const own = (uid, gid) =>
    docker(
      'run',
      '--rm',
      '--network',
      'none',
      '-v',
      dir + ':/test',
      trusted,
      'chown',
      uid + ':' + gid,
      '/test/config',
      '/test/config/config.yaml',
      '/test/data',
    );
  own(10001, 10001);
  created = true;
  compose('up', '-d', 'provider', 'download', 'tunnel');
  let endpoint;
  await until(
    () =>
      Boolean(
        (endpoint = compose('logs', '--no-log-prefix', 'provider').match(
          /https:\/\/provider:\d+/,
        )?.[0]),
      ),
    'fixture startup',
  );
  chmodSync(join(fixture, 'ca.pem'), 0o644);
  script([
    { page: { data: [{ id: 'claude-sonnet-4-6' }], has_more: false } },
    {
      tool: 'ticket_message_append',
      input: { ticketKey: '$ticketKey', operationId: '$operationId', body: randomUUID() },
    },
  ]);
  execFileSync(
    process.execPath,
    [
      'tests/self-host/first-boot.mjs',
      image('server'),
      image('claude'),
      name + '_default',
      join(dir, 'download.pem'),
      endpoint,
      fixture,
    ],
    { stdio: 'inherit' },
  );
  assert.deepEqual(requests().map((r) => [r.path, r.keyMatched]), [
    ['/prefix/v1/models', true],
    ['/prefix/v1/messages', true],
  ]);
  writeFileSync(join(fixture, 'requests.jsonl'), '');
  up('-d', '--wait', 'hive-server', 'hive-runner');
  const port = compose('port', 'tunnel', '22').split(':').at(-1);
  const host = compose('exec', '-T', 'tunnel', 'cat', '/etc/ssh/ssh_host_ed25519_key.pub');
  writeFileSync(join(dir, 'known'), '[127.0.0.1]:' + port + ' ' + host + '\n');
  tunnel = spawn(
    'ssh',
    [
      '-N',
      '-F',
      '/dev/null',
      '-i',
      join(dir, 'client'),
      '-o',
      'IdentitiesOnly=yes',
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      'UserKnownHostsFile=' + join(dir, 'known'),
      '-L',
      '127.0.0.1:' + forward + ':hive-server:4183',
      '-o',
      'ExitOnForwardFailure=yes',
      '-p',
      port,
      'root@127.0.0.1',
    ],
    { stdio: 'ignore' },
  );
  await until(async () => {
    assert.equal(tunnel.exitCode, null, 'SSH terminated');
    try {
      return run('curl', ['-fsS', '--max-time', '2', url + '/api/session']).includes(
        'sign-in-required',
      );
    } catch {
      return false;
    }
  }, 'SSH forwarding');
  browser = await chromium.launch();
  const page = await browser.newPage();
  async function login(value) {
    await page.goto(url);
    await page.getByLabel('Password', { exact: true }).fill(value);
    await Promise.all([
      page.waitForResponse((r) => r.url().endsWith('/api/sign-in') && r.ok()),
      page.getByRole('button', { name: 'Sign in', exact: true }).click(),
    ]);
  }
  async function api(path, data) {
    const r = await page.request.fetch(url + '/api/' + path, {
      method: data ? 'POST' : 'GET',
      headers: {
        Origin: url,
        ...(data?.operationId ? { 'x-operation-id': data.operationId } : {}),
      },
      ...(data ? { data } : {}),
    });
    assert.equal(r.status(), 200, path);
    return r.json();
  }
  await login(password);
  const ready = async () => {
    const { runners } = await api('runners');
    return runners.length === 1 && runners[0].available;
  };
  await until(ready, 'automatic pairing');
  assert.equal((await api('runners')).canReplaceLocal, true);
  const local = (await api('runners')).runners[0];
  const company = await api('company', {
    operationId: randomUUID(),
    companyName: 'Northstar Studio',
    rootManagerName: 'Rowan',
  });
  const agentId = company.organization.rootAgentId;
  const permission = async (harness, approved) => {
    const { revision } = await api('tool-policy');
    const operationId = randomUUID();
    if (approved) {
      const worker = (await api('runners')).runners.find((row) => row.id === local.id);
      assert.ok(worker?.available && worker.compatible && !worker.revoked && worker.epoch > 0);
      assert.ok(worker.workspace && worker.shell);
      assert.equal(worker.harness, harness);
    }
    const receipt = await api('tool-policy', {
      kind: approved ? 'approveRuntime' : 'revokeRuntime',
      operationId,
      expectedRevision: revision,
      runnerId: local.id,
      agentId,
      ...(approved ? { harness, mode: 'native_networked' } : {}),
    });
    const policy = await api('tool-policy');
    assert.equal(receipt.operationId, operationId);
    assert.equal(receipt.revision, policy.revision);
    const active = policy.authorizations.filter(
      (row) => row.approved && row.runnerId === local.id && row.agentId === agentId,
    );
    assert.equal(active.length, approved ? 1 : 0);
    if (approved) {
      assert.equal(active[0].harness, harness);
      assert.equal(active[0].mode, 'native_networked');
    }
  };
  const { Client, StreamableHTTPClientTransport } = createRequire(resolve('web/package.json'))(
    '@modelcontextprotocol/client',
  );
  const token = (await api('credential', { operationId: randomUUID() })).token;
  async function identity() {
    const client = new Client({ name: 'portable', version: '1' });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL('/mcp', url), {
          requestInit: { headers: { Authorization: 'Bearer ' + token } },
        }),
      );
      return (await client.callTool({ name: 'identity', arguments: {} })).structuredContent.ownerId;
    } finally {
      await client.close();
    }
  }
  const owner = await identity();
  const worker = JSON.parse(docker('inspect', compose('ps', '-q', 'hive-runner')))[0];
  assert.ok(!worker.Mounts.some((m) => ['/etc/hive', '/data'].includes(m.Destination)));
  assert.ok(worker.Mounts.some((m) => m.Destination === '/run/workers' && !m.RW));
  compose(
    'exec',
    '-T',
    '-u',
    '20000:20000',
    'hive-runner',
    'sh',
    '-ec',
    'test ! -x /run/workers && test ! -r /run/workers/identity',
  );
  compose(
    'exec',
    '-T',
    'hive-server',
    'sh',
    '-ec',
    'test ! -S /run/hive/hive.sock && test ! -S /run/hive/runner.sock && test "$(cat /proc/1/comm)" = hive',
  );
  overrides.services['hive-runner'].command = ['--claude-version', '0.0.0'];
  save();
  assert.throws(() => compose('run', '--rm', '--no-deps', 'hive-runner'), DownloadFailure);
  delete overrides.services['hive-runner'].command;
  save();
  compose('stop', 'download');
  compose('restart', 'hive-server');
  up('-d', '--wait', 'hive-server');
  await until(ready, 'server-only reconnect');
  assert.equal((await api('runners')).runners[0].id, local.id);
  compose('stop', 'hive-runner', 'hive-server');
  up('-d', '--wait', 'hive-server', 'hive-runner');
  await until(ready, 'offline verified restart');
  assert.equal((await api('organization')).snapshot.organization.rootAgentId, agentId);
  assert.equal(requests().length, 0);
  await api('runners', {
    operationId: randomUUID(),
    action: 'revoke',
    id: local.id,
    expectedEpoch: (await api('runners')).runners.find((row) => row.id === local.id).epoch,
  });
  compose('stop', 'hive-runner');
  compose('restart', 'hive-server');
  up('-d', '--wait', 'hive-server');
  assert.equal((await api('runners')).runners[0].revoked, true);
  await page.goto(url + '/owner/settings');
  await page.getByRole('button', { name: 'Operations', exact: true }).click();
  await page.getByRole('link', { name: 'Remote runners', exact: true }).click();
  await page.getByRole('button', { name: 'Replace local pairing' }).click();
  await until(async () => !(await api('runners')).runners[0].revoked, 'explicit local pairing');
  up('-d', 'hive-runner');
  await until(ready, 'replacement registration');
  for (const [index, harness] of ['claude', 'codex'].entries()) {
    const codex = harness === 'codex';
    if (codex) {
      compose('stop', 'hive-runner');
      overrides.services['hive-runner'] = {
        image: image('codex'),
        command: [],
        environment: {
          HIVE_RUNNER_NAME: 'Local Claude',
          HIVE_WORKER_SOCKET: '/run/workers/hive.sock',
          HIVE_RUNNER_FILE: '/run/workers/identity',
        },
      };
      save();
      up('-d', 'hive-runner');
      await until(
        async () => (await ready()) && (await api('runners')).runners[0].harness === 'codex',
        'codex registration',
      );
    }
    const model = codex ? 'gpt-5.4' : 'claude-sonnet-4-6';
    const answer = randomUUID();
    script([
      { page: { data: [{ id: model }], has_more: false } },
      {
        tool: 'ticket_message_append',
        input: {
          ticketKey: '$ticketKey',
          operationId: '$operationId',
          body: answer,
        },
      },
    ]);
    await page.goto(url + '/owner/settings');
    const button = (name) => page.getByRole('button', { name, exact: true });
    const label = (name) => page.getByLabel(name, { exact: true });
    await label('Provider name').fill(harness);
    await page
      .getByRole('combobox', { name: 'Protocol', exact: true })
      .selectOption(codex ? 'responses' : 'messages');
    await label('Base URL').fill(endpoint + '/prefix');
    await label('API key').fill(key);
    const update = async (name, path) => {
      const pending = page.waitForResponse(
        (r) => r.url().endsWith('/api/' + path) && r.request().method() === 'POST',
      );
      const refreshed = page.waitForResponse(
        (r) => r.url().endsWith('/api/providers') && r.request().method() === 'GET',
      );
      await button(name).click();
      assert.ok((await pending).ok(), name);
      await refreshed;
    };
    await update('Save provider', 'providers/file');
    const id = (await api('providers')).connections.find((c) => c.name === harness).id;
    await page.getByRole('combobox', { name: 'Provider', exact: true }).selectOption(id);
    await update('Load models', 'providers/discover');
    await label(model).check();
    await update('Save provider', 'providers/file');
    assert.ok(
      requests()
        .slice(index * 2)
        .every((r) => r.path.endsWith('/models') && r.keyMatched),
    );
    await page.goto(url + '/owner/agents/' + agentId);
    await page.getByRole('combobox', { name: 'Provider', exact: true }).selectOption(id);
    await page.getByRole('combobox', { name: 'Model', exact: true }).selectOption(model);
    assert.equal(await label('Enable paid automation').count(), 0);
    await update('Save automation', 'providers');
    await api(codex ? 'tickets/NS-1/messages' : 'tickets', {
      operationId: randomUUID(),
      body: 'Reply with ' + answer,
    });
    await until(
      async () =>
        (await api('tickets/work/' + agentId)).readiness?.status === 'authorization-required',
      harness + ' waiting for runtime approval',
    );
    assert.equal((await api('runtime')).attempts.length, index);
    assert.equal(requests().length, index * 2 + 1); // Exactly one listing, no inference.
    assert.ok(!(await api('tool-policy')).authorizations.some((row) => row.approved));
    await permission(harness, true);
    await until(async () => {
      const runs = (await api('runtime')).attempts;
      if (runs.length <= index || ['starting', 'running', 'cancelling'].includes(runs[0].status))
        return false;
      assert.equal(runs[0].status, 'completed', harness + ' ' + runs[0].reason);
      assert.equal(runs[0].tool, 'ticket_message_append');
      assert.ok(!("costUsd" in runs[0]));
      return true;
    }, harness + ' completion');
    const last = requests().at(-1);
    assert.ok(
      last.keyMatched &&
        last.model === model &&
        last.path === (codex ? '/prefix/responses' : '/prefix/v1/messages'),
    );
    assert.equal(requests().length, (index + 1) * 2);
    await permission(harness, false);
  }
  compose('stop', 'hive-runner');
  compose(
    'run',
    '--rm',
    '--no-deps',
    '--entrypoint',
    'sh',
    'hive-runner',
    '-ec',
    'printf x >> /usr/local/share/hive-cli/2.1.347/claude',
  );
  overrides.services['hive-runner'] = { image: image('claude') };
  save();
  assert.throws(() => compose('run', '--rm', '--no-deps', 'hive-runner'), CacheRefusal);
  const logs = compose('logs', '--no-log-prefix', '--no-color', 'hive-server', 'hive-runner');
  assert.ok(![password, key, next].some((v) => logs.includes(v)));
  run('python3', ['scripts/collect-logs.py', join(dir, 'capture')], logs + '\n');
  const events = run('python3', ['scripts/collect-logs.py', '--read', join(dir, 'capture')]);
  const records = events.split('\n').map((line) => JSON.parse(line));
  assert.equal(
    records.filter(
      (record) =>
        record.event === 'provider.use' &&
        record.outcome === 'confirmed' &&
        record.committed === true,
    ).length,
    2,
  );
  compose('stop', 'hive-server');
  own(process.getuid(), process.getgid());
  writeFileSync(config, readFileSync(config, 'utf8').replace(password, next));
  own(10001, 10001);
  up('-d', '--wait', 'hive-server');
  assert.equal((await api('session')).status, 'sign-in-required');
  await login(next);
  assert.equal(await identity(), owner);
  assert.equal((await api('runners')).runners[0].id, local.id);
  overrides.services['hive-server'].command.splice(
    -2,
    2,
    '--public-origin',
    'https://runners.test',
  );
  overrides.services['hive-server'].healthcheck.test = ['CMD', 'hive', 'health'];
  save();
  up('-d', '--wait', 'hive-server');
  compose('exec', '-T', 'hive-server', 'hive', 'health', '--public-origin', 'https://runners.test');
  compose('exec', '-T', 'hive-server', 'sh', '-ec', 'test -S /run/workers/hive.sock');
  console.log(
    'Portable Hive, private forwarding, verified installation and both native protocols passed',
  );
} catch (error) {
  failure = error;
  throw error;
} finally {
  const errors = [];
  async function cleanup(action) {
    try {
      await action();
    } catch (error) {
      errors.push(error);
    }
  }
  await cleanup(() => browser?.close());
  await cleanup(() => tunnel?.kill());
  if (created) {
    await cleanup(() => compose('down', '-v', '--remove-orphans'));
    await cleanup(() =>
      docker(
        'run',
        '--rm',
        '--network',
        'none',
        '-v',
        dir + ':/test',
        '--user',
        '0',
        '--entrypoint',
        'chown',
        image('server'),
        '-R',
        process.getuid() + ':' + process.getgid(),
        '/test/data',
        '/test/config',
      ),
    );
  }
  for (const tag of images) await cleanup(() => docker('image', 'rm', tag));
  await cleanup(() => rmSync(dir, { recursive: true }));
  if (errors.length) {
    if (!failure) throw new AggregateError(errors, 'Portable drill cleanup failed');
    console.error('Portable drill cleanup failures:', errors.length);
  }
}
