import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { TicketKey } from '../../src/features/tickets/handoffs';
import { Icon } from '../../src/features/tickets/root/Marks';
import { ScheduleCard, ScheduleEditor } from '../../src/features/tickets/root/ScheduleCard';
import { upcoming } from './calendar';
import {
  mayCloseQuietly,
  report,
  scenarios,
  teams,
  ticketStatus,
  type ReviewState,
  type Scenario,
  type Schedule,
  type Ticket,
  type updateReview,
} from './work';

export type Overlay =
  | { kind: 'menu' | 'about' }
  | { kind: 'run' | 'edit' | 'history'; id: number }
  | { kind: 'ticket' | 'changes'; key: TicketKey };

export interface Controls {
  open: (overlay: Overlay | null) => void;
  dispatch: (action: Parameters<typeof updateReview>[1]) => boolean;
}

export function TicketPanel({
  ticket,
  controls,
  detail = false,
}: {
  ticket: Ticket;
  controls: Controls;
  detail?: boolean;
}) {
  const { stage, title, key, history, revision } = ticket;
  const { dispatch, open } = controls;
  const busy = stage.kind === 'working';
  return (
    <section className="rc-panel" aria-label={key}>
      <div className="rc-panel-title">
        <code>{key}</code>
        <h3>{title}</h3>
        <span className="rc-badge" data-state={stage.kind}>
          {busy ? 'In progress' : ticketStatus(ticket)}
        </span>
      </div>
      {detail && <p>{ticket.instructions}</p>}
      {busy ? (
        <p className="rc-working" role="status">
          <Icon name="loop" />
          {ticketStatus(ticket)}
        </p>
      ) : (
        <>
          <p>{report(ticket)}</p>
          <p className="rc-note">
            <Icon name="check" size={15} />
            Root reviewed revision {revision}
          </p>
        </>
      )}
      {detail && (
        <ol className="rc-timeline">
          {history.map((event, index) => (
            <li key={index}>{event}</li>
          ))}
        </ol>
      )}
      {(!detail || stage.kind === 'approval') && (
        <div className="rc-actions">
          {stage.kind === 'approval' && (
            <>
              <button
                className="primary"
                onClick={() => {
                  dispatch({ type: 'review', key, revision });
                  if (detail) open(null);
                }}
              >
                Approve
              </button>
              <button
                onClick={() => {
                  open({ kind: 'changes', key });
                }}
              >
                Request changes
              </button>
            </>
          )}
          {!detail && (
            <button
              className="btn-quiet"
              onClick={() => {
                open({ kind: 'ticket', key });
              }}
            >
              <Icon name="history" size={16} />
              Ticket history
            </button>
          )}
        </div>
      )}
    </section>
  );
}

export function SchedulePanel({
  schedule,
  tickets,
  controls,
  now,
}: {
  schedule: Schedule;
  tickets: Ticket[];
  controls: Controls;
  now: Date;
}) {
  const { id, details, status } = schedule;
  const { dispatch, open } = controls;
  if (status === 'Canceled') return <p>Schedule canceled. No work was created.</p>;
  const runs = tickets.filter((ticket) => ticket.schedule === id);
  const openRun = runs.find((ticket) => ticket.stage.kind !== 'closed');
  const draft = status === 'Draft';
  const active = status === 'Active';
  const next = status !== 'Completed' ? upcoming(details, now)[0] : undefined;
  function save(status: Schedule['status']) {
    dispatch({ type: 'save', schedule: { ...schedule, status } });
  }
  return (
    <>
      <ScheduleCard
        status={draft ? 'Preview' : status}
        details={details}
        next={draft || active ? next : undefined}
        {...(draft
          ? {
              onDelivery: (delivery) => {
                dispatch({
                  type: 'save',
                  schedule: { ...schedule, details: { ...details, delivery } },
                });
              },
            }
          : {})}
      >
        {draft && (
          <button
            disabled={!next}
            className="primary"
            onClick={() => {
              save('Active');
            }}
          >
            Confirm schedule
          </button>
        )}
        {active && !openRun && (
          <button
            onClick={() => {
              open({ kind: 'run', id });
            }}
          >
            <Icon name="play" size={14} />
            Try a run
          </button>
        )}
        {(active || status === 'Paused') && (
          <button
            onClick={() => {
              save(active ? 'Paused' : 'Active');
            }}
          >
            <Icon name={active ? 'pause' : 'play'} size={14} />
            {active ? 'Pause' : 'Resume'}
          </button>
        )}
        {status !== 'Completed' && (
          <button
            className="btn-quiet"
            onClick={() => {
              open({ kind: 'edit', id });
            }}
          >
            Edit
          </button>
        )}
        {draft ? (
          <button
            className="btn-quiet"
            onClick={() => {
              save('Canceled');
            }}
          >
            Cancel
          </button>
        ) : (
          <button
            className="btn-quiet"
            onClick={() => {
              open({ kind: 'history', id });
            }}
          >
            <Icon name="history" size={16} />
            Run history · {runs.length}
          </button>
        )}
      </ScheduleCard>
      {(draft || status === 'Paused') && !next && (
        <p role="alert">Edit this task to choose a date and time in the future.</p>
      )}
      {openRun && (
        <button
          className="rc-progress"
          onClick={() => {
            open({ kind: 'ticket', key: openRun.key });
          }}
        >
          <code>{openRun.key}</code>
          <span>{ticketStatus(openRun)}</span>
          <Icon name="next" size={16} />
        </button>
      )}
    </>
  );
}

export function ReviewDialog({
  overlay,
  controls,
  state,
  menu,
  now,
}: {
  overlay: Overlay;
  controls: Controls;
  state: ReviewState;
  menu: ReactNode;
  now: Date;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [choice, setChoice] = useState<Scenario>('Report a finding');
  const [feedback, setFeedback] = useState('');
  const { dispatch, open } = controls;
  function close() {
    open(null);
  }
  useEffect(() => {
    const el = dialog.current;
    el?.showModal();
    return () => el?.close();
  }, []);
  function body() {
    if (overlay.kind === 'menu') return menu;
    if (overlay.kind === 'about')
      return (
        <div className="rc-form">
          <p>
            Try the examples in chat with sample data. Replies and team decisions are scripted.
            Nothing is sent to Hive, a model or a real team.
          </p>
          <p>
            Active schedules create sample tickets while this tab is open. Use “Try a run” to see a
            result right away. Runs missed while the tab is closed are skipped.
          </p>
          <p>Changes stay in this tab when browser storage is available.</p>
          <button className="primary" onClick={close}>
            Back to Hive
          </button>
        </div>
      );
    if ('id' in overlay) {
      const { id } = overlay;
      const schedule = state.schedules.find((s) => s.id === id);
      if (!schedule) return null;
      if (overlay.kind === 'edit')
        return (
          <ScheduleEditor
            initial={schedule.details}
            teams={Object.keys(teams).map((name) => ({ name, label: name, managerId: null }))}
            preview={(details) => upcoming(details, now)}
            onSave={(details) => {
              if (dispatch({ type: 'save', schedule: { ...schedule, details } })) close();
            }}
            onCancel={close}
          />
        );
      if (overlay.kind === 'history') {
        const runs = state.tickets.filter((t) => t.schedule === id).reverse();
        return (
          <div className="rc-form">
            <h2>{schedule.details.title}</h2>
            {!runs.length && <p>No runs yet. Use “Try a run” on an active schedule.</p>}
            {runs.map((ticket) => (
              <button
                className="rc-progress"
                key={ticket.key}
                onClick={() => {
                  open({ kind: 'ticket', key: ticket.key });
                }}
              >
                <code>{ticket.key}</code>
                <span>
                  {ticketStatus(ticket)}
                  <small>{new Date(ticket.opened).toLocaleString()}</small>
                </span>
                <Icon name="next" />
              </button>
            ))}
          </div>
        );
      }
      return (
        <div className="rc-form">
          <p>
            Choose a sample outcome for <strong>{schedule.details.title}</strong>.{' '}
            {schedule.details.repeat === 'Once'
              ? 'This will use the task’s only run.'
              : 'This won’t change the next scheduled time.'}
          </p>
          <div className="rc-options">
            {scenarios
              .filter(
                (value) =>
                  value !== 'No significant change' ||
                  mayCloseQuietly(schedule.details.instructions),
              )
              .map((value) => (
                <label key={value}>
                  <input
                    type="radio"
                    name="outcome"
                    checked={value === choice}
                    onChange={() => {
                      setChoice(value);
                    }}
                  />
                  {value}
                </label>
              ))}
          </div>
          <button
            className="primary"
            onClick={() => {
              dispatch({ type: 'run', id, scenario: choice, now: new Date() });
              close();
            }}
          >
            Start sample run
          </button>
        </div>
      );
    }
    if ('key' in overlay) {
      const ticket = state.tickets.find((t) => t.key === overlay.key);
      if (!ticket) return null;
      if (overlay.kind === 'ticket')
        return <TicketPanel ticket={ticket} controls={controls} detail />;
      return (
        <div className="rc-form">
          <label>
            What needs to change?
            <textarea
              value={feedback}
              rows={4}
              required
              onChange={(e) => {
                setFeedback(e.target.value);
              }}
            />
          </label>
          <p>
            The {ticket.team} manager will get {ticket.key} back. I’ll review the new submission
            before it comes to you.
          </p>
          <button
            type="button"
            onClick={() => {
              if (feedback.trim()) {
                dispatch({
                  type: 'review',
                  key: ticket.key,
                  revision: ticket.revision,
                  changes: feedback,
                });
                close();
              }
            }}
            className="primary"
            disabled={!feedback.trim()}
          >
            Send back to {ticket.team}
          </button>
        </div>
      );
    }
  }
  const names = {
    menu: 'Workspace',
    about: 'Local preview',
    run: 'Try a run',
    edit: 'Edit schedule',
    history: 'Run history',
    ticket: 'Ticket history',
    changes: 'Request changes',
  };
  return (
    <dialog className="rc-dialog" ref={dialog} aria-labelledby="rc-title" onCancel={close}>
      <header>
        <h1 id="rc-title">{names[overlay.kind]}</h1>
        <button className="btn-quiet" aria-label="Close" onClick={close}>
          <Icon name="close" />
        </button>
      </header>
      {body()}
    </dialog>
  );
}
