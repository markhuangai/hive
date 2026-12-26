import { afterEach, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { cleanup, render } from 'vitest-browser-react';
import { z } from 'zod';
import { newAgentId } from '../agents/agent';
import { newCompanyId } from '../organization/company';
import { Registry, type RegistryChange } from '../../live/registry';
import { RegistrySettings } from './RegistrySettings';
import { AgentEnvironment } from './AgentEnvironment';
import { EnvironmentSecrets } from './EnvironmentSecrets';
import { ConnectionForm } from './ConnectionForm';

const button = (name: string) => page.getByRole('button', { name, exact: true });
const field = (name: string) => page.getByLabelText(name, { exact: true });
const combo = (name: string) => page.getByRole('combobox', { name, exact: true });
const check = (name: string) => page.getByRole('checkbox', { name, exact: true });
const companyId = newCompanyId();
const rowan = newAgentId(),
  ben = newAgentId();
const connectionId = crypto.randomUUID();
const file = crypto.randomUUID(),
  token = crypto.randomUUID();
const callback = location.origin + '/oauth/callback';
const url = 'https://search.test/mcp';
const tools = Array.from({ length: 70 }, (_, i) => ({
  name: 'tool-' + String(i),
  description: 'Description ' + String(i),
  inputSchema: { type: 'object' },
  enabled: i !== 0,
}));
const connection = {
  id: connectionId,
  name: 'Library',
  url,
  auth: 'bearer' as const,
  enabled: true,
  stale: false,
  tools,
};
const snapshot = Registry.parse({
  revision: 3,
  connections: [connection],
  agents: [
    { id: rowan, name: 'Rowan' },
    { id: ben, name: 'Ben' },
  ],
  secrets: [
    { id: file, name: 'File one', kind: 'file', version: 1, revoked: false },
    { id: token, name: 'Token two', kind: 'string', version: 2, revoked: false },
  ],
  profiles: [rowan, ben].map((agentId) => ({
    agentId,
    setup: '',
    bindings: [],
    installers: [],
    connections: [{ id: connectionId, excluded: agentId === ben ? ['tool-0'] : [] }],
  })),
});

afterEach(async () => {
  await cleanup();
  vi.restoreAllMocks();
  sessionStorage.removeItem('hive.operation.' + companyId + '/api/registry');
});

function recorder() {
  const changes: RegistryChange[] = [];
  return {
    changes,
    save: (change: RegistryChange) => {
      changes.push(change);
      return Promise.resolve(true);
    },
  };
}

test('grants, setup and bindings stay on the revision shown, including exclusions hidden by a global block', async () => {
  const { save, changes } = recorder();
  const view = await render(<AgentEnvironment registry={snapshot} agentId={ben} save={save} />);
  await expect.element(check('tool-0')).toBeDisabled();
  await button('tool-0').click();
  await expect.element(page.getByRole('tooltip')).toHaveTextContent('Globally disabled');
  await check('tool-1').click();
  await button('Show more tools').click();
  await check('tool-44').click();
  await field('Filter tools').fill('zzzz');
  await expect.element(page.getByText('No matching tools.')).toBeVisible();
  await field('Filter tools').fill('Description 69');
  await check('tool-69').click();
  await check('GitHub CLI').click();
  await check('Git').click();
  await check('Git').click();
  await button('Add binding').click();
  await combo('Secret').selectOptions(token);
  await field('Environment variable').fill('GH_TOKEN');
  await combo('Secret').selectOptions(file);
  await expect.element(field('File path')).toHaveValue('');
  await field('File path').fill('~/.ssh/id_ed25519');
  await field('Setup script').fill('echo test > marker');
  await button('Save environment').click();
  expect(changes).toEqual([
    {
      action: 'profile',
      profile: {
        agentId: ben,
        connections: [{ id: connectionId, excluded: ['tool-0', 'tool-1', 'tool-44', 'tool-69'] }],
        installers: ['gh'],
        bindings: [{ secretId: file, target: '~/.ssh/id_ed25519' }],
        setup: 'echo test > marker',
      },
    },
  ]);
  await button('Add binding').click();
  await button('Remove binding').click();
  await check('Library').click();
  await view.rerender(
    <AgentEnvironment registry={{ ...snapshot, revision: 4 }} agentId={ben} save={save} />,
  );
  await expect.element(button('Save environment')).toBeDisabled();
  await button('Discard draft').click();
  await expect.element(check('Library')).toBeChecked();
  await check('Library').click();
  await check('Library').click();
  await expect.element(check('tool-0')).toBeDisabled();
});

test('an agent tool filter can be cleared after a refresh shrinks the catalog to ten tools', async () => {
  const { save } = recorder();
  const before = { ...connection, tools: tools.slice(0, 11) };
  const after = { ...connection, tools: tools.slice(0, 10) };
  const view = await render(
    <AgentEnvironment
      registry={{ ...snapshot, connections: [before] }}
      agentId={ben}
      save={save}
    />,
  );
  const filter = field('Filter tools');
  await filter.fill('tool-10');
  await expect.element(check('tool-10')).toBeVisible();
  await view.rerender(
    <AgentEnvironment
      registry={{ ...snapshot, revision: 4, connections: [after] }}
      agentId={ben}
      save={save}
    />,
  );
  await expect.element(page.getByText('No matching tools.')).toBeVisible();
  await expect.element(filter, { timeout: 1000 }).toHaveValue('tool-10');
  await filter.fill('');
  await expect.element(check('tool-0')).toBeDisabled();
  await expect.element(check('tool-9')).toBeChecked();
});

test('file upload preserves exact bytes and rotation clears the password on page hide', async () => {
  const { save, changes } = recorder();
  await render(<EnvironmentSecrets registry={snapshot} save={save} />);
  await button('Add secret').click();
  await field('Secret name').fill('Binary file');
  await combo('Secret type').selectOptions('file');
  await field('Secret file').upload(new File([new Uint8Array([255, 0, 10, 13, 10])], 'binary'));
  await button('Save secret').click();
  await expect.element(button('Add secret')).toBeVisible();
  expect(changes[0]).toEqual({
    action: 'secret',
    name: 'Binary file',
    kind: 'file',
    value: '/wAKDQo=',
  });
  await button('Rotate Token two').click();
  await field('Secret value').fill('discard');
  window.dispatchEvent(new Event('pagehide'));
  await expect.element(field('Secret value')).toHaveValue('');
  await field('Secret value').fill('replacement');
  await button('Save secret').click();
  expect(changes[1]).toMatchObject({
    action: 'secret',
    id: token,
    kind: 'string',
    value: 'replacement',
  });
  await button('Revoke File one').click();
  await button('Cancel').click();
  await button('Revoke File one').click();
  await button('Confirm revocation').click();
  expect(changes[2]).toEqual({ action: 'revoke', id: file });
});

test('changing the endpoint clears credential inputs, and HTTP is explicit', async () => {
  const { save, changes } = recorder();
  const cancel = vi.fn();
  await render(
    <ConnectionForm
      connection={connection}
      callback={callback}
      oauthFailed={false}
      revision={3}
      save={save}
      cancel={cancel}
    />,
  );
  await field('Bearer token').fill('never-reuse');
  await field('MCP URL').fill('http://search:8080/mcp');
  await expect.element(field('Bearer token')).toHaveValue('');
  await expect.element(page.getByRole('alert')).toMatchTextContent('plaintext');
  await field('Bearer token').fill('example');
  const post = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ tools }))
    .mockRejectedValueOnce(new Error('offline'));
  await button('Test connection').click();
  await expect.element(page.getByRole('status')).toMatchTextContent('Tools found: 70');
  expect(post.mock.calls[0]?.[0]).toBe('/api/registry');
  expect(changes).toHaveLength(0);
  await button('Test connection').click();
  await expect.element(page.getByText(/Connection test failed/)).toBeVisible();
  await button('Save connection').click();
  expect(changes[0]).toMatchObject({
    id: connectionId,
    credential: { kind: 'bearer', token: 'example' },
  });
  await expect.element(field('Bearer token')).toHaveValue('');
  await combo('MCP authentication').selectOptions('headers');
  await field('Header name').fill('X-Search');
  await field('Header value').fill('test');
  await button('Add header').click();
  await field('Header name').nth(1).fill('x-search');
  await field('Header value').nth(1).fill('duplicate');
  await button('Save connection').click();
  await expect.element(page.getByText('Each header must have a unique name.')).toBeVisible();
  await button('Remove header').nth(1).click();
  await button('Save connection').click();
  expect(changes[1]).toMatchObject({
    credential: { kind: 'headers', headers: { 'x-search': 'test' } },
  });
  await combo('MCP authentication').selectOptions('clientCredentials');
  await expect.element(button('Save connection')).toBeDisabled();
  await field('MCP URL').fill(url);
  await field('Client ID').fill('client');
  await field('Token URL').fill('https://old.test/token');
  await field('Client secret').fill('old-fixture');
  await field('Token URL').fill('https://auth.test/token');
  await expect.element(field('Client secret')).toHaveValue('');
  await button('Save connection').click();
  expect(changes).toHaveLength(2);
  await field('Client secret').fill('secret');
  await field('Scopes').fill('docs');
  await button('Save connection').click();
  expect(changes[2]).toMatchObject({
    credential: {
      kind: 'clientCredentials',
      clientId: 'client',
      clientSecret: 'secret',
      tokenUrl: 'https://auth.test/token',
      scope: 'docs',
    },
  });
  await combo('MCP authentication').selectOptions('oauth');
  await expect.element(field('OAuth callback URL')).toHaveValue(callback);
  await expect.element(button('Save connection')).toBeDisabled();
  vi.spyOn(window, 'open').mockReturnValue(null);
  await button('Sign in').click();
  await expect.element(page.getByText(/Allow the sign-in window/)).toBeVisible();
  await button('Cancel').click();
  expect(cancel).toHaveBeenCalledTimes(4);
});

test('owner sees who inherits access, rejects a stale preview, retries a paused connection, and revokes personal access separately', async () => {
  const writes: unknown[] = [];
  const clientId = crypto.randomUUID();
  let catalog = snapshot;
  const clients = [{ id: clientId, createdAt: 1700000000 }];
  const receipt = z.object({ operationId: z.uuid(), expectedRevision: z.int() });
  vi.spyOn(globalThis, 'fetch').mockImplementation((path, init) => {
    // A tab left open during a rollback receives the original settings shape.
    if (path === '/api/oauth')
      return Promise.resolve(Response.json({ clients, callbackUrl: callback }));
    if (path === '/api/oauth/revoke') {
      clients.pop();
      return Promise.resolve(Response.json({ ok: true }));
    }
    if (path !== '/api/registry') return Promise.reject(new Error('Unexpected endpoint'));
    if (init?.method === 'GET') return Promise.resolve(Response.json(catalog));
    if (typeof init?.body !== 'string') return Promise.reject(new Error('Missing action'));
    const body: unknown = JSON.parse(init.body);
    writes.push(body);
    const { operationId, expectedRevision } = receipt.parse(body);
    if (writes.length === 1)
      return Promise.resolve(Response.json({ code: 'stale-revision' }, { status: 409 }));
    // A receipt confirms the write before the portal reloads the catalog.
    // Publish each snapshot only when the corresponding write arrives.
    const revision = expectedRevision + 1;
    const change = z.object({ action: z.string(), enabled: z.boolean().optional() }).parse(body);
    const enabled = change.action === 'enable' ? change.enabled === true : connection.enabled;
    catalog = { ...snapshot, revision, connections: [{ ...connection, enabled }] };
    return Promise.resolve(Response.json({ operationId, revision }));
  });
  await render(<RegistrySettings companyId={companyId} paused={false} />);
  await button('Add connection').click();
  await combo('MCP authentication').selectOptions('oauth');
  await expect.element(field('OAuth callback URL')).toHaveValue(callback);
  await button('Cancel').click();
  await button('Edit Library').click();
  await expect.element(field('Connection name')).toHaveValue('Library');
  await button('Cancel').click();
  await button('Enable tool-0').click();
  const preview = page.getByRole('group', { name: 'Access preview' });
  await expect.element(preview).toMatchTextContent('Rowan');
  await expect.element(preview).not.toMatchTextContent('Ben');
  await button('Cancel').click();
  await button('Enable tool-0').click();
  await button('Confirm enable').click();
  await expect.element(page.getByRole('alert')).toMatchTextContent('Registry settings changed.');
  expect(writes[0]).toMatchObject({
    expectedRevision: 3,
    action: 'tool',
    enabled: true,
    affected: [rowan],
    tool: 'tool-0',
  });
  catalog = { ...snapshot, revision: 4, connections: [{ ...connection, stale: true }] };
  await button('Refresh registry').click();
  await expect.element(button('Disable tool-1')).toBeDisabled();
  await button('Retry').click();
  await expect.element(page.getByText('Confirmed revision 5.')).toBeVisible();
  expect(writes[1]).toMatchObject({ action: 'refresh', id: connectionId });
  await expect.element(button('Refresh tools')).toBeEnabled();
  await button('Disable connection').click();
  await expect.element(button('Enable connection')).toBeVisible();
  expect(writes[2]).toMatchObject({ action: 'enable', enabled: false });
  await button('Enable connection').click();
  await expect.element(preview).toMatchTextContent('Rowan');
  await expect.element(preview).toMatchTextContent('Ben');
  expect(writes).toHaveLength(3);
  await button('Confirm enable').click();
  await expect.element(button('Disable connection')).toBeEnabled();
  expect(writes[3]).toMatchObject({
    action: 'enable',
    enabled: true,
    affected: [rowan, ben].sort(),
  });
  await button('Disable tool-1').click();
  await expect.element(page.getByText('Confirmed revision 8.')).toBeVisible();
  expect(writes[4]).toMatchObject({ action: 'tool', tool: 'tool-1', enabled: false, affected: [] });
  await button('Revoke Codex access').click();
  await expect.element(page.getByText('No personal Codex authorizations.')).toBeVisible();
  expect(writes).toHaveLength(5);
});

test('reselecting a connection in an unsaved draft preserves excluded tools', async () => {
  const { save, changes } = recorder();
  await render(<AgentEnvironment registry={snapshot} agentId={ben} save={save} />);
  await check('tool-1').click();
  await check('Library').click();
  await check('Library').click();
  await button('Save environment').click();
  expect(changes[0]).toMatchObject({
    profile: { connections: [{ id: connectionId, excluded: ['tool-0', 'tool-1'] }] },
  });
});

test('only a callback from the pending popup at the portal origin with its nonce completes sign-in', async () => {
  const { save, changes } = recorder();
  await render(
    <>
      <iframe title="sign-in" />
      <ConnectionForm
        connection={connection}
        callback={callback}
        oauthFailed={false}
        revision={3}
        save={save}
        cancel={vi.fn()}
      />
    </>,
  );
  const tab = document.querySelector('iframe[title="sign-in"]');
  if (!(tab instanceof HTMLIFrameElement) || !tab.contentWindow) throw Error('Missing frame');
  const popup = tab.contentWindow;
  vi.spyOn(window, 'open').mockReturnValue(popup);
  const nonce = crypto.randomUUID();
  const grantId = crypto.randomUUID();
  vi.spyOn(globalThis, 'fetch')
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue(
      Response.json({
        authorizationUrl: location.origin.replace('http:', 'https:') + '/#sign-in',
        nonce,
      }),
    );
  await combo('MCP authentication').selectOptions('oauth');
  await button('Sign in').click();
  await expect.element(page.getByRole('alert')).toMatchTextContent('Could not start sign-in');
  await button('Sign in').click();
  await expect.element(button('Cancel sign-in')).toBeVisible();
  function send(source: Window, origin: string, state: string) {
    window.dispatchEvent(
      new MessageEvent('message', {
        source,
        origin,
        data: { type: 'hive-oauth', nonce: state, grantId },
      }),
    );
  }
  send(window, location.origin, nonce);
  send(popup, 'https://other.test', nonce);
  send(popup, location.origin, 'wrong');
  await expect.element(button('Save connection')).toBeDisabled();
  send(popup, location.origin, nonce);
  await expect.element(page.getByText('Sign-in confirmed')).toBeVisible();
  await button('Save connection').click();
  expect(changes[0]).toMatchObject({ credential: { kind: 'oauth', grantId } });
  await field('Scopes').fill('different');
  await expect.element(button('Save connection')).toBeDisabled();
});

test('manual OAuth requires current issuer and token endpoint approval before accepting credentials', async () => {
  const { save } = recorder();
  await render(
    <>
      <iframe title="manual" />
      <ConnectionForm
        connection={connection}
        callback={callback}
        oauthFailed={false}
        revision={3}
        save={save}
        cancel={vi.fn()}
      />
    </>,
  );
  const tab = document.querySelector('iframe[title="manual"]');
  if (!(tab instanceof HTMLIFrameElement) || !tab.contentWindow) throw Error('Missing frame');
  vi.spyOn(window, 'open').mockReturnValue(tab.contentWindow);
  const destinations = {
    issuer: 'https://auth.test/issuer',
    tokenUrl: 'https://auth.test/tenant/token',
  };
  const post = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json(destinations))
    .mockResolvedValueOnce(Response.json({ code: 'destination-unapproved' }, { status: 403 }))
    .mockResolvedValueOnce(Response.json(destinations));
  await combo('MCP authentication').selectOptions('oauth');
  await field('Client ID').fill('registered');
  expect(field('Client secret').query()).toBeNull();
  await button('Review destinations').click();
  expect(JSON.parse(z.string().parse(post.mock.calls[0]?.[1]?.body))).toEqual({
    url,
    expectedRevision: 3,
    clientId: 'registered',
    preview: true,
  });
  await expect.element(page.getByText(destinations.issuer)).toBeVisible();
  await expect.element(page.getByText(destinations.tokenUrl)).toBeVisible();
  await expect.element(button('Sign in')).toBeDisabled();
  await check('Approve these OAuth destinations').click();
  await field('Client secret').fill('fixture');
  await button('Sign in').click();
  await expect.element(page.getByRole('alert')).toMatchTextContent('OAuth destinations changed');
  expect(JSON.parse(z.string().parse(post.mock.calls[1]?.[1]?.body))).toEqual({
    url,
    expectedRevision: 3,
    clientId: 'registered',
    clientSecret: 'fixture',
    confirmedIssuer: destinations.issuer,
    confirmedTokenUrl: destinations.tokenUrl,
  });
  expect(field('Client secret').query()).toBeNull();
  await button('Review destinations').click();
  await check('Approve these OAuth destinations').click();
  await field('Client secret').fill('fixture');
  await field('Client ID').fill('changed');
  expect(field('Client secret').query()).toBeNull();
  await expect.element(button('Review destinations')).toBeEnabled();
});

test('a credential echo on test or save warns the owner to rotate the credential', async () => {
  vi.spyOn(globalThis, 'fetch').mockImplementation((path, init) => {
    if (path === '/api/oauth')
      return Promise.resolve(Response.json({ clients: [], callbackUrl: callback }));
    if (init?.method === 'GET') return Promise.resolve(Response.json(snapshot));
    return Promise.resolve(Response.json({ code: 'credential-echo' }, { status: 400 }));
  });
  await render(<RegistrySettings companyId={companyId} paused={false} />);
  await button('Edit Library').click();
  await field('Bearer token').fill('synthetic');
  await button('Test connection').click();
  await expect
    .element(page.getByRole('alert'), { timeout: 1000 })
    .toMatchTextContent('rotate exposed credentials');
  await field('Bearer token').fill('replacement');
  await button('Save connection').click();
  await expect.element(page.getByRole('alert')).toMatchTextContent('rotate exposed credentials');
});
