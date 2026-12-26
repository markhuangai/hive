import { useState } from 'react';
import { AccessFailure } from '../../live/api';
import { explain, explainPortable } from '../../live/controls';
import {
  Levels,
  testProvider,
  type Connection,
  type Effort,
  type ProviderTest,
} from '../../live/providers';

type Props = {
  provider: Connection['provider'] | undefined;
  selection: ProviderTest;
  disabled: boolean;
  onChange: (level: Effort | null) => void;
};

export function ThinkingLevel({ provider, selection, disabled, onChange }: Props) {
  const levels = provider ? Levels[provider] : [];
  return (
    <>
      <div className="provider-actions">
        <label className="field">
          Thinking level
          <select
            value={selection.effort ?? ''}
            onChange={(event) => {
              onChange(levels.find((l) => l === event.target.value) ?? null);
            }}
          >
            <option value="">Provider default</option>
            {levels.map((level) => (
              <option key={level} value={level}>
                {level === 'xhigh' ? 'Extra high' : level.charAt(0).toUpperCase() + level.slice(1)}
              </option>
            ))}
          </select>
        </label>
        <Test
          key={JSON.stringify([selection, disabled])}
          selection={selection}
          disabled={disabled || !provider || !selection.model}
        />
      </div>
      <small>Test sends “Hi” with these settings. Your provider may charge for the request.</small>
    </>
  );
}

function Test({ selection, disabled }: Pick<Props, 'selection' | 'disabled'>) {
  const [result, setResult] = useState<'testing' | 'replied' | { error: string }>();
  async function run() {
    setResult('testing');
    try {
      await testProvider(selection);
      setResult('replied');
    } catch (error) {
      const code = error instanceof AccessFailure ? error.code : 'connection-failed';
      setResult({ error: code === 'provider-redirect' ? explain(code) : explainPortable(code) });
    }
  }
  return (
    <>
      <button
        className="btn btn-sm"
        type="button"
        disabled={disabled || result === 'testing'}
        onClick={() => void run()}
      >
        {result === 'testing' ? 'Testing…' : 'Test'}
      </button>
      {result === 'replied' && <small role="status">Provider replied.</small>}
      {typeof result === 'object' && <small role="alert">{result.error}</small>}
    </>
  );
}
