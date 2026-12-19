import type { Readiness } from './start';

const nextSteps: Record<Exclude<Readiness['nextAction'], 'none' | undefined>, string> = {
  'save-provider': 'Save a provider and model.',
  'enable-automation': 'Enable automation in Provider settings.',
  'finish-recovery': 'Finish recovery before starting work.',
  'wait-for-answer': 'Wait for the outstanding answer.',
  'wait-for-settings': 'Check the pending settings operation.',
  'review-binding': 'Review the provider, model and access settings.',
  'review-restriction': 'Review this ticket’s execution restriction.',
  'select-start': 'Select Start on the intended action in the agent’s worklist.',
  'connect-runner': 'Connect a compatible runner.',
  'connect-assigned-runner': 'Connect the runner assigned to this agent.',
  'wait-for-capacity': 'Wait for a free slot.',
  'review-runtime-authorization': 'Review the agent’s authorization for the matching runner.',
  'restore-relay': 'Restore the host relay.',
  'wait-for-ticket': 'Wait for the active ticket operation.',
  'reply-if-needed': 'Reply in the conversation if more work is needed.',
  'review-attempt': 'Review the attempt in Run history.',
  'resolve-uncertainty': 'Check the outcome before recording resolution.',
  'retry-attempt': 'Review the retry option on the matching run.',
  'wait-for-worker': 'Wait for the next eligible worker poll.',
};

export function WorkReadiness({ readiness }: { readiness: Readiness }) {
  const next = readiness.nextAction;
  return (
    <p className="muted-note">
      {readiness.requiredRunner && readiness.requiredRunner + ' · '}
      {readiness.message}
      {next && next !== 'none' && <small> Next: {nextSteps[next]}</small>}
    </p>
  );
}
