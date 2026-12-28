import { act } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-react';
import { newAgentId, type AgentId } from '../features/agents/agent';
import { StartModeField } from '../features/agents/StartModeField';
import { ModeWrite, type StartMode, useAgentStartMode } from './start';

const location = (id: AgentId) => '/api/agents/' + encodeURIComponent(id) + '/start-mode';
const storageKey = (id: AgentId) => 'hive.owner-write:' + location(id);
const chooser = () => page.getByRole('combobox', { name: 'Start mode', exact: true });
const save = () => page.getByRole('button', { name: 'Save start mode only', exact: true });
const check = () => page.getByRole('button', { name: 'Check original mode change', exact: true });

const keys = new Set<string>();
function fixtureAgent() {
  const id = newAgentId();
  keys.add(storageKey(id));
  return id;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const key of keys) sessionStorage.removeItem(key);
  keys.clear();
});

function Screen({ id }: { id?: AgentId }) {
  const mode = useAgentStartMode(id);
  return <StartModeField mode={mode} locked={false} />;
}

function snapshot(id: AgentId, mode: StartMode, revision: number) {
  return Response.json({ agentId: id, mode, revision });
}

type Wire = { path: string; body: string; operationId: string | null };

function transport(
  read: (path: string) => Response | Promise<Response>,
  write?: (input: Wire) => Response | Promise<Response>,
) {
  const reads: string[] = [];
  const writes: Wire[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation((path, init) => {
    if (typeof path !== 'string') return Promise.reject(new Error('Unexpected fixture path'));
    if (init?.method === 'GET') {
      reads.push(path);
      return Promise.resolve(read(path));
    }
    if (init?.method === 'POST' && typeof init.body === 'string') {
      const input = {
        path,
        body: init.body,
        operationId: new Headers(init.headers).get('x-operation-id'),
      };
      writes.push(input);
      if (write) return Promise.resolve(write(input));
    }
    return Promise.reject(new Error('Unexpected fixture request'));
  });
  return { reads, writes };
}

function fixtureSnapshot(id: AgentId, mode: StartMode, revision: number) {
  return (path: string) => {
    if (path !== location(id)) throw new Error('Unexpected read scope');
    return snapshot(id, mode, revision);
  };
}

function deferredResponse() {
  let resolve: (response: Response) => void = () => {
    throw new Error('Fixture response not initialized');
  };
  const promise = new Promise<Response>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

async function announce(event: 'hive:owner-controls-changed' | 'hive:reconnected') {
  await act(() => {
    window.dispatchEvent(new Event(event));
    return Promise.resolve();
  });
}

function envelope(wire: Wire | undefined, id: AgentId, revision: number) {
  if (!wire) throw new Error('Expected a scoped mode change');
  const input = ModeWrite.parse(JSON.parse(wire.body) as unknown);
  expect(wire.path).toBe(location(id));
  expect(wire.operationId).toBe(input.operationId);
  expect(input.expectedRevision).toBe(revision);
  expect(input.mode).toBe('manual');
  return input;
}

function retainedEnvelope(id: AgentId) {
  const raw = sessionStorage.getItem(storageKey(id));
  if (raw === null) throw new Error('Expected a saved mode operation');
  return { raw, input: ModeWrite.parse(JSON.parse(raw) as unknown) };
}

test('start mode hides an old scope and recovers only the current read after reconnect', async () => {
  const earlier = fixtureAgent();
  const current = fixtureAgent();
  const slowEarlier = deferredResponse();
  let earlierPoll = false;
  let recovered = false;
  const { reads, writes } = transport((path) => {
    if (path === location(earlier))
      return earlierPoll ? slowEarlier.promise : snapshot(earlier, 'manual', 4);
    if (path === location(current))
      return recovered
        ? snapshot(current, 'automatic', 2)
        : Response.json({ code: 'not-ready' }, { status: 503 });
    throw new Error('Unexpected read scope');
  });

  const view = await render(<Screen />);
  await expect.element(chooser()).toBeDisabled();
  expect(reads).toEqual([]);

  await view.rerender(<Screen id={earlier} />);
  await expect.element(chooser()).toHaveValue('manual');
  await expect.element(chooser()).toBeEnabled();
  earlierPoll = true;
  const earlierReads = reads.filter((path) => path === location(earlier)).length;
  await announce('hive:owner-controls-changed');
  await expect
    .poll(() => reads.filter((path) => path === location(earlier)).length)
    .toBeGreaterThan(earlierReads);

  await view.rerender(<Screen id={current} />);
  await expect.element(page.getByText('Could not load start mode.', { exact: true })).toBeVisible();
  await expect.element(chooser()).toHaveValue('automatic');
  await expect.element(chooser()).toBeDisabled();
  await act(async () => {
    slowEarlier.resolve(snapshot(earlier, 'manual', 5));
    await slowEarlier.promise;
  });
  await expect.element(page.getByText('Could not load start mode.', { exact: true })).toBeVisible();
  await expect.element(chooser()).toHaveValue('automatic');
  await expect.element(chooser()).toBeDisabled();

  recovered = true;
  await announce('hive:reconnected');
  await expect.element(chooser()).toBeEnabled();
  await expect.element(chooser()).toHaveValue('automatic');
  expect(reads).toContain(location(current));
  expect(writes).toEqual([]);
  await view.unmount();
  const afterUnmount = reads.length;
  await announce('hive:owner-controls-changed');
  await announce('hive:reconnected');
  expect(reads).toHaveLength(afterUnmount);
});

test('a newer revision locks the stale Manual draft until the owner accepts current mode', async () => {
  const id = fixtureAgent();
  let revision = 7;
  const { writes } = transport((path) => fixtureSnapshot(id, 'automatic', revision)(path));
  const view = await render(<Screen id={id} />);
  await expect.element(chooser()).toBeEnabled();
  await chooser().selectOptions('manual');
  await expect.element(save()).toBeEnabled();

  // The saved mode returned to Automatic while two edits advanced its revision.
  revision = 9;
  await announce('hive:owner-controls-changed');
  await expect
    .element(
      page.getByText('The saved start mode changed. Use the current mode before editing again.', {
        exact: true,
      }),
    )
    .toBeVisible();
  await expect.element(chooser()).toHaveValue('manual');
  await expect.element(chooser()).toBeDisabled();
  await expect.element(save()).toBeDisabled();
  expect(writes).toEqual([]);

  await page.getByRole('button', { name: 'Use current mode', exact: true }).click();
  await expect.element(chooser()).toHaveValue('automatic');
  await expect.element(chooser()).toBeEnabled();
  await expect.element(save()).toBeDisabled();
  expect(writes).toEqual([]);
  expect(sessionStorage.getItem(storageKey(id))).toBeNull();
  await view.unmount();
});

test('an unconfirmed save restores its original mode operation after remount', async () => {
  const id = fixtureAgent();
  const other = fixtureAgent();
  const firstResponse = deferredResponse();
  const read = fixtureSnapshot(id, 'automatic', 3);
  let attempt = 0;
  const { reads, writes } = transport(
    (path) => (path === location(other) ? snapshot(other, 'automatic', 3) : read(path)),
    (sent) => {
      attempt += 1;
      if (attempt === 1) return firstResponse.promise;
      const input = ModeWrite.parse(JSON.parse(sent.body) as unknown);
      return Response.json({
        agentId: id,
        mode: 'manual',
        revision: 4,
        operationId: input.operationId,
      });
    },
  );
  const first = await render(<Screen id={id} />);
  await expect.element(chooser()).toBeEnabled();
  await chooser().selectOptions('manual');
  await save().click();
  await expect.element(check()).toBeDisabled();
  expect(writes).toHaveLength(1);

  await act(async () => {
    firstResponse.resolve(Response.json({ code: 'unavailable' }, { status: 503 }));
    await firstResponse.promise;
  });
  await expect
    .element(
      page.getByText(
        'Hive could not confirm this change. Check the original operation before retrying.',
        { exact: true },
      ),
    )
    .toBeVisible();
  await expect.element(check()).toBeEnabled();
  const input = envelope(writes[0], id, 3);
  const retained = retainedEnvelope(id);
  expect(retained.input).toEqual(input);
  await first.unmount();

  const otherView = await render(<Screen id={other} />);
  await expect.element(chooser()).toBeEnabled();
  await expect.element(check()).not.toBeInTheDocument();
  expect(writes).toHaveLength(1);
  expect(sessionStorage.getItem(storageKey(id))).toBe(retained.raw);
  await otherView.unmount();

  const restored = await render(<Screen id={id} />);
  await expect.element(check()).toBeEnabled();
  await expect.element(chooser()).toBeDisabled();
  await check().click();
  await expect.element(page.getByText('Start mode saved.')).toBeVisible();
  // The read still returns revision 3. Only the exact matching receipt can advance the UI.
  await expect.element(chooser()).toHaveValue('manual');
  await expect.element(chooser()).toBeEnabled();
  await expect.element(save()).toBeDisabled();
  expect(writes).toHaveLength(2);
  expect(envelope(writes[1], id, 3)).toEqual(input);
  expect(sessionStorage.getItem(storageKey(id))).toBeNull();
  expect(reads).toContain(location(other));
  await restored.unmount();
});

test('sign-in expiry keeps only the original save and a confirmed stale reply releases it', async () => {
  const id = fixtureAgent();
  const other = fixtureAgent();
  const unrelated = ModeWrite.parse({
    operationId: crypto.randomUUID(),
    mode: 'manual',
    expectedRevision: 11,
  });
  sessionStorage.setItem(storageKey(other), JSON.stringify(unrelated));
  let attempts = 0;
  const { writes } = transport(fixtureSnapshot(id, 'automatic', 2), () => {
    attempts += 1;
    return attempts === 1
      ? Response.json({ code: 'unauthenticated' }, { status: 401 })
      : Response.json({ code: 'stale-revision' }, { status: 409 });
  });
  const view = await render(<Screen id={id} />);
  await expect.element(chooser()).toBeEnabled();
  await chooser().selectOptions('manual');
  await save().click();
  await expect
    .element(page.getByText('Sign in again before checking this change.', { exact: true }))
    .toBeVisible();
  const input = envelope(writes[0], id, 2);
  expect(retainedEnvelope(id).input).toEqual(input);
  await expect.element(check()).toBeEnabled();

  await check().click();
  await expect
    .element(
      page.getByText('The saved state changed. Refresh before trying again.', { exact: true }),
    )
    .toBeVisible();
  await expect.element(check()).not.toBeInTheDocument();
  expect(writes).toHaveLength(2);
  expect(envelope(writes[1], id, 2)).toEqual(input);
  expect(sessionStorage.getItem(storageKey(id))).toBeNull();
  expect(sessionStorage.getItem(storageKey(other))).toBe(JSON.stringify(unrelated));
  await view.unmount();
});

test('a confirmed permission rejection is not treated as a replayable operation', async () => {
  const id = fixtureAgent();
  const { writes } = transport(fixtureSnapshot(id, 'automatic', 3), () =>
    Response.json({ code: 'permission-denied' }, { status: 403 }),
  );
  const view = await render(<Screen id={id} />);
  await expect.element(chooser()).toBeEnabled();
  await chooser().selectOptions('manual');
  await save().click();
  await expect
    .element(
      page.getByText('Hive rejected this change. Refresh and check the current state.', {
        exact: true,
      }),
    )
    .toBeVisible();
  expect(writes).toHaveLength(1);
  envelope(writes[0], id, 3);
  expect(sessionStorage.getItem(storageKey(id))).toBeNull();
  await expect.element(check()).not.toBeInTheDocument();
  await view.unmount();
});

test('a damaged recovery record disables new mode writes without guessing its contents', async () => {
  const id = fixtureAgent();
  const damaged = JSON.stringify({ mode: 'manual', expectedRevision: 3 });
  sessionStorage.setItem(storageKey(id), damaged);
  const { writes, reads } = transport(fixtureSnapshot(id, 'automatic', 3));
  const view = await render(<Screen id={id} />);
  await expect
    .element(page.getByText('Operation recovery storage unavailable.', { exact: true }))
    .toBeVisible();
  await expect.element(chooser()).toBeDisabled();
  await expect.element(save()).toBeDisabled();
  await expect.element(check()).not.toBeInTheDocument();
  expect(reads).toContain(location(id));
  expect(writes).toEqual([]);
  expect(sessionStorage.getItem(storageKey(id))).toBe(damaged);
  await view.unmount();
});

test('start mode sends nothing when its exact operation cannot be written for recovery', async () => {
  const id = fixtureAgent();
  const key = storageKey(id);
  const { writes } = transport(fixtureSnapshot(id, 'automatic', 3));
  const original = Object.getOwnPropertyDescriptor(Storage.prototype, 'setItem')?.value as unknown;
  if (typeof original !== 'function') throw new Error('Expected Web Storage');
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    name: string,
    value: string,
  ) {
    if (this === sessionStorage && name === key)
      throw new DOMException('Synthetic storage quota', 'QuotaExceededError');
    Reflect.apply(original, this, [name, value]);
  });

  const view = await render(<Screen id={id} />);
  await expect.element(chooser()).toBeEnabled();
  await chooser().selectOptions('manual');
  await save().click();
  await expect
    .element(
      page.getByText('Operation recovery storage is unavailable. Nothing was sent.', {
        exact: true,
      }),
    )
    .toBeVisible();
  expect(writes).toEqual([]);
  expect(sessionStorage.getItem(key)).toBeNull();
  await expect.element(check()).not.toBeInTheDocument();
  await view.unmount();
});
