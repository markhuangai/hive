import { useEffect, useReducer, useState } from 'react';
import { Icon } from '../../src/features/tickets/root/Marks';
import { RootChat, RootReply } from '../../src/features/tickets/root/RootChat';
import { ReviewDialog, SchedulePanel, TicketPanel, type Overlay } from './Panels';
import { occurrences } from './calendar';
import { examples, loadReview, storageKey, teams, updateReview } from './work';
import './review.css';

const pages = {
  'Root chat': 'chat',
  Schedules: 'calendar',
  Tickets: 'ticket',
  Reviews: 'reviews',
  Teams: 'teams',
  Agents: 'agents',
  Settings: 'settings',
} as const;
type Page = keyof typeof pages;

export function RootReview() {
  const [state, dispatch] = useReducer(updateReview, undefined, loadReview);
  const [page, navigate] = useState<Page>('Root chat');
  const [overlay, open] = useState<Overlay | null>(null);
  const [draft, setDraft] = useState('');
  const [now, setNow] = useState(() => new Date());
  const { tickets, schedules, messages, automatic, dark } = state;
  const reviews = tickets.filter((ticket) => ticket.stage.kind === 'approval');
  const working = tickets.some((ticket) => ticket.stage.kind === 'working');
  const controls = {
    open,
    dispatch: (action: Parameters<typeof updateReview>[1]) => {
      const time = new Date();
      setNow(time);
      if (
        action.type === 'save' &&
        action.schedule.status === 'Active' &&
        !occurrences(action.schedule.details, time, 1).length
      )
        return false;
      dispatch(action);
      return true;
    },
  };
  useEffect(() => {
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(state));
    } catch {
      // The embedded review remains usable without persistent browser storage.
    }
  }, [state]);
  useEffect(() => {
    if (!working) return;
    const timer = window.setInterval(() => {
      dispatch({ type: 'tick' });
    }, 850);
    return () => {
      window.clearInterval(timer);
    };
  }, [working]);

  // One timer for the next due group. Waking late, resuming and reopening all
  // move forward instead of replaying old occurrences or owner messages.
  useEffect(() => {
    const triggers = schedules.flatMap((schedule) => {
      if (schedule.status !== 'Active') return [];
      return occurrences(schedule.details, now, 1).map((at) => ({ at, id: schedule.id }));
    });
    const due = Math.min(...triggers.map((trigger) => trigger.at));
    if (!Number.isFinite(due)) return;
    const timer = window.setTimeout(
      () => {
        const fired = new Date();
        const late = fired.getTime() - due;
        if (late >= 0 && late < 60_000) {
          for (const trigger of triggers) {
            if (trigger.at === due)
              dispatch({ type: 'run', id: trigger.id, scenario: 'Report a finding', now: fired });
          }
        }
        setNow(fired);
      },
      Math.min(due - Date.now(), 2_147_483_647),
    );
    return () => {
      window.clearTimeout(timer);
    };
  }, [now, schedules]);

  function visit(next: Page) {
    open(null);
    navigate(next);
    setNow(new Date());
  }
  function link(label: Page) {
    return (
      <button
        key={label}
        className="btn-quiet"
        aria-current={page === label ? 'page' : undefined}
        onClick={() => {
          visit(label);
        }}
      >
        <Icon name={pages[label]} />
        {label}
        {label === 'Reviews' && reviews.length > 0 && (
          <span aria-hidden="true">{reviews.length}</span>
        )}
      </button>
    );
  }
  const menu = (
    <nav aria-label="Workspace" className="rc-nav">
      {link('Root chat')}
      {link('Schedules')}
      <small>Workspace</small>
      {link('Tickets')}
      {link('Reviews')}
      {link('Teams')}
      {link('Agents')}
      {link('Settings')}
    </nav>
  );
  function schedulePanel(id: number) {
    const schedule = schedules.find((s) => s.id === id);
    return (
      schedule && (
        <SchedulePanel schedule={schedule} controls={controls} now={now} tickets={tickets} />
      )
    );
  }
  function content() {
    if (page === 'Root chat')
      return (
        <RootChat
          count={messages.length}
          examples={examples}
          draft={draft}
          onDraft={setDraft}
          onSend={(text) => {
            const time = new Date();
            setNow(time);
            dispatch({ type: 'chat', text, now: time });
          }}
        >
          {messages.map((message, index) => {
            if (message.kind === 'owner')
              return (
                <article key={index} aria-label="You" className="rc-owner">
                  {message.text}
                </article>
              );
            if (message.kind === 'root')
              return (
                <RootReply key={index}>
                  <p>{message.text}</p>
                </RootReply>
              );
            if (message.kind === 'schedule')
              return <RootReply key={index}>{schedulePanel(message.id)}</RootReply>;
            const ticket = tickets.find((t) => t.key === message.key);
            return (
              ticket && (
                <RootReply key={index}>
                  <TicketPanel ticket={ticket} controls={controls} />
                </RootReply>
              )
            );
          })}
        </RootChat>
      );

    if (page === 'Schedules') {
      const saved = schedules.filter((s) => s.status !== 'Canceled').reverse();
      return (
        <>
          <h1>{saved.length ? 'Your schedules' : 'No schedules yet'}</h1>
          <p className="rc-note">
            Tell Root what you want done and when. Each run creates a ticket for a team manager.
          </p>
          {!saved.length && (
            <button
              onClick={() => {
                visit('Root chat');
              }}
            >
              Go to chat
            </button>
          )}
          {saved.map((s) => (
            <div key={s.id}>{schedulePanel(s.id)}</div>
          ))}
        </>
      );
    }
    if (page === 'Tickets' || page === 'Reviews') {
      const list = page === 'Reviews' ? reviews : tickets;
      return list.length ? (
        list
          .slice()
          .reverse()
          .map((ticket) => <TicketPanel key={ticket.key} ticket={ticket} controls={controls} />)
      ) : (
        <>
          <h1>{page === 'Reviews' ? 'Nothing needs your approval' : 'No tickets yet'}</h1>
          <p>
            {page === 'Reviews'
              ? 'When Root asks for your decision, you can respond here or in chat.'
              : 'Ask Root to give a team some work. A ticket starts with the team manager.'}
          </p>
          <button
            onClick={() => {
              visit('Root chat');
            }}
          >
            Go to chat
          </button>
        </>
      );
    }
    if (page === 'Settings')
      return (
        <>
          <h1>Scheduling</h1>
          <label className="rc-setting">
            <input
              type="checkbox"
              checked={automatic}
              onChange={() => {
                dispatch({ type: 'setting', setting: 'automatic' });
              }}
            />
            Automatic scheduling
          </label>
          <p>
            {automatic
              ? 'Root activates clear schedules as soon as you send them. You can edit or pause them at any time.'
              : 'Root shows a preview and waits for your confirmation before activating a schedule.'}{' '}
            If the timing is unclear, Root always asks first.
          </p>
        </>
      );
    return (
      <>
        <h1>{page === 'Teams' ? 'Team reporting lines' : 'Agent directory'}</h1>
        {page === 'Agents' && (
          <div className="rc-person">
            <strong>Root</strong>
            <span>Hive server · Delegation and final review</span>
          </div>
        )}
        {Object.entries(teams).map(([team, chain]) =>
          page === 'Teams' ? (
            <div className="rc-person" key={team}>
              <strong>{team}</strong>
              <span>{chain.join(' → ')}</span>
            </div>
          ) : (
            chain.map((person, i) => (
              <div className="rc-person" key={person}>
                <strong>{person}</strong>
                <span>Reports to {chain[i - 1] ?? 'Root'} · Team runner</span>
              </div>
            ))
          ),
        )}
      </>
    );
  }

  return (
    <div className="app rc-workspace" data-theme={dark ? 'dark' : 'light'}>
      <aside>
        <div className="rc-brand">
          <svg width="26" height="26" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path
              d="M12 2.5L20 7.2V16.8L12 21.5L4 16.8V7.2L12 2.5Z"
              stroke="currentColor"
              strokeWidth="1.8"
            />
            <path d="M12 7.5L16 9.8V14.2L12 16.5L8 14.2V9.8L12 7.5Z" fill="var(--accent)" />
          </svg>
          Hive
        </div>
        {menu}
      </aside>
      <main>
        <header className="rc-top">
          <button
            className="btn-quiet rc-mobile"
            aria-label="Menu"
            onClick={() => {
              open({ kind: 'menu' });
            }}
          >
            <Icon name="menu" />
          </button>
          <strong>{page}</strong>
          <button
            className="btn-quiet rc-preview"
            onClick={() => {
              open({ kind: 'about' });
            }}
          >
            <Icon name="info" size={15} />
            Local preview
          </button>
          <button
            className="btn-quiet"
            aria-label={dark ? 'Use light theme' : 'Use dark theme'}
            onClick={() => {
              dispatch({ type: 'setting', setting: 'dark' });
            }}
          >
            <Icon name={dark ? 'sun' : 'moon'} size={17} />
          </button>
        </header>
        {page === 'Root chat' ? (
          content()
        ) : (
          <section className="rc-page" key={page}>
            <div className="rc-column">{content()}</div>
          </section>
        )}
      </main>
      {overlay && (
        <ReviewDialog
          key={overlay.kind}
          overlay={overlay}
          state={state}
          controls={controls}
          menu={menu}
          now={now}
        />
      )}
    </div>
  );
}
