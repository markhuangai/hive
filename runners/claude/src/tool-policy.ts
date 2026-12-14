import { z } from 'zod';

export const executableNames = [
  'echo',
  'ls',
  'cat',
  'wc',
  'pwd',
  'head',
  'tail',
  'grep',
  'sha256sum',
  'sleep',
] as const;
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
export const argv = z.strictObject({
  command: z.string().min(1).max(64),
  args: z.array(z.string().max(8192)).max(64),
});
export type Command = z.infer<typeof argv>;
export function permitted(policy: ToolPolicy, input: Command) {
  if (input.args.some((arg) => arg.includes('\0'))) return false;
  if (input.command === 'sh')
    return policy.shell === 'sandboxed' && input.args.length === 2 && input.args[0] === '-c';
  const args = [input.command, ...input.args];
  return (
    executableNames.some((exe) => exe === input.command) &&
    (policy.shell === 'sandboxed' ||
      (policy.shell === 'allowlisted' &&
        policy.commands.some((prefix) => prefix.every((word, i) => args[i] === word))))
  );
}
export const MAX_FILE = 8 * 1024 * 1024;
export const MAX_OUTPUT = 64 * 1024;
export const task = z.discriminatedUnion('tool', [
  z.strictObject({ tool: z.literal('file_read'), path: z.string() }),
  z.strictObject({
    tool: z.literal('file_write'),
    path: z.string(),
    data: z.base64(),
    fresh: z.boolean(),
  }),
  argv.extend({ tool: z.literal('shell_run') }),
]);
export type Task = z.infer<typeof task>;
export const workspaceRequest = z.strictObject({
  id: z.uuid(),
  policy: toolPolicy,
  task,
  seconds: z.int().positive().max(86400),
});
export type Work = z.infer<typeof workspaceRequest>;
export const workspaceResult = z.strictObject({
  reason: z.enum([
    'ok',
    'path-escape',
    'unsafe-file',
    'files-denied',
    'command-denied',
    'size-limit',
    'file-exists',
    'invalid-input',
    'not-found',
    'workspace-unavailable',
    'isolation-failed',
    'sandbox-failed',
    'cancelled',
    'timeout',
    'oom',
    'command-failed',
  ]),
  data: z.base64().optional(),
  exitStatus: z.int().optional(),
});
export type WorkspaceResult = z.infer<typeof workspaceResult>;
