export type PickSource = 'saved' | 'preview';

export function ModelPicker({
  models,
  selection,
  search,
  setSearch,
  disabled,
  toggle,
}: {
  models: string[] | null;
  selection: ReadonlyMap<string, PickSource>;
  search: string;
  setSearch: (search: string) => void;
  disabled: boolean;
  toggle: (model: string, checked: boolean) => void;
}) {
  const catalog = new Set(models);
  const unavailable = [...selection.keys()].filter((model) => !catalog.has(model));
  const query = search.trim().toLowerCase();
  const matches = (id: string) => id.toLowerCase().includes(query);
  const visible = models?.filter(matches) ?? [];
  const missing = unavailable.filter(matches);
  const rows = (ids: string[]) =>
    ids.map((id) => (
      <label key={id} className="checkbox-field">
        <input
          type="checkbox"
          checked={selection.has(id)}
          onChange={(e) => {
            toggle(id, e.target.checked);
          }}
        />
        <code>{id}</code>
      </label>
    ));
  return (
    <fieldset className="portable-model-picker" disabled={disabled}>
      <legend>Allowed models</legend>
      <label className="field">
        Search models
        <input
          type="search"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.preventDefault();
          }}
        />
      </label>
      <p className="portable-model-counts" aria-live="polite">
        {selection.size} selected ·{' '}
        {models === null ? 'No list loaded' : `${String(models.length)} available`}
      </p>
      {visible.length || missing.length ? (
        <div
          role="region"
          aria-label="Model results"
          className="portable-model-results"
          tabIndex={0}
        >
          {visible.length > 0 && (
            <div className="portable-model-grid" role="group" aria-label="Returned models">
              {rows(visible)}
            </div>
          )}
          {missing.length > 0 && (
            <div className="portable-model-missing" role="group" aria-label="Unlisted selections">
              <p>{models === null ? 'Selected but not yet checked' : 'Unavailable in this list'}</p>
              <div className="portable-model-grid">{rows(missing)}</div>
            </div>
          )}
        </div>
      ) : (
        <p className="muted-note">
          {catalog.size + unavailable.length > 0
            ? 'No models match your search.'
            : models === null
              ? 'Load models to see choices.'
              : 'The provider returned no models.'}
        </p>
      )}
    </fieldset>
  );
}
