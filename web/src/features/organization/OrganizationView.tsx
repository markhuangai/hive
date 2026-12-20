import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { teams, type TeamRead, type TeamWork } from '../../live/teams';
import type { Route } from '../../routing';
import { z } from 'zod';
import type { WorkspaceStore } from '../../workspace/store';
import { AgentIdSchema, getInitials, type Agent, type AgentId } from '../agents/agent';
import { RunHistory } from '../tickets/RunHistory';
import { AgentForm } from '../agents/AgentForm';
import { AgentName, Agents } from '../agents/Agents';
import { formatActorName, type OwnerActor, type TicketKey } from '../tickets/ticket';
import type { Organization } from './reporting';
import { WorkspaceLink } from './WorkspaceLink';

const OrgReturn = z.object({
  focus: AgentIdSchema,
  expanded: z.array(AgentIdSchema),
  showList: z.boolean(),
});

const actionLabels: Record<NonNullable<TeamWork['latest']>['kind'], string> = {
  'ticket-created': 'Opened',
  'ticket-delegated': 'Delegated',
  'ticket-claimed': 'Claimed',
  'ticket-submitted': 'Submitted for review',
  'ticket-review-started': 'Started review of',
  'ticket-changes-requested': 'Requested changes on',
  'ticket-approved': 'Approved',
  'ticket-review-rerouted': 'Reassigned review of',
  'ticket-assistance-requested': 'Requested help on',
  'ticket-question-dispatched': 'Dispatched Question for',
  'ticket-answer-delivered': 'Delivered answer to',
  'ticket-clarification-opened': 'Asked for clarification on',
  'ticket-clarification-advanced': 'Routed clarification on',
  'ticket-clarification-resolved': 'Resolved clarification on',
  reply: 'Replied on',
};
const actionTime = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

function revealParents(ids: ReadonlySet<AgentId>, organization: Organization, id: AgentId) {
  const expanded = new Set(ids);
  const managers = new Map(organization.agents.map((agent) => [agent.id, agent.managerId]));
  for (let parent = managers.get(id); parent; parent = managers.get(parent)) expanded.add(parent);
  return expanded;
}

interface OrganizationViewProps {
  route: Extract<Route, { kind: 'teams' | 'agents' | 'agent' }>;
  organization: Organization;
  actor: OwnerActor;
  navigate: (route: Route) => void;
  onSaved: (organization: Organization) => void;
  store: WorkspaceStore;
  agentPanel: (agent: Agent) => ReactNode;
}

export function OrganizationView(props: OrganizationViewProps) {
  const { store, organization, route, actor, navigate, onSaved } = props;
  const [showRuns, setShowRuns] = useState(false);
  const [adding, setAdding] = useState<'team' | 'sme' | null>(null);
  const [returned] = useState(() => OrgReturn.safeParse(window.history.state).data);
  const [showList, setShowList] = useState(returned?.showList ?? false);
  const [expanded, setExpanded] = useState(() =>
    returned
      ? revealParents(new Set(returned.expanded), organization, returned.focus)
      : new Set([organization.rootAgentId]),
  );
  const [snapshot, setSnapshot] = useState<TeamRead | null>(null);
  const displayTeams = route.kind === 'teams' && !adding;
  const { companyId } = organization;
  const { workspace } = route;
  const acceptSnapshot = useEffectEvent(
    (observedCompanyId: Organization['companyId'], result: TeamRead) => {
      if (!displayTeams || observedCompanyId !== companyId) return;
      if (result.status === 'loaded') {
        if (
          result.organization.companyId !== companyId ||
          result.organization.orgRevision < organization.orgRevision
        )
          return;
        if (result.organization.orgRevision > organization.orgRevision)
          onSaved(result.organization);
      }
      setSnapshot(result);
    },
  );
  useEffect(() => {
    if (!displayTeams) return;
    return teams.observeOrganizationStatus((result) => {
      acceptSnapshot(companyId, result);
    });
  }, [companyId, displayTeams]);
  const statuses =
    snapshot?.status === 'loaded' &&
    snapshot.organization.companyId === organization.companyId &&
    snapshot.organization.orgRevision === organization.orgRevision
      ? snapshot.agents
      : null;
  const pageRef = useRef<HTMLElement>(null);
  const chartRef = useRef<HTMLElement>(null);
  const chartVisible = !adding && route.kind !== 'agents' && !showList;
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
  useLayoutEffect(() => {
    if (returned)
      pageRef.current
        ?.querySelector<HTMLAnchorElement>(
          `[data-agent-id="${CSS.escape(returned.focus)}"] .agent-name`,
        )
        ?.focus();
  }, [returned]);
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
  function openAgent(next: Route) {
    if (next.kind === 'agent') {
      window.history.replaceState({ focus: next.agentId, showList, expanded: [...expanded] }, '');
    }
    navigate(next);
  }
  function statusLine(agent: Agent, work: TeamWork) {
    const { status, latest, waits } = work;
    const ticketLink = (key: TicketKey) => (
      <WorkspaceLink
        className="ticket-key-link"
        to={{ kind: 'ticket', workspace, ticketKey: key }}
        navigate={navigate}
      >
        {key}
      </WorkspaceLink>
    );
    const dot =
      status === 'Working'
        ? 'is-live'
        : status === 'Waiting' || status === 'Waiting for Start' || status === 'Selected for Start'
          ? 'is-wait'
          : status === 'Ready'
            ? 'is-done'
            : '';
    return (
      <div className="org-work">
        <div className="org-status">
          <span className={`status-dot ${dot}`} aria-hidden="true" />
          <strong>{status}</strong>
          {agent.kind === 'sme' && (
            <span>
              {work.active} of {work.target}{' '}
              {work.active === work.now.length ? 'working' : 'slots occupied'}
              {work.draining && ' · draining'}
            </span>
          )}
        </div>
        {work.now.map((ticket) => (
          <span key={ticket.actionId} className="org-current">
            {ticketLink(ticket.key)} {ticket.brief?.title ?? ticket.openingMessage}
          </span>
        ))}
        {work.worklist.length > 0 && <span>{work.worklist.length} queued</span>}
        {work.queuedRetained.length > 0 && (
          <div role="list" aria-label="Queued on existing claims">
            {work.queuedRetained.map((item) => (
              <div role="listitem" key={item.actionId}>
                {ticketLink(item.key)} · {item.readiness?.message}
              </div>
            ))}
          </div>
        )}
        {work.selected.length > 0 && (
          <div role="list" aria-label="Selected for Start">
            {work.selected.map((item) => (
              <div role="listitem" key={item.actionId}>
                {ticketLink(item.key)} · {item.actionKind} · {item.readiness.message}
              </div>
            ))}
          </div>
        )}
        {work.held.length > 0 && (
          <div>
            <span>
              {work.held.length} {work.held.length === 1 ? 'action' : 'actions'} waiting for Start
            </span>
            <div role="list" aria-label="Waiting for Start">
              {work.held.map((item) => (
                <div role="listitem" key={item.actionId}>
                  {ticketLink(item.key)} · {item.actionKind}
                </div>
              ))}
            </div>
            <WorkspaceLink to={{ kind: 'board', workspace, agentId: agent.id }} navigate={navigate}>
              Open {agent.name}’s board to select Start
            </WorkspaceLink>
          </div>
        )}
        {work.blocked.map((item) => (
          <span key={item.actionId}>
            {ticketLink(item.key)} · {item.readiness.message}
          </span>
        ))}
        {work.waitingRetained.map((item) => (
          <span key={item.actionId}>
            {ticketLink(item.key)} ·{' '}
            {item.readiness?.message ?? 'An existing claim holds this slot.'}
          </span>
        ))}
        {waits.map((wait) => (
          <span key={wait.ticket.id}>
            {wait.kind === 'question'
              ? 'Question'
              : wait.kind === 'review'
                ? 'Review'
                : 'Clarification'}{' '}
            {ticketLink(wait.key)} · {formatActorName(wait.actor, organization.agents)} next
            {wait.blockers.length > 1 && ` · +${String(wait.blockers.length - 1)} more`}
          </span>
        ))}
        <span className="org-latest">
          {latest ? (
            <>
              {actionLabels[latest.kind]} {ticketLink(latest.key)} ·{' '}
              <time dateTime={latest.at}>{actionTime.format(new Date(latest.at))}</time>
            </>
          ) : (
            'No activity yet'
          )}
        </span>
      </div>
    );
  }
  function line(agent: Agent): ReactNode {
    const children = reports.get(agent.id);
    const work = statuses?.get(agent.id);
    const open = expanded.has(agent.id);
    return (
      <li key={agent.id}>
        <div
          className="org-person"
          role="group"
          aria-label={agent.name}
          data-agent-id={agent.id}
          data-kind={agent.managerId ? agent.kind : 'root'}
        >
          <AgentName agent={agent} workspace={workspace} navigate={openAgent} />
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
          {work ? (
            statusLine(agent, work)
          ) : (
            <span>{snapshot?.status === 'failed' ? 'Status unavailable' : 'Loading status…'}</span>
          )}
          {boardLink(agent.id)}
          {!showList && children && (
            <button
              type="button"
              className="org-toggle btn btn-sm"
              aria-expanded={open}
              onClick={() => {
                setExpanded((current) => {
                  const next = new Set(current);
                  if (open) next.delete(agent.id);
                  else next.add(agent.id);
                  return next;
                });
              }}
            >
              {open ? 'Hide' : 'Show'} reports ({children.length})
            </button>
          )}
        </div>
        {!showList && open && children && <ul>{children.map(line)}</ul>}
      </li>
    );
  }
  if (route.kind === 'agent') {
    const agent = organization.agents.find((item) => item.id === route.agentId);
    if (!agent)
      return (
        <section className="unavailable">
          <h1>Agent not found</h1>
          <p>This agent is no longer part of the organization.</p>
        </section>
      );
    return (
      <section className="org-page" aria-labelledby="profile-heading">
        <header className="sheet-header">
          <div className="sheet-title-group">
            <span className="avatar" aria-hidden="true">
              {getInitials(agent.name)}
            </span>
            <div className="sheet-headings">
              <h1 id="profile-heading">{agent.name}</h1>
              <span className="org-kind">
                {agent.kind === 'sme'
                  ? 'Subject-matter expert'
                  : agent.managerId
                    ? 'Manager'
                    : 'Root manager'}
              </span>
            </div>
          </div>
          <WorkspaceLink
            className="btn"
            to={{ kind: 'board', workspace, agentId: agent.id }}
            navigate={navigate}
          >
            View work on board
          </WorkspaceLink>
        </header>
        <div className="detail-tabs" role="tablist" aria-label="Agent views">
          {(['overview', 'runs'] as const).map((tab) => {
            const selected = (tab === 'runs') === showRuns;
            return (
              <button
                type="button"
                key={tab}
                id={'agent-tab-' + tab}
                role="tab"
                aria-controls={'agent-panel-' + tab}
                aria-selected={selected}
                tabIndex={selected ? 0 : -1}
                className={selected ? 'detail-tab active' : 'detail-tab'}
                onClick={() => {
                  setShowRuns(tab === 'runs');
                }}
                onKeyDown={(event) => {
                  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
                  event.preventDefault();
                  const runs = event.key === 'End' || (event.key !== 'Home' && !showRuns);
                  setShowRuns(runs);
                  document.getElementById(runs ? 'agent-tab-runs' : 'agent-tab-overview')?.focus();
                }}
              >
                {tab === 'runs' ? 'Run history' : 'Overview'}
              </button>
            );
          })}
        </div>
        <div
          role="tabpanel"
          id="agent-panel-overview"
          aria-labelledby="agent-tab-overview"
          hidden={showRuns}
        >
          <section className="settings-section" aria-label="Profile">
            <div className="settings-aside">
              <h2>Profile</h2>
              <p className="muted-note">
                Reporting line, instructions, and responsibilities for {agent.name}.
              </p>
            </div>
            <div className="settings-panel">
              <AgentForm
                target={agent}
                owner={actor}
                store={store}
                organization={organization}
                onSaved={onSaved}
              />
            </div>
          </section>
          <div className="agent-sections">{props.agentPanel(agent)}</div>
        </div>
        <div
          role="tabpanel"
          id="agent-panel-runs"
          aria-labelledby="agent-tab-runs"
          hidden={!showRuns}
        >
          {showRuns && <RunHistory organization={organization} agentId={agent.id} />}
        </div>
      </section>
    );
  }
  return (
    <section className="org-page" aria-labelledby="org-heading" ref={pageRef}>
      <header className="sheet-header">
        <div>
          <h1 id="org-heading">{route.kind === 'teams' ? 'Teams' : 'Agents'}</h1>
          <span className="org-kind">
            {boards.size} {boards.size === 1 ? 'team' : 'teams'} · {agents.size}{' '}
            {agents.size === 1 ? 'agent' : 'agents'}
          </span>
        </div>
        {!adding && (
          <div className="header-actions">
            <button
              type="button"
              className="btn"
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
      {adding ? (
        <div className="settings-panel org-form-panel">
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
              const added = org.agents.find((agent) => !agents.has(agent.id));
              if (added) setExpanded((current) => revealParents(current, org, added.id));
              onSaved(org);
              setAdding(null);
            }}
          />
        </div>
      ) : route.kind === 'agents' ? (
        <Agents workspace={workspace} navigate={navigate} organization={organization} />
      ) : (
        <>
          <div className="org-toolbar">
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
            <div className="org-refresh">
              <span className="muted-note">Status refreshes while Teams is open.</span>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => window.dispatchEvent(new Event('hive:reconnected'))}
              >
                Refresh status
              </button>
            </div>
          </div>
          {snapshot?.status === 'failed' && (
            <p role="alert" className="failure">
              Status unavailable ({snapshot.failure.errorType}). Retrying while Teams is open.
            </p>
          )}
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
