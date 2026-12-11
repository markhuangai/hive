export type HiveTheme = 'light' | 'dark';

export type ThemeStorage = Pick<Storage, 'getItem' | 'setItem'>;

const THEME_STORAGE_KEY = 'hive:theme';

function isHiveTheme(value: string | null): value is HiveTheme {
  return value === 'light' || value === 'dark';
}

function defaultStorage(): ThemeStorage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function loadTheme(storage: ThemeStorage | null = defaultStorage()): HiveTheme {
  if (storage === null) {
    return 'light';
  }
  try {
    const raw = storage.getItem(THEME_STORAGE_KEY);
    return isHiveTheme(raw) ? raw : 'light';
  } catch {
    return 'light';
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
