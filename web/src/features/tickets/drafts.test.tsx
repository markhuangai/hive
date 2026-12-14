import { afterEach, expect, test } from 'vitest';
import { newCompanyId } from '../organization/company';
import {
  clearDraft,
  draftStorageKey,
  loadDraft,
  replaceDraftIfUnchanged,
  rotateDraftOperationId,
  saveDraftBody,
} from './drafts';

afterEach(() => {
  window.localStorage.clear();
});

test('native storage quota preserves the current tab draft and protects a later saved edit', () => {
  const key = draftStorageKey('owner', newCompanyId());
  const saved = saveDraftBody(key, loadDraft(key), 'Original request');
  const rawSaved = window.localStorage.getItem(key);
  expect(rawSaved).not.toBeNull();
  const block = 'x'.repeat(256 * 1024);
  let full = false;
  for (let index = 0; index < 100; index += 1) {
    try {
      window.localStorage.setItem(`quota-${String(index)}`, block);
    } catch (error) {
      if (!(error instanceof DOMException) || error.name !== 'QuotaExceededError') throw error;
      full = true;
      break;
    }
  }
  expect(full).toBe(true);
  const unsaved = saveDraftBody(key, saved, 'Updated request'.repeat(100_000));
  expect(loadDraft(key)).toEqual(unsaved);
  expect(window.localStorage.getItem(key)).toBe(rawSaved);
  const rotated = rotateDraftOperationId(key, unsaved);
  expect(rotated.operationId).not.toBe(unsaved.operationId);
  expect(loadDraft(key)).toEqual(rotated);
  expect(window.localStorage.getItem(key)).toBe(rawSaved);
  window.localStorage.clear();
  const newer = {
    body: 'Another tab’s newer request',
    operationId: loadDraft(draftStorageKey('sample', newCompanyId())).operationId,
  };
  window.localStorage.setItem(key, JSON.stringify(newer));
  clearDraft(key, rotated);
  expect(loadDraft(key)).toEqual(newer);
});

test('malformed stored drafts recover, and replacement cannot overwrite a newer request', () => {
  const key = draftStorageKey('owner', newCompanyId());
  window.localStorage.setItem(key, '{invalid');
  expect(loadDraft(key).body).toBe('');
  window.localStorage.setItem(key, JSON.stringify({ body: 7 }));
  expect(loadDraft(key).body).toBe('');
  const first = saveDraftBody(key, loadDraft(key), 'First request');
  const second = saveDraftBody(key, first, 'Newer request');
  expect(replaceDraftIfUnchanged(key, first, 'Stale replacement')).toEqual(second);
  const replaced = replaceDraftIfUnchanged(key, second, 'Updated request');
  expect(loadDraft(key)).toEqual(replaced);
  expect(replaced.body).toBe('Updated request');
});
