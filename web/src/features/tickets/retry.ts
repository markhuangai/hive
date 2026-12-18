import { z } from 'zod';

export const RetryBlockedReason = z.enum([
  'ticket-restricted',
  'paused',
  'pending-write',
  'stale-attempt',
]);
export const retryHelp: Record<z.infer<typeof RetryBlockedReason>, string> = {
  'ticket-restricted': 'Retry unavailable: review this ticket’s execution restriction.',
  paused: 'Retry unavailable until the owner finishes recovery.',
  'pending-write': 'Retry unavailable while provider settings are being applied.',
  'stale-attempt': 'This attempt is no longer the current retryable work.',
};
