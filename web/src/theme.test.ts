import { describe, expect, it } from 'vitest';
import { loadTheme, saveTheme, type ThemeStorage } from './theme';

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
