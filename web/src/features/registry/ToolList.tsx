import { useId, useState, type ReactNode } from 'react';
import type { Tool } from '../../live/registry';

export function ToolList({
  tools,
  children,
}: {
  tools: Tool[];
  children: (tool: Tool) => ReactNode;
}) {
  const [filter, setFilter] = useState('');
  const [limit, setLimit] = useState(30);
  const query = filter.trim().toLowerCase();
  const matched = tools.filter(
    (tool) =>
      tool.name.toLowerCase().includes(query) || tool.description.toLowerCase().includes(query),
  );
  if (!tools.length) return <p className="muted-note">This connection has no tools.</p>;
  return (
    <div className="registry-tools">
      {(tools.length > 10 || filter !== '') && (
        <label className="field">
          Filter tools
          <input
            type="search"
            value={filter}
            onChange={(e) => {
              setFilter(e.target.value);
              setLimit(30);
            }}
          />
        </label>
      )}
      {!matched.length && <p className="muted-note">No matching tools.</p>}
      {matched.slice(0, limit).map((tool) => (
        <div key={tool.name} className="registry-tool">
          {children(tool)}
          {tool.description && <p className="muted-note">{tool.description}</p>}
        </div>
      ))}
      {matched.length > limit && (
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => {
            setLimit(limit + 30);
          }}
        >
          Show more tools
        </button>
      )}
    </div>
  );
}

export function LockedTool({ name }: { name: string }) {
  const label = useId();
  return (
    <div className="registry-locked">
      <input type="checkbox" disabled checked={false} aria-label={name} aria-describedby={label} />
      <button
        type="button"
        className="registry-lock"
        aria-describedby={label}
        onClick={(event) => {
          event.currentTarget.focus();
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') event.currentTarget.blur();
        }}
      >
        <span>{name}</span>
        <svg
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          aria-hidden="true"
        >
          <rect x="5" y="10" width="14" height="11" rx="2" />
          <path d="M8 10V7a4 4 0 0 1 8 0v3" />
        </svg>
      </button>
      <span id={label} role="tooltip">
        Globally disabled
      </span>
    </div>
  );
}
