import { createServer } from 'node:https';
import { request } from 'node:http';
import { once } from 'node:events';
import { startOAuthProvider, tlsFixture } from './oauth-provider';
import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LiveService } from './service';

test('published HTTP hostname supports portal login, ticket creation and renewal', async ({
  playwright,
}) => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'hive-published-'));
  const config = join(home.path, 'config.yaml');
  const password = randomUUID();
  await writeFile(config, JSON.stringify({ portal: { secret: password } }), { mode: 0o600 });
  const hive = new LiveService(home.path, config);
  const browser = await playwright.chromium.launch({
    args: ['--no-proxy-server', '--host-resolver-rules=MAP hive.test 127.0.0.1'],
  });
  try {
    await hive.start();
    const page = await browser.newPage();
    const url = hive.url.replace('127.0.0.1', 'hive.test');
    expect((await page.goto(url))?.status()).toBe(200);
    expect(await page.evaluate(() => window.isSecureContext)).toBe(false);
    await page.getByLabel('Password', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByLabel('Company name').fill('Northstar Studio');
    await page.getByLabel('Root manager name').fill('Rowan');
    await page.getByRole('button', { name: 'Create company' }).click();
    const chat = page.getByLabel('Message Root', { exact: true });
    await chat.fill('What can I ask you?');
    await chat.press('Enter');
    await expect(page.getByText(/Choose a provider and enable/)).toBeVisible();
    // Also keep exercising the ticket endpoint on the published HTTP origin.
    const status = await page.evaluate(async (operationId) => {
      const saved = await fetch('/api/tickets', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-operation-id': operationId },
        body: JSON.stringify({ operationId, body: 'Forecast revenue.' }),
      });
      return saved.status;
    }, randomUUID());
    expect(status).toBe(200);
    await page.getByRole('link', { name: 'Tickets', exact: true }).click();
    await page.getByRole('link', { name: 'NS-1', exact: true }).click();
    await expect(page).toHaveURL(/\/owner\/tickets\/NS-1/);
    const renewal = page.waitForResponse((r) => r.url().endsWith('/api/session'));
    await page.reload();
    const cookie = await (await renewal).headerValue('set-cookie');
    expect(cookie).toContain('hive.sid=');
    expect(cookie).not.toMatch(/; Secure/i);
    await expect(page.getByText('Forecast revenue.', { exact: true }).first()).toBeVisible();
    await page.goto(url + '/owner/settings');
    await page.getByRole('button', { name: 'Access', exact: true }).click();
    await page.getByRole('link', { name: 'Personal Codex access', exact: true }).click();
    await expect(page.getByLabel('Hive MCP URL')).toHaveValue(url + '/mcp');
    await expect(page.getByText(/OAuth requires/)).toBeVisible();
    await page.getByRole('link', { name: 'MCP connections', exact: true }).click();
    const registry = page.getByRole('region', { name: 'MCP connections', exact: true });
    await registry.getByRole('button', { name: 'Add connection' }).click();
    await registry.getByLabel('MCP authentication').selectOption('oauth');
    const addressHint = registry.getByText(/Open Hive over HTTPS or at its local OAuth address/);
    await expect(addressHint).toBeVisible();
    await expect(registry.getByLabel('OAuth callback URL')).toHaveValue('');
    await expect(registry.getByRole('button', { name: 'Sign in' })).toBeDisabled();
    expect(await page.evaluate(async () => (await fetch('/oauth/callback')).status)).toBe(403);
    await page.route('**/api/oauth', (route) => route.abort(), { times: 1 });
    await page.getByRole('link', { name: 'Personal Codex access', exact: true }).click();
    const refresh = page.getByRole('button', { name: 'Refresh OAuth settings' });
    await refresh.click();
    await expect(page.getByText('Could not load OAuth settings.')).toBeVisible();
    await page.getByRole('link', { name: 'MCP connections', exact: true }).click();
    await expect(addressHint).toHaveCount(0);
    await expect(registry.getByText(/Refresh OAuth settings/)).toBeVisible();
    await page.getByRole('link', { name: 'Personal Codex access', exact: true }).click();
    await refresh.click();
    await page.getByRole('link', { name: 'MCP connections', exact: true }).click();
    await expect(addressHint).toBeVisible();
    await page.getByText('Account', { exact: true }).click();
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await expect(page.getByLabel('Password', { exact: true })).toBeVisible();
  } finally {
    await browser.close();
    await hive.stop();
  }
});

test('a configured public origin disables local OAuth and only suggests HTTPS', async ({
  page,
}) => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'hive-oauth-public-'));
  const config = join(home.path, 'config.yaml');
  const password = randomUUID();
  await writeFile(config, JSON.stringify({ portal: { secret: password } }), { mode: 0o600 });
  const hive = new LiveService(home.path, config, 'https://hive.example.test');
  try {
    await hive.start();
    await page.goto(hive.url);
    await page.getByLabel('Password', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByLabel('Company name').fill('Northstar Studio');
    await page.getByLabel('Root manager name').fill('Rowan');
    await page.getByRole('button', { name: 'Create company' }).click();
    await expect(page.getByLabel('Message Root', { exact: true })).toBeVisible();
    await page.goto(hive.url + '/owner/settings');
    await page.getByRole('link', { name: 'MCP connections', exact: true }).click();
    const registry = page.getByRole('region', { name: 'MCP connections', exact: true });
    await registry.getByRole('button', { name: 'Add connection' }).click();
    await registry.getByLabel('MCP authentication').selectOption('oauth');
    await expect(registry.getByLabel('OAuth callback URL')).toHaveValue('');
    await expect(registry.getByRole('button', { name: 'Sign in' })).toBeDisabled();
    await expect(registry.getByText('Open Hive over HTTPS to sign in.')).toBeVisible();
    await expect(page.getByText(/local Hive URL|local OAuth address/)).toHaveCount(0);
    expect(await page.evaluate(async () => (await fetch('/oauth/callback')).status)).toBe(403);
  } finally {
    await hive.stop();
  }
});

test('TLS proxy keeps Secure cookies and completes external OAuth without becoming a Codex issuer', async ({
  playwright,
}) => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'hive-proxy-'));
  const config = join(home.path, 'config.yaml');
  const password = randomUUID();
  await writeFile(config, JSON.stringify({ portal: { secret: password } }), { mode: 0o600 });
  const hive = new LiveService(home.path, config);
  const { cert, key, pin } = await tlsFixture(home.path);
  const providerDir = join(home.path, 'provider');
  await mkdir(providerDir);
  await using provider = await startOAuthProvider(providerDir);
  let rewriteHost = false;
  const proxy = createServer({ cert, key }, (req, res) => {
    const upstream = request(
      hive.url,
      {
        method: req.method ?? 'GET',
        path: req.url ?? '/',
        headers: {
          ...req.headers,
          ...(rewriteHost ? { host: new URL(hive.url).host } : {}),
          'x-forwarded-proto': 'https',
          'x-forwarded-host': 'ignored.test',
        },
      },
      (reply) => {
        res.writeHead(reply.statusCode ?? 502, reply.headers);
        reply.pipe(res);
      },
    );
    upstream.on('error', () => res.destroy());
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  });
  const browser = await playwright.chromium.launch({
    args: [
      '--no-proxy-server',
      '--host-resolver-rules=MAP hive.test 127.0.0.1',
      '--ignore-certificate-errors-spki-list=' + [pin, provider.pin].join(','),
    ],
  });
  try {
    await hive.start({ SSL_CERT_FILE: provider.certFile });
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    const address = proxy.address();
    if (!address || typeof address === 'string') throw new Error('Missing proxy port');
    const page = await browser.newPage();
    const url = 'https://hive.test:' + String(address.port);
    expect((await page.goto(url))?.status()).toBe(200);
    await page.getByLabel('Password', { exact: true }).fill(password);
    const login = page.waitForResponse((r) => r.url().endsWith('/api/sign-in'));
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    const issued = await (await login).headerValues('set-cookie');
    expect(issued).toHaveLength(2);
    for (const cookie of issued) {
      expect(cookie.match(/; Secure/gi)).toHaveLength(1);
    }
    await expect(page.getByLabel('Company name')).toBeVisible();
    const renewal = page.waitForResponse((r) => r.url().endsWith('/api/session'));
    await page.reload();
    expect(await (await renewal).headerValue('set-cookie')).toMatch(
      /hive\.sid=[^;]+;[^\n]*Secure/i,
    );
    await expect(page.getByLabel('Company name')).toBeVisible();
    expect(
      await page.evaluate(
        async () => (await fetch('/.well-known/oauth-authorization-server')).status,
      ),
    ).toBe(403);
    await page.getByLabel('Company name').fill('Northstar Studio');
    await page.getByLabel('Root manager name').fill('Rowan');
    await page.getByRole('button', { name: 'Create company' }).click();
    await expect(page.getByLabel('Message Root', { exact: true })).toBeVisible();
    await page.goto(url + '/owner/settings');
    await page.getByRole('link', { name: 'MCP connections', exact: true }).click();
    const registry = page.getByRole('region', { name: 'MCP connections', exact: true });
    await registry.getByRole('button', { name: 'Add connection' }).click();
    await registry.getByLabel('Connection name').fill('Search');
    await registry.getByLabel('MCP URL').fill(provider.resource());
    await registry.getByLabel('MCP authentication').selectOption('oauth');
    const callback = registry.getByLabel('OAuth callback URL');
    await expect(callback).toHaveValue(url + '/oauth/callback');
    await page.getByRole('button', { name: 'Access', exact: true }).click();
    await page.getByRole('link', { name: 'Personal Codex access', exact: true }).click();
    await expect(page.getByText(/OAuth requires a configured HTTPS address/)).toBeVisible();
    const signIn = registry.getByRole('button', { name: 'Sign in' });
    const refresh = page.getByRole('button', { name: 'Refresh OAuth settings' });
    rewriteHost = true;
    await refresh.click();
    await page.getByRole('link', { name: 'MCP connections', exact: true }).click();
    await expect(callback).toHaveValue('');
    await expect(registry.getByText(/callback does not match this Hive address/)).toBeVisible();
    await expect(signIn).toBeDisabled();
    await page.getByRole('link', { name: 'Personal Codex access', exact: true }).click();
    rewriteHost = false;
    await refresh.click();
    await page.getByRole('link', { name: 'MCP connections', exact: true }).click();
    await expect(callback).toHaveValue(url + '/oauth/callback');
    await signIn.click();
    await expect(registry.getByText('Sign-in confirmed')).toBeVisible();
    expect(provider.state.registration).toBe(url + '/oauth/callback');
    expect(provider.state.applicationType).toBe('web');
    expect(provider.state.exchanges).toBe(1);
    await registry.getByRole('button', { name: 'Save connection' }).click();
    await expect(registry.getByRole('button', { name: 'Disable lookup' })).toBeVisible();
  } finally {
    await browser.close();
    proxy.closeAllConnections();
    await proxy[Symbol.asyncDispose]();
    await hive.stop();
  }
});
