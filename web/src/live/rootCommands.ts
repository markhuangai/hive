import { z } from 'zod';
import { deliveryOptions, ScheduleDetailsSchema } from '../features/tickets/root/schedule';

const schedule = z.strictObject({ kind: z.literal('schedule'), id: z.uuid(), version: z.int() });
const action = z.union([
  z.strictObject({ kind: z.literal('message'), body: z.string().min(1), zone: z.string() }),
  z.strictObject({ kind: z.literal('preference'), automatic: z.boolean() }),
  z.strictObject({ kind: z.literal('retry'), turn: z.int(), failureId: z.uuid() }),
  schedule.extend({ action: z.literal('edit'), details: ScheduleDetailsSchema }),
  schedule.extend({ action: z.literal('confirm'), delivery: z.enum(deliveryOptions) }),
  schedule.extend({ action: z.enum(['cancel', 'resume', 'pause']) }),
]);
// Initial installations use 32 hex digits. Restore assigns a new UUID.
export const installationId = z.union([z.uuid(), z.string().regex(/^[0-9a-f]{32}$/)]);
const command = z.strictObject({ operationId: z.uuid(), installationId, input: action });
export type RootAction = z.infer<typeof action>;
export type RootCommand = z.infer<typeof command>;

// Keep the original operation through navigation and reload, scoped like a
// pending ticket. A late response may only clear its own operation.
const memory = new Map<string, RootCommand>();
export function rootCommandKey(owner: string, company: string) {
  return 'hive.pending-root:' + owner + ':' + company;
}
export function pendingRoot(key: string) {
  const pending = memory.get(key);
  if (pending) return { command: pending, temporary: true };
  try {
    const raw = sessionStorage.getItem(key);
    return raw === null
      ? null
      : { command: command.parse(JSON.parse(raw) as unknown), temporary: false };
  } catch {
    return null;
  }
}
export function rememberRoot(key: string, value: RootCommand) {
  try {
    sessionStorage.setItem(key, JSON.stringify(value));
    memory.delete(key);
    return { command: value, temporary: false };
  } catch {
    memory.set(key, value);
    return { command: value, temporary: true };
  }
}
export function clearPendingRoot(key: string, operationId?: string) {
  if (operationId && pendingRoot(key)?.command.operationId !== operationId) return;
  memory.delete(key);
  try {
    sessionStorage.removeItem(key);
  } catch {
    console.warn('Hive could not clear Root recovery storage.');
  }
}
