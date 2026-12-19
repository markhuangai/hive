import { afterEach, expect, it, vi } from 'vitest';
import { teams } from './teams';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function browser() {
  vi.useFakeTimers();
  let hidden = false;
  const tab = Object.assign(new EventTarget(), {
    sessionStorage: { getItem: () => null },
    setTimeout: (callback: () => void, ms: number) => setTimeout(callback, ms),
    clearTimeout: (handle: ReturnType<typeof setTimeout>) => {
      clearTimeout(handle);
    },
  });
  const page = new EventTarget();
  Object.defineProperty(page, 'hidden', { get: () => hidden });
  const close = vi.fn();
  vi.stubGlobal('window', tab);
  vi.stubGlobal('document', page);
  vi.stubGlobal(
    'BroadcastChannel',
    class {
      close = close;
    },
  );
  const unavailable = () => new Response(null, { status: 503 });
  const read = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(() => Promise.resolve(unavailable()));
  function slowRead() {
    read.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          setTimeout(() => {
            resolve(unavailable());
          }, 100);
        }),
    );
  }
  return {
    tab,
    close,
    read,
    slowRead,
    visibility: (value: boolean) => {
      hidden = !value;
      page.dispatchEvent(new Event('visibilitychange'));
    },
  };
}

it('coalesces work signals, refreshes visible Teams, and leaves a hidden page alone', async () => {
  const { tab, close, read, slowRead, visibility } = browser();
  slowRead();
  const accept = vi.fn();
  const stop = teams.observeOrganizationStatus(accept);
  try {
    tab.dispatchEvent(new Event('hive:owner-controls-changed'));
    tab.dispatchEvent(new Event('hive:reconnected'));
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(read).toHaveBeenCalledTimes(2);
    expect(accept).toHaveBeenCalledTimes(1); // Not the outdated response.
    await vi.advanceTimersByTimeAsync(4_000);
    expect(read).toHaveBeenCalledTimes(3);

    visibility(false);
    tab.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(8_000);
    expect(read).toHaveBeenCalledTimes(3);
    visibility(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(4);
    expect(read).toHaveBeenLastCalledWith(
      '/api/teams/status',
      expect.objectContaining({ method: 'GET', credentials: 'same-origin' }),
    );
  } finally {
    stop();
  }
  expect(close).toHaveBeenCalledOnce();
});

it('cleans up Teams observation and ignores an in-flight snapshot after the view closes', async () => {
  const { tab, close, read, slowRead, visibility } = browser();
  slowRead();
  const accept = vi.fn();
  const stop = teams.observeOrganizationStatus(accept);
  stop();
  tab.dispatchEvent(new Event('hive:reconnected'));
  tab.dispatchEvent(new Event('hive:owner-controls-changed'));
  tab.dispatchEvent(new Event('online'));
  visibility(true);
  await vi.advanceTimersByTimeAsync(8_000);
  expect(read).toHaveBeenCalledTimes(1);
  expect(accept).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});
