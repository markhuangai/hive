import type { ToolCall } from './RunHistory';

export function ToolHistory({ calls }: { calls: ToolCall[] }) {
  if (!calls.length) return null;
  return (
    <details className="tool-history">
      <summary>Tool activity ({calls.length})</summary>
      <ol className="tool-history-list">
        {calls.map((call) => (
          <li key={call.callId} className="tool-history-item">
            <strong>
              {call.tool.replace('_', ' ')} · {call.target}
            </strong>
            <p className="muted-note">
              {call.decision === 'allow' ? 'Admitted' : 'Refused'} ·{' '}
              {call.mode.replaceAll('_', ' ')} · {call.outcome} · {call.reason.replaceAll('-', ' ')}
            </p>
            <small className="detail-meta-note">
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
