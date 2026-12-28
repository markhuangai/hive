import { z } from 'zod';
import { ProviderFailure } from './provider.ts';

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

export function parseUsage(raw: unknown) {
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
  return {
    usage: { inputTokens, outputTokens },
    details: { cacheRead, cacheWrite, reasoningTokens },
  };
}
