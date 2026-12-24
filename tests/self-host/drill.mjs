import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { request } from 'node:http';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

const web = createRequire(resolve('web/package.json'));
const { Client, StreamableHTTPClientTransport } = web('@modelcontextprotocol/client');
const { chromium } = web('@playwright/test');
const { CompactEncrypt, importSPKI } = web('jose');
const mcpVersion =
  web('./package-lock.json').packages['node_modules/@modelcontextprotocol/client'].version;
const paid = process.argv[2] === '--trusted';
const candidate = process.argv[2] === '--candidate';
const revision = process.argv[3];
const harness = candidate ? process.argv[4] : 'claude';
if (candidate) {
  assert.match(revision, /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
  assert.ok(['codex', 'claude'].includes(harness));
}
const codex = harness === 'codex';
const buildFlag = candidate ? '--no-build' : '--build';
const upFlags = candidate ? ['--no-build', '--pull', 'never'] : [];
const operator = process.env;
const limits = paid
  ? {
      model: operator.HIVE_MODEL,
      seconds: Number(operator.HIVE_SECONDS),
      maxTurns: Number(operator.HIVE_MAX_TURNS),
      budget: Number(operator.HIVE_BUDGET_USD),
    }
  : { model: codex ? 'gpt-5.4' : 'claude-sonnet-4-6', seconds: 30, maxTurns: 3, budget: 1 };
if (paid) {
  assert.ok(operator.HIVE_TRUSTED_SHA && operator.HIVE_TRUSTED_SHA === process.argv[3]);
  assert.equal(operator.HIVE_PROVIDER_RETRIES, '0');
  assert.equal(limits.maxTurns, 1);
  assert.ok(
    limits.model &&
      Number.isInteger(limits.seconds) &&
      limits.seconds > 0 &&
      limits.seconds <= 86400 &&
      Number.isFinite(limits.budget) &&
      limits.budget > 0,
  );
  const path = realpathSync(operator.HIVE_CLAUDE_KEY_FILE);
  assert.ok(
    !path.startsWith(process.cwd() + '/') &&
      statSync(path).isFile() &&
      (statSync(path).mode & 0o077) === 0,
  );
}

async function loopback() {
  const server = createServer();
  await new Promise((done, reject) => server.once('error', reject).listen(0, '127.0.0.1', done));
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
}
const name = 'hive-check-' + randomUUID();
const port = await loopback();
const url = 'http://127.0.0.1:' + port;
const scratch = mkdtempSync(join(tmpdir(), 'hive-drill-'));
const fixture = join(scratch, 'fixture');
const secret = () => randomBytes(32).toString('hex');
const password = secret(),
  recoveredPassword = secret();
const value = paid ? readFileSync(operator.HIVE_CLAUDE_KEY_FILE, 'utf8').trim() : secret();
const hidden = [password, recoveredPassword, value];
const claude = operator.HIVE_TEST_CLAUDE ?? operator.HIVE_CLAUDE_BINARY;
const env = {
  ...operator,
  HIVE_PORT: String(port),
  HIVE_LOG: 'info',
  BUILDX_BUILDER: operator.BUILDX_BUILDER || 'default',
  HIVE_SERVER_IMAGE: candidate ? 'hive-check-' + revision + ':server' : name + '-hive',
  HIVE_RUNNER_IMAGE: candidate ? 'hive-check-' + revision + ':' + harness : name + '-runner',
  HIVE_RUNNER_FILE: join(scratch, 'identity'),
  HIVE_CLAUDE_SHA256:
    codex || paid
      ? operator.HIVE_CLAUDE_SHA256
      : createHash('sha256').update(readFileSync(claude)).digest('hex'),
  HIVE_CLAUDE_BINARY: claude ? resolve(claude) : claude,

  HIVE_SERVICE_GID: String(process.getgid()),
  DRILL_UID: String(process.getuid()),
  DRILL_FIXTURE: fixture,
};
const base = ['compose', '--env-file', '/dev/null', '-p', name, '-f', 'compat/compose.yaml'];
const adapters = [
  ...base,
  '-f',
  'compat/compose.runner.yaml',
  ...(codex ? [] : ['-f', 'compat/compose.claude.yaml']),
  ...(candidate ? ['-f', 'tests/self-host/candidate.yaml'] : []),
  '--profile',
  'runner',
];
const source = paid ? adapters : [...adapters, '-f', 'tests/self-host/controlled.yaml'];
const engine = run('docker', ['info', '--format', '{{.OperatingSystem}}']);
assert.equal(engine.status, 0, 'Docker engine unavailable');
const remote =
  !paid &&
  engine.stdout.includes('Docker Desktop') &&
  run('docker', [
    'run',
    '--rm',
    '--mount',
    'type=bind,source=' +
      resolve('runners/claude/test/provider.ts') +
      ',target=/provider.ts,readonly',
    'node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530',
    'test',
    '-f',
    '/provider.ts',
  ]).status !== 0;
if (remote) source.push('-f', 'tests/self-host/remote-engine.yaml');

const restored = [...source, '-f', 'tests/self-host/recovered.yaml'];
const proof = [];

function run(program, args, input) {
  const result = spawnSync(program, args, {
    input,
    encoding: 'utf8',
    env,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  return result;
}

function invoke(stack, args, input, expectedFailure) {
  if (remote && env.HIVE_SERVICE_FILE) {
    env.DRILL_SERVICE = readFileSync(env.HIVE_SERVICE_FILE, 'utf8');
    env.DRILL_RECOVERY = readFileSync(env.HIVE_RECOVERY_FILE, 'utf8');
  }
  const result = run('docker', [...stack, ...args], input);
  const events = result.stderr
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line));
  if (events.length) proof.push(...events);
  if (expectedFailure) {
    assert.ok(
      result.status !== 0 && events.some((event) => event.reason === expectedFailure),
      'Expected ' + expectedFailure,
    );
    return;
  }
  if (result.status !== 0) {
    const messages = events.map((e) => e.reason).filter(Boolean);
    const build = (result.stdout + '\n' + result.stderr)
      .split('\n')
      .filter((line) =>
        /error TS\d{4}|error\[E\d+\]|failed to (?:read|resolve|download)|npm error code/i.test(
          line,
        ),
      )
      .slice(-3)
      .map((line) => line.slice(0, 150))
      .join(' ');
    const category = result.stderr.match(
      /(read-only file system|permission denied|no such file|unhealthy|cannot connect|cannot start|address already in use|failed to build|failed to solve|exit code: \d+)/i,
    )?.[0];
    throw new Error(
      'Docker ' +
        args[0] +
        ' failed, exit ' +
        result.status +
        ' ' +
        (messages.join(', ') || build || category || 'inspect service readiness'),
    );
  }
  return result.stdout.trim();
}

function credential(filename) {
  const path = join(scratch, filename);
  const key = secret();
  hidden.push(key);
  writeFileSync(path, key, { flag: 'wx' });
  chmodSync(path, 0o440);
  return path;
}
function recoveryKey(filename) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 3072 });
  const path = join(scratch, filename);
  writeFileSync(path, privateKey.export({ format: 'pem', type: 'pkcs8' }), {
    flag: 'wx',
    mode: 0o400,
  });
  chmodSync(path, 0o440);
  const id = createHash('sha256')
    .update(publicKey.export({ format: 'der', type: 'spki' }))
    .digest('hex');
  return { path, id };
}
const cli = (stack, args, password, reason) =>
  invoke(stack, ['run', '--rm', '--no-deps', '-T', 'hive', ...args], password, reason);
const service = (stack, ...args) => invoke(stack, args);
function checkLogs(stack, serviceName, phase) {
  const lines = service(stack, 'logs', '--no-log-prefix', '--no-color', serviceName);
  assert.ok(
    lines &&
      hidden.every((key) => !lines.includes(key)) &&
      !lines.includes('PRIVATE KEY') &&
      !lines.includes('ciphertext'),
  );
  const capture = join(scratch, phase + '-' + serviceName);
  const parsed = run('python3', ['scripts/collect-logs.py', capture], lines + '\n');
  if (parsed.status !== 0)
    throw new Error(
      'Unexpected ' +
        serviceName +
        ' log fields ' +
        (parsed.stderr.match(/Unsupported diagnostic fields .*$/m)?.[0] ?? 'or malformed JSON'),
    );
  const validated = run('python3', ['scripts/collect-logs.py', '--read', capture]);
  assert.equal(validated.status, 0);
  const summary = JSON.parse(validated.stderr);
  assert.ok(
    Object.values(summary.instances).every((entry) => !entry.truncated && entry.gaps.length === 0),
  );
}
function hostCheck(headers) {
  return new Promise((done, reject) => {
    const req = request(url + '/api/session', { headers }, (res) => {
      res.resume();
      done(res.statusCode);
    });
    req.once('error', reject);
    req.end();
  });
}
async function until(fn, seconds, detail) {
  const limit = Date.now() + seconds * 1000;
  do {
    const value = await fn();
    if (value) return value;
    await wait(150);
  } while (Date.now() < limit);
  throw new Error(detail);
}
function api(page) {
  return async (path, body, status = 200) => {
    const response = await page.request.fetch(url + '/api/' + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        Origin: url,
        ...(body?.operationId ? { 'x-operation-id': body.operationId } : {}),
      },
      ...(body ? { data: body } : {}),
    });
    const result = await response.json();
    assert.equal(response.status(), status, path + ' ' + (result.code ?? response.status()));
    return result;
  };
}
async function tool(token, name, args = {}) {
  const client = new Client({ name: 'compose-drill', version: '1' });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL('/mcp', url), {
        requestInit: { headers: { Authorization: 'Bearer ' + token } },
      }),
    );
    const reply = await client.callTool({ name, arguments: args });
    assert.ok(reply.structuredContent);
    return reply.structuredContent;
  } finally {
    await client.close();
  }
}
async function configure(call, agentId, destination) {
  const s = await until(
    async () => {
      const result = await call('providers');
      return result.runnerAvailable && result;
    },
    15,
    'Runner unavailable',
  );
  let revision = s.revision;
  const save = async (change) => {
    const result = await call('providers', {
      operationId: randomUUID(),
      expectedRevision: revision,
      ...change,
    });
    revision = result.revision;
  };
  async function encrypted(name, privateOwner) {
    const context = {
      companyId: s.companyId,
      vaultId: s.vaultId,
      secretId: randomUUID(),
      privateOwner,
      version: 1,
      operationId: randomUUID(),
      recoveryKeyId: s.recoveryKeyId,
    };
    const publicKey = await importSPKI(s.publicKey, 'RSA-OAEP-256');
    const ciphertext = await new CompactEncrypt(new TextEncoder().encode(value))
      .setProtectedHeader({
        alg: 'RSA-OAEP-256',
        enc: 'A256GCM',
        kid: s.recoveryKeyId,
        hive: context,
      })
      .encrypt(publicKey);
    return {
      operationId: context.operationId,
      key: { name, id: context.secretId, privateOwner, version: 1, ciphertext },
    };
  }
  const connectionId = randomUUID();
  const shared = await encrypted('Company', null);
  const keyId = shared.key.id;
  await save({
    kind: 'connection',
    id: connectionId,
    name: 'Claude',
    provider: codex ? 'openai' : 'claude',
    protocol: codex ? 'responses' : 'messages',
    baseUrl: destination,
    enabled: true,
    ...shared,
  });
  const destinationRevision = revision;
  await save({ kind: 'approve', id: keyId, connectionId, destinationRevision });
  await save({ kind: 'grant', id: keyId, agentId, grant: true });
  const profile = {
    kind: 'binding',
    harness,
    agentId,
    keyId,
    connectionId,
    ...limits,
    enabled: true,
    levels: paid ? [] : ['high'],
    effort: paid ? null : 'high',
  };
  if (!paid) await save({ kind: 'support', connectionId, model: limits.model, levels: ['high'] });
  if (!paid)
    await save({
      kind: 'price',
      connectionId,
      model: limits.model,
      rates: { input: 1, output: 2 },
    });
  await save(profile);
  if (paid) return { agentId };
  const ben = 'agent-' + randomUUID(),
    ada = 'agent-' + randomUUID();
  for (const [expectedRevision, name, id] of [
    [0, 'Ben', ben],
    [1, 'Ada', ada],
  ]) {
    await call('organization', {
      expectedRevision,
      change: {
        name,
        kind: 'sme',
        managerId: agentId,
        agentId: id,
        role: '',
        responsibilities: 'Forecast',
        scale: 2,
      },
    });
  }
  await save({ kind: 'grant', id: keyId, agentId: ben, grant: true });
  await save({
    ...profile,
    agentId: ben,
    model: limits.model,
    levels: [],
    effort: null,
    maxTurns: 2,
  });
  const personal = await encrypted('Private', ada);
  await save({ kind: 'key', operationId: personal.operationId, ...personal.key });
  await save({ kind: 'approve', id: personal.key.id, connectionId, destinationRevision });
  await save({ ...profile, keyId: personal.key.id, agentId: ada });
  return { ben, ada, agentId, keyId, connectionId, personal: personal.key.id, save };
}
const requests = () =>
  (remote
    ? service(source, 'exec', '-T', 'provider', 'cat', '/fixture/requests.jsonl')
    : readFileSync(join(fixture, 'requests.jsonl'), 'utf8')
  )
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
function script(body, delayMs, handoff) {
  const steps = [];
  if (handoff) {
    steps.push(
      {
        tool: codex ? 'exec_command' : 'Bash',
        delayMs,
        input: { [codex ? 'cmd' : 'command']: 'printf %s ' + handoff.text + ' > ' + handoff.name },
      },
      { tool: 'attachment_publish', input: { path: handoff.name, operationId: '$operationId' } },
    );
  }
  const script = JSON.stringify([
    ...steps,
    {
      tool: 'ticket_message_append',
      delayMs: handoff ? 0 : delayMs,
      input: { operationId: '$operationId', ticketKey: '$ticketKey', body },
    },
  ]);
  if (remote)
    invoke(source, ['exec', '-T', 'provider', 'sh', '-c', 'cat > /fixture/script.json'], script);
  else writeFileSync(join(fixture, 'script.json'), script);
}
async function verifyEffect(call, token, answer, index) {
  const attempt = await until(
    async () => {
      const item = (await call('runtime')).attempts;
      return (
        item.length > index &&
        !['starting', 'running', 'cancelling'].includes(item[0].status) &&
        item[0]
      );
    },
    limits.seconds + 12,
    'No settled Hive effect',
  );
  assert.equal(
    attempt.tool,
    'ticket_message_append',
    'Missing effect ' + attempt.status + ' ' + attempt.reason,
  );
  assert.equal(attempt.status, 'completed');
  const ticket = await tool(token, 'ticket_read', { ticketKey: 'NS-1' });
  assert.equal(ticket.messages.filter((m) => m.body === answer).length, 1);
  if (!paid) {
    const sends = requests();
    assert.equal(sends.length, index + 3);
    assert.ok(
      sends.every(
        (send, i) =>
          send.keyMatched &&
          send.model === limits.model &&
          send.effort === 'high' &&
          send.path === (codex ? '/prefix/responses' : '/prefix/v1/messages') &&
          send.tools.length &&
          (codex
            ? send.tools.includes('mcp__hive')
            : send.tools.includes('mcp__hive__attachment_list') &&
              send.tools.includes('mcp__hive__attachment_read') &&
              send.tools.includes('mcp__hive__attachment_publish') &&
              send.tools.includes('Bash')),
      ),
    );
  }
}

async function compatibleWorker(call, runnerId) {
  return (await call('runners')).runners.some(
    (r) =>
      r.id === runnerId &&
      r.available &&
      !r.revoked &&
      r.compatible &&
      r.workspace &&
      r.shell &&
      r.epoch > 0 &&
      r.harness === harness,
  );
}
async function setRuntime(call, runnerId, agentId, approved) {
  if (approved) assert.ok(await compatibleWorker(call, runnerId), 'Exact runner heartbeat required');
  const { revision } = await call('tool-policy');
  const operationId = randomUUID();
  const receipt = await call('tool-policy', {
    kind: approved ? 'approveRuntime' : 'revokeRuntime',
    operationId,
    expectedRevision: revision,
    runnerId,
    agentId,
    ...(approved ? { harness, mode: 'native_networked' } : {}),
  });
  const policy = await call('tool-policy');
  assert.equal(receipt.operationId, operationId);
  assert.equal(receipt.revision, policy.revision);
  const active = policy.authorizations.filter(
    (r) => r.approved && r.runnerId === runnerId && r.agentId === agentId,
  );
  assert.equal(active.length, approved ? 1 : 0);
  if (approved) {
    assert.equal(active[0].harness, harness);
    assert.equal(active[0].mode, 'native_networked');
  }
}
async function enrollWorker(call, stack) {
  const registration = await call('runners', {
    action: 'enroll',
    name: randomUUID(),
    operationId: randomUUID(),
  });
  hidden.push(registration.token);
  if (remote) {
    env.DRILL_IDENTITY = registration.token;
    if (!candidate) service(stack, 'build', 'runner');
    invoke(
      stack,
      ['run', '--rm', '--no-deps', '-T', '--pull', 'never', 'bootstrap'],
      codex ? undefined : readFileSync(env.HIVE_CLAUDE_BINARY),
    );
  }
  writeFileSync(env.HIVE_RUNNER_FILE, registration.token, { mode: 0o400, flag: 'wx' });
  service(
    stack,
    'up',
    '-d',
    '--no-deps',
    '--force-recreate',
    ...(candidate ? ['--no-build', '--pull', 'never'] : remote ? ['--no-build'] : [buildFlag]),
    'runner',
  );
  await until(() => compatibleWorker(call, registration.id), 90, 'No matching enrolled heartbeat');
  return registration.id;
}

async function verifyHandoff(call, page, handoff) {
  const path = 'tickets/NS-1/attachments';
  const { attachments } = await call(path);
  assert.equal(attachments.length, 1);
  const [file] = attachments;
  assert.ok(file.name === handoff.name && file.size === Buffer.byteLength(handoff.text));
  assert.equal(file.digest, createHash('sha256').update(handoff.text).digest('hex'));
  const response = await page.request.get(url + '/api/' + path + '/' + file.id);
  assert.equal(response.status(), 200);
  assert.ok((await response.body()).equals(Buffer.from(handoff.text)));
  return file.id;
}

async function install(browser) {
  console.log('Starting isolated Compose project ' + name);
  service(base, 'up', '-d', ...(candidate ? ['--no-build', '--pull', 'never'] : [buildFlag]), '--wait', 'hive');
  assert.equal(service(base, 'port', 'hive', '4183'), '127.0.0.1:' + port);
  assert.equal(await hostCheck({ Host: 'invalid.example' }), 200);
  assert.equal(await hostCheck({ Origin: 'https://invalid.example' }), 403);
  assert.equal((await fetch(url + '/v1/start')).status, 404);
  service(
    base,
    'exec',
    '-T',
    'hive',
    'sh',
    '-ec',
    'test "$(id -u)" = 10001 && test ! -e /web && test ! -e /server && command -v node && ! command -v codex && ! command -v claude && test ! -e src/remote.ts',
  );
  const page = await browser.newPage();
  const code = service(base, 'exec', '-T', 'hive', 'hive', 'enroll-code');
  hidden.push(code);
  await page.goto(url);
  await page.getByLabel('Enrollment code').fill(code);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Enroll owner' }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByLabel('Company name').waitFor();
  const call = api(page);
  const setup = await call('company', {
    operationId: randomUUID(),
    companyName: 'Northstar Studio',
    rootManagerName: 'Rowan',
  });
  const token = (await call('credential', { operationId: randomUUID() })).token;
  hidden.push(token);
  assert.equal((await tool(token, 'identity')).ownerId, (await call('identity')).ownerId);
  assert.equal((await call('runtime')).runnerAvailable, false);
  service(base, 'restart', 'hive');
  service(base, 'up', '-d', ...upFlags, '--wait', 'hive');
  assert.equal(
    (await call('organization')).snapshot.organization.rootAgentId,
    setup.organization.rootAgentId,
  );
  checkLogs(base, 'hive', 'offline');
  console.log('Runner-off browser, REST, MCP, Host/Origin and volume restart passed');
  return { page, call, token, agentId: setup.organization.rootAgentId };
}

async function runSource(browser) {
  const { page, call, token, agentId } = await install(browser);
  let destination = 'https://api.anthropic.com';
  if (!paid) {
    service(source, 'up', '-d', 'provider');
    destination =
      (await until(
        () =>
          service(source, 'logs', '--no-log-prefix', '--no-color', 'provider').match(
            /https:\/\/provider:\d+/,
          )?.[0],
        30,
        'Controlled provider did not start',
      )) + '/prefix';
    if (remote)
      env.DRILL_CA = service(source, 'exec', '-T', 'provider', 'cat', '/fixture/ca.pem') + '\n';
    else assert.ok(existsSync(join(fixture, 'ca.pem')));
  }
  service(source, 'up', '-d', ...upFlags, '--wait', 'hive', 'relay');
  const sourceRunner = await enrollWorker(call, source);
  for (const svc of ['hive', 'relay', 'runner']) {
    const id = service(source, 'ps', '-q', svc);
    const info = JSON.parse(invoke([], ['inspect', id]))[0];
    assert.ok(info.Image.startsWith('sha256:'));
    if (candidate) {
      const image = svc === 'runner' ? env.HIVE_RUNNER_IMAGE : env.HIVE_SERVER_IMAGE;
      assert.equal(info.Image, invoke([], ['image', 'inspect', '--format', '{{.Id}}', image]));
    }
    if (svc === 'runner') {
      assert.equal(Object.keys(info.NetworkSettings.Ports).length, 0);
      assert.ok(!info.Mounts.some((m) => m.Destination === '/data'));
    } else if (svc === 'hive')
      assert.ok(!info.Mounts.some((m) => m.Destination === '/run/secrets/recovery'));
    console.log(svc + ' image ' + info.Image);
  }
  service(
    source,
    'exec',
    '-T',
    '--user',
    '20000:20000',
    'runner',
    'sh',
    '-ec',
    'test ! -r /run/secrets/identity && test ! -x /run/workers && test ! -r /run/secrets/recovery && test ! -r /run/secrets/service && test ! -x /run/hive',
  );
  const config = await configure(call, agentId, destination);
  config.runnerId = sourceRunner;
  const answer = 'Confirmed ' + randomUUID();
  if (!paid) {
    config.handoff = { name: randomUUID() + '.txt', text: randomUUID() };
    hidden.push(config.handoff.name, config.handoff.text);
    script(answer, 2500, config.handoff);
  }
  await call('tickets', {
    operationId: randomUUID(),
    body:
      'Use ticket_message_append exactly once on NS-1. Set body to exactly "' +
      answer +
      '". Use a fresh UUID operationId. Do nothing else.',
  });
  assert.ok(!(await call('tool-policy')).authorizations.some((r) => r.approved));
  assert.equal((await call('tickets/work/' + agentId)).readiness.status, 'authorization-required');
  assert.equal((await call('runtime')).attempts.length, 0);
  if (!paid) {
    assert.equal(requests().length, 0);
    await setRuntime(call, sourceRunner, config.ben, true);
    await setRuntime(call, sourceRunner, config.ada, true);
    assert.equal((await call('runtime')).attempts.length, 0);
    assert.equal(requests().length, 0);
  }
  await setRuntime(call, sourceRunner, agentId, true);
  if (!paid) {
    await until(() => requests().length === 1, limits.seconds, 'No controlled HTTPS admission');
    service(
      source,
      'exec',
      '-T',
      'runner',
      'node',
      '-e',
      `
      const fs=require('node:fs');
      const found=fs.readdirSync('/proc').filter(n=>/^\\d+$/.test(n)).some(pid=>{
        const path='/proc/'+pid+'/status';
        if(!fs.existsSync(path))return false;
        const status=fs.readFileSync(path,'utf8');
        return /^Uid:\\s+20000\\s+20000\\s/m.test(status)&&/^Gid:\\s+20000\\s+20000\\s/m.test(status);
      });
      process.exit(found?0:1);
    `,
    );
  }
  await verifyEffect(call, token, answer, 0);
  console.log(
    'One scoped action confirmed over independent @modelcontextprotocol/client ' + mcpVersion,
  );
  if (paid) {
    console.log('Trusted SHA ' + operator.HIVE_TRUSTED_SHA + ' limits ' + JSON.stringify(limits));
    checkLogs(source, 'hive', 'trusted');
    checkLogs(source, 'runner', 'trusted');
    checkLogs(source, 'relay', 'trusted');
    return;
  }
  const before = await call('providers');
  config.fileId = await verifyHandoff(call, page, config.handoff);
  const snapshot = JSON.parse(cli(source, ['backup', '--output', '/snapshots/company']));
  await setRuntime(call, sourceRunner, agentId, false);
  await config.save({ kind: 'grant', id: config.keyId, agentId: config.ben, grant: false });
  service(source, 'stop', 'hive', 'runner', 'relay');
  checkLogs(source, 'hive', 'before');
  checkLogs(source, 'runner', 'before');
  checkLogs(source, 'relay', 'before');
  const input = ['--input', '/snapshots/company', '--manifest-sha256', snapshot.manifestSha256];
  const report = JSON.parse(
    cli(source, ['source-report', ...input, '--output', '/snapshots/source.json']),
  );
  assert.ok(report.lastSequence > report.cutoff);
  assert.equal(report.pendingAttempts.length, 0);
  console.log('Controlled execution, child permissions, snapshot and source isolation passed');
  await recover(browser, config, input, report, before, token);
}

async function recover(browser, config, input, report, before, oldToken) {
  const previous = env.HIVE_SERVICE_FILE;
  env.HIVE_SERVICE_FILE = credential('new-service');
  const meta = JSON.parse(cli(restored, ['restore', ...input]));
  assert.equal(meta.paused, true);
  cli(restored, ['recover-owner'], recoveredPassword);
  const review = [
    'reconcile',
    '--report',
    '/snapshots/source.json',
    '--report-sha256',
    report.reportSha256,
    '--source-isolated',
    '--effects-settled',
    '--confirm-access',
  ];
  const resume = ['resume', '--report-sha256', report.reportSha256];
  cli(restored, resume, recoveredPassword, 'reconcile-before-resume');
  service(restored, 'up', '-d', ...upFlags, '--wait', 'hive');
  const page = await browser.newPage();
  const call = api(page);
  await call('sign-in', { password }, 401);
  await call('sign-in', { password: recoveredPassword });
  assert.equal(
    (await fetch(url + '/mcp', { headers: { Authorization: 'Bearer ' + oldToken } })).status,
    401,
  );
  const after = await call('providers');
  assert.equal(after.paused, true);
  assert.equal(after.companyId, before.companyId);
  assert.equal(after.vaultId, before.vaultId);
  assert.deepEqual(
    after.bindings,
    before.bindings.map((b) => ({ ...b, reason: 'paused' })),
  );
  assert.deepEqual(after.keys, before.keys);
  assert.deepEqual(after.connections, before.connections);
  const approved = async () => (await call('tool-policy')).authorizations.filter((r) => r.approved);
  // Restoring company data must not authorize any old enrollment, even while paused.
  assert.deepEqual(await approved(), []);
  assert.equal((await call('runtime')).attempts.length, 1);
  assert.equal(requests().length, 3);
  assert.equal(await verifyHandoff(call, page, config.handoff), config.fileId);
  await call('tickets', { operationId: randomUUID(), body: 'paused' }, 409);
  service(restored, 'stop', 'hive');
  cli(restored, review, recoveredPassword, 'runner-offline');
  const current = env.HIVE_RECOVERY_FILE;
  env.HIVE_RECOVERY_FILE = recoveryKey('other.pem').path;
  service(restored, 'up', '-d', ...upFlags, '--force-recreate', 'relay');
  await runnerReady(restored);
  cli(restored, review, recoveredPassword, 'recovery-key-mismatch');
  env.HIVE_RECOVERY_FILE = current;
  service(restored, 'up', '-d', ...upFlags, '--force-recreate', 'relay');
  await runnerReady(restored);
  cli(restored, review, recoveredPassword);
  assert.equal(requests().length, 3);
  cli(restored, resume, recoveredPassword);
  service(restored, 'up', '-d', ...upFlags, '--wait', 'hive');
  const ready = await call('providers');
  assert.equal(ready.paused, false);
  assert.deepEqual(await approved(), []);
  assert.equal(await verifyHandoff(call, page, config.handoff), config.fileId);
  console.log('Work attachment bytes, digest and later native execution denial verified');
  assert.equal(ready.keys.find((k) => k.id === config.keyId).grants.includes(config.ben), false);
  assert.equal(ready.bindings.find((b) => b.agentId === config.ben).enabled, false);
  assert.equal(ready.bindings.find((b) => b.agentId === config.ada).keyId, config.personal);
  assert.equal(ready.bindings.find((b) => b.agentId === config.ada).reason, null);
  const fresh = (await call('credential', { operationId: randomUUID() })).token;
  hidden.push(fresh);
  assert.ok(fresh !== oldToken);
  env.HIVE_RUNNER_FILE = join(scratch, 'new-identity');
  const restoredRunner = await enrollWorker(call, restored);
  assert.notEqual(restoredRunner, config.runnerId);
  assert.deepEqual(await approved(), []);
  assert.equal((await call('runtime')).attempts.length, 1);
  assert.equal(requests().length, 3);
  const answer = 'Recovered ' + randomUUID();
  script(answer, 0);
  await call('tickets/NS-1/messages', {
    operationId: randomUUID(),
    body: 'Confirm the restored assignment',
  });
  assert.equal(
    (await call('tickets/work/' + config.agentId)).readiness.status,
    'authorization-required',
  );
  assert.equal((await call('runtime')).attempts.length, 1);
  assert.equal(requests().length, 3);
  await setRuntime(call, restoredRunner, config.agentId, true);
  const grants = await approved();
  assert.equal(grants.length, 1);
  assert.equal(grants[0].runnerId, restoredRunner);
  assert.equal(grants[0].agentId, config.agentId);
  await verifyEffect(call, fresh, answer, 1);
  service(restored, 'stop', 'hive', 'runner', 'relay');
  checkLogs(restored, 'hive', 'restored');
  checkLogs(restored, 'runner', 'restored');
  checkLogs(restored, 'relay', 'restored');
  const reverse = JSON.parse(
    cli(restored, ['source-report', ...input, '--output', '/snapshots/reverse.json']),
  );
  assert.ok(reverse.lastSequence > reverse.cutoff);
  env.HIVE_SERVICE_FILE = previous;
  service(source, 'up', '-d', ...upFlags, '--force-recreate', 'relay');
  await runnerReady(source);
  cli(
    source,
    [
      'reconcile',
      '--report',
      '/snapshots/reverse.json',
      '--report-sha256',
      reverse.reportSha256,
      '--source-isolated',
      '--effects-settled',
      '--confirm-access',
    ],
    password,
  );
  cli(source, ['resume', '--report-sha256', reverse.reportSha256], password);
  service(source, 'up', '-d', ...upFlags, '--wait', 'hive');
  await call('sign-in', { password });
  assert.equal(
    (await call('providers')).keys.find((k) => k.id === config.keyId).grants.includes(config.ben),
    false,
  );
  assert.equal(requests().length, 4);
  assert.ok(proof.some((event) => event.reason === 'recovery-key-mismatch'));
  assert.ok(proof.some((event) => event.reason === 'later-access-denied'));
  const cliLogs = proof.map((event) => JSON.stringify(event)).join('\n');
  assert.ok(hidden.every((key) => !cliLogs.includes(key)));
  assert.equal(
    run('python3', ['scripts/collect-logs.py', join(scratch, 'cli')], cliLogs).status,
    0,
  );
  console.log(
    'Paused restore, offline and wrong-key denials, encrypted reuse, one new effect and switch-back passed',
  );
}

async function runnerReady(stack) {
  await until(
    () =>
      service(stack, 'logs', '--no-color', '--no-log-prefix', 'relay').includes('runner.listening'),
    20,
    'Runner did not become ready',
  );
}

let browser;
let cleanup = base;
try {
  mkdirSync(fixture, { mode: 0o700 });
  if (!paid) writeFileSync(join(fixture, 'expected-key'), value, { mode: 0o600 });
  if (remote) {
    console.log(
      'Remote Docker engine, supplying synthetic fixtures through Compose secrets and configs',
    );
    env.DRILL_IDENTITY = 'pending-enrollment';
    env.DRILL_CA = 'waiting-for-controlled-provider';
    env.DRILL_PROVIDER = readFileSync('runners/claude/test/provider.ts', 'utf8');
    env.DRILL_EXPECTED = value;
  }
  const key = recoveryKey('recovery.pem');
  env.HIVE_RECOVERY_FILE = key.path;
  env.HIVE_RECOVERY_KEY_ID = key.id;
  env.HIVE_SERVICE_FILE = credential('service');
  cleanup = paid ? source : restored;
  if (candidate) {
    for (const image of [env.HIVE_SERVER_IMAGE, env.HIVE_RUNNER_IMAGE]) {
      if (run('docker', ['image', 'inspect', image]).status !== 0)
        throw new Error('Missing local candidate image ' + image);
    }
    // Compose run (backup, restore and resume) does not inherit flags from compose up.
    for (const stack of [source, restored]) {
      const { services } = JSON.parse(service(stack, 'config', '--format', 'json'));
      for (const role of ['hive', 'relay', 'runner']) {
        assert.ok(!services[role].build, role + ' must not build a missing candidate image');
        assert.equal(services[role].pull_policy, 'never', role + ' must not pull a replacement');
      }
    }
  }
  browser = await chromium.launch();
  await runSource(browser);
} catch (error) {
  const stack = String(error.stack)
    .split('\n')
    .filter((line) => line.includes('/tests/self-host/drill.mjs:'))
    .slice(0, 5);
  const message = String(error.message)
    .split('\n')[0]
    .replace(/https?:\/\/[^ ]+/g, '[REDACTED]');
  const description = [error.name + ' ' + message, ...stack].join('\n');
  console.error(
    hidden.reduce((text, secret) => text.replaceAll(secret, '[REDACTED]'), description),
  );
  process.exitCode = 1;
} finally {
  try {
    await browser?.close();
  } finally {
    try {
      service(cleanup, 'down', '--volumes', '--remove-orphans');
      if (cleanup === restored) service(source, 'down', '--volumes', '--remove-orphans');
      for (const suffix of ['hive', 'runner']) {
        const image = name + '-' + suffix;
        if (run('docker', ['image', 'inspect', image]).status === 0)
          invoke([], ['image', 'rm', image]);
      }
      for (const type of ['container', 'volume', 'network']) {
        assert.equal(
          invoke(
            [],
            [
              type,
              'ls',
              ...(type === 'container' ? ['--all'] : []),
              '--filter',
              'label=com.docker.compose.project=' + name,
              '--quiet',
            ],
          ),
          '',
        );
      }
      console.log('Removed drill containers, volumes, networks and local image tags for ' + name);
    } finally {
      rmSync(scratch, { recursive: true });
    }
  }
}
