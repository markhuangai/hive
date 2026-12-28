import { Confirmation } from '../../live/ControlFeedback';
import { StartMode, type useAgentStartMode } from '../../live/start';

export function StartModeField({
  mode,
  locked,
}: {
  mode: ReturnType<typeof useAgentStartMode>;
  locked: boolean;
}) {
  return (
    <div className="settings-confirm">
      <label className="field">
        Start mode
        <select
          value={mode.mode}
          disabled={!mode.saved || locked || mode.write.locked || mode.conflict || mode.read.failed}
          onChange={(event) => {
            mode.choose(StartMode.parse(event.target.value));
          }}
        >
          <option value="automatic">Automatic</option>
          <option value="manual">Manual</option>
        </select>
      </label>
      <small>
        Automatic uses the normal queue. Manual holds ready actions until an owner selects one. This
        does not change provider, worker, runtime approval, or result review.
      </small>
      {mode.read.failed && (
        <p role="alert" className="failure">
          Could not load start mode.
        </p>
      )}
      {mode.conflict && (
        <p role="alert" className="failure">
          The saved start mode changed. Use the current mode before editing again.
        </p>
      )}
      {mode.write.failure && (
        <p role="alert" className="failure">
          {mode.write.failure}
        </p>
      )}
      <div className="provider-actions">
        {mode.confirmed && <Confirmation text="Start mode saved." />}
        {mode.read.failed && (
          <button type="button" className="btn btn-sm" onClick={mode.read.refresh}>
            Refresh start mode
          </button>
        )}
        {mode.conflict && (
          <button type="button" className="btn btn-sm" onClick={mode.discard}>
            Use current mode
          </button>
        )}
        {mode.write.pending ? (
          <button
            type="button"
            className="btn btn-sm"
            disabled={mode.write.busy}
            onClick={() => void mode.write.retry()}
          >
            Check original mode change
          </button>
        ) : (
          <button
            type="button"
            className="btn btn-sm"
            disabled={
              locked || mode.write.locked || !mode.dirty || mode.conflict || mode.read.failed
            }
            onClick={() => void mode.save()}
          >
            Save start mode only
          </button>
        )}
      </div>
    </div>
  );
}
