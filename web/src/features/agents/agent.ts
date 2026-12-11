import { z } from 'zod';
import { CompanyIdSchema } from '../organization/company';

export const AgentIdSchema = z.string().startsWith('agent-').brand<'AgentId'>();
export type AgentId = z.infer<typeof AgentIdSchema>;

export const AgentSchema = z.object({
  id: AgentIdSchema,
  companyId: CompanyIdSchema,
  name: z.string().trim().min(1),
  managerId: AgentIdSchema.nullable(),
  createdAt: z.iso.datetime(),
});
export type Agent = z.infer<typeof AgentSchema>;

export function newAgentId(): AgentId {
  return AgentIdSchema.parse(`agent-${crypto.randomUUID()}`);
}
