import { createServer } from 'node:https';
import { request as upstreamRequest } from 'node:http';
import { tlsFixture } from './oauth-provider';
import { test, expect, type Page } from '@playwright/test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtempDisposable, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { LiveService } from './service';
import { fixtureMcpReply } from './mcp-response';

test('an upgraded portal session survives sign-out and a fresh sign-in without Codex', async ({
  page,
}) => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'hive-cookie-'));
  const path = join(home.path, 'config.yaml');
  const password = randomUUID();
  await writeFile(path, JSON.stringify({ portal: { secret: password } }), { mode: 0o600 });
  const hive = new LiveService(home.path, path);
  try {
    await hive.start();
    await page.goto(hive.url);
    const signIn = async () => {
      await page.getByLabel('Password', { exact: true }).fill(password);
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await expect(page.getByLabel('Company name')).toBeVisible();
    };
    await signIn();
    const context = page.context();
    const sessions = async () => (await context.cookies()).filter((c) => c.name === 'hive.sid');
    const [session] = await sessions();
    if (!session) throw new Error('Missing portal session');
    // Keep the real server session and reproduce its pre-upgrade cookie path.
    await context.clearCookies();
    await context.addCookies([{ ...session, path: '/' }]);
    await page.reload();
    await expect(page.getByLabel('Company name')).toBeVisible();
    await page.getByText('Account', { exact: true }).click();
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await signIn();
    await page.reload();
    await expect(page.getByLabel('Company name')).toBeVisible();
    expect((await sessions()).map((c) => c.path)).toEqual(['/api']);
  } finally {
    await hive.stop();
  }
});

test('personal Codex discovers owner OAuth on the portal-key server', async ({ request, page }) => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'hive-oauth-'));
  const dir = join(home.path, 'config');
  await mkdir(dir, { mode: 0o700 });
  const path = join(dir, 'config.yaml');
  const password = randomUUID();
  await writeFile(path, 'portal:\n  secret: "' + password + '"\n', { mode: 0o600 });
  const hive = new LiveService(home.path, path);
  try {
    await hive.start();
    const initial = await request.get(hive.url + '/mcp');
    expect(initial.status()).toBe(401);
    const metadata = hive.url + '/.well-known/oauth-protected-resource/mcp';
    expect(initial.headers()['www-authenticate']).toContain(metadata);
    expect(await (await request.get(metadata)).json()).toMatchObject({
      resource: hive.url + '/mcp',
      authorization_servers: [hive.url],
    });
    const settings = hive.url + '/api/oauth';
    const origin = { Origin: hive.url };
    expect(
      (
        await page.request.post(hive.url + '/api/sign-in', { headers: origin, data: { password } })
      ).ok(),
    ).toBe(true);
    const existing = (await page.context().cookies(hive.url + '/api/session')).find(
      (c) => c.name === 'hive.sid',
    );
    expect(existing?.path).toBe('/api');
    await page.context().addCookies([
      {
        name: 'hive.sid',
        value: 'old-cookie',
        url: hive.url + '/',
        sameSite: 'Strict',
        httpOnly: true,
      },
    ]);
    const access = await login(page, home.path, hive.url, password);
    const clients = z
      .object({ clients: z.array(z.object({ id: z.uuid() })).length(1) })
      .parse(await (await page.request.get(settings)).json());
    const grant = clients.clients[0];
    if (!grant) throw new Error('Missing owner grant');
    const headers = { Authorization: 'Bearer ' + access };
    expect((await request.get(hive.url + '/api/tickets', { headers })).status()).toBe(401);
    const init = () =>
      request.post(hive.url + '/mcp', {
        headers: { ...headers, Accept: 'application/json, text/event-stream' },
        data: {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'test', version: '1.0.0' },
          },
        },
      });
    const session = await init();
    expect(session.status()).toBe(200);
    const mcpHeaders = {
      ...headers,
      Accept: 'application/json, text/event-stream',
      'mcp-session-id': session.headers()['mcp-session-id'] ?? '',
      'mcp-protocol-version': '2025-06-18',
    };
    const call = (method: string, id?: number) =>
      request.post(hive.url + '/mcp', {
        headers: mcpHeaders,
        data: { jsonrpc: '2.0', method, id },
      });
    expect((await call('notifications/initialized')).status()).toBe(202);
    const list = await call('tools/list', 2);
    const tools = z
      .object({ result: z.object({ tools: z.array(z.object({ name: z.string() })) }) })
      .parse(fixtureMcpReply(list.status(), list.headers()['content-type'], await list.body(), 2))
      .result.tools.map((t) => t.name);
    expect(tools).toContain('tool_policy_write');
    expect(tools).toHaveLength(49);
    expect(tools).not.toContain('agent_credential_mint');
    expect(tools).toContain('mcp_catalog');
    const inventory = await request.post(hive.url + '/mcp', {
      headers: mcpHeaders,
      data: {
        jsonrpc: '2.0',
        method: 'tools/call',
        id: 3,
        params: { name: 'mcp_catalog', arguments: {} },
      },
    });
    expect(
      fixtureMcpReply(
        inventory.status(),
        inventory.headers()['content-type'],
        await inventory.body(),
        3,
      ),
    ).toMatchObject({
      result: { structuredContent: { items: [] } },
    });
    expect(tools).not.toContain('search_tools');
    expect(tools).not.toContain('call_tool');
    expect(
      (
        await request.post(hive.url + '/runner/v1/poll', {
          headers: { ...headers, Origin: hive.url, 'x-hive-runner': access },
          data: {},
        })
      ).status(),
    ).toBe(403);
    expect(
      (await page.request.post(settings + '/revoke', { headers: origin, data: grant })).ok(),
    ).toBe(true);
    expect((await init()).status()).toBe(401);
  } finally {
    await hive.stop();
  }
});

async function login(page: Page, home: string, url: string, password: string, certFile?: string) {
  const cliHome = join(home, 'codex');
  await mkdir(cliHome, { mode: 0o700 });
  await writeFile(
    join(cliHome, 'config.toml'),
    'mcp_oauth_credentials_store = "file"\n[mcp_servers.hive]\nurl = "' + url + '/mcp"\n',
  );
  const cli = resolve(
    '../runners/claude/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex',
  );
  const login = spawn(cli, ['mcp', 'login', 'hive'], {
    cwd: cliHome,
    env: {
      HOME: cliHome,
      CODEX_HOME: cliHome,
      PATH: '/usr/bin:/bin',
      BROWSER: '/bin/true',
      ...(certFile ? { SSL_CERT_FILE: certFile, CODEX_CA_CERTIFICATE: certFile } : {}),
    },
  });
  const done = once(login, 'close');
  login.stderr.resume();
  try {
    let authorization = '';
    for await (const line of createInterface({ input: login.stdout })) {
      if (line.startsWith(url + '/oauth/authorize?')) {
        authorization = line;
        break;
      }
    }
    if (!authorization) throw new Error('Codex did not discover Hive');
    const callback = new URL(authorization).searchParams.get('redirect_uri');
    if (!callback) throw new Error('Missing callback');
    await page.goto(authorization);
    await page.getByLabel('Portal password').fill(password);
    const response = page.waitForRequest((r) => r.url().startsWith(callback + '?'));
    await page.getByRole('button', { name: 'Authorize Codex' }).click();
    const incoming = await response;
    expect(await incoming.headerValue('cookie')).toBeNull();
    expect((await done)[0]).toBe(0);
    const saved = await readFile(join(cliHome, '.credentials.json'), 'utf8');
    const access = /oat_[a-zA-Z0-9]{40}/.exec(saved)?.[0];
    if (!access) throw new Error('No access token persisted');
    return access;
  } finally {
    if (login.exitCode === null) login.kill();
    await done;
  }
}

test('personal Codex on a configured HTTPS origin rejects the local HTTP fallback', async ({
  playwright,
  request,
}) => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'hive-remote-oauth-'));
  const { certFile, cert, key, pin } = await tlsFixture(home.path);
  const path = join(home.path, 'config.yaml');
  const password = randomUUID();
  await writeFile(path, 'portal:\n  secret: "' + password + '"\n', { mode: 0o600 });
  const proxy = createServer({ cert, key }, (req, res) => {
    const upstream = upstreamRequest(
      hive.url,
      { path: req.url ?? '/', method: req.method ?? 'GET', headers: req.headers },
      (reply) => {
        res.writeHead(reply.statusCode ?? 502, reply.headers);
        reply.pipe(res);
      },
    );
    upstream.on('error', () => res.destroy());
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const address = proxy.address();
  if (!address || typeof address === 'string') throw new Error('Missing proxy port');
  const origin = 'https://localhost:' + String(address.port);
  const hive = new LiveService(home.path, path, origin);
  const browser = await playwright.chromium.launch({
    args: ['--ignore-certificate-errors-spki-list=' + pin],
  });
  try {
    await hive.start();
    expect((await request.get(hive.url + '/.well-known/oauth-authorization-server')).status()).toBe(
      403,
    );
    const page = await browser.newPage();
    await login(page, home.path, origin, password, certFile);
  } finally {
    await browser.close();
    await hive.stop();
    proxy.closeAllConnections();
    await proxy[Symbol.asyncDispose]();
  }
});
