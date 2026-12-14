import type { useControls } from './controls';

export function ControlFeedback({
  controls,
  label,
}: {
  controls: ReturnType<typeof useControls>;
  label: string;
}) {
  return (
    <div className="provider-actions">
      <button
        type="button"
        className="btn btn-sm"
        disabled={controls.busy}
        onClick={controls.refresh}
      >
        Refresh {label}
      </button>
      {controls.notice && <span>{controls.notice}</span>}
      {controls.error && <p role="alert">{controls.error}</p>}
      {controls.pending && (
        <div>
          Unconfirmed operation <code>{controls.pending}</code>{' '}
          <button
            className="btn"
            disabled={controls.busy}
            onClick={() => {
              void controls.check();
            }}
          >
            Check operation
          </button>
          <button
            className="btn"
            disabled={controls.busy}
            onClick={() => {
              void controls.check(true);
            }}
          >
            Cancel if uncommitted
          </button>
        </div>
      )}
    </div>
  );
}
