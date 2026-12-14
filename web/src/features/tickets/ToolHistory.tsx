import type { ToolCall } from './RunHistory';

export function ToolHistory({ attemptId, calls }: { attemptId: string; calls: ToolCall[] }) {
  const entries = calls.filter((call) => call.attemptId === attemptId);
  if (!entries.length) return null;
  return (
    <details>
      <summary>Tool activity ({entries.length})</summary>
      <ol>
        {entries.map((call) => (
          <li key={call.callId}>
            <strong>
              {call.tool.replace('_', ' ')} · {call.target}
            </strong>
            <p>
              {call.decision === 'allow' ? 'Admitted' : 'Refused'} ·{' '}
              {call.mode.replaceAll('_', ' ')} · {call.outcome} · {call.reason.replaceAll('-', ' ')}
            </p>
            <small>
              Call {call.callId}
              {call.durationMs !== null && ' · ' + String(call.durationMs) + ' ms'}
              {call.exitStatus !== null && ' · exit ' + String(call.exitStatus)}
            </small>
          </li>
        ))}
      </ol>
    </details>
  );
}
