import { createServer } from 'node:https';
import { request } from 'node:http';
import { once } from 'node:events';
import { tlsFixture } from './oauth-provider';
import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { mkdtempDisposable, writeFile } from 'node:fs/promises';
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
    await page.getByRole('button', { name: 'Talk to Rowan' }).click();
    await page.getByLabel('Message to Rowan').fill('Forecast revenue.');
    await page.getByRole('button', { name: 'Send request' }).click();
    await page.getByRole('link', { name: 'Open NS-1' }).click();
    await expect(page).toHaveURL(/\/owner\/tickets\/NS-1/);
    const renewal = page.waitForResponse((r) => r.url().endsWith('/api/session'));
    await page.reload();
    const cookie = await (await renewal).headerValue('set-cookie');
    expect(cookie).toContain('hive.sid=');
    expect(cookie).not.toMatch(/; Secure/i);
    await expect(page.getByText('Forecast revenue.', { exact: true }).first()).toBeVisible();
    await page.goto(url + '/owner/settings');
    await expect(page.getByLabel('Hive MCP URL')).toHaveValue(url + '/mcp');
    await expect(page.getByText(/OAuth requires/)).toBeVisible();
    const registry = page.getByRole('region', { name: 'MCP connections', exact: true });
    await registry.getByRole('button', { name: 'Add connection' }).click();
    await registry.getByLabel('MCP authentication').selectOption('oauth');
    const addressHint = registry.getByText(/Open Hive at its configured OAuth address/);
    await expect(addressHint).toBeVisible();
    await page.route('**/api/oauth', (route) => route.abort(), { times: 1 });
    const refresh = page.getByRole('button', { name: 'Refresh OAuth settings' });
    await refresh.click();
    await expect(page.getByText('Could not load OAuth settings.')).toBeVisible();
    await expect(addressHint).toHaveCount(0);
    await expect(registry.getByText(/Refresh OAuth settings/)).toBeVisible();
    await refresh.click();
    await expect(addressHint).toBeVisible();
    await page.getByText('Account', { exact: true }).click();
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await expect(page.getByLabel('Password', { exact: true })).toBeVisible();
  } finally {
    await browser.close();
    await hive.stop();
  }
});

test('TLS proxy with preserved Host and forwarded protocol keeps Secure cookies without an issuer', async ({
  playwright,
}) => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'hive-proxy-'));
  const config = join(home.path, 'config.yaml');
  const password = randomUUID();
  await writeFile(config, JSON.stringify({ portal: { secret: password } }), { mode: 0o600 });
  const hive = new LiveService(home.path, config);
  const { cert, key, pin } = await tlsFixture(home.path);
  const proxy = createServer({ cert, key }, (req, res) => {
    const upstream = request(
      hive.url,
      {
        method: req.method ?? 'GET',
        path: req.url ?? '/',
        headers: { ...req.headers, 'x-forwarded-proto': 'https' },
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
    args: ['--ignore-certificate-errors-spki-list=' + pin],
  });
  try {
    await hive.start();
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    const address = proxy.address();
    if (!address || typeof address === 'string') throw new Error('Missing proxy port');
    const page = await browser.newPage();
    const url = 'https://localhost:' + String(address.port);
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
      (
        await page.request.get(url + '/.well-known/oauth-authorization-server', {
          ignoreHTTPSErrors: true,
        })
      ).status(),
    ).toBe(403);
  } finally {
    await browser.close();
    proxy.closeAllConnections();
    await proxy[Symbol.asyncDispose]();
    await hive.stop();
  }
});
