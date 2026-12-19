import { get } from 'node:https';
import manifest from '../package.json' with { type: 'json' };
import { z } from 'zod';
import { read } from './http.ts';
import { ProviderFailure } from './provider.ts';

const rate = z.number().nonnegative();
const base = z.object({
  input: rate,
  output: rate,
  cacheRead: rate.optional(),
  cacheWrite: rate.optional(),
  reasoning: rate.optional(),
});
const tiers = z
  .array(base.extend({ size: z.int().nonnegative() }))
  .max(64)
  .refine((rows) => rows.every((row, i) => i === 0 || row.size > rows[i - 1]!.size));
export const priceSchema = z.object({
  revision: z.int().positive(),
  source: z.enum(['models.dev', 'manual', 'override']),
  rates: base.extend({ tiers: tiers.default([]) }),
});
const cost = z.object({
  input: rate,
  output: rate,
  cache_read: rate.optional(),
  cache_write: rate.optional(),
  reasoning: rate.optional(),
});
const catalogRates = cost.extend({
  context_over_200k: cost.optional(),
  tiers: z
    .array(
      cost.extend({
        tier: z.object({
          type: z.literal('context'),
          size: z.int().nonnegative(),
        }),
      }),
    )
    .max(64)
    .default([]),
});
function rates(raw: z.infer<typeof cost>) {
  return {
    input: raw.input,
    output: raw.output,
    cacheRead: raw.cache_read,
    cacheWrite: raw.cache_write,
    reasoning: raw.reasoning,
  };
}

const catalogId = z
  .string()
  .max(200)
  .regex(/^[A-Za-z0-9_.:@/+-]+$/);
const lookup = z.object({
  catalogProvider: catalogId,
  catalogModel: catalogId,
  operationId: z.uuid(),
});
const object = z.record(z.string(), z.unknown());
type LookupFailure = 'catalog-unavailable' | 'invalid-catalog' | 'no-catalog-price';
type PricingEvidence = { providerStatus: number; durationMs: number } & (
  | { outcome: 'found'; rates: z.infer<typeof priceSchema>['rates'] }
  | { outcome: 'failed'; reason: LookupFailure }
);

export function pricingLookupEvidence(
  request: Pick<z.infer<typeof lookup>, 'operationId'>,
  result: PricingEvidence,
) {
  // The relay cannot verify that its dynamic catalog identifiers omit Hive's
  // configured secrets. Correlate to Hive by operation without retaining them.
  const fields = {
    operationId: request.operationId,
    adapter: 'openai',
    sdkVersion: manifest.version,
    providerStatus: result.providerStatus,
    durationMs: result.durationMs,
    omittedModelCount: 1,
  };
  return result.outcome === 'found'
    ? { ...fields, outcome: result.outcome, rates: result.rates }
    : { ...fields, outcome: result.outcome, reason: result.reason };
}

export async function pricing(data: unknown) {
  const { log } = await import('./contract.ts');
  const ids = lookup.parse(data);
  const start = performance.now();
  let status = 0;
  let reason: LookupFailure = 'catalog-unavailable';
  try {
    const signal = AbortSignal.timeout(15000);
    const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      get('https://models.dev/api.json', { signal, headers: { 'user-agent': 'Hive' } }, resolve).on(
        'error',
        reject,
      );
    });
    status = response.statusCode ?? 0;
    if (status !== 200 || !response.headers['content-type']?.startsWith('application/json')) {
      response.destroy();
      throw new Error('catalog-unavailable');
    }
    reason = 'invalid-catalog';
    const content = await read(response, 16 * 1024 * 1024);
    const catalog = object.parse(JSON.parse(content.toString('utf8')));
    reason = 'no-catalog-price';
    const provider = z
      .object({ id: z.literal(ids.catalogProvider), models: object })
      .parse(catalog[ids.catalogProvider]);
    const model = z
      .object({ id: z.literal(ids.catalogModel), cost: catalogRates })
      .parse(provider.models[ids.catalogModel]);
    const prices = {
      ...rates(model.cost),
      tiers: model.cost.tiers
        .map((row) => ({ ...rates(row), size: row.tier.size }))
        .sort((a, b) => a.size - b.size),
    };
    if (!prices.tiers.length && model.cost.context_over_200k)
      prices.tiers.push({
        ...rates(model.cost.context_over_200k),
        size: 200_000,
      });
    tiers.parse(prices.tiers);
    log(
      'info',
      'pricing.lookup',
      pricingLookupEvidence(ids, {
        providerStatus: status,
        outcome: 'found',
        rates: prices,
        durationMs: Math.round(performance.now() - start),
      }),
    );
    return { rates: prices };
  } catch {
    log(
      'warn',
      'pricing.lookup',
      pricingLookupEvidence(ids, {
        providerStatus: status,
        outcome: 'failed',
        reason,
        durationMs: Math.round(performance.now() - start),
      }),
    );
    return { reason };
  }
}

const tokens = z.int().nonnegative();
const reported = z.object({
  prompt_tokens: tokens,
  completion_tokens: tokens,
  total_tokens: tokens.optional(),
  prompt_tokens_details: z
    .object({
      cached_tokens: tokens.nullish(),
      cache_write_tokens: tokens.nullish(),
    })
    .nullish(),
  completion_tokens_details: z.object({ reasoning_tokens: tokens.nullish() }).nullish(),
});

export function estimate(price: z.infer<typeof priceSchema> | null, raw: unknown) {
  const result = reported.safeParse(raw);
  if (!result.success) throw new ProviderFailure(raw == null ? 'missing-usage' : 'invalid-usage');
  const {
    prompt_tokens: inputTokens,
    completion_tokens: outputTokens,
    total_tokens: total,
  } = result.data;
  const cacheRead = result.data.prompt_tokens_details?.cached_tokens ?? 0;
  const cacheWrite = result.data.prompt_tokens_details?.cache_write_tokens ?? 0;
  const reasoningTokens = result.data.completion_tokens_details?.reasoning_tokens ?? 0;
  if (
    cacheRead + cacheWrite > inputTokens ||
    reasoningTokens > outputTokens ||
    !Number.isSafeInteger(inputTokens + outputTokens) ||
    (total !== undefined && total !== inputTokens + outputTokens)
  )
    throw new ProviderFailure('invalid-usage');
  if (!price)
    return {
      usage: { inputTokens, outputTokens, costUsd: null },
      details: { cacheRead, cacheWrite, reasoningTokens },
    };
  const { tiers, ...standard } = price.rates;
  const row = tiers.findLast((tier) => inputTokens >= tier.size) ?? standard;
  const charge = (scale: number) =>
    ((inputTokens - cacheRead - cacheWrite) / scale) * row.input +
    (cacheRead / scale) * (row.cacheRead ?? row.input) +
    (cacheWrite / scale) * (row.cacheWrite ?? row.input) +
    ((outputTokens - reasoningTokens) / scale) * row.output +
    (reasoningTokens / scale) * (row.reasoning ?? row.output);
  // Preserve ordinary rounding, scaling counts first only when the intermediate sum overflows.
  const subtotal = charge(1);
  const costUsd = Number.isFinite(subtotal) ? subtotal / 1_000_000 : charge(1_000_000);
  if (!Number.isFinite(costUsd)) throw new ProviderFailure('invalid-usage');
  return {
    usage: { inputTokens, outputTokens, costUsd },
    details: {
      cacheRead,
      cacheWrite,
      reasoningTokens,
      rates: row,
      priceSource: price.source,
      priceRevision: price.revision,
    },
  };
}
