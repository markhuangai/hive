export type HiveTheme = 'light' | 'dark';

export type ThemeStorage = Pick<Storage, 'getItem' | 'setItem'>;

const THEME_STORAGE_KEY = 'hive:theme';
const DARK_SCHEME_QUERY = '(prefers-color-scheme: dark)';
type Listener = () => void;

interface SchemeQuery {
  readonly matches: boolean;
  addEventListener?(type: 'change', listener: Listener): void;
  removeEventListener?(type: 'change', listener: Listener): void;
  addListener?(listener: Listener): void;
  removeListener?(listener: Listener): void;
}

function defaultStorage(): ThemeStorage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

function storedPreference(storage: ThemeStorage | null): HiveTheme | null {
  try {
    const value = storage?.getItem(THEME_STORAGE_KEY);
    return value === 'light' || value === 'dark' ? value : null;
  } catch {
    return null;
  }
}

function darkScheme(): SchemeQuery | null {
  try {
    return typeof window !== 'undefined' ? window.matchMedia(DARK_SCHEME_QUERY) : null;
  } catch {
    return null;
  }
}

function systemTheme(query: SchemeQuery | null): HiveTheme {
  try {
    return query?.matches ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

function observeScheme(query: SchemeQuery | null, changed: Listener): Listener | undefined {
  try {
    if (query?.addEventListener && query.removeEventListener) {
      query.addEventListener('change', changed);
      return () => {
        query.removeEventListener?.('change', changed);
      };
    }
    if (query?.addListener && query.removeListener) {
      query.addListener(changed);
      return () => {
        query.removeListener?.(changed);
      };
    }
  } catch {
    // A readable scheme can still be used if change notifications are unavailable.
  }
}

export function saveTheme(theme: HiveTheme, storage: ThemeStorage | null = defaultStorage()): void {
  if (storage === null) {
    return;
  }
  try {
    storage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Theme preference is optional when browser storage is restricted.
  }
}

// The bootstrap and React share this page-lifetime choice. A derived value is never persisted.
export function createThemeSession(storage: ThemeStorage | null = defaultStorage()) {
  let preference = storedPreference(storage);
  const scheme = preference === null ? darkScheme() : null;
  const listeners = new Set<Listener>();
  let stopObserving: Listener | undefined;
  const notify = () => {
    for (const listener of listeners) listener();
  };
  function stopFollowing() {
    try {
      stopObserving?.();
    } catch {
      // A restricted browser cannot prevent the manual choice from taking effect.
    }
    stopObserving = undefined;
  }

  return {
    getSnapshot: (): HiveTheme => preference ?? systemTheme(scheme),
    subscribe: (listener: Listener): Listener => {
      listeners.add(listener);
      if (listeners.size === 1 && preference === null)
        stopObserving = observeScheme(scheme, notify);
      return () => {
        listeners.delete(listener);
        if (!listeners.size) stopFollowing();
      };
    },
    choose(theme: HiveTheme) {
      preference = theme;
      stopFollowing();
      saveTheme(theme, storage);
      notify();
    },
  };
}

export function loadTheme(storage: ThemeStorage | null = defaultStorage()): HiveTheme {
  return createThemeSession(storage).getSnapshot();
}
