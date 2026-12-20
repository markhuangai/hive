import { z } from 'zod';
import { useOwnerRead } from './ownerControls';
import { Harness } from './providers';

const Runner = z.object({
  id: z.uuid(),
  name: z.string(),
  revoked: z.boolean(),
  available: z.boolean(),
  epoch: z.int().nonnegative(),
  capacity: z.int().nonnegative(),
  occupied: z.int().nonnegative(),
  quarantined: z.int().nonnegative(),
  compatible: z.boolean(),
  harness: Harness.nullable(),
  workspace: z.boolean(),
  shell: z.boolean(),
});
const Availability = z.enum(['missing', 'incompatible', 'busy', 'available']);
export const ProtocolAvailability = z.object({ messages: Availability, responses: Availability });
export type ProtocolAvailability = z.infer<typeof ProtocolAvailability>;
export const RunnerInventorySchema = z.object({
  runners: z.array(Runner),
  protocolAvailability: ProtocolAvailability.optional(),
});
export const harnessName: Record<z.infer<typeof Harness>, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
};
export type Runner = z.infer<typeof Runner>;

export function useRunnerInventory(enabled: boolean, observe = true) {
  return useOwnerRead(enabled ? '/api/runners' : null, RunnerInventorySchema, observe);
}

export function canApproveRunner(runner: Runner) {
  return (
    !runner.revoked &&
    runner.available &&
    runner.epoch > 0 &&
    runner.compatible &&
    runner.harness !== null &&
    runner.workspace &&
    runner.shell
  );
}

export function runnerDescription(
  harness: z.infer<typeof Harness>,
  availability: ProtocolAvailability | undefined,
  failed: boolean,
) {
  const required = 'Required runner: ' + harnessName[harness] + '. ';
  if (failed) return required + 'Hive could not read runner status.';
  const status = availability?.[harness === 'claude' ? 'messages' : 'responses'];
  switch (status) {
    case 'available':
      return (
        required +
        'A compatible runner has room. Ticket readiness and native runtime approval are checked separately.'
      );
    case 'busy':
      return (
        required + 'Matching runners are busy. All slots are occupied, reserved or unavailable.'
      );
    case 'incompatible':
      return (
        required +
        'No compatible runner online. Check for the required harness and build in Remote runners.'
      );
    case 'missing':
      return required + 'No matching runner online. Enroll or connect one in Remote runners.';
    default:
      return required + 'Protocol availability is not known.';
  }
}
