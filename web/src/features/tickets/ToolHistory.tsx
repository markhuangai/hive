import type { ToolCall } from './RunHistory';

export function ToolHistory({ calls }: { calls: ToolCall[] }) {
  if (!calls.length) return null;
  return (
    <details>
      <summary>Tool activity ({calls.length})</summary>
      <ol>
        {calls.map((call) => (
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
