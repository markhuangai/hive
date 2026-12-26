import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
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
import { json, read } from '../src/http.ts';
import { loadVault } from '../src/vault.ts';
import { claudePath, claudeVersion } from '../src/session.ts';

test('portable Claude uses one verified pin and refuses conflicting worker modes', () => {
  const portable = ['--portable-container'];
  const claude = { HIVE_HARNESS: 'claude' };
  assert.equal(claudeVersion(portable, claude), '2.1.347');
  assert.equal(claudePath(portable, claude), '/usr/local/share/hive-cli/2.1.347/claude');
  for (const key of [
    'HIVE_RUNNER_URL',
    'HIVE_RUNNER_FILE',
    'HIVE_RUNNER_NAME',
    'HIVE_WORKER_SOCKET',
    'HIVE_CLAUDE_SHA256',
  ]) {
    assert.throws(
      () => claudeVersion(portable, { ...claude, [key]: 'fixture' }),
      /conflicting-portable/,
    );
  }
  const codex = { HIVE_HARNESS: 'codex' };
  assert.throws(() => claudeVersion(portable, codex), /conflicting-portable/);
  assert.equal(claudeVersion([], codex), undefined);
  assert.equal(
    claudePath([], { ...claude, HIVE_CLAUDE_SHA256: 'fixture' }),
    '/usr/local/bin/claude',
  );
  const pin = ['--claude-version', '2.1.300'];
  assert.equal(claudePath(pin, claude), '/usr/local/share/hive-cli/2.1.300/claude');
  for (const args of [
    [...portable, ...pin],
    [...pin, ...portable],
    ['--claude-version', 'latest'],
    ['--claude-version'],
  ]) {
    assert.throws(() => claudeVersion(args, claude));
  }
});

type Runner = {
  id: string;
  name: string;
  available: boolean;
  workspace: boolean;
  shell: boolean;
  compatible: boolean;
  harness: 'claude' | 'codex' | null;
  epoch: number;
  capacity: number;
  revoked: boolean;
  assignments: string[];
};
type Attempt = {
  id: string;
  actionKind: string;
  runnerId: string;
  agentId: string;
  costUsd: number | null;
  status: string;
  reason: string;
  tool: string | null;
  ticketKey: string;
};
type Registration = { id: string; token: string };
const mode = process.env.HIVE_WORKER_TEST_MODE === 'guest' ? 'guest' : 'compose';
const sharedRevision =
  mode === 'compose' ? process.env.HIVE_TEST_IMAGE_REVISION || undefined : undefined;
const buildRevision = sharedRevision ?? 'guest-test';
const binary = process.env.HIVE_TEST_BINARY ?? '../../server/target/release/hive';

test(
  'two remote workers hand off a Work file over verified HTTPS and fence late requests',
  { timeout: 900_000 },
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
    let offline: string | undefined;
    let draining = true;
    let stale = false;
    let mismatched = false,
      repeatedLaunch = false;
    let staleReport = false;
    let lost = false;
    let revokeNext = false;
    let replayChecked = false;
    const progressId = randomUUID();
    let progressLost = false;
    let progressReplayed = false;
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
    const inventory = async (): Promise<Runner[]> => (await api('runners')).runners;
    const attempts = async (): Promise<Attempt[]> => (await api('runtime')).attempts;
    async function provider(req: IncomingMessage, res: ServerResponse) {
      if (req.headers.authorization !== 'Bearer ' + providerKey) return json(res, 401);

      const body = JSON.parse((await read(req)).toString());
      assert.equal(body.model, model);
      const messages = body.input.filter((item: { role?: string }) => item.role === 'user');
      const action = JSON.parse(
        messages
          .flatMap((item: { content: { text: string }[] }) => item.content)
          .find((block: { text: string }) => block.text?.includes('"claimId"')).text,
      );
      const { agentId, ticketKey, claimId, orgRevision } = action;
      const results = body.input.filter(
        (item: { type: string }) => item.type === 'function_call_output',
      );
      const turn = results.length;
      const output = JSON.stringify(results.at(-1)?.output ?? '');
      const write = {
        operationId: randomUUID(),
        ticketKey,
        expectedAttemptId: claimId,
      };
      const path = publish.path;
      let name: string, input: object;
      if (action.actionKind === 'review' && turn === 0) {
        name = 'attachment_copy';
        input = { attachmentId: action.ticket.attachments[0].id, path: './memo.txt' };
      } else if (action.actionKind === 'review' && turn === 1) {
        assert.ok(
          output.includes('invalid-input') && output.includes('workspace-relative'),
          'Copy must explain how to fix an invalid path',
        );
        const { attachments } = await api('tickets/NS-1/attachments');
        name = 'attachment_copy';
        input = { attachmentId: attachments[0].id, path };
      } else if (action.actionKind === 'review' && turn === 2) {
        name = 'exec_command';
        input = { cmd: 'cat memo.txt' };
      } else if (action.actionKind === 'review') {
        assert.ok(output.includes(marker), 'Review received a copy in a fresh workspace');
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
          name = 'exec_command';
          input = { cmd: 'printf %s ' + marker + ' > memo.txt && echo hive-write-ok' };
        } else if (turn <= 3) {
          if (turn === 1) {
            const cause = [
              'No such file',
              'Permission denied',
              'not found',
              'Unknown tool',
              'Failed to spawn',
              'failed to start',
              'not supported',
              'unrecognized',
              'Operation not permitted',
            ].find((reason) => output.includes(reason));
            assert.ok(
              output.includes('hive-write-ok'),
              'Native file creation failed: ' + (cause ?? 'no acknowledgement'),
            );
          } else if (turn === 2) {
            assert.equal((await api('tickets/NS-1/attachments')).attachments.length, 0);
            assert.ok(
              output.includes('invalid-input') &&
                output.includes('workspace-relative') &&
                !output.includes('/scratch/'),
              'Publish must explain how to fix an absolute path without echoing it',
            );
            const hive = body.tools.find((tool: { name?: string }) => tool.name === 'mcp__hive');
            for (const tool of ['attachment_publish', 'attachment_copy']) {
              const definition = hive?.tools.find((t: { name: string }) => t.name === tool);
              assert.ok(
                definition?.description.includes('workspace-relative'),
                tool + ' must advertise the path requirement',
              );
            }
          } else
            assert.ok(
              output.includes('digest'),
              'Missing attachment digest: ' +
                (['invalid-input', 'tool-unconfirmed', 'attachment-denied'].find((reason) =>
                  output.includes(reason),
                ) ?? 'no receipt'),
            );
          name = 'attachment_publish';
          input =
            turn === 1
              ? { operationId: randomUUID(), path: '/scratch/20000/work/memo.txt' }
              : publish;
        } else if (turn === 4 || turn === 5) {
          name = 'ticket_progress';
          input = {
            ...write,
            operationId: progressId,
            completed: 'Published memo',
            next: 'Verify contents',
            attachmentIds: [(await api('tickets/NS-1/attachments')).attachments[0].id],
          };
        } else {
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
            requiredFiles: ['verified.txt'],
            context: 'Read the published memo and verify its content.',
            attachmentIds: [(await api('tickets/NS-1/attachments')).attachments[0].id],
          };
        }
      } else {
        if (turn > 3) {
          const id = 'resp_' + randomUUID();
          const item = {
            id: 'msg_' + randomUUID(),
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Submitted' }],
          };
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          for (const [type, extra] of [
            ['response.created', { response: { id, status: 'in_progress', output: [] } }],
            ['response.output_item.done', { output_index: 0, item }],
            [
              'response.completed',
              {
                response: {
                  id,
                  status: 'completed',
                  output: [item],
                  usage: { input_tokens: 15, output_tokens: 8, total_tokens: 23 },
                },
              },
            ],
          ] as const)
            res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...extra }) + '\n\n');
          res.end();
          return;
        }
        assert.equal(agentId, second);
        assert.equal(action.ticket.progress.completed, 'Published memo');
        assert.equal(action.ticket.attachments.length, 1);
        if (turn === 0) {
          name = 'attachment_copy';
          input = { attachmentId: action.ticket.attachments[0].id, path };
        } else if (turn === 1) {
          name = 'exec_command';
          input = { cmd: 'cat memo.txt && cp memo.txt verified.txt' };
        } else if (turn === 2) {
          assert.ok(output.includes(marker), 'Fresh worker received the exact published bytes');
          readVerified = true;
          name = 'attachment_publish';
          input = { path: 'verified.txt', operationId: randomUUID() };
        } else {
          const { attachments } = await api('tickets/NS-1/attachments');
          const receipt = attachments.find((a: { name: string }) => a.name === 'verified.txt');
          assert.ok(receipt && output.includes(receipt.id), 'required file receipt');
          const raw = results.at(-1).output;
          const text = typeof raw === 'string' ? raw : raw[0].text;
          const published = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
          assert.deepEqual(published.submissionFields, {
            ticketKey,
            expectedAttemptId: claimId,
            attachmentIds: [receipt.id],
          });
          name = 'ticket_submit';
          input = {
            ...published.submissionFields,
            operationId: randomUUID(),
            result: 'Checked',
            evidence: [{ kind: 'note', body: 'Verified' }],
          };
        }
      }
      sends++;
      sent.push(name);
      const id = 'resp_' + randomUUID();
      const item = {
        id: 'fc_' + randomUUID(),
        type: 'function_call',
        ...(name === 'exec_command' ? {} : { namespace: 'mcp__hive' }),
        name,
        arguments: JSON.stringify(input),
        call_id: 'call_' + randomUUID(),
      };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const event = (type: string, extra: object) =>
        res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...extra }) + '\n\n');
      event('response.created', { response: { id, status: 'in_progress', output: [] } });
      event('response.output_item.done', { output_index: 0, item });
      event('response.completed', {
        response: {
          id,
          status: 'completed',
          output: [item],
          usage: { input_tokens: 15, output_tokens: 8, total_tokens: 23 },
        },
      });
      res.end();
    }
    async function proxy(req: IncomingMessage, res: ServerResponse) {
      if (req.url === '/fixture/v1/responses') return provider(req, res);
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
              harness: 'codex',
              buildRevision,
              protocolVersion: 1,
              cliVersion: '0.177.4',
              occupied: 0,
              quarantined: 0,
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
      const dropped = body?.method === 'tools/call' && body.params?.name === 'ticket_delegate';
      if (dropped) offline = id;
      const revoke = revokeNext && req.url === '/runner/v1/relay';
      if (revoke) {
        revokeNext = false;
        await api('runners', {
          action: 'revoke',
          id,
          expectedEpoch: (await inventory()).find((row) => row.id === id)!.epoch,
          operationId: randomUUID(),
        });
      }
      if (req.url === '/runner/v1/attachments' && body?.kind === 'publish' && !replayChecked) {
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
      if (
        req.url === '/runner/v1/attachments' &&
        body?.kind === 'publish' &&
        body.operationId === publish.operationId &&
        replayChecked
      ) {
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
      const response =
        draining && req.url === '/runner/v1/poll'
          ? await forward(req.url, Buffer.from(JSON.stringify({ ...body, capacity: 0 })))
          : await forward();
      const status = response.statusCode!;
      if (req.url === '/runner/v1/launch' && status === 200 && !repeatedLaunch) {
        const repeated = await forward();
        repeated.resume();
        assert.equal(repeated.statusCode, 403);
        repeatedLaunch = true;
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
        res.once('close', () => response.destroy());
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
      if (
        req.url === '/runner/v1/poll' &&
        status === 200 &&
        JSON.parse(wire.toString()).job?.actionKind === 'review' &&
        !stale
      )
        revokeNext = true;
      if (body?.method === 'tools/call' && body.params?.name === 'ticket_progress') {
        assert.equal(status, 200);
        if (!progressLost) {
          assert.ok(wire.includes('Published memo'));
          progressLost = true;
          res.destroy();
          return;
        }
        progressReplayed = wire.includes('replayed');
      }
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
      HIVE_BUILD_REVISION: buildRevision,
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
      protocol: 'responses',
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
        harness: 'codex',
        agentId,
        keyId,
        connectionId,
        model,
        maxTurns: 8,
        seconds: 180,
        budget: 1,
        enabled,
        effort: null,
      });
    const matchingWorker = (r: Runner) =>
      r.available &&
      !r.revoked &&
      r.compatible &&
      r.workspace &&
      r.shell &&
      r.epoch > 0 &&
      r.harness === 'codex';
    async function permission(runnerId: string, agentId: string, approved: boolean) {
      const { revision } = await api('tool-policy');
      if (approved)
        assert.ok((await inventory()).some((r) => r.id === runnerId && matchingWorker(r)));
      const operationId = randomUUID();
      const receipt = await api('tool-policy', {
        kind: approved ? 'approveRuntime' : 'revokeRuntime',
        operationId,
        expectedRevision: revision,
        runnerId,
        agentId,
        ...(approved ? { harness: 'codex', mode: 'native_networked' } : {}),
      });
      assert.equal(receipt.operationId, operationId);
      const policy = await api('tool-policy');
      assert.equal(receipt.revision, policy.revision);
      const active = policy.authorizations.filter(
        (r: { runnerId: string; agentId: string; approved: boolean }) =>
          r.runnerId === runnerId && r.agentId === agentId && r.approved,
      );
      assert.equal(active.length, approved ? 1 : 0);
      if (approved) {
        assert.equal(active[0].harness, 'codex');
        assert.equal(active[0].mode, 'native_networked');
      }
    }
    for (const agentId of [root, second]) {
      await save({ kind: 'grant', id: keyId, agentId, grant: true });
      await bind(agentId);
    }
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
      await writeFile(file, token, { mode: 0o600 });
      const env = {
        HIVE_RUNNER_URL: origin,
        HIVE_RUNNER_FILE: file,
        HIVE_RUNNER_CAPACITY: '1',
        HIVE_BUILD_REVISION: buildRevision,
        HIVE_RUNNER_IMAGE: sharedRevision
          ? 'hive-check-' + sharedRevision + ':codex'
          : 'hive-remote-test:' + id,
        BUILDX_BUILDER: 'default',
      };
      if (mode === 'compose') {
        if (sharedRevision) {
          const metadata = execFileSync(
            'docker',
            [
              'image',
              'inspect',
              '--format',
              '{{index .Config.Labels "ai.hive.variant"}} {{index .Config.Labels "org.opencontainers.image.revision"}}',
              env.HIVE_RUNNER_IMAGE,
            ],
            { encoding: 'utf8' },
          ).trim();
          assert.equal(metadata, 'codex ' + sharedRevision);
        }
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
                'compat/compose.remote.yaml',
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
        projects.push(async () => {
          await compose('down', '--volumes');
          if (!sharedRevision)
            await promisify(execFile)('docker', ['image', 'rm', env.HIVE_RUNNER_IMAGE]);
        });
        if (sharedRevision) {
          await compose('pull', 'bootstrap');
          await compose('up', '--no-build', '--pull', 'never', '-d', '--wait', 'runner');
        } else {
          await compose('up', '--build', '-d', '--wait');
        }
      } else {
        await writeFile(join(folder, 'ca.pem'), cert);
        await writeFile(join(folder, 'name'), name);
        start(
          'bash',
          ['tests/self-host/guest.sh', folder, String(port)],
          { ...process.env },
          '../..',
        );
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
          (row) => matchingWorker(row) && row.capacity === 0,
        ),
      240000,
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
    draining = false;
    await until('Both enrolled workers report capacity without authority', async () =>
      matchesPair(
        await inventory(),
        [alpha, bravo],
        (row) => matchingWorker(row) && row.capacity > 0,
      ),
    );
    assert.equal((await api('tickets/work/' + root)).readiness.status, 'authorization-required');
    assert.equal((await attempts()).length, 0);
    assert.equal(sends, 0);
    draining = true;
    await until('Both workers drained before scope changes', async () =>
      matchesPair(
        await inventory(),
        [alpha, bravo],
        (row) => matchingWorker(row) && row.capacity === 0,
      ),
    );
    // Neither enrollment nor a per-agent provider-key grant admits a worker.
    for (const agentId of [second, root])
      for (const runnerId of [alpha, bravo]) await permission(runnerId, agentId, true);
    assert.equal((await attempts()).length, 0);
    assert.equal(sends, 0);
    draining = false;
    await until('Committed handoff', async () => lost, mode === 'guest' ? 120000 : 30000);
    const [first] = await attempts();
    assert.ok(first && first.runnerId === offline);
    assert.equal(first.tool, 'ticket_delegate');
    assert.equal(first.status, 'running');
    assert.equal((await inventory()).filter((w) => w.assignments.includes('NS-1')).length, 1);
    await until('Revoked request refused', async () => stale, mode === 'guest' ? 180000 : 45000);
    assert.ok(mismatched, 'instance refusal');
    assert.ok(repeatedLaunch, 'repeat launch refusal');
    assert.ok(readVerified, 'read receipt');
    assert.ok(progressLost && progressReplayed, 'lost progress receipt replayed');
    assert.ok(replayChecked, 'replayed upload');
    assert.deepEqual(sent, [
      'exec_command',
      'attachment_publish',
      'attachment_publish',
      'attachment_publish',
      'ticket_progress',
      'ticket_progress',
      'ticket_delegate',
      'attachment_copy',
      'exec_command',
      'attachment_publish',
      'ticket_submit',
    ]);
    assert.equal(sends, sent.length);
    const rows = await attempts();
    assert.equal(rows.length, 3);
    const [review, submission, handoff] = rows;
    assert.ok(review && submission && handoff);

    assert.equal(handoff.status, 'completed');
    assert.equal(handoff.reason, 'tool-committed');
    assert.equal(submission.tool, 'ticket_submit');
    assert.equal(submission.status, 'completed');
    assert.notEqual(submission.runnerId, handoff.runnerId);
    assert.equal(review.runnerId, submission.runnerId);
    assert.equal(review.status, 'uncertain');
    assert.equal(review.reason, 'runner-revoked');
    assert.equal((await api('tickets/NS-1/attachments')).attachments.length, 2);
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
    let lastState = 'waiting for dispatch';
    await until(
      'Manager approved the same revision',
      async () => {
        const retry = (await attempts()).find(
          (row) => row.actionKind === 'review' && row.id !== review.id,
        );
        if (retry) {
          lastState = `${retry.status} (${retry.reason})`;
          if (!['starting', 'running', 'cancelling'].includes(retry.status)) {
            assert.equal(retry.status, 'completed', 'Review retry ended as ' + lastState);
            assert.equal(retry.tool, 'ticket_review_decide');
            return true;
          }
        }
        diagnostics.push('Review retry ' + lastState);
        return false;
      },
      mode === 'guest' ? 120000 : 30000,
    );
    const final = await attempts();
    assert.equal(final.length, 4);
    await until('Stale report refused', async () => staleReport);
    const surviving = (await inventory()).find((r) => !r.revoked);
    assert.ok(surviving);
    for (const agentId of [root, second]) await permission(surviving.id, agentId, false);
    assert.equal((await attempts()).length, 4);
    assert.ok(!failure);
    t.diagnostic(
      'Verified published bytes, progress, lost handoff, revocation and explicit review retry on two workers',
    );
  },
);
