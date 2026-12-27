import { useEffect, useState, type ReactNode } from 'react';
import { Icon } from './Marks';
import {
  ScheduleDetailsSchema,
  deliveryOptions,
  describeTiming,
  isInterval,
  missingManager,
  repeats,
  weekdays,
  weeks,
  zones,
  type ScheduleDetails,
  type ScheduleTeam,
  type Delivery,
} from './schedule';

function DeliveryChoice({
  value,
  onChange,
  disabled = false,
}: {
  value: Delivery;
  onChange: (next: Delivery) => void;
  disabled?: boolean;
}) {
  return (
    <div className="rc-choice" role="group" aria-label="Delivery">
      {deliveryOptions.map((option) => (
        <button
          type="button"
          key={option}
          aria-pressed={value === option}
          disabled={disabled}
          onClick={() => {
            onChange(option);
          }}
        >
          {option}
        </button>
      ))}
    </div>
  );
}

export function ScheduleCard({
  details,
  teams,
  status,
  next,
  onDelivery,
  deliveryDisabled = false,
  children,
}: {
  details: ScheduleDetails;
  teams?: readonly ScheduleTeam[];
  status: string;
  next: string | undefined;
  onDelivery?: (value: Delivery) => void;
  deliveryDisabled?: boolean;
  children: ReactNode;
}) {
  const team = teams?.find((t) => t.managerId === details.managerId)?.label ?? details.team;
  return (
    <section className="rc-panel" aria-label={details.title}>
      <div className="rc-panel-title">
        <Icon name="calendar" size={21} />
        <h3>{details.title}</h3>
        <span className="rc-badge" data-state={status}>
          {status}
        </span>
      </div>
      {details.instructions.replace(/[.?!]$/, '').toLowerCase() !== details.title.toLowerCase() && (
        <p>{details.instructions}</p>
      )}
      <dl>
        <dt>New ticket</dt>
        <dd>
          {missingManager(details, teams ?? [])
            ? 'The selected manager is unavailable. Edit the task to choose a team.'
            : team
              ? 'Assign to the ' + team + ' manager'
              : 'Root chooses a team manager each run'}
        </dd>
        <dt>Timing</dt>
        <dd>{describeTiming(details)}</dd>
        {next && (
          <>
            <dt>Next run</dt>
            <dd>{next}</dd>
          </>
        )}
        {details.quietWhen && (
          <>
            <dt>Close quietly</dt>
            <dd>{details.quietWhen}</dd>
          </>
        )}
        <dt>Delivery</dt>
        <dd>
          {onDelivery ? (
            <DeliveryChoice
              value={details.delivery}
              onChange={onDelivery}
              disabled={deliveryDisabled}
            />
          ) : (
            details.delivery
          )}
        </dd>
      </dl>
      {onDelivery && (
        <p className="rc-note">
          I’ll review each result and only close it quietly when your instructions allow it.
        </p>
      )}
      <div className="rc-actions">{children}</div>
    </section>
  );
}

function Choice<T extends string>({
  label,
  values,
  value,
  onPick,
}: {
  label: string;
  values: readonly T[];
  value: T;
  onPick: (value: T) => void;
}) {
  return (
    <label>
      {label}
      <select
        value={value}
        onChange={(e) => {
          const next = values[e.target.selectedIndex];
          if (next !== undefined) onPick(next);
        }}
      >
        {values.map((item) => (
          <option key={item} value={item}>
            {item.replaceAll('_', ' ')}
          </option>
        ))}
      </select>
    </label>
  );
}

export function ScheduleEditor({
  initial,
  busy = false,
  teams,
  preview,
  fetchDates,
  onSave,
  onCancel,
}: {
  initial: ScheduleDetails;
  busy?: boolean;
  teams: readonly ScheduleTeam[];
  preview?: (value: ScheduleDetails) => string[];
  fetchDates?: (value: ScheduleDetails) => Promise<string[]>;
  onSave: (value: ScheduleDetails) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(initial);
  const unavailable = missingManager(draft, teams);
  const parsed = ScheduleDetailsSchema.safeParse(draft);
  const [serverDates, setDates] = useState<{
    draft: ScheduleDetails;
    dates: string[] | null;
  } | null>(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!fetchDates) return;
    let active = true;
    const timer = window.setTimeout(() => {
      const value = ScheduleDetailsSchema.safeParse(draft);
      if (value.success)
        void fetchDates(value.data)
          .then((dates) => {
            if (active) setDates({ draft, dates });
          })
          .catch(() => {
            if (active) setDates({ draft, dates: null });
          });
    }, 200);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [draft, fetchDates, retry]);
  const result = serverDates?.draft === draft ? serverDates.dates : undefined;
  const checking = !!fetchDates && serverDates?.draft !== draft && parsed.success;
  const dates = parsed.success ? (preview?.(parsed.data) ?? result ?? []) : [];
  const { repeat } = draft;
  function patch(changes: Partial<ScheduleDetails>) {
    setDraft({ ...draft, ...changes });
  }
  function save() {
    if (!busy && !unavailable && parsed.success && dates.length) onSave(parsed.data);
  }
  return (
    <form
      className="rc-task-form"
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <div className="rc-task-fields">
        <fieldset className="rc-form" disabled={busy}>
          <label>
            Name
            <input
              required
              value={draft.title}
              onChange={(e) => {
                patch({ title: e.target.value });
              }}
            />
          </label>
          <label>
            Task instructions
            <textarea
              placeholder="Check overdue invoices and flag any that need a follow-up."
              rows={3}
              required
              value={draft.instructions}
              onChange={(e) => {
                patch({ instructions: e.target.value });
              }}
            />
          </label>
          {draft.instructions.trim() !== initial.instructions.trim() && (
            <p className="rc-note">
              Root will check the edited instructions on each run. Include a full sentence saying
              when to close quietly, or leave it out to receive every result.
            </p>
          )}
          <label>
            Team
            <select
              value={draft.managerId ?? draft.team ?? ''}
              onChange={(e) => {
                const team = teams.find((t) => (t.managerId ?? t.name) === e.target.value);
                patch({ team: team?.name ?? null, managerId: team?.managerId ?? null });
              }}
            >
              <option value="">Root chooses each run</option>
              {unavailable && draft.managerId && (
                <option value={draft.managerId} disabled>
                  {draft.team} (manager unavailable)
                </option>
              )}
              {teams.map(({ managerId, name, label }) => (
                <option value={managerId ?? name} key={managerId ?? name}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <div className="rc-fields">
            <Choice
              label="Repeat"
              values={repeats}
              value={repeat}
              onPick={(value) => {
                patch({
                  repeat: value,
                  day: initial.day,
                  interval: initial.interval,
                  date: draft.date || initial.date,
                  time: draft.time || initial.time,
                });
              }}
            />
            {isInterval(repeat) ? (
              <label>
                {repeat === 'Every few hours' ? 'Hours' : 'Minutes'}
                <input
                  type="number"
                  min={1}
                  max={999}
                  required
                  value={draft.interval || ''}
                  onChange={(e) => {
                    patch({ interval: Number(e.target.value) });
                  }}
                />
              </label>
            ) : (
              <label>
                Time
                <input
                  type="time"
                  required
                  value={draft.time}
                  onChange={(e) => {
                    patch({ time: e.target.value });
                  }}
                />
              </label>
            )}
            {!isInterval(repeat) && (
              <label>
                {repeat === 'Once' ? 'Date' : 'Start date'}
                <input
                  type="date"
                  value={draft.date}
                  required
                  onChange={(e) => {
                    patch({ date: e.target.value });
                  }}
                />
              </label>
            )}
            {repeat === 'Monthly by date' && (
              <label>
                Day of month
                <input
                  type="number"
                  min={1}
                  max={31}
                  required
                  value={draft.day || ''}
                  onChange={(e) => {
                    patch({ day: Number(e.target.value) });
                  }}
                />
              </label>
            )}
            {repeat === 'Monthly by weekday' && (
              <Choice
                label="Week of month"
                values={weeks}
                value={draft.week}
                onPick={(week) => {
                  patch({ week });
                }}
              />
            )}
            {(repeat === 'Weekly' ||
              repeat === 'Every other week' ||
              repeat === 'Monthly by weekday') && (
              <Choice
                label="Day of week"
                values={weekdays}
                value={draft.weekday}
                onPick={(weekday) => {
                  patch({ weekday });
                }}
              />
            )}
            <Choice
              label="Time zone"
              values={zones.includes(draft.zone) ? zones : [draft.zone, ...zones]}
              value={draft.zone}
              onPick={(zone) => {
                patch({ zone });
              }}
            />
          </div>
          <div>
            Delivery
            <DeliveryChoice
              value={draft.delivery}
              onChange={(delivery) => {
                patch({ delivery });
              }}
            />
          </div>
          <div className="rc-dates">
            {checking ? (
              <span role="status">Checking dates…</span>
            ) : result === null ? (
              <>
                <span role="alert">Hive could not check the dates.</span>
                <button
                  type="button"
                  onClick={() => {
                    setDates(null);
                    setRetry((count) => count + 1);
                  }}
                >
                  Retry preview
                </button>
              </>
            ) : dates.length ? (
              <>
                <strong>{dates.length === 1 ? 'Next run' : 'Next three runs'}</strong>
                {dates.map((date) => (
                  <span key={date}>{date}</span>
                ))}
              </>
            ) : (
              <span role="alert">
                {parsed.success
                  ? 'Choose a date and time in the future.'
                  : 'Check the name, instructions and timing.'}
              </span>
            )}
          </div>
          <p className="rc-note">
            Hive skips missed runs and waits for the previous ticket to close.
          </p>
        </fieldset>
      </div>
      <div className="rc-actions">
        <button
          type="button"
          onClick={save}
          className="primary"
          disabled={busy || unavailable || !dates.length}
        >
          Save changes
        </button>
        <button type="button" className="btn-quiet" onClick={onCancel}>
          {busy ? 'Close' : 'Cancel'}
        </button>
      </div>
    </form>
  );
}
