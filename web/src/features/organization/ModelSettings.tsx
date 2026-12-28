import { useState, type SubmitEvent } from 'react';
import { useCatalogDraft } from './useCatalogDraft';
import { DraftReview } from './DraftReview';
import { Levels, type Catalog, type Connection, type SaveProvider } from '../../live/providers';

type Props = { connection: Connection; catalog: Catalog; save: SaveProvider };

export function ModelSettings({ connection, catalog, save }: Props) {
  const [open, setOpen] = useState(false);
  const draft = useCatalogDraft(
    { wireId: '', destination: connection.destinationRevision },
    catalog.revision,
  );
  const model = draft.value.wireId.trim();
  const wrongDestination = draft.value.destination !== connection.destinationRevision;
  function close() {
    setOpen(false);
    draft.discard();
  }
  const persist: SaveProvider = async (change) => {
    if (draft.stale || wrongDestination) return false;
    const done = await save(change, draft.revision);
    if (done) close();
    return done;
  };
  const supports = catalog.capabilities.filter((r) => r.connectionId === connection.id);
  const declared = supports.find((item) => item.model === model);
  const options = Levels[connection.provider];
  function support(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget).getAll('levels');
    void persist({
      kind: 'support',
      connectionId: connection.id,
      model,
      levels: options.filter((l) => values.includes(l)),
    });
  }
  return (
    <>
      <div className="provider-actions">
        <button
          className="btn btn-sm"
          type="button"
          onClick={() => {
            if (open) close();
            else {
              draft.discard();
              setOpen(true);
            }
          }}
        >
          Model support for {connection.name}
        </button>
      </div>
      {open && (
        <section className="agent-form">
          {(draft.stale || wrongDestination) && (
            <DraftReview
              unavailable={wrongDestination}
              review={() => {
                draft.review();
              }}
              discard={close}
            />
          )}
          <fieldset className="settings-fieldset" disabled={draft.stale || wrongDestination}>
            <label className="field">
              Model ID or alias
              <input
                list={'models-' + connection.id}
                value={draft.value.wireId}
                maxLength={200}
                onChange={(e) => {
                  draft.change({ wireId: e.target.value });
                }}
              />
            </label>
            <datalist id={'models-' + connection.id}>
              {supports.map(({ model: m }) => (
                <option value={m} key={m} />
              ))}
            </datalist>
            <form className="agent-form" key={model} onSubmit={support}>
              <strong>Supported thinking levels</strong>
              {declared?.verified ? (
                <small>Verified by the provider. Refresh from Agent Detail.</small>
              ) : (
                <small>
                  Record the levels this model supports. Agents can still select any level for the
                  provider.
                </small>
              )}
              <div className="provider-actions">
                {options.map((level) => (
                  <label key={level} className="checkbox-field">
                    <input
                      disabled={!model || declared?.verified}
                      name="levels"
                      value={level}
                      type="checkbox"
                      defaultChecked={declared?.levels.includes(level)}
                    />
                    <span>{level}</span>
                  </label>
                ))}
              </div>
              <div className="provider-actions">
                <button className="btn btn-primary" disabled={!model || declared?.verified}>
                  Save model support
                </button>
              </div>
            </form>
          </fieldset>
        </section>
      )}
    </>
  );
}
