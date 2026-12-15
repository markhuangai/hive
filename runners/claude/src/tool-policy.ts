import { z } from 'zod';

export const toolPolicy = z
  .strictObject({
    files: z.enum(['off', 'read_only', 'read_write']),
    web: z.enum(['off', 'allowlist', 'public_web']),
    hosts: z.array(z.string().min(1).max(253)).max(32),
    shell: z.enum(['off', 'allowlisted', 'sandboxed']),
    // An effective grant can retain prefixes from each of six bounded policies.
    commands: z.array(z.array(z.string().min(1).max(256)).min(1).max(16)).max(6 * 32),
  })
  .refine(
    (policy) =>
      (policy.web === 'allowlist') === Boolean(policy.hosts.length) &&
      (policy.shell === 'allowlisted') === Boolean(policy.commands.length),
  );
export type ToolPolicy = z.infer<typeof toolPolicy>;
export const off: ToolPolicy = { files: 'off', web: 'off', hosts: [], shell: 'off', commands: [] };
