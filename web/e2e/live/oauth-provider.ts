import { execFileSync } from 'node:child_process';
import { createHash, randomUUID, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:https';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function tlsFixture(path: string) {
  const keyFile = join(path, 'fixture.key');
  const certFile = join(path, 'fixture.pem');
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
      '-subj',
      '/CN=Hive test service',
      '-addext',
      'basicConstraints=critical,CA:FALSE',
      '-addext',
      'subjectAltName=IP:127.0.0.1,DNS:localhost',
      '-keyout',
      keyFile,
      '-out',
      certFile,
    ],
    { stdio: 'ignore' },
  );
  const cert = await readFile(certFile);
  const key = await readFile(keyFile);
  const spki = new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' });
  const pin = createHash('sha256').update(spki).digest('base64');
  return { certFile, cert, key, pin };
}

export async function startOAuthProvider(path: string) {
  const { certFile, cert, key, pin } = await tlsFixture(path);
  let issuer = '';
  let challenge = '';
  const state = {
    registration: '',
    applicationType: '',
    callback: '',
    exchanges: 0,
    registrations: 0,
    redirected: 0,
    dynamic: true,
    refreshes: 0,
    renewable: true,
    machine: 0,
    tokenPath: '/token',
    discovery: undefined as (() => Promise<void>) | undefined,
    rejectExchange: false,
    manualDeliveries: [] as string[],
  };
  const access = randomUUID();
  const refresh = randomUUID();
  const secret = randomUUID();
  const code = randomUUID();
  const sensitive = [
    secret,
    access,
    refresh,
    code,
    ...['manual', 'machine'].map((client) => Buffer.from(client + ':' + secret).toString('base64')),
  ];
  const resource = () => issuer + '/mcp';
  const provider = createServer({ cert, key }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (b: Buffer) => chunks.push(b));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString();
      const url = new URL(req.url ?? '/', issuer);
      const manual =
        req.headers.authorization === 'Basic ' + Buffer.from('manual:' + secret).toString('base64');
      if (manual || body.includes(secret)) state.manualDeliveries.push(url.pathname);
      const reply = (data: unknown, status = 200) =>
        res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
      if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
        const send = () => reply({ resource: resource(), authorization_servers: [issuer] });
        if (state.discovery) void state.discovery().then(send, () => res.destroy());
        else send();
      } else if (url.pathname.startsWith('/.well-known/oauth-authorization-server')) {
        reply({
          issuer,
          authorization_endpoint: issuer + '/authorize',
          token_endpoint: issuer + state.tokenPath,
          registration_endpoint: state.dynamic ? issuer + '/register' : undefined,
          response_types_supported: ['code'],
          code_challenge_methods_supported: ['S256'],
          authorization_response_iss_parameter_supported: true,
        });
      } else if (url.pathname === '/register') {
        const doc: unknown = JSON.parse(body);
        if (
          !doc ||
          typeof doc !== 'object' ||
          !('redirect_uris' in doc) ||
          !Array.isArray(doc.redirect_uris) ||
          typeof doc.redirect_uris[0] !== 'string'
        ) {
          return void reply({ error: 'invalid_redirect_uri' }, 400);
        }
        state.registrations++;
        state.registration = doc.redirect_uris[0];
        state.applicationType =
          'application_type' in doc && typeof doc.application_type === 'string'
            ? doc.application_type
            : '';
        const expected = new URL(state.registration).protocol === 'https:' ? 'web' : 'native';
        if (state.applicationType !== expected)
          return void reply({ error: 'invalid_client_metadata' }, 400);
        reply({ client_id: 'hive-client', redirect_uris: [state.registration] }, 201);
      } else if (url.pathname === '/authorize') {
        challenge = url.searchParams.get('code_challenge') ?? '';
        const target = new URL(state.registration);
        target.searchParams.set('state', url.searchParams.get('state') ?? '');
        target.searchParams.set('code', code);
        target.searchParams.set('iss', issuer);
        sensitive.push(target.searchParams.get('state') ?? '');
        state.callback = target.href;
        res.writeHead(302, { location: state.callback }).end();
      } else if (url.pathname === '/forward') {
        res.writeHead(307, { location: issuer + '/redirect' }).end();
      } else if (url.pathname === '/redirect') {
        state.redirected++;
        res.writeHead(400).end();
      } else if (url.pathname === '/token') {
        const p = new URLSearchParams(body);
        if (p.get('resource') !== resource()) return void reply({ error: 'invalid_target' }, 400);
        if (
          p.get('grant_type') === 'authorization_code' &&
          p.get('code') === code &&
          (p.get('client_id') === 'hive-client' || manual) &&
          p.get('redirect_uri') === state.registration &&
          createHash('sha256')
            .update(p.get('code_verifier') ?? '')
            .digest('base64url') === challenge
        ) {
          state.exchanges++;
          const token = randomUUID();
          sensitive.push(token, p.get('code_verifier') ?? '');
          if (state.rejectExchange)
            return void reply(
              {
                error: 'invalid_grant',
                error_description: [secret, access, refresh, code, body].join(' '),
              },
              400,
            );
          reply({
            access_token: state.renewable ? token : access,
            token_type: 'Bearer',
            refresh_token: state.renewable ? refresh : undefined,
            expires_in: state.renewable ? 1 : 4,
          });
        } else if (p.get('grant_type') === 'refresh_token' && p.get('refresh_token') === refresh) {
          state.refreshes++;
          const rotated = randomUUID();
          sensitive.push(rotated);
          reply({
            access_token: access,
            token_type: 'Bearer',
            refresh_token: rotated,
            expires_in: 3600,
          });
        } else if (
          p.get('grant_type') === 'client_credentials' &&
          req.headers.authorization ===
            'Basic ' + Buffer.from('machine:' + secret).toString('base64')
        ) {
          state.machine++;
          reply({ access_token: access, token_type: 'Bearer', expires_in: 3600 });
        } else reply({ error: 'invalid_grant' }, 400);
      } else if (
        url.pathname === '/mcp' &&
        req.headers.authorization === 'Bearer ' + access &&
        req.method === 'POST'
      ) {
        const rpc: unknown = JSON.parse(body);
        if (!rpc || typeof rpc !== 'object' || !('method' in rpc) || typeof rpc.method !== 'string')
          return void reply({}, 400);
        if (!('id' in rpc)) res.writeHead(202).end();
        else
          reply({
            jsonrpc: '2.0',
            id: rpc.id,
            result:
              rpc.method === 'initialize'
                ? {
                    protocolVersion: '2025-06-18',
                    capabilities: { tools: {} },
                    serverInfo: { name: 'external', version: '1' },
                  }
                : { tools: [{ name: 'lookup', inputSchema: { type: 'object' } }] },
          });
      } else res.writeHead(404).end();
    });
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const address = provider.address();
  if (!address || typeof address === 'string') throw new Error('Missing fixture port');
  issuer = 'https://localhost:' + String(address.port);

  return {
    certFile,
    pin,
    state,
    issuer,
    secret,
    resource,
    sensitive,
    access,
    refresh,
    code,
    async [Symbol.asyncDispose]() {
      provider.closeAllConnections();
      await provider[Symbol.asyncDispose]();
    },
  };
}

// Cargo runs the same controlled peer in a child process, without Chromium.
if (import.meta.main) {
  const directory = process.argv[2];
  if (!directory) throw new Error('Missing fixture directory');
  await using peer = await startOAuthProvider(directory);
  process.stdout.write(JSON.stringify({ issuer: peer.issuer, secret: peer.secret }) + '\n');
  process.stdin.resume();
  await once(process.stdin, 'end');
}
