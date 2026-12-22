// Run only inside installer-smoke.sh's networkless worker. All hosts resolve to this fixture.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream, readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { createServer } from 'node:https';
import { createServer as localServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { read, json } from '../src/http.ts';
import { installTools } from '../src/installers.ts';
import { createSession, prepareSession, runCli, runSetup } from '../src/session.ts';

import { nativeTurn } from './native-turn.mjs';

const harness = process.env.HIVE_HARNESS;
const buildRevision = readFileSync('revision', 'utf8');
assert.ok(harness === 'codex' || harness === 'claude');
const catalog = JSON.parse(readFileSync('installers/catalog.json'));
const cache = '/var/lib/hive-tools/';
const root = (id) => cache + id + '-' + catalog.find((entry) => entry.id === id).version;
const pat = randomBytes(20).toString('hex');
const signal = AbortSignal.timeout(90000);
const request = { direct: true, installers: ['gh'], attemptId: randomUUID() };
const repositories = '/tmp/repositories';
const git = root('git') + '/bin/git';
const remote = repositories + '/owner/repo.git';
const downloads = [];
let pulls = 0;
let setupWrites = 0;
let badDigest = true;
let hold = 0;
let interrupted;
const peer = createServer(
  {
    key: readFileSync('/fixture/key'),
    cert: readFileSync('/fixture/cert'),
  },
  async (req, res) => {
    const host = req.headers.host;
    const url = new URL(req.url, 'https://' + host);
    const entry = catalog.find((t) => t.source === url.href);
    if (entry) {
      assert.ok(!req.headers.authorization);
      downloads.push(entry.id);
      if (badDigest) return res.end('unverified');
      if (interrupted) {
        interrupted();
        return;
      }
      if (hold && entry.id === 'git') await delay(hold);
      createReadStream('/fixture/' + entry.id + '.deb').pipe(res);
      return;
    }
    if (host === 'other.example') {
      assert.ok(!req.headers.authorization);
      return res.writeHead(401, { 'www-authenticate': 'Basic' }).end();
    }
    const body = await read(req);
    if (host === 'github.com') {
      if (!req.headers.authorization)
        return res.writeHead(401, { 'www-authenticate': 'Basic' }).end();
      const decoded = Buffer.from(req.headers.authorization.slice(6), 'base64').toString();
      assert.ok(decoded.endsWith(':' + pat), 'Git must use the scoped token');
      assert.ok(url.pathname.startsWith('/owner/repo.git/'));
      const output = execFileSync(root('git') + '/libexec/git-http-backend', {
        input: body,
        env: {
          PATH: root('git') + '/bin:/usr/bin:/bin',
          GIT_EXEC_PATH: root('git') + '/libexec',
          GIT_PROJECT_ROOT: repositories,
          GIT_HTTP_EXPORT_ALL: '1',
          REMOTE_USER: 'owner',
          REQUEST_METHOD: req.method,
          PATH_INFO: url.pathname,
          QUERY_STRING: url.search.slice(1),
          CONTENT_TYPE: req.headers['content-type'] ?? '',
          CONTENT_LENGTH: String(body.length),
        },
      });
      const split = output.indexOf('\r\n\r\n');
      for (const pair of output.subarray(0, split).toString().split('\r\n')) {
        const boundary = pair.indexOf(': ');
        res.setHeader(pair.slice(0, boundary), pair.slice(boundary + 2));
      }
      return res.end(output.subarray(split + 4));
    }
    assert.equal(host, 'api.github.com');
    // The native CLIs can make background discovery requests. Keep these
    // local as well and check the public Codex plugin listing is anonymous.
    if (req.method === 'GET' && url.pathname === '/repos/openai/plugins') {
      assert.ok(!req.headers.authorization);
      return res.writeHead(404).end();
    }
    assert.ok(req.headers.authorization?.endsWith(' ' + pat), 'gh must use the bound token');
    if (req.method === 'POST' && url.pathname === '/setup-effect') {
      setupWrites++;
      return json(res, 200, { ok: true });
    }
    if (req.method === 'GET' && url.pathname === '/event-subscriptions') {
      return res.writeHead(404).end();
    }
    assert.equal(url.pathname, '/graphql');
    const { query, variables } = JSON.parse(body);
    const repository = {
      id: 'R_local',
      name: 'repo',
      nameWithOwner: 'owner/repo',
      owner: { login: 'owner' },
      url: 'https://github.com/owner/repo',
      viewerPermission: 'WRITE',
      defaultBranchRef: { name: 'main' },
      pullRequests: { nodes: [], totalCount: 0 },
    };
    const viewer = { login: 'owner' };
    if (query.includes('createPullRequest(')) {
      const { repositoryId, headRefName, baseRefName, title } = variables.input;
      assert.deepEqual(
        [repositoryId, headRefName, baseRefName, title],
        ['R_local', 'topic', 'main', 'test'],
      );
      pulls++;
      return json(res, 200, {
        data: {
          createPullRequest: { pullRequest: { id: 'PR_local', url: repository.url + '/pull/1' } },
        },
      });
    }
    json(res, 200, { data: { repository, viewer } });
  },
);
peer.listen(443, '127.0.0.1');
await once(peer, 'listening');

// Exercise the actual poll loop, heartbeat, installation barrier and per-attempt cleanup.
// A late revocation is returned by the final, post-setup check. No provider is contacted.
async function workerRound(scenarios, level = 'debug') {
  const writesBefore = setupWrites;
  const id = randomUUID();
  const identity = randomBytes(32).toString('base64url');
  writeFileSync('/tmp/identity', identity, { mode: 0o600 });
  const pending = scenarios.map((scenario) => ({
    scenario,
    operationId: randomUUID(),
    attemptId: randomUUID(),
    token: randomUUID(),
    checks: 0,
  }));
  const issued = [];
  const reports = new Map();
  const socket = '/tmp/worker-' + randomUUID();
  let duringInstall = 0;
  const service = localServer(async (req, res) => {
    assert.ok(req.headers['x-hive-runner'] === identity);
    const body = JSON.parse((await read(req)).toString() || '{}');
    if (req.url === '/runner/v1/poll') {
      assert.equal(body.protocolVersion, 2);
      assert.equal(body.buildRevision, buildRevision);
      assert.equal(body.name, 'Fixture');
      assert.equal(body.quarantined, 0);
      for (const report of body.reports) reports.set(report.attemptId, report.events[0].reason);
      if (body.active.length && !existsSync(git)) duringInstall++;
      const task = pending.shift();
      if (task) issued.push(task);
      // Let Bash finish successfully while this poll is open. Its background
      // child receives TERM only after the supervisor has saved the exit status.
      const work = '/scratch/20000/work/';
      const cleanup = issued.find(
        (s) => s.scenario === 'cleanup' && body.active.includes(s.attemptId),
      );
      if (cleanup && existsSync(work + 'child-ready') && !existsSync(work + 'finish')) {
        writeFileSync(work + 'finish', '');
        while (!existsSync(work + 'reaping')) await delay(10, undefined, { signal });
      }
      const cancel = issued.filter(
        (s) =>
          body.active.includes(s.attemptId) &&
          (s.scenario === 'waiting' ||
            (s.scenario === 'staging' && s.checks === 1) ||
            (s.scenario === 'interrupted' && setupWrites > writesBefore) ||
            (s === cleanup && existsSync(work + 'reaping')) ||
            (s.scenario === 'afterSetup' && s.checks === 2) ||
            (s.scenario === 'cancel' && existsSync(work + 'started'))),
      );
      return json(res, 200, {
        runnerId: id,
        epoch: 1,
        leaseSeconds: 15,
        cancel: cancel.map((s) => s.attemptId),
        job: task
          ? {
              harness,
              provider: harness === 'claude' ? 'claude' : 'openai',
              instance: req.headers['x-hive-instance'],
              runnerId: id,
              runnerEpoch: 1,
              direct: true,
              price: null,
              budget: null,
              attemptId: task.attemptId,
              token: task.token,
              operationId: task.operationId,
              installationId: id,
              agentId: id,
              ticketKey: 'FIX-1',
              actionId: id,
              actionKind: 'assignment',
              claimId: id,
              model: 'gpt-5.4',
              effort: null,
              slot: issued.length,
              generation: 1,
              maxTurns: 2,
              seconds: 55,
              remainingMs: task.scenario === 'timeout' ? 5000 : 55000,
              installers: ['gh'],
              tools: ['ticket_read'],
              prompt: '{}',
              connectionId: id,
              destinationRevision: 1,
              keyId: id,
              keyVersion: 1,
            }
          : null,
      });
    }
    const current = issued.find((s) => req.headers.authorization === 'Bearer ' + s.token);
    assert.ok(current);
    if (req.url === '/runner/v1/launch') {
      assert.ok(existsSync(root('gh') + '/bin/gh'), 'attempt secrets released before installation');
      assert.notEqual(current.scenario, 'waiting');
      return json(res, 200, {
        ok: true,
        environment: { GH_TOKEN: pat },
        files: [{ path: 'bound/file', value: Buffer.from(pat).toString('base64') }],
        setup: [
          'test "$(cat bound/file)" = "$GH_TOKEN"',
          'echo "$GH_TOKEN"',
          'test ! -e started',
          'git --version && gh --version',
          'touch started',
          {
            timeout: 'gh api -X POST /setup-effect && sleep 300',
            interrupted: 'gh api -X POST /setup-effect && sleep 300',
            cleanup: `
              (trap ': > reaping' TERM; touch child-ready; while :; do sleep 0.05; done) &
              until test -e finish; do sleep 0.01; done
            `,
            cancel: 'sleep 300',
            // A command reading stdin must never consume the remaining script.
            failed: 'read -r ignored || true\nexit 42',
          }[current.scenario] ?? 'true',
        ].join('\n'),
      });
    }
    if (req.url === '/runner/v1/prepare') {
      assert.deepEqual(body, {});
      current.checks++;
      if (current.scenario === 'staging') {
        // Stop after the file is ready but before the shell is admitted.
        assert.ok(existsSync('/scratch/20000/tmp/setup.bash'));
        assert.ok(!existsSync('/scratch/20000/work/started'));
        return;
      }
      // Hold the post-setup admission until the next poll cancels the attempt.
      if (current.scenario === 'afterSetup' && current.checks === 2) return;
      return json(res, current.checks === 1 ? 200 : 403, { ok: current.checks === 1 });
    }
    assert.equal(req.url, '/runner/mcp');
    if (req.method !== 'POST') return res.writeHead(405).end();
    if (body.id == null) return res.writeHead(202).end();
    const result =
      body.method === 'initialize'
        ? {
            protocolVersion: body.params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'fixture', version: '1' },
          }
        : { tools: [{ name: 'ticket_read', inputSchema: { type: 'object' } }] };
    return json(res, 200, { jsonrpc: '2.0', id: body.id, result });
  });
  service.listen(socket);
  await once(service, 'listening');
  const worker = spawn(process.execPath, ['src/remote.ts'], {
    env: {
      PATH: process.env.PATH,
      HIVE_HARNESS: harness,
      HIVE_CLAUDE_SHA256: process.env.HIVE_CLAUDE_SHA256,
      HIVE_BUILD_REVISION: 'fixture',
      HIVE_LOG: level,
      HIVE_RUNNER_NAME: 'Fixture',
      HIVE_RUNNER_CAPACITY: '3',
      HIVE_RUNNER_FILE: '/tmp/identity',
      HIVE_WORKER_SOCKET: socket,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let logs = '';
  worker.stderr.setEncoding('utf8').on('data', (s) => {
    logs += s;
  });
  const closed = once(worker, 'close');
  try {
    while (reports.size < scenarios.length && worker.exitCode === null)
      await delay(100, undefined, { signal });
    assert.equal(reports.size, scenarios.length);
    for (const record of issued) {
      const expected = {
        waiting: 'cancelled',
        staging: 'cancelled',
        failed: 'setup-failed',
        timeout: 'setup-failed',
        revoked: 'prepare-denied',
        interrupted: 'setup-failed',
        cancel: 'setup-failed',
        cleanup: 'cancelled',
        afterSetup: 'cancelled',
        corrupt: 'installer-integrity-failed',
      };
      if (['timeout', 'interrupted'].includes(record.scenario))
        assert.equal(setupWrites, writesBefore + 1);
      assert.equal(reports.get(record.attemptId), expected[record.scenario], record.scenario);
      if (expected[record.scenario] === 'setup-failed') assert.equal(record.checks, 1);
      if (['staging', 'cleanup'].includes(record.scenario)) assert.equal(record.checks, 1);
      if (record.scenario === 'afterSetup') assert.equal(record.checks, 2);
    }
    if (hold) assert.ok(duringInstall > 2, 'poll loop must stay active during a long install');
  } finally {
    worker.kill();
    await closed;
    service.close();
    const markers = [
      pat,
      Buffer.from(pat).toString('base64'),
      'cat bound/file',
      identity,
      ...issued.map((task) => task.token),
    ];
    assert.ok(
      markers.every((marker) => !logs.includes(marker)),
      'private worker diagnostic',
    );
    assert.deepEqual(readdirSync('/scratch'), []);
  }
  const events = logs
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const online = events.find((e) => e.event === 'runner.status' && e.outcome === 'online');
  if (level === 'error') assert.ok(events.every((e) => e.level === 'ERROR'));
  else assert.ok(online?.buildRevision === buildRevision && online.runnerId === id);
  for (const job of issued) {
    const records = events.filter((e) => e.executionAttemptId === job.attemptId);
    assert.ok(
      records.every(
        (e) =>
          e.operationId === job.operationId &&
          e.runnerId === id &&
          (!online || e.instanceId === online.instanceId),
      ),
    );
    assert.ok(
      records.some((e) => e.event === 'runner.failure' && e.reason === reports.get(job.attemptId)),
    );
    const installs = records.filter((e) => e.event === 'runner.install' && e.outcome !== 'started');
    assert.ok(
      installs.length &&
        installs.every(
          (e) =>
            e.stage === 'install' &&
            e.durationMs >= 0 &&
            catalog.some((entry) => entry.id === e.installer && entry.version === e.version),
        ),
    );
    if (job.scenario === 'corrupt') {
      assert.ok(
        installs.some(
          (e) =>
            e.installer === 'gh' &&
            e.outcome === 'failed' &&
            e.reason === 'installer-integrity-failed',
        ),
      );
    } else if (job.scenario !== 'waiting') {
      assert.ok(
        installs.length === 2 && installs.every((e) => ['installed', 'reused'].includes(e.outcome)),
      );
      assert.ok(
        records.some(
          (e) =>
            e.event === 'runner.setup' &&
            e.stage === 'setup' &&
            e.outcome === 'ended' &&
            e.durationMs >= 0,
        ),
      );
    }
  }
  // Send only checked worker JSON to the host collector.
  process.stdout.write(logs);
}

try {
  await assert.rejects(installTools(request, signal), /integrity-failed/);
  assert.deepEqual(readdirSync(cache), []);
  badDigest = false;
  const cancel = new AbortController();
  const received = new Promise((resolve) => {
    interrupted = resolve;
  });
  const incomplete = installTools(request, cancel.signal);
  await received;
  cancel.abort();
  await assert.rejects(incomplete, { name: 'AbortError' });
  interrupted = undefined;
  assert.deepEqual(readdirSync(cache), []);
  downloads.length = 0;
  hold = harness === 'codex' ? 16000 : 4000;
  await workerRound(['revoked', 'waiting', 'failed']);
  hold = 0;
  await workerRound(['cleanup']);
  await workerRound(['staging']);
  await workerRound(['timeout']);
  await workerRound(['interrupted', 'afterSetup']);
  const tools = await installTools(request, signal);
  assert.deepEqual(downloads, ['git', 'gh']);
  execFileSync(git, ['init', '--quiet', '--bare', '--initial-branch=main', remote], {
    env: { GIT_TEMPLATE_DIR: root('git') + '/templates' },
  });
  const session = await createSession(1);
  const environment = { GH_TOKEN: pat };
  const contents = Buffer.from('one\nline\0two\n');
  try {
    await prepareSession(
      session,
      tools,
      [{ path: '~/.ssh/test', value: contents.toString('base64') }],
      environment,
      signal,
    );
    assert.deepEqual(readFileSync(session.root + '/home/.ssh/test'), contents);
    await runSetup(
      session,
      `
      test "$(id -u)" = 20000
      test "$(stat -c %a ~/.ssh/test)" = 600
      git init --quiet -b topic
      git config user.name "Synthetic"
      git config user.email "synthetic@example.com"
      echo "bound" > message
    `,
      environment,
      signal,
    );
    // Setup leaves only local files. The real managed shell must use the private
    // environment, selected tools and helper to authenticate both remote writes.
    const command = `
      set -eu
      test ! -e "$TMPDIR/setup.bash"
      test -n "$GH_TOKEN"
      test -f ~/.ssh/test
      git add message
      git commit -q -m "local fixture"
      git remote add origin https://github.com/owner/repo.git
      git push origin topic
      if git ls-remote https://other.example/owner/repo.git; then exit 1; fi
      gh pr create --repo owner/repo --head topic --base main --title test --body fixture
      test ! -f "$XDG_CONFIG_HOME/gh/hosts.yml"
      touch pushed
    `;
    let turns = 0;
    const provider = localServer(async (req, res) => {
      const body = (await read(req, 8 * 1024 * 1024)).toString();
      assert.ok(!body.includes(pat), 'token exposed in provider request');
      const claude = harness === 'claude';
      assert.equal(
        new URL(req.url, 'http://localhost').pathname,
        claude ? '/v1/messages' : '/responses',
      );
      nativeTurn(res, JSON.parse(body), claude, ++turns === 1 ? command : undefined);
    });
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    try {
      await runCli(
        session,
        {
          provider: harness === 'claude' ? 'claude' : 'openai',
          model: harness === 'claude' ? 'claude-sonnet-4-6' : 'gpt-5.4',
          prompt: 'Publish the local fixture.',
          effort: null,
        },
        { url: 'http://127.0.0.1:' + provider.address().port, apiKey: randomUUID() },
        signal,
        environment,
      );
      assert.equal(turns, 2);
      assert.ok(existsSync(session.root + '/work/pushed'), 'managed shell did not complete');
    } finally {
      provider.closeAllConnections();
      provider.close();
    }
    assert.equal(pulls, 1);
    assert.equal(
      execFileSync(git, ['--git-dir=' + remote, 'show', 'topic:message'], { encoding: 'utf8' }),
      'bound\n',
    );
    assert.ok(!readFileSync(session.root + '/work/.git/config', 'utf8').includes(pat));
  } finally {
    await session.cleanup();
  }
} finally {
  peer.closeAllConnections();
  peer.close();
}

// New worker, same root-owned cache, no network left. No token or previous scratch survives.
await workerRound(['cancel']);
const fresh = await createSession(1);
try {
  const github = root('gh') + '/bin/gh';
  const gitOnly = await installTools({ ...request, installers: ['git'] }, signal);
  await prepareSession(fresh, gitOnly, [], {}, signal);
  await runSetup(
    fresh,
    `
    test ! -e ~/.ssh/test
    test ! -e message
    if printenv GH_TOKEN; then exit 1; fi
    if "${github}" --version; then exit 1; fi
    if echo corrupt >> "${git}"; then exit 1; fi
    if GIT_TERMINAL_PROMPT=0 git credential fill <<END
protocol=https
host=github.com

END
    then exit 1; fi
  `,
    {},
    signal,
  );
} finally {
  await fresh.cleanup();
}
writeFileSync(root('gh') + '/bin/gh', 'tampered');
await workerRound(['corrupt']);
await workerRound(['corrupt'], 'error');
console.error(harness, 'runner cache, setup, cancellation, scoped Git HTTPS and gh PR verified');
