import { useEffect, useRef, useState } from 'react';
import { getInitials, type AgentId } from '../agents/agent';

interface ConversationProps {
  name: string;
  messages: readonly {
    author: AgentId | null;
    body: string;
    time: number;
    replyTo?: number | undefined;
  }[];
  authorName: (id: AgentId) => string;
  status: string;
  waiting: boolean;
  active: boolean;
  examples: readonly { label: string; body: string }[];
  onSend: (text: string) => void;
  onStop: () => void;
  onStart: (() => void) | undefined;
}
export function RoomConversation({
  name,
  messages,
  authorName,
  status,
  active,
  waiting,
  examples,
  onSend,
  onStop,
  onStart,
}: ConversationProps) {
  const [text, setText] = useState('');
  const end = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    end.current?.scrollIntoView({ block: 'nearest' });
  }, [messages.length]);
  function fill(body: string) {
    setText(body);
    input.current?.focus();
  }
  function submit() {
    if (text.trim()) {
      onSend(text.trim());
      setText('');
      input.current?.focus();
    }
  }
  return (
    <section className="room-conversation" aria-label="Discussion">
      <header>
        <div>
          <h1>{name}</h1>
          <small>Dedicated moderator · Discussion only</small>
        </div>
        {active && <button onClick={onStop}>Stop</button>}
      </header>
      <div className="room-log" role="log" aria-label="Room messages">
        {!messages.length && (
          <div className="room-empty">
            <svg
              viewBox="0 0 154 86"
              width="154"
              height="86"
              aria-hidden="true"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
            >
              <rect x="34" y="20" width="86" height="45" rx="22.5" fill="var(--accent-soft)" />
              <path d="M70 43h14M77 36v14" strokeLinecap="round" />
              {[
                [55, 9],
                [99, 9],
                [55, 76],
                [99, 76],
                [133, 42],
                [21, 42],
              ].map(([x, y]) => (
                <circle
                  key={String(x) + '-' + String(y)}
                  cx={x}
                  cy={y}
                  r="6"
                  fill={x === 21 ? 'currentColor' : 'var(--sheet)'}
                />
              ))}
            </svg>
            <h2>What should we discuss?</h2>
            <p>
              The moderator invites one person at a time. Others stay quiet until they have
              something to add.
            </p>
            <div>
              {examples.slice(0, 3).map((example) => (
                <button
                  key={example.label}
                  onClick={() => {
                    fill(example.body);
                  }}
                >
                  {example.label}
                </button>
              ))}
            </div>
          </div>
        )}
        {messages.map((message, i) => {
          const author = message.author ? authorName(message.author) : 'You';
          return (
            <article key={i}>
              <span className={'room-avatar' + (message.author ? '' : ' owner')}>
                {getInitials(author)}
              </span>
              <div>
                <strong>{author}</strong>{' '}
                <time dateTime={new Date(message.time).toISOString()}>
                  {new Date(message.time).toLocaleTimeString([], {
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
                </time>
                {message.replyTo !== undefined && message.replyTo < i - 1 && (
                  <small>Replying to “{messages[message.replyTo]?.body.slice(0, 100)}”</small>
                )}
                <p>{message.body}</p>
              </div>
            </article>
          );
        })}
        <div ref={end} />
      </div>
      <div
        className={'room-status' + (waiting ? ' waiting' : active ? ' active' : '')}
        role="status"
      >
        <span />
        {status}
        {onStart && <button onClick={onStart}>Start turn</button>}
      </div>
      <div className="room-compose">
        <textarea
          aria-label="Message the room"
          placeholder="Message the room…"
          rows={2}
          value={text}
          maxLength={4000}
          ref={input}
          onChange={(e) => {
            setText(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
        />
        <div>
          <select
            aria-label="Example message"
            value=""
            onChange={(e) => {
              fill(e.target.value);
            }}
          >
            <option value="" disabled>
              Example messages
            </option>
            {examples.map((ex) => (
              <option key={ex.label} value={ex.body}>
                {ex.label}
              </option>
            ))}
          </select>
          <button
            className="primary"
            aria-label="Send message"
            disabled={!text.trim()}
            onClick={submit}
          >
            Send{' '}
            <svg
              width="15"
              height="15"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              aria-hidden="true"
            >
              <path d="M2 8h12m-5-5 5 5-5 5" />
            </svg>
          </button>
        </div>
      </div>
    </section>
  );
}
