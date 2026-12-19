import { useState, type SubmitEvent } from 'react';
import { z } from 'zod';
import { request, AccessFailure } from '../../live/api';
import { explain } from '../../live/controls';
import { useCatalogDraft } from './useCatalogDraft';
import { DraftReview } from './DraftReview';
import {
  Levels,
  Preview,
  type Catalog,
  type Connection,
  type RateSheet,
  type SaveProvider,
} from '../../live/providers';

type Props = { connection: Connection; catalog: Catalog; save: SaveProvider };

function summary(rates: RateSheet) {
  return [
    'Input $' + String(rates.input),
    'Output $' + String(rates.output),
    ...(rates.cacheRead === undefined ? [] : ['Cache read $' + String(rates.cacheRead)]),
    ...(rates.cacheWrite === undefined ? [] : ['Cache write $' + String(rates.cacheWrite)]),
    ...(rates.reasoning === undefined ? [] : ['Reasoning $' + String(rates.reasoning)]),
  ].join(' · ');
}

function Rates({ rates }: { rates: RateSheet }) {
  return (
    <>
      {summary(rates)}
      {rates.tiers.map((tier) => (
        <span key={tier.size}>
          <br />
          From {tier.size} input tokens · {summary({ ...tier, tiers: [] })}
        </span>
      ))}
    </>
  );
}

function PriceEditor({ connection, catalog, save, model }: Props & { model: string }) {
  const saved = catalog.prices.find((p) => p.connectionId === connection.id && p.model === model);
  const existing = saved?.catalog;
  const [lookupResult, setPreview] = useState<{
    value: z.infer<typeof Preview>;
    revision: number;
  }>();
  const preview = lookupResult?.revision === catalog.revision ? lookupResult.value : undefined;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [provider, setProvider] = useState(existing?.catalogProvider ?? '');
  const [catalogModel, setCatalogModel] = useState(existing?.catalogModel ?? '');
  const base = { kind: 'price', connectionId: connection.id, model } as const;
  async function lookup() {
    setPreview(undefined);
    setBusy(true);
    setError('');
    try {
      const value = await request('/api/providers/pricing', Preview, {
        connectionId: connection.id,
        model,
        catalogProvider: provider.trim(),
        catalogModel: catalogModel.trim(),
      });
      setPreview({ value, revision: catalog.revision });
    } catch (err) {
      setError(
        err instanceof AccessFailure ? explain(err.code) : 'Could not load catalog pricing.',
      );
    } finally {
      setBusy(false);
    }
  }
  const custom = saved?.price.source === 'models.dev' ? undefined : saved?.price.rates;
  function manual(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const optional = (field: string) => (data.get(field) ? Number(data.get(field)) : undefined);
    void save({
      ...base,
      rates: {
        input: Number(data.get('input')),
        output: Number(data.get('output')),
        cacheRead: optional('cacheRead'),
        cacheWrite: optional('cacheWrite'),
        reasoning: optional('reasoning'),
      },
    });
  }
  return (
    <fieldset disabled={busy || !model}>
      <legend>USD per million text tokens</legend>
      <small>
        Map this exact wire ID to a models.dev entry or enter custom rates. Changes apply to new
        attempts.
      </small>
      <div className="provider-row">
        <label className="field">
          Catalog provider ID
          <input
            value={provider}
            onChange={(e) => {
              setProvider(e.target.value);
              setPreview(undefined);
            }}
          />
        </label>
        <label className="field">
          Catalog model ID
          <input
            value={catalogModel}
            onChange={(e) => {
              setCatalogModel(e.target.value);
              setPreview(undefined);
            }}
          />
        </label>
      </div>
      <div className="provider-actions">
        <button
          className="btn btn-sm"
          type="button"
          disabled={!catalog.runnerAvailable || !provider.trim() || !catalogModel.trim()}
          onClick={() => {
            void lookup();
          }}
        >
          {busy ? 'Loading prices…' : 'Look up price'}
        </button>
      </div>
      {error && (
        <p role="alert" className="failure">
          {error}
        </p>
      )}
      {preview && (
        <>
          <p className="muted-note">
            Preview · {preview.catalog.catalogProvider} / {preview.catalog.catalogModel} ·{' '}
            {new Date(preview.catalog.fetchedAt * 1000).toLocaleString()} ·{' '}
            <Rates rates={preview.catalog.rates} />
          </p>
          {custom && (
            <small>Your custom rate remains active until you restore catalog pricing.</small>
          )}
          <div className="provider-actions">
            <button
              className="btn btn-sm"
              type="button"
              onClick={() => {
                void save({ ...base, quoteId: preview.quoteId });
              }}
            >
              Save catalog price
            </button>
          </div>
        </>
      )}
      {existing && (
        <p className="muted-note">
          Saved models.dev price · {existing.catalogProvider} / {existing.catalogModel} ·{' '}
          {new Date(existing.fetchedAt * 1000).toLocaleString()} · <Rates rates={existing.rates} />
        </p>
      )}
      {existing && custom && (
        <div className="provider-actions">
          <button
            className="btn btn-sm"
            type="button"
            onClick={() => {
              void save({ ...base, reset: true });
            }}
          >
            Restore catalog price
          </button>
        </div>
      )}
      <form className="agent-form" onSubmit={manual}>
        <strong>Custom price</strong>
        <small>
          Overrides all catalog tiers. Enter zero for free usage. Blank cache and reasoning rates
          use input and output prices.
        </small>
        <div className="provider-row">
          {(
            [
              ['input', 'Input'],
              ['output', 'Output'],
              ['cacheRead', 'Cache read'],
              ['cacheWrite', 'Cache write'],
              ['reasoning', 'Reasoning'],
            ] as const
          ).map(([key, label]) => (
            <label key={key} className="field">
              {label} price
              <input
                name={key}
                type="number"
                min="0"
                step="any"
                required={key === 'input' || key === 'output'}
                defaultValue={custom?.[key]}
              />
            </label>
          ))}
        </div>
        <div className="provider-actions">
          <button className="btn btn-primary">Save custom price</button>
        </div>
      </form>
    </fieldset>
  );
}

export function ModelSettings({ connection, catalog, save }: Props) {
  const [mode, setMode] = useState<'price' | 'support'>();
  const draft = useCatalogDraft(
    { wireId: '', destination: connection.destinationRevision },
    catalog.revision,
  );
  const model = draft.value.wireId.trim();
  const wrongDestination = draft.value.destination !== connection.destinationRevision;
  function close() {
    setMode(undefined);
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
  const prices = catalog.prices.filter((p) => p.connectionId === connection.id);
  const models = new Set([...prices, ...supports].map((r) => r.model));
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
      {prices.map(({ price, model }) => (
        <p key={model}>
          {model} · {price.source} · <Rates rates={price.rates} /> per million tokens
        </p>
      ))}
      <div className="provider-actions">
        <button
          className="btn btn-sm"
          type="button"
          onClick={() => {
            if (mode === 'support') close();
            else {
              draft.discard();
              setMode('support');
            }
          }}
        >
          Model support for {connection.name}
        </button>
        {connection.protocol !== 'chat_completions' && (
          <button
            className="btn btn-sm"
            type="button"
            onClick={() => {
              if (mode === 'price') close();
              else {
                draft.discard();
                setMode('price');
              }
            }}
          >
            Model pricing for {connection.name}
          </button>
        )}
      </div>
      {mode && (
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
              {Array.from(models).map((m) => (
                <option value={m} key={m} />
              ))}
            </datalist>
            {mode === 'price' ? (
              <PriceEditor
                key={model}
                connection={connection}
                catalog={catalog}
                save={persist}
                model={model}
              />
            ) : (
              <form className="agent-form" key={model} onSubmit={support}>
                <strong>Supported thinking levels</strong>
                {declared?.verified ? (
                  <small>Verified by the provider. Refresh from Agent Detail.</small>
                ) : (
                  <small>
                    Declare only levels supported by this exact model and destination. Leave all
                    unchecked for Provider default only.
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
            )}
          </fieldset>
        </section>
      )}
    </>
  );
}
