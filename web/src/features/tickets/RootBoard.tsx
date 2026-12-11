import type { Workspace } from '../../workspace/store';

interface RootBoardProps {
  workspace: Workspace;
  notice: string | null;
}

const LANES = [
  { title: 'Working on', caption: 'The one ticket in progress' },
  { title: 'Up next', caption: 'Ready to pick up, in order' },
  { title: 'Waiting', caption: 'Needs an answer or a review' },
] as const;

export function RootBoard({ workspace, notice }: RootBoardProps) {
  const { company, rootAgent, board } = workspace;
  return (
    <section className="board" aria-labelledby="board-title">
      <div className="board-head">
        <div>
          <h1>{company.name}</h1>
          <p className="root-manager">
            Root manager <strong>{rootAgent.name}</strong>
          </p>
        </div>
        <div className="prefix-stamp">
          <span className="stamp-label">Ticket prefix</span>
          <span className="stamp-value" data-testid="ticket-prefix">
            {board.prefix}
          </span>
          <span className="stamp-hint">
            Tickets here are numbered {board.prefix}-1, {board.prefix}-2, and so on.
          </span>
        </div>
      </div>

      {notice && <p className="notice">{notice}</p>}

      <h2 id="board-title">{rootAgent.name}’s board</h2>
      <p className="empty">No tickets yet. Work assigned to {rootAgent.name} will appear here.</p>
      <div className="lanes">
        {LANES.map((lane) => (
          <section className="lane" key={lane.title} aria-label={lane.title}>
            <h3>{lane.title}</h3>
            <p>{lane.caption}</p>
          </section>
        ))}
      </div>

      <dl className="workspace-ids">
        <div>
          <dt>Company ID</dt>
          <dd data-testid="company-id">{company.id}</dd>
        </div>
        <div>
          <dt>Root manager ID</dt>
          <dd data-testid="root-agent-id">{rootAgent.id}</dd>
        </div>
        <div>
          <dt>Board ID</dt>
          <dd data-testid="board-id">{board.id}</dd>
        </div>
      </dl>
    </section>
  );
}
