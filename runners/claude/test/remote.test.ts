import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtempDisposable, readFile, rename, writeFile } from 'node:fs/promises';
import {
  createServer as createProxy,
  request,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { createServer } from 'node:https';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { CompactEncrypt, importSPKI } from 'jose';
import { hive } from '../src/hive.ts';
import { json, read } from '../src/http.ts';
import { loadVault } from '../src/vault.ts';

type Runner = {
  id: string;
  name: string;
  available: boolean;
  workspace: boolean;
  epoch: number;
  capacity: number;
  revoked: boolean;
  assignments: string[];
};
type Attempt = {
  id: string;
  runnerId: string;
  agentId: string;
  costUsd: number | null;
  status: string;
  reason: string;
  tool: string | null;
  ticketKey: string;
};
type Registration = { id: string; token: string };
const mode = process.env.HIVE_WORKER_TEST_MODE ?? 'local';
const binary = process.env.HIVE_TEST_BINARY ?? '../../server/target/release/hive';

test(
  'two remote workers hand off a Work file over verified HTTPS and fence late requests',
  { timeout: mode === 'local' ? 100_000 : 900_000 },
  async (t) => {
    const directory = await mkdtempDisposable('/tmp/hive-remote-');
    const dir = directory.path;
    const children: ChildProcess[] = [];
    const projects: (() => Promise<void>)[] = [];
    const bootIds = new Set<string>();
    const diagnostics: string[] = [];
    const hidden: string[] = ['PRIVATE KEY'];
    let leaked = false;
    let failure: unknown;
    let address = '';
    function start(bin: string, args: string[], env: NodeJS.ProcessEnv, cwd?: string) {
      const child = spawn(bin, args, {
        cwd,
        env: { PATH: process.env.PATH, ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      children.push(child);
      child.once('error', (error) => {
        failure = error;
      });
      createInterface({ input: child.stderr }).on('line', (line) => {
        if (hidden.some((value) => line.includes(value))) leaked = true;
        if (!line.startsWith('{')) return;
        const event = JSON.parse(line);
        if (event.event === 'listening') address = 'http://' + event.address;
        if (event.reason && /^[\w.-]+$/.test(event.reason))
          diagnostics.push(event.event + ' ' + event.reason);
      });
      createInterface({ input: child.stdout }).on('line', (line) => {
        const boot = /^HIVE_BOOT_ID=([a-f0-9-]{36})/.exec(line);
        if (boot) bootIds.add(boot[1]!);
      });
      return child;
    }
    async function until(label: string, condition: () => Promise<boolean>, ms = 30000) {
      const end = performance.now() + ms;
      while (performance.now() < end) {
        if (failure) throw failure;
        if (await condition()) return;
        await delay(150);
      }
      assert.fail(label + ' timed out. ' + diagnostics.slice(-8).join(', '));
    }
    const service = randomBytes(32).toString('base64url');
    const providerKey = randomBytes(32).toString('base64url');
    const marker = randomUUID();
    hidden.push(service, providerKey, marker);
    const ca = join(dir, 'ca.pem');
    const tlsKey = join(dir, 'tls.pem');
    const data = join(dir, 'data');
    const recovery = join(dir, 'recovery.pem');
    const secret = join(dir, 'service');
    const workerHost =
      mode === 'compose' ? 'host.docker.internal' : mode === 'guest' ? 'hive.test' : '127.0.0.1';
    const workers = new Map<string, string>();
    const sockets = new Map<string, string>();
    let openStream: IncomingMessage | undefined;
    let releasePending = false;
    let reservationStarted = 0;
    let sampledAt = 0;
    const delayedCleanup = createProxy((req, res) => {
      if (req.url !== '/release') return json(res, 200, { files: true, shell: false });
      releasePending = true;
      req.resume();
      setTimeout(() => res.destroy(), 7000).unref();
    });
    t.after(() => {
      delayedCleanup.close();
      delayedCleanup.closeAllConnections();
    });
    let offline: string | undefined;
    let draining = true;
    let incompatible = false;
    const pending = new Map<string, () => void>();
    let stale = false;
    let mismatched = false;
    let staleReport = false;
    let lost = false;
    let revokeNext = false;
    let replayChecked = false;
    let copyDenied = false;
    let readVerified = false;
    let sends = 0;
    let ciphertext = '';
    let root = '';
    const second = 'agent-' + randomUUID();
    const model = 'custom-model';
    const publish = { operationId: randomUUID(), path: 'memo.txt' };
    const sent: string[] = [];
    let cookie = '';
    async function api(path: string, input?: object, status = 200, agent?: string) {
      const response = await fetch(address + '/api/' + path, {
        method: input ? 'POST' : 'GET',
        headers: {
          ...(agent ? { authorization: 'Bearer ' + agent } : { cookie }),
          origin: address,
          'content-type': 'application/json',
          ...(input && 'operationId' in input
            ? { 'x-operation-id': String(input.operationId) }
            : {}),
        },
        ...(input ? { body: JSON.stringify(input) } : {}),
      });
      const session = response.headers.get('set-cookie');
      if (session) cookie = session.split(';')[0]!;
      const data = await response.json();
      assert.equal(
        response.status,
        status,
        path + ' ' + response.status + ' ' + (data?.error?.code ?? ''),
      );
      return data;
    }
    async function relayCount() {
      const status = await hive(
        join(dir, 'runner.sock'),
        service,
        AbortSignal.timeout(2000),
        'GET',
        '/v1/status',
      );
      return JSON.parse((await read(status)).toString()).relaySessions as number;
    }
    const inventory = async (): Promise<Runner[]> => (await api('runners')).runners;
    const attempts = async (): Promise<Attempt[]> => (await api('runtime')).attempts;
    async function provider(req: IncomingMessage, res: ServerResponse) {
      if (req.headers.authorization !== 'Bearer ' + providerKey) return json(res, 401);
      sends++;
      const body = JSON.parse((await read(req)).toString());
      assert.equal(body.model, model);
      const action = JSON.parse(body.messages[0].content);
      const { agentId, ticketKey, claimId, orgRevision } = action;
      const offered = body.tools.map((tool: { function: { name: string } }) => tool.function.name);
      const output = body.messages.at(-1).content;
      const turn = body.messages.filter(
        (message: { role: string }) => message.role === 'tool',
      ).length;
      const write = {
        operationId: randomUUID(),
        ticketKey,
        expectedAttemptId: claimId,
      };
      const path = publish.path;
      let name: string, input: object;
      if (ticketKey !== 'NS-1') {
        assert.equal(agentId, second);
        assert.ok(!pending.has(ticketKey), 'Duplicate assignment');
        await new Promise<void>((release) => pending.set(ticketKey, release));
        name = 'ticket_submit';
        input = { ...write, result: 'Checked', evidence: [{ kind: 'note', body: 'One turn' }] };
      } else if (action.actionKind === 'review' && turn === 0) {
        const { attachments } = await api('tickets/NS-1/attachments');
        name = 'attachment_copy';
        input = { attachmentId: attachments[0].id, path };
      } else if (action.actionKind === 'review' && turn === 1) {
        name = 'file_read';
        input = { path };
      } else if (action.actionKind === 'review') {
        assert.ok(
          JSON.parse(output)[0].text === marker,
          'Review received a copy in a fresh workspace',
        );
        const { revisionId, revisionNumber } = action.ticket.ticket.state;
        name = 'ticket_review_decide';
        input = {
          operationId: randomUUID(),
          ticketKey,
          expectedRevisionId: revisionId,
          expectedRevisionNumber: revisionNumber,
          expectedReviewAttemptId: claimId,
          decision: 'approve',
        };
      } else if (agentId === root) {
        if (turn === 0) {
          name = 'file_write';
          input = { path, content: marker };
        } else if (turn === 1 || turn === 2) {
          name = 'attachment_publish';
          input = publish;
        } else if (turn === 3 && mode === 'compose') {
          assert.equal(JSON.parse(output).replayed, true);
          name = 'shell_run';
          input = { command: 'echo', args: [marker] };
        } else {
          if (mode === 'compose')
            assert.ok(
              turn === 4 && JSON.parse(output)[0].text === marker + '\n',
              'Allowlisted command executed',
            );
          else assert.ok(turn === 3 && JSON.parse(output).replayed === true);
          const { activityCount, messageCount } = action.ticket.ticket;
          name = 'ticket_delegate';
          input = {
            ...write,
            expectedRevision: orgRevision,
            expectedActivityCount: activityCount,
            expectedMessageCount: messageCount,
            recipientId: second,
            title: 'Read',
            outcome: 'Report',
          };
        }
      } else {
        assert.equal(agentId, second);
        assert.ok(!offered.includes('file_read') && !offered.includes('attachment_copy'));
        if (turn === 0) {
          name = 'attachment_list';
          input = { ticketKey };
        } else if (turn === 1) {
          const { attachments } = JSON.parse(output);
          assert.equal(attachments.length, 1);
          name = 'attachment_read';
          input = { ticketKey, attachmentId: attachments[0].id };
        } else {
          assert.equal(turn, 2);
          assert.ok(JSON.parse(output).content === marker, 'The recipient saw the exact file');
          readVerified = true;
          revokeNext = true;
          name = 'ticket_submit';
          input = {
            ...write,
            result: 'Checked',
            evidence: [{ kind: 'note', body: 'Verified' }],
          };
        }
      }
      assert.ok(offered.includes(name), name + ' missing');
      sent.push(name);
      json(res, 200, {
        id: 'chatcmpl-test',
        object: 'chat.completion',
        created: 123,
        model,
        usage: { prompt_tokens: 15, completion_tokens: 8, total_tokens: 23 },
        choices: [
          {
            index: 0,
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'call_' + randomUUID(),
                  type: 'function',
                  function: { name, arguments: JSON.stringify(input) },
                },
              ],
            },
          },
        ],
      });
    }
    let withdrawalChecked = false;
    async function proxy(req: IncomingMessage, res: ServerResponse) {
      if (req.url === '/fixture/v1/chat/completions') return provider(req, res);
      if (!req.url?.startsWith('/runner/')) return json(res, 404);
      const id = workers.get(String(req.headers['x-hive-runner']));
      if (!id) return json(res, 401);
      if (!address || id === offline) return json(res, 503);
      const raw = await read(req, 16 * 1024 * 1024);
      const body = raw.length ? JSON.parse(raw.toString()) : null;
      async function forward(path = req.url, bytes = raw, extra: Record<string, string> = {}) {
        return new Promise<IncomingMessage>((resolve, reject) => {
          const upstream = request(
            address + path,
            {
              method: req.method,
              headers: {
                ...req.headers,
                ...extra,
                ...(bytes.length ? { 'content-length': bytes.length } : {}),
              },
            },
            resolve,
          );
          upstream.once('error', reject);
          upstream.end(bytes);
        });
      }
      const withdrawing =
        req.url === '/runner/v1/tool' && body?.stage === 'result' && !withdrawalChecked;
      if (withdrawing) {
        await bind(root, false);
        const blocked = await forward(
          req.url,
          Buffer.from(
            JSON.stringify({
              stage: 'start',
              tool: 'file_read',
              path: 'draft',
              callId: randomUUID(),
            }),
          ),
        );
        blocked.resume();
        assert.equal(blocked.statusCode, 403);
      }
      if (req.url === '/runner/v1/launch' && !mismatched) {
        const denied = await forward(req.url, raw, { 'x-hive-instance': randomUUID() });
        denied.resume();
        assert.equal(denied.statusCode, 403);
        const browser = await forward(req.url, raw, { cookie });
        browser.resume();
        assert.equal(browser.statusCode, 403);
        const previous = await forward(
          '/runner/v1/poll',
          Buffer.from(
            JSON.stringify({
              capacity: 1,
              claude: false,
              openai: true,
              workspace: true,
              shell: false,
              active: [],
              reports: [],
            }),
          ),
          { 'x-hive-epoch': '999' },
        );
        previous.resume();
        assert.equal(previous.statusCode, 409);
        mismatched = true;
      }
      if (req.url === '/runner/v1/poll' && body?.reports?.length && !staleReport) {
        const report = body.reports[0];
        const denied = await forward(
          req.url,
          Buffer.from(
            JSON.stringify({
              ...body,
              reports: [{ ...report, generation: report.generation + 1 }],
            }),
          ),
        );
        denied.resume();
        assert.equal(denied.statusCode, 409);
        staleReport = true;
      }
      if (req.url === '/runner/v1/tool' && body?.tool === 'shell_run' && body.stage === 'start') {
        const refused = await forward(
          req.url,
          Buffer.from(
            JSON.stringify({
              ...body,
              callId: randomUUID(),
              command: 'cat',
              args: [],
            }),
          ),
        );
        assert.equal(refused.statusCode, 200);
        assert.equal(JSON.parse((await read(refused)).toString()).decision, 'deny');
      }
      const dropped = body?.method === 'tools/call' && body.params?.name === 'ticket_delegate';
      if (dropped) offline = id;
      const revoke = revokeNext && req.url === '/runner/v1/relay';
      if (revoke) {
        revokeNext = false;
        await api('runners', {
          action: 'revoke',
          id,
          operationId: randomUUID(),
        });
      }
      if (
        mode === 'local' &&
        req.url === '/runner/v1/attachments' &&
        body?.kind === 'publish' &&
        !replayChecked
      ) {
        const rejected = await forward(
          req.url,
          Buffer.from(
            JSON.stringify({
              ...body,
              operationId: randomUUID(),
              data: Buffer.alloc(8 * 1024 * 1024 + 1).toString('base64'),
            }),
          ),
        );
        rejected.resume();
        assert.equal(rejected.statusCode, 413);
        assert.equal((await api('tickets/NS-1/attachments')).attachments.length, 0);
      }
      if (req.url === '/runner/v1/attachments' && body?.kind === 'publish' && replayChecked) {
        const rejected = await forward(
          req.url,
          Buffer.from(
            JSON.stringify({
              ...body,
              data: Buffer.from('altered').toString('base64'),
            }),
          ),
        );
        rejected.resume();
        assert.equal(rejected.statusCode, 409);
      }
      if (body?.params?.name === 'attachment_read') {
        const refused = await forward(
          '/runner/v1/attachments',
          Buffer.from(
            JSON.stringify({
              kind: 'copy',
              attachmentId: body.params.arguments.attachmentId,
            }),
          ),
        );
        refused.resume();
        assert.equal(refused.statusCode, 403);
        copyDenied = true;
      }
      if (mode === 'local' && body?.params?.name === 'ticket_review_decide') {
        const socket = sockets.get(id)!;
        await rename(socket, socket + '.offline');
        delayedCleanup.listen(socket);
        await once(delayedCleanup, 'listening');
      }
      const response =
        (draining || incompatible) && req.url === '/runner/v1/poll'
          ? await forward(
              req.url,
              Buffer.from(
                JSON.stringify({
                  ...body,
                  ...(draining ? { capacity: 0 } : { workspace: false, shell: false }),
                }),
              ),
            )
          : await forward();
      const status = response.statusCode!;
      if (withdrawing) {
        await bind(root);
        assert.equal(
          status,
          200,
          'An admitted call can report its result after automation is disabled',
        );
        withdrawalChecked = true;
      }
      if (status >= 400) diagnostics.push(req.url + ' ' + status);
      if (revoke) {
        assert.equal(status, 401);
        stale = true;
      }
      if (req.url === '/runner/v1/attachments' && body?.kind === 'publish') {
        assert.equal(status, 200);
        replayChecked = true;
      }
      if (req.method === 'GET') {
        if (mode === 'local' && pending.size === 2 && status === 200) {
          openStream = response;
        } else res.once('close', () => response.destroy());
        response.pipe(res.writeHead(status, response.headers));
        return;
      }
      const wire = await read(response, 16 * 1024 * 1024);
      assert.ok(
        !wire.includes(providerKey) &&
          !wire.includes(service) &&
          (!ciphertext || !wire.includes(ciphertext)),
        'Worker received a host credential',
      );
      if (dropped) {
        assert.equal(status, 200);
        assert.ok(
          (await attempts()).some((row) => row.runnerId === id && row.tool === 'ticket_delegate'),
          'The handoff committed before disconnection',
        );
        lost = true;
        res.destroy();
        return;
      }
      if (mode === 'local' && req.url === '/runner/v1/poll' && status === 200) {
        const reply = JSON.parse(wire.toString());
        if (reply.job?.ticketKey === 'NS-5') {
          // Simulate a worker clock ahead of the host by ten minutes.
          sampledAt = reply.job.leaseUntil * 1000 - reply.job.remainingMs;
          reply.job.leaseUntil -= 600;
          return json(res, 200, reply);
        }
      }
      res.writeHead(status, response.headers).end(wire);
    }
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        '1',
        '-keyout',
        tlsKey,
        '-out',
        ca,
        '-subj',
        '/CN=Hive remote fixture',
        '-addext',
        'subjectAltName=IP:127.0.0.1,DNS:host.docker.internal,DNS:hive.test',
      ],
      { stdio: 'ignore' },
    );
    const cert = await readFile(ca, 'utf8');
    const tls = createServer({ cert, key: await readFile(tlsKey) }, (req, res) => {
      void proxy(req, res).catch((error: unknown) => {
        failure ??= error;
        res.destroy();
      });
    });
    t.after(async () => {
      const stopped = await Promise.allSettled([
        ...projects.map((stop) => stop()),
        ...children.map(async (child) => {
          if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
          const ended = once(child, 'exit');
          child.kill();
          const timer = setTimeout(() => child.kill('SIGKILL'), 6000);
          try {
            await ended;
          } finally {
            clearTimeout(timer);
          }
        }),
      ]);
      openStream?.destroy();
      tls.close();
      tls.closeAllConnections();
      await directory.remove();
      const errors = stopped.flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : [],
      );
      if (errors.length) throw new AggregateError(errors, 'Remote fixture teardown failed');
      assert.ok(!leaked, 'Sensitive marker in process logs');
    });
    tls.listen(0, mode === 'compose' ? '0.0.0.0' : '127.0.0.1');
    await once(tls, 'listening');
    const { port } = tls.address() as { port: number };
    const origin = 'https://' + workerHost + ':' + port;
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    await writeFile(recovery, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
    await writeFile(secret, service, { mode: 0o600 });
    const shared = { HIVE_SOCKET_DIR: dir, HIVE_SERVICE_KEY_FILE: secret };
    start(process.execPath, ['src/main.ts'], {
      ...shared,
      HIVE_RECOVERY_KEY_FILE: recovery,
      NODE_EXTRA_CA_CERTS: ca,
    });
    const hostEnv = {
      ...shared,
      LLVM_PROFILE_FILE: process.env.LLVM_PROFILE_FILE,
      HIVE_RECOVERY_KEY_ID: loadVault(recovery).keyId,
      HIVE_LOCAL_CAPACITY: '0',
    };
    const serve = () =>
      start(
        binary,
        ['serve', '--listen', '127.0.0.1:0', '--data-dir', data, '--public-origin', origin],
        hostEnv,
      );
    const backend = serve();
    await until('Hive listening', async () => Boolean(address));
    const password = randomUUID();
    const code = execFileSync(
      binary,
      ['enroll-code', '--data-dir', data, '--valid-seconds', '120'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
    await api('enroll', { code, password });
    await api('sign-in', { password });
    root = (
      await api('company', {
        companyName: 'Northstar Studio',
        rootManagerName: 'Rowan',
        operationId: randomUUID(),
      })
    ).organization.rootAgentId;
    await api('organization', {
      expectedRevision: 0,
      change: {
        kind: 'sme',
        managerId: root,
        agentId: second,
        name: 'Bea',
        scale: 2,
        role: '',
        responsibilities: 'Forecast',
      },
    });
    await until('Trusted relay', async () => (await api('providers')).runnerAvailable);
    const settings = await api('providers');
    const keyId = randomUUID();
    const connectionId = randomUUID();
    const context = {
      vaultId: settings.vaultId,
      companyId: settings.companyId,
      secretId: keyId,
      privateOwner: null,
      version: 1,
      operationId: randomUUID(),
      recoveryKeyId: settings.recoveryKeyId,
    };
    ciphertext = await new CompactEncrypt(Buffer.from(providerKey))
      .setProtectedHeader({
        alg: 'RSA-OAEP-256',
        enc: 'A256GCM',
        kid: context.recoveryKeyId,
        hive: context,
      })
      .encrypt(await importSPKI(settings.publicKey, 'RSA-OAEP-256'));
    hidden.push(ciphertext);
    let revision = settings.revision;
    async function save(fields: object) {
      revision = (
        await api('providers', {
          expectedRevision: revision,
          operationId: randomUUID(),
          ...fields,
        })
      ).revision;
    }
    await save({
      kind: 'connection',
      operationId: context.operationId,
      id: connectionId,
      name: 'Controlled',
      provider: 'openai',
      enabled: true,
      baseUrl: 'https://127.0.0.1:' + port + '/fixture/v1',
      key: {
        id: keyId,
        name: 'Team',
        version: 1,
        privateOwner: null,
        ciphertext,
      },
    });
    await save({
      kind: 'price',
      model,
      connectionId,
      rates: { input: 1, output: 2 },
    });
    await save({
      kind: 'approve',
      id: keyId,
      connectionId,
      destinationRevision: 1,
    });
    const bind = (agentId: string, enabled = true) =>
      save({
        kind: 'binding',
        agentId,
        keyId,
        connectionId,
        model,
        maxTurns: 6,
        seconds: 180,
        budget: 1,
        enabled,
        effort: null,
      });
    for (const agentId of [root, second]) {
      await save({ kind: 'grant', id: keyId, agentId, grant: true });
      await bind(agentId);
    }
    await api('tool-policy', {
      agentId: root,
      operationId: randomUUID(),
      expectedRevision: 0,
      files: 'read_write',
      web: 'off',
      shell: mode === 'compose' ? 'allowlisted' : 'off',
      commands: mode === 'compose' ? [['echo']] : [],
      hosts: [],
    });
    async function worker(name: string) {
      const { token, id }: Registration = await api('runners', {
        action: 'enroll',
        operationId: randomUUID(),
        name,
      });
      workers.set(token, id);
      hidden.push(token);
      const folder = join(dir, name);
      await mkdir(folder, { mode: 0o700 });
      const file = join(folder, 'runner.key');
      const socket = join(folder, 'tools.sock');
      sockets.set(id, socket);
      await writeFile(file, token, { mode: 0o600 });
      const env = {
        HIVE_RUNNER_URL: origin,
        HIVE_RUNNER_FILE: file,
        HIVE_RUNNER_CAPACITY: '1',
        HIVE_RUNNER_PROVIDERS: 'openai',
      };
      if (mode === 'compose') {
        const project = 'hive-remote-' + randomUUID();
        async function compose(...args: string[]) {
          try {
            await promisify(execFile)(
              'docker',
              [
                'compose',
                '--project-name',
                project,
                '--env-file',
                '/dev/null',
                '--profile',
                'runner',
                '-f',
                'compose.remote.yaml',
                '-f',
                'compose.tools.yaml',
                '-f',
                'tests/self-host/remote-worker.yaml',
                ...args,
              ],
              {
                cwd: '../..',
                env: {
                  ...process.env,
                  ...env,
                  DRILL_CA: cert,
                  DRILL_IDENTITY: token,
                },
                maxBuffer: 8 * 1024 * 1024,
              },
            );
          } catch (error) {
            const stderr = String((error as { stderr?: string }).stderr);
            const reason = stderr
              .split('\n')
              .filter(
                (line) =>
                  /error|fail|denied|unhealthy|cannot|exited/i.test(line) &&
                  !hidden.some((value) => line.includes(value)),
              )
              .at(-1);
            throw Error('Remote worker Compose ' + args[0] + ' failed ' + (reason ?? ''));
          }
        }
        projects.push(() => compose('down', '--volumes', '--rmi', 'local'));
        await compose('up', '--build', '-d', '--wait');
      } else if (mode === 'guest') {
        await writeFile(join(folder, 'ca.pem'), cert);
        await writeFile(join(folder, 'name'), name);
        start(
          'bash',
          ['tests/self-host/guest.sh', folder, String(port)],
          { ...process.env },
          '../..',
        );
      } else {
        const scratch = join(folder, 'scratch');
        await mkdir(scratch, { mode: 0o700 });
        start(process.execPath, ['src/workspace.ts'], {
          HIVE_TOOL_MODE: 'files',
          HIVE_WORKSPACE_ROOT: scratch,
          HIVE_TOOL_SOCKET: socket,
        });
        start(process.execPath, ['src/remote.ts'], {
          ...env,
          HIVE_TOOL_SOCKET: socket,
          NODE_EXTRA_CA_CERTS: ca,
        });
      }
      return id;
    }
    const alpha = await worker('alpha');
    const bravo = await worker('bravo');
    function matchesPair(rows: Runner[], pair: string[], check: (row: Runner) => boolean) {
      return (
        rows.length === 2 && pair.every((id) => rows.some((row) => row.id === id && check(row)))
      );
    }
    await until(
      'Both workers available',
      async () =>
        matchesPair(
          await inventory(),
          [alpha, bravo],
          (row) => row.available && row.workspace && row.capacity === 0,
        ),
      mode === 'local' ? 15000 : 240000,
    );
    if (mode === 'guest') {
      assert.equal(bootIds.size, 2);
      t.diagnostic('Distinct Linux boot IDs ' + Array.from(bootIds).join(' '));
    }
    await api('tickets', {
      body: 'Check this ticket',
      operationId: randomUUID(),
    });
    await delay(1100);
    assert.equal((await attempts()).length, 0);
    incompatible = mode === 'local';
    draining = false;
    if (incompatible) {
      await until('No compatible workspaces', async () =>
        matchesPair(
          await inventory(),
          [alpha, bravo],
          (row) => row.available && row.capacity === 1 && !row.workspace,
        ),
      );
      assert.equal((await attempts()).length, 0);
      incompatible = false;
    }
    await until('Committed handoff', async () => lost, mode === 'guest' ? 120000 : 30000);
    const [first] = await attempts();
    assert.ok(first && first.runnerId === offline);
    assert.equal(first.tool, 'ticket_delegate');
    assert.equal(first.status, 'running');
    assert.equal((await inventory()).filter((w) => w.assignments.includes('NS-1')).length, 1);
    await until('Revoked request refused', async () => stale, mode === 'guest' ? 180000 : 45000);
    assert.ok(mismatched && staleReport && copyDenied && readVerified && replayChecked);
    assert.deepEqual(sent, [
      'file_write',
      'attachment_publish',
      'attachment_publish',
      ...(mode === 'compose' ? ['shell_run'] : []),
      'ticket_delegate',
      'attachment_list',
      'attachment_read',
      'ticket_submit',
    ]);
    assert.equal(sends, sent.length);
    const rows = await attempts();
    assert.equal(rows.length, 3);
    const [review, submission, handoff] = rows;
    assert.ok(review && submission && handoff);
    assert.ok(withdrawalChecked);
    assert.equal(handoff.status, 'completed');
    assert.equal(handoff.reason, 'tool-committed');
    assert.equal(submission.tool, 'ticket_submit');
    assert.equal(submission.status, 'completed');
    assert.notEqual(submission.runnerId, handoff.runnerId);
    assert.equal(review.runnerId, submission.runnerId);
    assert.equal(review.status, 'uncertain');
    assert.equal(review.reason, 'runner-revoked');
    assert.equal((await api('tickets/NS-1/attachments')).attachments.length, 1);
    offline = undefined;
    await until('Reconnection with a new epoch', async () =>
      (await inventory()).some(
        (row) => row.id === first.runnerId && row.available && row.epoch > 1,
      ),
    );
    assert.equal((await attempts()).length, 3);
    assert.equal((await inventory()).filter((row) => row.revoked).length, 1);
    const control = (action: string, status = 200) =>
      api(
        'runtime',
        {
          operationId: randomUUID(),
          attemptId: review.id,
          action,
          note: 'Checked the provider and ticket receipts',
        },
        status,
      );
    await control('retry', 409);
    await control('resolve');
    await control('retry');
    await until(
      'Manager approved the same revision',
      async () =>
        (await attempts()).some(
          (row) => row.status === 'completed' && row.tool === 'ticket_review_decide',
        ),
      mode === 'guest' ? 120000 : 30000,
    );
    const final = await attempts();
    assert.equal(final.length, 4);
    if (mode === 'local') {
      const approval = final.find((row) => row.tool === 'ticket_review_decide')!;
      assert.ok(releasePending);
      assert.ok(
        Math.abs((approval.costUsd ?? 0) - 0.000093) < 1e-12,
        'Hive stored all three inference charges',
      );
      const beforeCleanup = !diagnostics.includes('runner.workspace cleanup-failed');
      delayedCleanup.close();
      delayedCleanup.closeAllConnections();
      const socket = sockets.get(approval.runnerId)!;
      await rename(socket + '.offline', socket);
      await until('Cleanup failure logged', async () =>
        diagnostics.includes('runner.workspace cleanup-failed'),
      );
      assert.ok(beforeCleanup, 'Slow cleanup must not hold the usage report');
    }
    assert.equal(final[0]?.runnerId, handoff.runnerId);
    assert.equal(sends, mode === 'compose' ? 11 : 10);
    if (mode === 'compose') {
      const calls = (await api('runtime')).toolCalls as {
        tool: string;
        decision: string;
        outcome: string;
        exitStatus: number | null;
      }[];
      const shell = calls.filter((row) => row.tool === 'shell_run');
      assert.ok(
        shell.some(
          (row) => row.decision === 'allow' && row.outcome === 'completed' && row.exitStatus === 0,
        ),
      );
      assert.ok(
        shell.some(
          (row) => row.decision === 'deny' && row.outcome === 'denied' && row.exitStatus === null,
        ),
      );
      t.diagnostic(
        'Sandboxed echo succeeded and an unapproved command was denied with durable receipts',
      );
    }
    assert.ok(!failure);
    t.diagnostic(
      mode +
        ' workers transferred one file, reconciled a lost handoff, rejected a revoked send and approved after explicit retry',
    );
    if (mode !== 'local') return;

    revision = (await api('providers')).revision;
    await save({ kind: 'off', agentId: root });
    const actor = (await api('agent-credential', { agentId: root, operationId: randomUUID() }))
      .token;
    hidden.push(actor);
    await api('tickets/NS-1/attachments', undefined, 403, actor);
    const charlie = await worker('charlie');
    const pair = [handoff.runnerId, charlie];
    await until('Replacement worker', async () =>
      matchesPair(
        (await inventory()).filter((row) => row.available),
        pair,
        (row) => row.workspace,
      ),
    );
    for (const ticketKey of ['NS-2', 'NS-3', 'NS-4', 'NS-5']) {
      await api('tickets', {
        operationId: randomUUID(),
        body: 'Check capacity',
      });
      const { ticket } = await api(
        'tickets/claim',
        { operationId: randomUUID(), ticketKey },
        200,
        actor,
      );
      await api(
        'tickets/' + ticketKey + '/delegate',
        {
          operationId: randomUUID(),
          recipientId: second,
          expectedRevision: 1,
          expectedMessageCount: ticket.messageCount,
          expectedActivityCount: ticket.activityCount,
          expectedAttemptId: ticket.state.executionAttemptId,
          title: 'Count',
          outcome: 'Report',
        },
        200,
        actor,
      );
    }
    await until('Two simultaneous sends', async () => pending.size === 2);
    assert.deepEqual([...pending.keys()].sort(), ['NS-2', 'NS-3']);
    const active = (await attempts()).filter((row) => row.status === 'running');
    assert.equal(new Set(active.map((row) => row.runnerId)).size, 2);
    assert.equal((await inventory()).filter((row) => row.assignments.length === 1).length, 2);
    await api('organization', {
      expectedRevision: 1,
      change: {
        kind: 'profile',
        agentId: second,
        managerId: root,
        role: '',
        responsibilities: 'Forecast',
        scale: 1,
      },
    });
    assert.ok((await api('tickets/work/' + second)).draining);
    const submitted = (key: string) => async () =>
      (await attempts()).some(
        (row) =>
          row.ticketKey === key && row.status === 'completed' && row.tool === 'ticket_submit',
      );
    pending.get('NS-2')!();
    await until('One active at lower Scale', submitted('NS-2'));
    await delay(1100);
    assert.ok(!(await attempts()).some((row) => row.ticketKey === 'NS-4'));
    pending.get('NS-3')!();
    await until('Last ticket admitted', async () => pending.has('NS-4'));
    const last = (await attempts()).find((row) => row.ticketKey === 'NS-4');
    assert.ok(last);
    offline = last.runnerId;
    await api('runtime', { action: 'cancel', operationId: randomUUID(), attemptId: last.id });
    await until(
      'Offline cancellation released its relay',
      async () => (await relayCount()) === 0,
      5000,
    );
    offline = undefined;
    await until('Cancellation before completion', async () =>
      (await attempts()).some((row) => row.id === last.id && row.status === 'cancelled'),
    );
    pending.get('NS-4')!();
    const previous = (await inventory()).filter((row) => row.available);
    assert.deepEqual(previous.map((row) => row.id).sort(), pair.toSorted());
    address = '';
    const exited = once(backend, 'exit');
    assert.ok(openStream && !openStream.destroyed, 'Remote MCP stream remains open');
    backend.kill();
    const clean = await Promise.race([exited.then(() => true), delay(3000).then(() => false)]);
    assert.ok(clean, 'SIGTERM should end the open remote MCP stream');
    await exited;
    serve();
    await until('Hive restart', async () => Boolean(address));
    await until('Both workers reconnect with new epochs', async () => {
      const current = (await inventory()).filter((row) => row.available);
      return matchesPair(current, pair, (row) =>
        previous.some((prior) => row.id === prior.id && row.epoch > prior.epoch),
      );
    });
    const cancelled = (await attempts()).filter((row) => row.ticketKey === 'NS-4');
    assert.equal(cancelled.length, 1);
    assert.equal(cancelled[0]?.status, 'cancelled');
    assert.equal(cancelled[0]?.tool, null);
    assert.equal(
      await relayCount(),
      0,
      'All completed, fenced and cancelled attempts released their relays',
    );
    const base = { files: 'off', web: 'off', hosts: [] };
    await api('tool-policy', {
      ...base,
      operationId: randomUUID(),
      expectedRevision: 1,
      agentId: second,
      shell: 'allowlisted',
      commands: [['echo']],
    });
    await api('runtime', {
      operationId: randomUUID(),
      attemptId: last.id,
      action: 'retry',
    });
    await api('tool-policy', {
      ...base,
      operationId: randomUUID(),
      expectedRevision: 2,
      ticketKey: 'NS-5',
      shell: 'off',
      commands: [],
    });
    // Delay the first reservation acknowledgement and drop the next one after acceptance.
    const socket = join(dir, 'runner.sock');
    const upstream = socket + '.actual';
    await rename(socket, upstream);
    let lostReservation = false;
    let dropReservation = false;
    const fault = createProxy((req, res) => {
      if (req.url === '/v1/reserve') reservationStarted = Date.now();
      const forward = request(
        {
          socketPath: upstream,
          method: req.method,
          path: req.url,
          headers: req.headers,
          agent: false,
        },
        (reply) => {
          if (dropReservation && req.url === '/v1/reserve' && reply.statusCode === 200) {
            lostReservation = true;
            reply.resume();
            res.destroy();
          } else if (req.url === '/v1/reserve') {
            setTimeout(() => reply.pipe(res.writeHead(reply.statusCode!, reply.headers)), 100);
          } else reply.pipe(res.writeHead(reply.statusCode!, reply.headers));
        },
      );
      forward.on('error', () => res.destroy());
      req.pipe(forward);
    });
    t.after(() => {
      if (fault.listening) {
        fault.close();
        fault.closeAllConnections();
      }
    });
    fault.listen(socket);
    await once(fault, 'listening');
    await api('organization', {
      expectedRevision: 2,
      change: {
        kind: 'profile',
        agentId: second,
        managerId: root,
        role: '',
        responsibilities: 'Forecast',
        scale: 2,
      },
    });
    await until('Files-only worker can skip a shell-only retry despite clock skew', async () =>
      pending.has('NS-5'),
    );
    if (mode === 'local') {
      assert.ok(
        sampledAt > 0 && sampledAt <= reservationStarted,
        'Worker deducts poll duration from a pre-reservation sample',
      );
    }
    pending.get('NS-5')!();
    await until('Oldest compatible ticket submitted', submitted('NS-5'));
    await until('Previous relay released', async () => (await relayCount()) === 0);
    const probe: Registration = await api('runners', {
      action: 'enroll',
      operationId: randomUUID(),
      name: 'Reservation probe',
    });
    hidden.push(probe.token);
    const instance = randomUUID();
    const unknown = randomUUID();
    const poll = (epoch: number, capacity: number) =>
      new Promise<IncomingMessage>((resolve, reject) => {
        const req = request(
          address + '/runner/v1/poll',
          {
            method: 'POST',
            headers: {
              origin,
              host: new URL(origin).host,
              'content-type': 'application/json',
              'x-hive-runner': probe.token,
              'x-hive-instance': instance,
              'x-hive-epoch': String(epoch),
            },
          },
          resolve,
        );
        req.on('error', reject);
        req.end(
          JSON.stringify({
            capacity,
            openai: true,
            claude: false,
            workspace: true,
            shell: true,
            active: capacity ? [unknown] : [],
            reports: [],
          }),
        );
      });
    const joined = await poll(0, 0);
    assert.equal(joined.statusCode, 200);
    const { epoch } = JSON.parse((await read(joined)).toString());
    const duplicate = await poll(0, 0);
    duplicate.resume();
    assert.equal(duplicate.statusCode, 409);

    dropReservation = true;
    try {
      await until('Shell-capable worker reserved the retry', async () => {
        const heartbeat = await poll(epoch, 2);
        assert.equal(heartbeat.statusCode, 200);
        const receipt = JSON.parse((await read(heartbeat)).toString());
        assert.equal(receipt.epoch, epoch);
        assert.deepEqual(receipt.cancel, [unknown]);
        assert.equal(receipt.job, null);
        return lostReservation;
      });
      const unsent = (await attempts()).find((row) => row.runnerId === probe.id);
      assert.equal(unsent?.ticketKey, 'NS-4');
      assert.equal(unsent.status, 'failed');
      assert.equal(unsent.reason, 'not-started');
      await until('Lost reservation released', async () => (await relayCount()) === 0);
    } finally {
      fault.close();
      fault.closeAllConnections();
      await rename(upstream, socket);
    }
    assert.ok(!failure);
    t.diagnostic(
      'Two slots drained to one, cancellation fenced a late submission and restart required a new epoch',
    );
  },
);
