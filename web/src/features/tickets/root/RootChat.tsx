import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { Icon, RootMark } from './Marks';
import './root.css';

export function RootReply({ children }: { children: ReactNode }) {
  return (
    <article className="rc-reply">
      <RootMark small />
      <div>
        <h2>Root</h2>
        {children}
      </div>
    </article>
  );
}

export function RootChat({
  children,
  count,
  examples,
  draft,
  busy = false,
  onDraft,
  onSend,
}: {
  children: ReactNode;
  count: number;
  examples: Record<'calendar' | 'chat' | 'ticket', readonly [string, string]>;
  draft: string;
  busy?: boolean;
  onDraft: (text: string) => void;
  onSend: (text: string) => void;
}) {
  const input = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [count]);
  const empty = count === 0;
  function insert(text: string) {
    onDraft(text);
    input.current?.focus();
  }
  function send() {
    if (busy || !draft.trim()) return;
    onSend(draft.trim());
    insert('');
  }
  return (
    <section className={'rc-chat' + (empty ? ' rc-empty' : '')} aria-label="Conversation with Root">
      {empty && (
        <div className="rc-intro">
          <RootMark />
          <h1>What can I take care of?</h1>
        </div>
      )}
      <div className="rc-log" role="log" aria-label="Conversation" ref={log}>
        <div className="rc-column">{children}</div>
      </div>
      <div className="rc-column rc-compose">
        <form
          onSubmit={(event) => {
            event.preventDefault();
            send();
          }}
        >
          <textarea
            ref={input}
            rows={1}
            aria-label="Message Root"
            placeholder="Message Root…"
            value={draft}
            onChange={(e) => {
              onDraft(e.target.value);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                send();
              }
            }}
          />
          <button
            type="button"
            onClick={send}
            className="rc-send"
            aria-label="Send message"
            disabled={busy || !draft.trim()}
          >
            <Icon name="send" size={21} />
          </button>
        </form>
        {empty && (
          <div className="rc-examples">
            {(['calendar', 'ticket', 'chat'] as const).map((key) => {
              const [label, text] = examples[key];
              return (
                <button
                  type="button"
                  className="btn-quiet"
                  key={key}
                  onClick={() => {
                    insert(text);
                  }}
                >
                  <Icon name={key === 'calendar' ? 'loop' : key} />
                  <span>{label}</span>
                  <Icon name="insert" size={16} />
                </button>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
