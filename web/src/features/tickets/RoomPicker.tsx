import { useEffect, useRef, useState } from 'react';
import { getInitials, type AgentId } from '../agents/agent';

interface Invitee {
  id: AgentId;
  name: string;
  job: string;
  team: string;
}
export function RoomPicker({
  people,
  onCreate,
  onClose,
}: {
  people: readonly Invitee[];
  onCreate: (name: string, members: AgentId[]) => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [name, setName] = useState('');
  const [members, setMembers] = useState<AgentId[]>([]);
  const [query, setQuery] = useState('');
  const [choice, setChoice] = useState<AgentId>();
  const [open, setOpen] = useState(false);
  const [index, setIndex] = useState(0);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  const available = people.filter((p) => !members.includes(p.id));
  const selected = available.find((p) => p.id === choice);
  const results = available.filter((p) =>
    [p.name, p.team, p.job].some((s) => s.toLowerCase().includes(query.trim().toLowerCase())),
  );
  const active = results[index];
  const canCreate = !!name.trim() && members.length > 0 && !selected;
  function choose(p: Invitee) {
    setChoice(p.id);
    setQuery(p.name);
    setOpen(false);
  }
  function add() {
    if (!selected) return;
    setMembers([...members, selected.id]);
    setChoice(undefined);
    setQuery('');
    setIndex(0);
    input.current?.focus();
    setOpen(false);
  }
  return (
    <dialog ref={dialog} className="room-picker" onCancel={onClose} aria-labelledby="new-title">
      <form
        className="field"
        onSubmit={(e) => {
          e.preventDefault();
          if (canCreate) onCreate(name.trim(), members);
        }}
      >
        <header>
          <h1 id="new-title">New room</h1>
          <button type="button" onClick={onClose} aria-label="Close" className="btn-quiet">
            ✕
          </button>
        </header>
        <label>
          Room name
          <input
            value={name}
            required
            maxLength={72}
            onChange={(e) => {
              setName(e.target.value);
            }}
            placeholder="e.g. Customer notices"
          />
        </label>
        <div>
          <label htmlFor="room-search">Add participants</label>
          <div className="room-search">
            <input
              id="room-search"
              ref={input}
              role="combobox"
              aria-expanded={open}
              aria-controls="room-options"
              aria-autocomplete="list"
              aria-activedescendant={open && active ? 'invite-' + active.id : undefined}
              autoComplete="off"
              placeholder="Search by name, team or responsibility"
              value={query}
              onClick={() => {
                if (selected) {
                  input.current?.select();
                } else setOpen(true);
              }}
              onBlur={() => {
                setOpen(false);
              }}
              onChange={(e) => {
                setChoice(undefined);
                setQuery(e.target.value);
                setIndex(0);
                setOpen(true);
              }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === 'Escape' && open) {
                  e.preventDefault();
                  e.stopPropagation();
                  setOpen(false);
                }
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                  e.preventDefault();
                  const next =
                    !open || !results.length
                      ? 0
                      : (index + (e.key === 'ArrowDown' ? 1 : -1) + results.length) %
                        results.length;
                  setIndex(next);
                  setOpen(true);
                  const item = results[next];
                  if (item)
                    document
                      .getElementById('invite-' + item.id)
                      ?.scrollIntoView({ block: 'nearest' });
                }
                if (e.key === 'Enter') {
                  e.preventDefault();
                  if (open && active) choose(active);
                  else add();
                }
              }}
            />
            <button type="button" disabled={!selected} onClick={add}>
              Add
            </button>
          </div>
          <div
            id="room-options"
            className="room-options"
            role="listbox"
            aria-label="Matching people"
            hidden={!open}
          >
            {results.map((p, i) => (
              <div
                key={p.id}
                role="option"
                id={'invite-' + p.id}
                aria-selected={i === index}
                onMouseDown={(e) => {
                  e.preventDefault();
                }}
                onClick={() => {
                  choose(p);
                }}
              >
                <span className="room-avatar">{getInitials(p.name)}</span>
                <div>
                  <strong>{p.name}</strong>
                  <small>
                    {p.team} · {p.job}
                  </small>
                </div>
              </div>
            ))}
            {!results.length && <p>No more matches. Try a different name.</p>}
          </div>
        </div>
        <div className="room-invited">
          <strong>Invited · {members.length}</strong>
          <div>
            {members.map((id) => {
              const p = people.find((p) => p.id === id);
              return (
                p && (
                  <button
                    type="button"
                    key={id}
                    aria-label={'Remove ' + p.name}
                    onClick={() => {
                      setMembers(members.filter((m) => m !== id));
                    }}
                  >
                    {p.name} ×
                  </button>
                )
              );
            })}
          </div>
          Everyone invited can read this discussion.
        </div>
        <small>
          A dedicated moderator chooses one speaker at a time. It stays outside the team and the
          conversation.
        </small>
        <footer>
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="primary" disabled={!canCreate}>
            Create room
          </button>
        </footer>
      </form>
    </dialog>
  );
}
