import { useEffect, useMemo, useState } from 'react';
import { loadTheme, saveTheme } from '../theme';
import { SetupForm } from '../features/organization/SetupForm';
import type { Company } from '../features/organization/company';
import { ProviderSettings } from '../features/organization/ProviderSettings';
import { OrganizationView } from '../features/organization/OrganizationView';
import { WorkspaceLink } from '../features/organization/WorkspaceLink';
import type { RejectionReason } from '../features/organization/reporting';
import { useTicketDelivery } from './tickets';
import { RootTickets } from './RootTickets';
import { RunHistory } from '../features/tickets/RunHistory';
import { Worklist } from './Worklist';
import { formatRoute, parseRoute, type Route } from '../routing';
import type { SetupField, SetupInput, WorkspaceStore } from '../workspace/store';
import {
  AccessFailure,
  readOrganization,
  saveOrganization,
  setupCompany,
  type LiveSnapshot,
} from './api';
import { RemoteRunners } from './RemoteRunners';
import { AgentAccess } from './AgentAccess';
import { ToolPermissions } from '../features/agents/ToolPermissions';

export function LiveWorkspace({
  ownerId,
  company,
  onCompany,
}: {
  ownerId: string;
  company: Company | null;
  onCompany: (company: Company) => void;
}) {
  const [theme, setTheme] = useState(() => loadTheme());
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  const delivery = useTicketDelivery(ownerId, company?.id);
  const [snapshot, setSnapshot] = useState<LiveSnapshot | null>(null);
  const [fields, setFields] = useState<SetupField[]>([]);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [route, setRoute] = useState<Route>(() => parseRoute(window.location.pathname));

  const store = useMemo<Pick<WorkspaceStore, 'saveOrganization'>>(
    () => ({
      async saveOrganization(input) {
        try {
          return await saveOrganization(input);
        } catch (error) {
          const reason = error instanceof AccessFailure ? error.code : 'connection-failed';
          const rejections: readonly string[] = [
            'owner-required',
            'invalid-input',
            'stale-revision',
            'prefix-taken',
            'invalid-manager',
            'reporting-cycle',
            'invalid-root',
            'invalid-board',
            'invalid-agent',
          ];
          if (rejections.includes(reason))
            return { status: 'rejected', reason: reason as RejectionReason };
          return { status: 'failed', failure: { operation: 'org-save', errorType: reason } };
        }
      },
    }),
    [],
  );

  useEffect(() => {
    const pop = () => {
      setRoute(parseRoute(window.location.pathname));
    };
    window.addEventListener('popstate', pop);
    return () => {
      window.removeEventListener('popstate', pop);
    };
  }, []);

  function navigate(next: Route) {
    window.history.pushState({}, '', formatRoute(next));
    setRoute(next);
  }

  useEffect(() => {
    if (!company) return;
    let current = true;
    void readOrganization()
      .then((value) => {
        if (current && value)
          setSnapshot((previous) =>
            previous &&
            previous.company.id === value.company.id &&
            previous.organization.orgRevision > value.organization.orgRevision
              ? previous
              : value,
          );
      })
      .catch(() => {
        if (current) setError('Hive could not load the company. Reconnect and try again.');
      });
    return () => {
      current = false;
    };
  }, [company]);

  async function submit(input: SetupInput) {
    const invalid: SetupField[] = [];
    if (!input.companyName.trim()) invalid.push('companyName');
    if (!input.rootManagerName.trim()) invalid.push('rootManagerName');
    setFields(invalid);
    if (invalid.length) return;
    setSaving(true);
    setError('');
    try {
      const created = await setupCompany(input.companyName, input.rootManagerName);
      setSnapshot(created);
      onCompany(created.company);
    } catch {
      setError('Hive could not confirm company setup. Reconnect before trying again.');
    } finally {
      setSaving(false);
    }
  }

  if (!company)
    return (
      <>
        {error && <p role="alert">{error}</p>}
        <SetupForm
          fieldErrors={fields}
          saving={saving}
          onSubmit={(input) => {
            void submit(input);
          }}
        />
      </>
    );
  if (!snapshot) return <p role={error ? 'alert' : 'status'}>{error || 'Loading company…'}</p>;
  const { organization } = snapshot;
  const root = organization.agents.find((agent) => agent.id === organization.rootAgentId);
  const rootBoard = organization.boards.find((item) => item.id === organization.boardId);
  if (!root || !rootBoard) return <p role="alert">The company has an invalid root board.</p>;
  const board =
    route.kind === 'team'
      ? organization.boards.find((item) => item.id === route.boardId)
      : rootBoard;
  const manager = organization.agents.find((agent) => agent.id === board?.ownerAgentId);
  return (
    <>
      <nav aria-label="Workspace">
        <WorkspaceLink to={{ kind: 'board', workspace: 'owner' }} navigate={navigate}>
          Board
        </WorkspaceLink>
        {' · '}
        <WorkspaceLink to={{ kind: 'teams', workspace: 'owner' }} navigate={navigate}>
          Teams
        </WorkspaceLink>
        {' · '}
        <WorkspaceLink to={{ kind: 'agents', workspace: 'owner' }} navigate={navigate}>
          Agents
        </WorkspaceLink>
        {' · '}
        <WorkspaceLink to={{ kind: 'reviews', workspace: 'owner' }} navigate={navigate}>
          Reviews
        </WorkspaceLink>
        {' · '}
        <WorkspaceLink to={{ kind: 'settings', workspace: 'owner' }} navigate={navigate}>
          Settings
        </WorkspaceLink>
        <button
          type="button"
          onClick={() => {
            const next = theme === 'light' ? 'dark' : 'light';
            saveTheme(next);
            setTheme(next);
          }}
        >
          {theme === 'light' ? 'Dark' : 'Light'} theme
        </button>
      </nav>
      {route.kind === 'settings' ? (
        <>
          <ProviderSettings organization={organization} />
          <RemoteRunners />
        </>
      ) : route.kind === 'reviews' ? (
        <section>
          <h1>Reviews</h1>
          <Worklist agentId="owner" navigate={navigate} />
        </section>
      ) : route.kind === 'teams' || route.kind === 'agents' || route.kind === 'agent' ? (
        <OrganizationView
          key={formatRoute(route)}
          store={store}
          route={route}
          organization={organization}
          agentPanel={(agent) => (
            <>
              <Worklist
                key={agent.id + String(organization.orgRevision)}
                agentId={agent.id}
                navigate={navigate}
              />
              <RunHistory organization={organization} agentId={agent.id} />
              <ProviderSettings organization={organization} agent={agent} />
              <ToolPermissions companyId={organization.companyId} agentId={agent.id} />
              <AgentAccess agentId={agent.id} />
            </>
          )}
          actor={{ kind: 'owner' }}
          navigate={navigate}
          onSaved={(updated) => {
            setSnapshot((current) =>
              current &&
              current.organization.companyId === updated.companyId &&
              current.organization.orgRevision <= updated.orgRevision
                ? { ...current, organization: updated }
                : current,
            );
          }}
        />
      ) : board && manager ? (
        <RootTickets
          key={ownerId + company.id + board.id}
          selectedBoard={board}
          delivery={delivery}
          workspace={{ company: snapshot.company, rootAgent: root, board: rootBoard }}
          organization={organization}
          route={route}
          navigate={navigate}
        />
      ) : (
        <p role="alert">The selected board is unavailable.</p>
      )}
    </>
  );
}
