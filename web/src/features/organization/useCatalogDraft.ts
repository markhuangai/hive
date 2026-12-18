import { useState } from 'react';

// Pristine fields always come from the current snapshot. On the first edit, pin the revision
// that actually supplied the displayed fields, not whichever revision happens to exist on Save.
export function useCatalogDraft<T extends object>(saved: T, revision: number) {
  const [draft, setDraft] = useState<{ value: T; revision: number } | null>(null);
  return {
    value: draft?.value ?? saved,
    revision: draft?.revision ?? revision,
    dirty: draft !== null,
    stale: draft !== null && draft.revision !== revision,
    change(fields: Partial<T>) {
      setDraft((current) => ({
        value: { ...(current?.value ?? saved), ...fields },
        revision: current?.revision ?? revision,
      }));
    },
    // Only an explicit owner review can move an old draft onto a newer settings revision.
    review(fields: Partial<T> = {}) {
      setDraft((current) => current && { value: { ...current.value, ...fields }, revision });
    },
    // A confirmed saved-model refresh changes only discovery state, not the edited fields.
    advance(from: number, to: number) {
      setDraft((current) => (current?.revision === from ? { ...current, revision: to } : current));
    },
    discard() {
      setDraft(null);
    },
  };
}
