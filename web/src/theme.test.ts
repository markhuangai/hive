import { describe, expect, it, vi } from 'vitest';
import {
  createThemeSession,
  loadTheme,
  saveTheme,
  type HiveTheme,
  type ThemeStorage,
} from './theme';

function createMemoryStorage(): ThemeStorage {
  const entries = new Map<string, string>();
  return {
    getItem(key: string): string | null {
      return entries.get(key) ?? null;
    },
    setItem(key: string, value: string): void {
      entries.set(key, value);
    },
  };
}

describe('theme preference persistence', () => {
  it('defaults to light when nothing or an invalid value is stored', () => {
    const storage = createMemoryStorage();
    expect(loadTheme(storage)).toBe('light');
    storage.setItem('hive:theme', 'sepia');
    expect(loadTheme(storage)).toBe('light');
    expect(loadTheme(null)).toBe('light');
  });

  it('saves and reloads dark and light preferences', () => {
    const storage = createMemoryStorage();
    saveTheme('dark', storage);
    expect(loadTheme(storage)).toBe('dark');
    saveTheme('light', storage);
    expect(loadTheme(storage)).toBe('light');
  });

  it('falls back safely when storage throws', () => {
    const throwingStorage: ThemeStorage = {
      getItem(): string | null {
        throw new Error('blocked');
      },
      setItem(): void {
        throw new Error('blocked');
      },
    };

    expect(loadTheme(throwingStorage)).toBe('light');
    expect(() => {
      saveTheme('dark', throwingStorage);
    }).not.toThrow();
  });
});

describe('Hive #79 system preference', () => {
  it.each([null, 'sepia'])(
    'uses the dark system theme when the stored choice is %s without saving a preference',
    (storedValue) => {
      const storage = createMemoryStorage();
      if (storedValue !== null) storage.setItem('hive:theme', storedValue);
      const matchMedia = vi.fn((query: string) => ({
        matches: query === '(prefers-color-scheme: dark)',
      }));
      vi.stubGlobal('window', { matchMedia });
      try {
        expect(loadTheme(storage)).toBe('dark');
        expect(storage.getItem('hive:theme')).toBe(storedValue);
        expect(matchMedia).toHaveBeenCalledWith('(prefers-color-scheme: dark)');
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it('uses the system theme even when reading storage is denied', () => {
    vi.stubGlobal('window', { matchMedia: () => ({ matches: true }) });
    const storage: ThemeStorage = {
      getItem: () => {
        throw new Error('storage denied');
      },
      setItem: () => {
        throw new Error('unexpected write');
      },
    };
    try {
      expect(loadTheme(storage)).toBe('dark');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('uses explicitly stored light over a dark system without querying it', () => {
    const matchMedia = vi.fn(() => ({ matches: true }));
    vi.stubGlobal('window', { matchMedia });
    try {
      const storage = createMemoryStorage();
      saveTheme('light', storage);
      expect(loadTheme(storage)).toBe('light');
      expect(matchMedia).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('uses the system when the localStorage property is blocked, or light when media is unavailable', () => {
    const systemWindow = {
      get localStorage(): Storage {
        throw new Error('storage unavailable');
      },
      matchMedia: () => ({ matches: true }),
    };
    const failedQuery = () => {
      throw new Error('media unavailable');
    };
    try {
      vi.stubGlobal('window', systemWindow);
      expect(loadTheme()).toBe('dark');
      vi.stubGlobal('window', { matchMedia: failedQuery });
      expect(loadTheme(null)).toBe('light');
      vi.stubGlobal('window', {});
      expect(loadTheme(null)).toBe('light');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('observes live changes only while following, detaching on unmount or manual choice', () => {
    const scheme = Object.assign(new EventTarget(), { matches: false });
    const add = vi.spyOn(scheme, 'addEventListener');
    const remove = vi.spyOn(scheme, 'removeEventListener');
    vi.stubGlobal('window', { matchMedia: () => scheme });
    try {
      const storage = createMemoryStorage();
      const session = createThemeSession(storage);
      const received: HiveTheme[] = [];
      const record = () => {
        received.push(session.getSnapshot());
      };
      const off = session.subscribe(record);
      const offSecond = session.subscribe(vi.fn());
      expect(add).toHaveBeenCalledTimes(1);
      scheme.matches = true;
      scheme.dispatchEvent(new Event('change'));
      expect(received).toEqual(['dark']);
      expect(storage.getItem('hive:theme')).toBeNull();
      offSecond();
      expect(remove).not.toHaveBeenCalled();
      off();
      expect(remove).toHaveBeenCalledTimes(1);
      expect(remove.mock.calls[0]).toEqual(add.mock.calls[0]);

      const offAgain = session.subscribe(record);
      session.choose('light');
      expect(remove).toHaveBeenCalledTimes(2);
      scheme.dispatchEvent(new Event('change'));
      expect(received).toEqual(['dark', 'light']);
      expect(session.getSnapshot()).toBe('light');
      expect(storage.getItem('hive:theme')).toBe('light');
      offAgain();
      const offManual = session.subscribe(record);
      expect(add).toHaveBeenCalledTimes(2);
      offManual();
      expect(remove).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('supports legacy system listeners and a session-only choice when storage is unavailable', () => {
    const listeners = new Set<() => void>();
    const scheme = {
      matches: false,
      addListener: (listener: () => void) => listeners.add(listener),
      removeListener: (listener: () => void) => listeners.delete(listener),
    };
    vi.stubGlobal('window', { matchMedia: () => scheme });
    try {
      const session = createThemeSession(null);
      const changed = vi.fn();
      const off = session.subscribe(changed);
      scheme.matches = true;
      for (const listener of listeners) listener();
      expect(session.getSnapshot()).toBe('dark');
      expect(changed).toHaveBeenCalledTimes(1);
      session.choose('light');
      expect(listeners.size).toBe(0);
      off();
      expect(session.getSnapshot()).toBe('light');
      expect(createThemeSession(null).getSnapshot()).toBe('dark');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
