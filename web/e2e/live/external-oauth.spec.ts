import { DatabaseSync } from 'node:sqlite';
import { test, expect, type Page } from '@playwright/test';
import { startOAuthProvider } from './oauth-provider';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { LiveService } from './service';

test('external MCP sign-in binds the owner, issuer, callback and resource before token delivery', async ({
  playwright,
}) => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'hive-external-oauth-'));
  await using fixture = await startOAuthProvider(home.path);
  const { certFile, pin, state, issuer, secret, resource, code } = fixture;
  const dir = join(home.path, 'config');
  await mkdir(dir, { mode: 0o700 });
  const config = join(dir, 'config.yaml');
  const password = randomUUID();
  await writeFile(config, 'portal:\n  secret: "' + password + '"\nlogging:\n  level: debug\n', {
    mode: 0o600,
  });
  const hive = new LiveService(home.path, config);
  const browser = await playwright.chromium.launch({
    args: ['--ignore-certificate-errors-spki-list=' + pin],
  });
  try {
    await hive.start({ SSL_CERT_FILE: certFile }, { debug: true });
    const page = await browser.newPage();
    const headers = { Origin: hive.url };
    const post = (path: string, data: unknown) =>
      page.request.post(hive.url + path, { headers, data });
    expect((await post('/api/sign-in', { password })).ok()).toBe(true);
    const start = await post('/api/oauth/sign-in', {
      expectedRevision: 0,
      url: resource(),
      scope: 'search',
    });
    expect(start.status()).toBe(200);
    const flow = z
      .object({ authorizationUrl: z.string(), nonce: z.string() })
      .parse(await start.json());
    expect(state.registration).toBe(hive.url + '/oauth/callback');
    expect(state.applicationType).toBe('native');
    const auth = new URL(flow.authorizationUrl);
    expect(auth.searchParams.get('resource')).toBe(resource());
    expect(auth.searchParams.get('code_challenge_method')).toBe('S256');
    await page.goto(hive.url + '/oauth/callback.js');
    const authorize = async (authorizationUrl: string) => {
      const message = await page.evaluate(
        (url) =>
          new Promise<unknown>((resolve) => {
            const popup = window.open(url);
            window.addEventListener('message', (e) => {
              if (e.source === popup && e.origin === location.origin) resolve(e.data);
            });
          }),
        authorizationUrl,
      );
      return z
        .object({ type: z.literal('hive-oauth'), grantId: z.uuid(), nonce: z.string() })
        .strict()
        .parse(message);
    };
    const grant = await authorize(flow.authorizationUrl);
    expect(grant.nonce === flow.nonce).toBe(true);
    expect(state.exchanges).toBe(1);
    expect(
      (await post('/api/oauth/complete', { query: new URL(state.callback).search.slice(1) })).ok(),
    ).toBe(false);
    const testConnection = (credential: unknown) =>
      post('/api/registry', {
        action: 'test',
        expectedRevision: 0,
        operationId: randomUUID(),
        name: 'External',
        url: resource(),
        credential,
      });
    const results = await Promise.all(
      [1, 2].map(() => testConnection({ kind: 'oauth', grantId: grant.grantId })),
    );
    for (const r of results) expect(r.status()).toBe(200);
    expect(state.refreshes).toBe(1);
    expect(
      (
        await testConnection({
          kind: 'clientCredentials',
          clientId: 'machine',
          clientSecret: secret,
          tokenUrl: issuer + '/token',
          scope: 'search',
        })
      ).status(),
    ).toBe(200);
    expect(state.machine).toBe(1);
    const credential = {
      kind: 'clientCredentials',
      clientId: 'machine',
      clientSecret: secret,
      tokenUrl: issuer + '/forward',
      scope: '',
    };
    expect((await testConnection(credential)).ok()).toBe(false);
    expect(state.redirected).toBe(0);
    const begin = (extra: Record<string, unknown> = {}) =>
      post('/api/oauth/sign-in', { expectedRevision: 0, url: resource(), ...extra });
    expect((await begin({ url: resource().replace('https:', 'http:') })).ok()).toBe(false);
    expect((await begin({ expectedRevision: 42 })).ok()).toBe(false);
    expect(state.registrations).toBe(1);
    state.dynamic = false;
    expect((await begin()).ok()).toBe(false);
    const privateClient = { clientId: 'manual', clientSecret: secret };
    expect((await begin(privateClient)).status()).toBe(403);
    expect((await begin({ ...privateClient, preview: true })).ok()).toBe(false);
    const preview = await begin({ clientId: 'manual', preview: true });
    expect(preview.status()).toBe(200);
    const destination = z
      .object({ issuer: z.string(), tokenUrl: z.string() })
      .strict()
      .parse(await preview.json());
    expect(destination).toEqual({ issuer, tokenUrl: issuer + '/token' });
    const confirmed = {
      ...privateClient,
      confirmedIssuer: destination.issuer,
      confirmedTokenUrl: destination.tokenUrl,
    };
    expect((await begin({ ...confirmed, confirmedIssuer: issuer + '/wrong' })).status()).toBe(403);
    state.tokenPath = '/redirect';
    expect((await begin(confirmed)).status()).toBe(403);
    expect(state.manualDeliveries).toEqual([]);
    expect(state.redirected).toBe(0);
    expect(state.registrations).toBe(1);
    state.tokenPath = '/token';
    const manual = await begin({ clientId: 'hive-client' });
    expect(manual.status()).toBe(200);
    const params = new URL(
      z.object({ authorizationUrl: z.string() }).parse(await manual.json()).authorizationUrl,
    ).searchParams;
    const proof = new URLSearchParams({
      state: params.get('state') ?? '',
      code,
      iss: issuer + '/wrong',
    });
    expect((await post('/api/oauth/complete', { query: proof.toString() })).ok()).toBe(false);
    proof.set('iss', issuer);
    expect((await post('/api/oauth/complete', { query: proof.toString() })).ok()).toBe(false);
    expect(state.exchanges).toBe(1);
    state.dynamic = true;
    state.renewable = false;
    const shortFlow = z
      .object({ authorizationUrl: z.string() })
      .parse(await (await begin()).json());
    const short = await authorize(shortFlow.authorizationUrl);
    const useShortGrant = () => testConnection({ kind: 'oauth', grantId: short.grantId });
    expect((await useShortGrant()).status()).toBe(200);
    await expect.poll(async () => (await useShortGrant()).status(), { timeout: 10000 }).toBe(409);
    expect(await (await useShortGrant()).json()).toMatchObject({ code: 'oauth-sign-in-required' });
    expect(state.refreshes).toBe(1);
    state.renewable = true;
    expect(
      (
        await post('/api/company', {
          operationId: randomUUID(),
          companyName: 'News',
          rootManagerName: 'Rowan',
        })
      ).ok(),
    ).toBe(true);
    await page.goto(hive.url + '/owner/settings');
    await page.getByRole('link', { name: 'MCP connections', exact: true }).click();
    const registry = page.getByRole('region', { name: 'MCP connections', exact: true });
    await registry.getByRole('button', { name: 'Add connection' }).click();
    await registry.getByLabel('Connection name').fill('Search');
    await registry.getByLabel('MCP URL').fill(resource());
    await registry.getByLabel('MCP authentication').selectOption('oauth');
    await expect(registry.getByLabel('OAuth callback URL')).toHaveValue(state.registration);
    await registry.getByLabel('Client ID', { exact: true }).fill('manual');
    await registry.getByRole('button', { name: 'Review destinations' }).click();
    await registry.getByLabel('Approve these OAuth destinations').check();
    await registry.getByLabel('Client secret', { exact: true }).fill(secret);
    let release!: () => void;
    const resume = new Promise<void>((resolve) => {
      release = resolve;
    });
    const completion = page
      .context()
      .waitForEvent('request', (r) => r.url() === hive.url + '/api/oauth/complete');
    await page.context().route(
      '**/api/oauth/complete',
      async (route) => {
        await resume;
        await route.continue();
      },
      { times: 1 },
    );
    await registry.getByRole('button', { name: 'Sign in', exact: true }).click();
    try {
      await completion;
      await page.getByRole('link', { name: 'Providers', exact: true }).click();
      await expect(page.getByLabel('Provider name')).toBeVisible();
      const pending = page.getByRole('status').filter({ hasText: 'Return to MCP connections' });
      await expect(pending).toContainText('Work in progress');
      await pending.getByRole('link').click();
      await expect(registry.getByRole('button', { name: 'Cancel sign-in' })).toBeVisible();
    } finally {
      release();
    }
    await expect(registry.getByText('Sign-in confirmed')).toBeVisible();
    expect(state.manualDeliveries).toEqual(['/token']);
    await registry.getByRole('button', { name: 'Save connection' }).click();
    await expect(registry.getByRole('button', { name: 'Disable lookup' })).toBeVisible();
    const markers = [password, ...fixture.sensitive];
    await checkStorage(page, markers);
    await hive.stop();
    hive.assertRawLogsExclude(markers);
    checkAbsent(await hive.logs(), markers);
  } finally {
    await browser.close();
    await hive.stop();
  }
});

function checkAbsent(data: string, markers: string[]) {
  if (markers.some((marker) => !marker || data.includes(marker)))
    throw new Error('OAuth audit found sensitive data or an invalid marker');
}

async function checkStorage(page: Page, markers: string[]) {
  const storage = await page.context().storageState({ indexedDB: true });
  checkAbsent(JSON.stringify(storage), markers);
  checkAbsent(
    await page.evaluate(() =>
      JSON.stringify([sessionStorage, localStorage, location.href, document.body.innerText]),
    ),
    markers,
  );
}

test('OAuth rejection and grant persistence failures keep secrets out of ERROR and DEBUG diagnostics', async ({
  playwright,
}) => {
  test.setTimeout(60000);
  await using home = await mkdtempDisposable(join(tmpdir(), 'hive-oauth-audit-'));
  await using fixture = await startOAuthProvider(home.path);
  const { certFile, pin, secret, issuer, state, resource } = fixture;
  const config = join(home.path, 'config.yaml');
  const password = randomUUID();
  const hive = new LiveService(home.path, config);
  const browser = await playwright.chromium.launch({
    args: ['--ignore-certificate-errors-spki-list=' + pin],
  });
  try {
    for (const level of ['debug', 'error']) {
      await writeFile(
        config,
        'portal:\n  secret: "' + password + '"\nlogging:\n  level: ' + level + '\n',
        { mode: 0o600 },
      );
      await hive.start({ SSL_CERT_FILE: certFile }, { debug: true, quiet: level === 'error' });
      const page = await browser.newPage();
      const post = (path: string, data: unknown) =>
        page.request.post(hive.url + path, { headers: { Origin: hive.url }, data });
      expect((await post('/api/sign-in', { password })).ok()).toBe(true);
      state.registration = hive.url + '/oauth/callback';
      const ids: string[] = [];
      for (const reject of [true, false]) {
        state.rejectExchange = reject;
        if (!reject) {
          // Abort the real grant write after receiving the refresh token.
          // This produces an ERROR even with warnings disabled.
          const db = new DatabaseSync(join(home.path, 'hive.sqlite3'), { timeout: 5000 });
          try {
            db.exec(
              "CREATE TRIGGER IF NOT EXISTS fail_grant BEFORE INSERT ON oauth_grants BEGIN SELECT RAISE(ABORT,'fixture'); END;",
            );
          } finally {
            db.close();
          }
        }
        const start = await post('/api/oauth/sign-in', {
          url: resource(),
          expectedRevision: 0,
          clientId: 'manual',
          clientSecret: secret,
          confirmedIssuer: issuer,
          confirmedTokenUrl: issuer + '/token',
        });
        expect(start.status()).toBe(200);
        const { authorizationUrl } = z
          .object({ authorizationUrl: z.string() })
          .parse(await start.json());
        const finish = page.waitForResponse((r) => r.url() === hive.url + '/api/oauth/complete');
        await page.goto(authorizationUrl);
        const response = await finish;
        expect(response.status()).toBe(reject ? 409 : 500);
        ids.push(z.uuid().parse(response.headers()['x-operation-id']));
        await expect(page.getByText(/Sign-in could not be completed/)).toBeVisible();
        expect(page.url() === state.registration).toBe(true);
        await checkStorage(page, [password, ...fixture.sensitive]);
      }
      await page.close();
      await hive.stop();
      const markers = [password, ...fixture.sensitive];
      hive.assertRawLogsExclude(markers);
      const logs = await hive.logs();
      checkAbsent(logs, markers);
      const [rejected, failed] = ids;
      const entries = logs
        .split('\n')
        .filter(Boolean)
        .map((line) =>
          z
            .object({ level: z.string(), event: z.string(), operationId: z.string().optional() })
            .parse(JSON.parse(line)),
        );
      expect(
        entries.some((e) => e.operationId === rejected && e.event === 'oauth-token-failed'),
      ).toBe(level === 'debug');
      expect(
        entries.some(
          (e) => e.operationId === failed && e.level === 'ERROR' && e.event === 'storage-failed',
        ),
      ).toBe(true);
    }
    expect(state.exchanges).toBe(4);
  } finally {
    await browser.close();
    await hive.stop();
  }
});

test('a hosted HTTPS portal dynamically registers a web client', async ({ request }) => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'hive-oauth-hosted-'));
  await using fixture = await startOAuthProvider(home.path);
  const config = join(home.path, 'config.yaml');
  const password = randomUUID();
  await writeFile(config, 'portal:\n  secret: "' + password + '"\n', { mode: 0o600 });
  const origin = 'https://hive.example.test';
  const hive = new LiveService(home.path, config, origin);
  try {
    await hive.start({ SSL_CERT_FILE: fixture.certFile });
    // Forward exactly the Host and Origin seen behind the TLS reverse proxy.
    const headers = { Host: new URL(origin).host, Origin: origin };
    const login = await request.post(hive.url + '/api/sign-in', { headers, data: { password } });
    expect(login.status()).toBe(200);
    const cookie = login.headers()['set-cookie']?.split(';')[0];
    if (!cookie) throw new Error('Missing owner session');
    const start = await request.post(hive.url + '/api/oauth/sign-in', {
      headers: { ...headers, Cookie: cookie },
      data: { expectedRevision: 0, url: fixture.resource() },
    });
    expect(fixture.state.registration).toBe(origin + '/oauth/callback');
    expect(fixture.state.applicationType).toBe('web');
    expect(start.status()).toBe(200);
    // A second HTTPS portal can be valid on its own, but cannot finish this sign-in.
    const { authorizationUrl } = z.object({ authorizationUrl: z.url() }).parse(await start.json());
    const redirect = await request.get(authorizationUrl, {
      ignoreHTTPSErrors: true,
      maxRedirects: 0,
    });
    expect(redirect.status()).toBe(302);
    const query = new URL(fixture.state.callback).search.slice(1);
    const complete = (portal: string) =>
      request.post(hive.url + '/api/oauth/complete', {
        headers: {
          Host: new URL(portal).host,
          Origin: portal,
          'X-Forwarded-Proto': 'https',
          Cookie: cookie,
        },
        data: { query },
      });
    const changed = await complete('https://other.example.test');
    expect(changed.status()).toBe(409);
    expect(await changed.json()).toMatchObject({ code: 'oauth-sign-in-required' });
    expect(fixture.state.exchanges).toBe(0);
    expect((await complete(origin)).status()).toBe(200);
    expect((await complete(origin)).status()).toBe(409);
    expect(fixture.state.exchanges).toBe(1);
    // End the very session that requested metadata before discovery can finish.
    let signedOut = false;
    fixture.state.discovery = async () => {
      const result = await request.post(hive.url + '/api/sign-out', {
        headers: { ...headers, Cookie: cookie },
        data: {},
      });
      signedOut = result.ok();
    };
    const stale = await request.post(hive.url + '/api/oauth/sign-in', {
      headers: { ...headers, Cookie: cookie },
      data: { expectedRevision: 0, url: fixture.resource(), clientId: 'manual', preview: true },
    });
    expect(signedOut).toBe(true);
    expect(stale.status()).toBe(401);
  } finally {
    await hive.stop();
  }
});
