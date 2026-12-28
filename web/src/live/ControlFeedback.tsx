import { ReturnToSection } from '../features/organization/SettingsPanel';
import { settingsLabels } from '../features/organization/ownerSettings';
import type { useControls } from './controls';

export function ControlFeedback({
  controls,
  label,
}: {
  controls: ReturnType<typeof useControls>;
  label: string;
}) {
  return (
    <div className="control-feedback">
      <div className="provider-actions">
        <button
          type="button"
          className="btn btn-sm"
          disabled={controls.busy}
          onClick={controls.refresh}
        >
          Refresh {label}
        </button>
        {controls.savingSection && (
          <span role="status" aria-busy="true">
            Saving {settingsLabels[controls.savingSection]}…{' '}
            <ReturnToSection section={controls.savingSection} />
          </span>
        )}
        {controls.notice && <Confirmation text={controls.notice} />}
      </div>
      {controls.error && (
        <p role="alert" className="failure">
          {controls.error}
        </p>
      )}
      {controls.pending && (
        <div className="failure live-alert-row">
          <span>
            Unconfirmed operation <code>{controls.pending}</code>
          </span>
          <div className="provider-actions">
            <button
              type="button"
              className="btn btn-sm"
              disabled={controls.busy}
              onClick={() => {
                void controls.check();
              }}
            >
              Check operation
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={controls.busy}
              onClick={() => {
                void controls.check(true);
              }}
            >
              Cancel if uncommitted
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export function Confirmation({ text }: { text: string }) {
  return (
    <span className="control-notice" role="status">
      <svg
        aria-hidden="true"
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path pathLength="1" d="m4 12 5 5L20 6" />
      </svg>
      {text}
    </span>
  );
}
