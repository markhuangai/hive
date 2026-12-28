import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { ActiveSettings } from '../features/organization/ownerSettings';
import { SettingsPanel } from '../features/organization/SettingsPanel';
import { SettingsNavigation } from './SettingsNavigation';
import { useSettingsMenu } from './settingsMenu';
import { useScene, workspaceSection } from './useScene';
import { SetupForm } from '../features/organization/SetupForm';
import type { Company } from '../features/organization/company';
import { ProviderSettings } from '../features/organization/ProviderSettings';
import { OrganizationView } from '../features/organization/OrganizationView';
import { WorkspaceLink } from '../features/organization/WorkspaceLink';
import type { RejectionReason } from '../features/organization/reporting';
import type { TicketKey } from '../features/tickets/ticket';
import { useTicketDelivery } from './tickets';
import { RootSession } from './RootSession';
import { RootTickets } from './RootTickets';
import { OwnerReviews } from './Worklist';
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
import { useRunnerInventory } from './runners';

const RoomPreview =
  import.meta.env.MODE === 'rooms' ? lazy(() => import('../../review/EmbeddedRooms')) : null;
const rootDestinations = [
  ['chat', 'Root chat', 'M20 11a8 8 0 0 1-8 8H9l-6 2 2-5a8 8 0 1 1 15-5ZM8 10h8M8 14h4'],
  [
    'schedules',
    'Schedules',
    'M5 5h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V7q0-2 2-2ZM7 3v4m10-4v4M3 10h18',
  ],
] as const;
const destinations = [
  ['board', 'Board', 'M3 4h18v16H3zM9 4v16m6-16v16'],
  ['teams', 'Teams', 'M9 3h6v5H9zM3 16h6v5H3zm12 0h6v5h-6zM12 8v4m-6 4v-4h12v4'],
  ['agents', 'Agents', 'M16 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM4 21a8 6 0 0 1 16 0'],
  ...(RoomPreview ? [['rooms', 'Rooms', 'M4 4h16v12H10l-5 4v-4H4zM8 9h8M8 12h5'] as const] : []),
  ['reviews', 'Reviews', 'M8 5H4v16h16V5h-4M8 3h8v4H8zm0 11 3 3 5-6'],
  ['settings', 'Settings', 'M3 7h4m4 0h10M3 17h10m4 0h4M7 5h4v4H7zm6 10h4v4h-4z'],
] as const;

export function LiveWorkspace({
  menu,
  ownerId,
  hostedRoot,
  company,
  onCompany,
}: {
  menu: RefObject<HTMLDialogElement | null>;
  ownerId: string;
  hostedRoot: boolean;
  company: Company | null;
  onCompany: (company: Company) => void;
}) {
  const delivery = useTicketDelivery(ownerId, company?.id);
  const { setFocus } = delivery;
  const [snapshot, setSnapshot] = useState<LiveSnapshot | null>(null);
  const [organizationRequest, requestOrganization] = useReducer((n: number) => n + 1, 0);
  const readingOrganization = useRef(false);
  const refreshOrganization = useCallback(() => {
    // A ticket poll can finish before the directory read it requested.
    if (!readingOrganization.current) requestOrganization();
  }, []);
  const [fields, setFields] = useState<SetupField[]>([]);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [route, setRoute] = useState<Route>(() =>
    parseRoute(window.location.pathname, window.location.search, !!RoomPreview, hostedRoot),
  );
  const settings = useSettingsMenu(route, hostedRoot);
  const sheet = useScene(route, !!company && !!snapshot);
  const workers = useRunnerInventory(route.kind === 'agent' && !!company);

  const store = useMemo<Pick<WorkspaceStore, 'saveOrganization'>>(
    () => ({
      async saveOrganization(input) {
        try {
          return await saveOrganization(input);
        } catch (error) {
          const reason = error instanceof AccessFailure ? error.code : 'connection-failed';
          const rejections: readonly string[] = [
            'runtime-worker-not-ready',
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
      setFocus(null);
      setRoute(
        parseRoute(window.location.pathname, window.location.search, !!RoomPreview, hostedRoot),
      );
    };
    window.addEventListener('popstate', pop);
    return () => {
      window.removeEventListener('popstate', pop);
    };
  }, [setFocus, hostedRoot]);

  function navigate(next: Route, focus: TicketKey | null = null) {
    menu.current?.close();
    if (next.kind !== 'settings' || route.kind !== 'settings' || next.section !== route.section)
      window.history.pushState({}, '', formatRoute(next));
    setFocus(focus);
    setRoute(next);
  }

  useEffect(() => {
    if (!company) return;
    let current = true;
    readingOrganization.current = true;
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
      })
      .finally(() => {
        if (current) readingOrganization.current = false;
      });
    return () => {
      current = false;
      readingOrganization.current = false;
    };
  }, [company, organizationRequest]);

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
      <main className="welcome">
        {error && (
          <p className="failure" role="alert">
            {error}
          </p>
        )}
        <SetupForm
          hostedRoot={hostedRoot}
          fieldErrors={fields}
          saving={saving}
          onSubmit={(input) => {
            void submit(input);
          }}
        />
      </main>
    );
  if (!snapshot)
    return (
      <main className="welcome">
        {error ? <h1 role="alert">{error}</h1> : <p role="status">Loading company…</p>}
      </main>
    );
  const { organization } = snapshot;
  const root = organization.agents.find((agent) => agent.id === organization.rootAgentId);
  const rootBoard = organization.boards.find((item) => item.id === organization.boardId);
  if (!root || !rootBoard)
    return (
      <main>
        <h1>The company has an invalid root board.</h1>
      </main>
    );
  const board =
    route.kind === 'team'
      ? organization.boards.find((item) => item.id === route.boardId)
      : rootBoard;
  const manager = organization.agents.find((agent) => agent.id === board?.ownerAgentId);
  const section = workspaceSection(route);
  const navigation = (
    <nav className="nav-group" aria-label="Workspace">
      {[...(hostedRoot ? rootDestinations : []), ...destinations].map(([kind, label, path]) =>
        kind === 'settings' ? (
          <SettingsNavigation
            key={kind}
            route={route}
            navigate={navigate}
            portable={hostedRoot}
            menu={settings}
            icon={path}
          />
        ) : (
          <WorkspaceLink
            key={kind}
            to={{ kind, workspace: 'owner' }}
            navigate={navigate}
            current={section === kind}
            className={section === kind ? 'nav-item is-active' : 'nav-item'}
          >
            <svg
              aria-hidden="true"
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinejoin="round"
              strokeLinecap="round"
            >
              <path d={path} />
            </svg>
            {hostedRoot && kind === 'board' ? 'Tickets' : label}
          </WorkspaceLink>
        ),
      )}
    </nav>
  );
  return (
    <div className="app-body has-sidebar">
      <aside className="sidebar">{navigation}</aside>
      <dialog ref={menu} className="mobile-menu" aria-label="Workspace menu">
        <form method="dialog">
          <button type="submit">Close menu</button>
        </form>
        {navigation}
      </dialog>
      <div className="sheet-wrap">
        {route.kind === 'rooms' && RoomPreview ? (
          <Suspense fallback={<p role="status">Loading rooms…</p>}>
            <RoomPreview key={company.id} companyId={company.id} />
          </Suspense>
        ) : (
          <main
            ref={sheet}
            className={route.kind === 'chat' ? 'sheet root-session' : 'sheet main-detail'}
          >
            <ActiveSettings value={settings.active ? { section: settings.active, navigate } : null}>
              {settings.active && (
                <header className="settings-heading">
                  <h1>Settings</h1>
                  {settings.group && <span>{settings.group}</span>}
                </header>
              )}
              {hostedRoot &&
                (route.kind === 'chat' ||
                  route.kind === 'schedules' ||
                  route.kind === 'settings') && (
                  <RootSession
                    key={ownerId + company.id}
                    ownerId={ownerId}
                    page={route.kind}
                    organization={organization}
                    navigate={navigate}
                  />
                )}
              {route.kind === 'chat' || route.kind === 'schedules' ? null : route.kind ===
                'settings' ? (
                <>
                  <ProviderSettings organization={organization} />
                  <SettingsPanel section="remote-runners">
                    <RemoteRunners />
                  </SettingsPanel>
                </>
              ) : route.kind === 'reviews' ? (
                <section>
                  <div className="sheet-header">
                    <h1>Reviews</h1>
                  </div>
                  <OwnerReviews navigate={navigate} />
                </section>
              ) : route.kind === 'teams' || route.kind === 'agents' || route.kind === 'agent' ? (
                <OrganizationView
                  key={formatRoute(route)}
                  hostedRoot={hostedRoot}
                  store={store}
                  route={route}
                  organization={organization}
                  agentPanel={(agent) => (
                    <>
                      <ProviderSettings
                        organization={organization}
                        agent={agent}
                        protocolAvailability={workers.data?.protocolAvailability}
                        inventoryFailed={workers.failed}
                      />
                      <ToolPermissions
                        companyId={organization.companyId}
                        agentId={agent.id}
                        runners={workers.data?.runners}
                        inventoryFailed={workers.failed}
                      />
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
                  key={
                    ownerId +
                    company.id +
                    board.id +
                    (route.kind === 'board' ? (route.agentId ?? '') : '')
                  }
                  hostedRoot={hostedRoot}
                  selectedBoard={board}
                  refreshOrganization={refreshOrganization}
                  delivery={delivery}
                  workspace={{ company: snapshot.company, rootAgent: root, board: rootBoard }}
                  organization={organization}
                  route={route}
                  navigate={navigate}
                />
              ) : (
                <h1>The selected board is unavailable.</h1>
              )}
            </ActiveSettings>
          </main>
        )}
      </div>
    </div>
  );
}
