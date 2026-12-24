import { v4 as randomUUID } from 'uuid';
import { z } from 'zod';

export const CompanyIdSchema = z.string().startsWith('company-').brand<'CompanyId'>();
export type CompanyId = z.infer<typeof CompanyIdSchema>;

export const CompanySchema = z.object({
  id: CompanyIdSchema,
  name: z.string().trim().min(1),
  createdAt: z.iso.datetime(),
});
export type Company = z.infer<typeof CompanySchema>;

export function newCompanyId(): CompanyId {
  return CompanyIdSchema.parse(`company-${randomUUID()}`);
}
