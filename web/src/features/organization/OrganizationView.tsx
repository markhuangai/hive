import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { Route } from '../../routing';
import type { WorkspaceStore } from '../../workspace/store';
import type { Agent, AgentId } from '../agents/agent';
import { AgentWork } from '../agents/AgentWork';
import { AgentForm } from '../agents/AgentForm';
import { AgentName, Agents } from '../agents/Agents';
import type { Actor, Ticket } from '../tickets/ticket';
import type { Organization } from './reporting';
import { WorkspaceLink } from './WorkspaceLink';

interface OrganizationViewProps {
  store: WorkspaceStore;
  route: Extract<Route, { kind: 'teams' | 'agents' | 'agent' }>;
  organization: Organization;
  workRefresh: readonly Ticket[];
  actor: Actor;
  navigate: (route: Route) => void;
  onSaved: (organization: Organization) => void;
}

export function OrganizationView({
  store,
  organization,
  workRefresh,
  route,
  actor,
  navigate,
  onSaved,
}: OrganizationViewProps) {
  const [adding, setAdding] = useState<'team' | 'sme' | null>(null);
  const [showList, setShowList] = useState(false);
  const chartRef = useRef<HTMLElement>(null);
  const chartVisible = !(adding && actor.kind === 'owner') && route.kind !== 'agents' && !showList;
  useLayoutEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    let width = chart.clientWidth;
    const center = () => {
      chart.scrollLeft = (chart.scrollWidth - chart.clientWidth) / 2;
    };
    center();
    const resize = new ResizeObserver(() => {
      if (chart.clientWidth === width) return;
      width = chart.clientWidth;
      center();
    });
    resize.observe(chart);
    return () => {
      resize.disconnect();
    };
  }, [chartVisible, organization.orgRevision]);
  const { workspace } = route;
  const agents = new Map(organization.agents.map((agent) => [agent.id, agent]));
  const boards = new Map(organization.boards.map((board) => [board.ownerAgentId, board]));
  const root = agents.get(organization.rootAgentId);
  const reports = new Map<AgentId, Agent[]>();
  const alphabetical = organization.agents.toSorted((a, b) => a.name.localeCompare(b.name));
  for (const agent of alphabetical) {
    if (!agent.managerId) continue;
    const siblings = reports.get(agent.managerId) ?? [];
    siblings.push(agent);
    reports.set(agent.managerId, siblings);
  }
  function boardLink(id: AgentId) {
    const board = boards.get(id);
    if (!board) return null;
    return (
      <WorkspaceLink
        className="org-board"
        to={
          id === organization.rootAgentId
            ? { kind: 'board', workspace }
            : { kind: 'team', workspace, boardId: board.id }
        }
        navigate={navigate}
      >
        <span>{board.teamName} board</span>
        <code>{board.prefix}</code>
      </WorkspaceLink>
    );
  }
  function managerName(agent: Agent) {
    return agent.managerId ? agents.get(agent.managerId)?.name : 'Owner';
  }
  function line(agent: Agent): ReactNode {
    const children = reports.get(agent.id);
    return (
      <li key={agent.id}>
        <div
          className="org-person"
          role="group"
          aria-label={agent.name}
          data-kind={agent.managerId ? agent.kind : 'root'}
        >
          <AgentName agent={agent} workspace={workspace} navigate={navigate} />
          <span className="org-kind">
            {agent.kind === 'sme'
              ? `SME · Scale ${String(agent.scale)}`
              : agent.managerId
                ? 'Manager'
                : 'Root manager'}
          </span>
          {agent.responsibilities && (
            <span className="org-responsibilities">{agent.responsibilities}</span>
          )}
          {(showList || !agent.managerId) && <span>Reports to {managerName(agent)}</span>}
          {boardLink(agent.id)}
        </div>
        {!showList && children && <ul>{children.map(line)}</ul>}
      </li>
    );
  }
  if (route.kind === 'agent') {
    const agent = organization.agents.find((item) => item.id === route.agentId);
    if (!agent) return <h1>Agent not found</h1>;
    return (
      <section className="org-page" aria-labelledby="profile-heading">
        <header className="sheet-header">
          <div>
            <h1 id="profile-heading">{agent.name}</h1>
            <span className="org-kind">
              {agent.kind === 'sme'
                ? 'Subject-matter expert'
                : agent.managerId
                  ? 'Manager'
                  : 'Root manager'}
            </span>
          </div>
          {boardLink(agent.kind === 'manager' ? agent.id : agent.managerId)}
        </header>
        <AgentWork
          agent={agent}
          store={store}
          workspace={workspace}
          navigate={navigate}
          revision={organization.orgRevision}
          refresh={workRefresh}
        />
        {actor.kind === 'owner' ? (
          <AgentForm
            target={agent}
            owner={actor}
            store={store}
            organization={organization}
            onSaved={onSaved}
          />
        ) : (
          <dl className="agent-facts">
            <dt>Reports to</dt>
            <dd>{managerName(agent)}</dd>
            <dt>Role instructions</dt>
            <dd>{agent.role || '—'}</dd>
            <dt>Responsibilities</dt>
            <dd>{agent.responsibilities || '—'}</dd>
            {agent.kind === 'sme' && (
              <>
                <dt>Scale</dt>
                <dd>{agent.scale}</dd>
              </>
            )}
          </dl>
        )}
      </section>
    );
  }
  return (
    <section className="org-page" aria-labelledby="org-heading">
      <header className="sheet-header">
        <div>
          <h1 id="org-heading">{route.kind === 'teams' ? 'Teams' : 'Agents'}</h1>
          <span className="org-kind">
            {boards.size} {boards.size === 1 ? 'team' : 'teams'} · {agents.size}{' '}
            {agents.size === 1 ? 'agent' : 'agents'}
          </span>
        </div>
        {actor.kind === 'owner' && !adding && (
          <div className="header-actions">
            <button
              type="button"
              onClick={() => {
                setAdding('sme');
              }}
            >
              Add SME
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => {
                setAdding('team');
              }}
            >
              New team
            </button>
          </div>
        )}
      </header>
      {adding && actor.kind === 'owner' ? (
        <AgentForm
          key={adding}
          owner={actor}
          target={adding}
          store={store}
          organization={organization}
          onCancel={() => {
            setAdding(null);
          }}
          onSaved={(org) => {
            onSaved(org);
            setAdding(null);
          }}
        />
      ) : route.kind === 'agents' ? (
        <Agents workspace={workspace} navigate={navigate} organization={organization} />
      ) : (
        <>
          <div className="org-switch" role="group" aria-label="Teams view">
            <button
              type="button"
              aria-pressed={!showList}
              onClick={() => {
                setShowList(false);
              }}
            >
              Org chart
            </button>
            <button
              type="button"
              aria-pressed={showList}
              onClick={() => {
                setShowList(true);
              }}
            >
              Reporting lines
            </button>
          </div>
          {showList ? (
            <ul className="org-list" aria-label="Reporting lines">
              {alphabetical.map(line)}
            </ul>
          ) : (
            <section
              ref={chartRef}
              className="org-chart"
              aria-label="Organization chart"
              tabIndex={0}
            >
              <ul>{root && line(root)}</ul>
            </section>
          )}
        </>
      )}
    </section>
  );
}
