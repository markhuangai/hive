import { v4 as randomUUID } from 'uuid';
import { z } from 'zod';
import { CompanyIdSchema } from '../organization/company';

export const Harness = z.enum(['claude', 'codex']);
export const AgentIdSchema = z.string().startsWith('agent-').brand<'AgentId'>();
export type AgentId = z.infer<typeof AgentIdSchema>;

const ProfileSchema = z.strictObject({
  id: AgentIdSchema,
  companyId: CompanyIdSchema,
  name: z.string().trim().min(1),
  role: z.string().trim(),
  responsibilities: z.string().trim(),
  createdAt: z.iso.datetime(),
});
export const ScaleSchema = z.number().int().positive();
export const AgentSchema = z.discriminatedUnion('kind', [
  ProfileSchema.extend({ kind: z.literal('manager'), managerId: AgentIdSchema.nullable() }),
  ProfileSchema.extend({ kind: z.literal('sme'), managerId: AgentIdSchema, scale: ScaleSchema }),
]);
export type Agent = z.infer<typeof AgentSchema>;

export function newAgentId(): AgentId {
  return AgentIdSchema.parse(`agent-${randomUUID()}`);
}

export function getInitials(name: string): string {
  const parts = name
    .trim()
    .split(/\s+/)
    .filter((part) => part.length > 0);
  if (parts.length === 0) {
    return 'H';
  }
  const first = parts[0]?.[Symbol.iterator]().next().value ?? '';
  const last = parts.length > 1 ? (parts.at(-1)?.[Symbol.iterator]().next().value ?? '') : '';
  return `${first}${last}`.toUpperCase();
}
