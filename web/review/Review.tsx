import { useEffect, useState } from 'react';
import { getInitials } from '../src/features/agents/agent';
import { RoomConversation } from '../src/features/tickets/RoomConversation';
import { RoomPicker } from '../src/features/tickets/RoomPicker';
import {
  advance,
  assignment,
  createRoom,
  directory,
  examples,
  halt,
  initialState,
  moderator,
  person,
  send,
  State,
  currentTurn,
  type Room,
} from './scenario';
import { Plan } from './Plan';

function restore(key: string, singleRunner: boolean) {
  try {
    const raw = sessionStorage.getItem(key);
    if (raw) return State.parse(JSON.parse(raw));
  } catch {
    return null;
  }
  return initialState(singleRunner);
}
export function Review({ companyId }: { companyId?: string } = {}) {
  const key = 'hive:room-review:v3' + (companyId ? ':' + companyId : '');
  const [saved] = useState(() => restore(key, !!companyId));
  const [state, setState] = useState(() => saved ?? initialState(!!companyId));
  const [persisted, setPersisted] = useState(!!saved);
  const [creating, setCreating] = useState(false);
  const [setup, setSetup] = useState(false);
  const [history, setHistory] = useState(false);
  const room = state.rooms.find((r) => r.id === state.active);
  if (!room) throw new Error('Missing room');
  const { turn } = room;
  const active = currentTurn(room, state);
  const wait = active?.wait;
  const status = active
    ? active.name +
      ' ' +
      (wait?.detail ??
        (turn?.kind === 'speaker'
          ? 'is typing…' + (room.pending.length ? ' · Follow-ups will be considered next' : '')
          : 'is choosing the next speaker…'))
    : room.status;
  function update(change: (current: Room) => Room) {
    setState((prev) => ({
      ...prev,
      rooms: prev.rooms.map((r) => (r.id === activeId ? change(r) : r)),
    }));
  }
  useEffect(() => {
    try {
      sessionStorage.setItem(key, JSON.stringify(state));
    } catch {
      queueMicrotask(() => {
        setPersisted(false);
      });
    }
  }, [state, key]);
  // Keep the original turn deadline when another message arrives. Stop replaces the turn.
  const activeId = room.id;
  useEffect(() => {
    if (!turn || wait || setup) return;
    const timer = window.setTimeout(
      () => {
        const time = Date.now();
        setState((prev) => ({
          ...prev,
          rooms: prev.rooms.map((r) =>
            prev.active === activeId && r.id === activeId && r.turn === turn
              ? advance(r, prev, time)
              : r,
          ),
        }));
      },
      turn.kind === 'speaker' ? 1100 : 480,
    );
    return () => {
      clearTimeout(timer);
    };
  }, [activeId, turn, wait, setup]);
  return (
    <div className="review">
      {companyId ? (
        <small className="room-preview-label">
          Local preview · Sample participants and scripted replies · No live actions
        </small>
      ) : (
        <header className="topbar">
          <span className="brand">
            <svg className="brand-mark" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path
                d="M12 2.5L20 7.2V16.8L12 21.5L4 16.8V7.2L12 2.5Z"
                stroke="currentColor"
                strokeWidth="1.8"
              />
              <path d="M12 7.5L16 9.8V14.2L12 16.5L8 14.2V9.8L12 7.5Z" fill="var(--accent)" />
            </svg>
            Hive
          </span>
          <span className="topbar-breadcrumb">Northstar Studio</span>
          <nav>
            <button
              aria-pressed={!setup}
              onClick={() => {
                setSetup(false);
              }}
            >
              Rooms
            </button>
            <button
              aria-pressed={setup}
              onClick={() => {
                setSetup(true);
              }}
            >
              Company plan
            </button>
          </nav>
          <small>Local preview · Scripted replies · No live actions</small>
        </header>
      )}
      {!persisted && (
        <p role="alert">Review storage is unavailable or invalid. Keep this tab open.</p>
      )}
      {setup ? (
        <Plan
          state={state}
          apply={(bindings) => {
            setState({ ...state, bindings });
          }}
        />
      ) : (
        <main className="room-layout">
          <aside className="room-list">
            <header>
              <h2>Rooms</h2>
              <button
                onClick={() => {
                  setCreating(true);
                }}
              >
                + New room
              </button>
            </header>
            <nav aria-label="Rooms">
              {state.rooms.map((r) => (
                <button
                  key={r.id}
                  aria-current={room === r ? 'page' : undefined}
                  onClick={() => {
                    setState({ ...state, active: r.id });
                    setHistory(false);
                  }}
                >
                  <svg
                    width="18"
                    height="18"
                    viewBox="0 0 20 20"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    aria-hidden="true"
                  >
                    <path d="M3 3h14v11H9l-5 3v-3H3Z" />
                  </svg>
                  <span>
                    {r.name}
                    <small>
                      {r.members.length} people{r.turn ? ' · Pending' : ''}
                    </small>
                  </span>
                </button>
              ))}
            </nav>
            <p>Only this tab stores your review. Switching rooms pauses the example.</p>
          </aside>
          <RoomConversation
            key={room.id}
            name={room.name}
            messages={room.messages}
            authorName={(id) => person(id).name}
            active={!!turn}
            waiting={!!wait}
            status={status}
            examples={examples}
            onSend={(text) => {
              const time = Date.now();
              update((current) => send(current, text, time));
            }}
            onStop={() => {
              update((current) => halt(current));
            }}
            onStart={
              turn?.kind === 'speaker' && wait?.kind === 'manual'
                ? () => {
                    update((current) =>
                      current.turn === turn
                        ? { ...current, turn: { ...turn, started: true } }
                        : current,
                    );
                  }
                : undefined
            }
          />
          <aside className="room-info">
            <nav>
              <button
                onClick={() => {
                  setHistory(false);
                }}
                aria-pressed={!history}
              >
                People · {room.members.length}
              </button>
              <button
                onClick={() => {
                  setHistory(true);
                }}
                aria-pressed={history}
              >
                Turn history
              </button>
            </nav>
            {history ? (
              <div className="room-trace">
                <strong>Dedicated moderator</strong>
                <small>
                  Example profile · {moderator.provider} · {moderator.model}
                </small>
                <p>
                  Each decision names one speaker or ends the exchange. # identifies the message
                  being answered.
                </p>
                <ol>
                  {room.history.map((h, i) => (
                    <li key={i}>{h}</li>
                  ))}
                </ol>
                {!room.history.length && <p>No decisions yet.</p>}
              </div>
            ) : (
              <div className="room-people">
                {room.members.map((id) => {
                  const p = person(id);
                  const binding = assignment(state.bindings, id);

                  return (
                    <div
                      key={id}
                      className={
                        turn?.kind === 'speaker' && turn.actor === id && !wait ? 'speaking' : ''
                      }
                    >
                      <span className="room-avatar">{getInitials(p.name)}</span>
                      <div>
                        <strong>{p.name}</strong>
                        <small>{binding.job}</small>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </aside>
        </main>
      )}
      {creating && (
        <RoomPicker
          people={directory.map((p) => {
            const b = assignment(state.bindings, p.id);
            return {
              ...p,
              job: b.job,
              team: p.kind === 'sme' && b.manager ? person(b.manager).team : p.team,
            };
          })}
          onClose={() => {
            setCreating(false);
          }}
          onCreate={(name, members) => {
            const r = createRoom(name, members);
            setState({ ...state, rooms: [r, ...state.rooms], active: r.id });
            setHistory(false);
            setCreating(false);
          }}
        />
      )}
    </div>
  );
}
