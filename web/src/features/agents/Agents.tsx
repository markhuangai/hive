import type { Route } from '../../routing';
import type { WorkspaceKind } from '../../workspace/database';
import type { Organization } from '../organization/reporting';
import { WorkspaceLink } from '../organization/WorkspaceLink';
import { getInitials, type Agent } from './agent';

interface DirectoryProps {
  organization: Organization;
  workspace: WorkspaceKind;
  navigate: (route: Route) => void;
}

export function AgentName({
  agent,
  workspace,
  navigate,
}: { agent: Agent } & Pick<DirectoryProps, 'workspace' | 'navigate'>) {
  return (
    <WorkspaceLink
      className="agent-name"
      to={{ kind: 'agent', workspace, agentId: agent.id }}
      navigate={navigate}
    >
      <span className="avatar" aria-hidden="true">
        {getInitials(agent.name)}
      </span>
      <span>{agent.name}</span>
    </WorkspaceLink>
  );
}

export function Agents({ organization, workspace, navigate }: DirectoryProps) {
  const agents = organization.agents.toSorted((a, b) => a.name.localeCompare(b.name));
  const byId = new Map(agents.map((agent) => [agent.id, agent]));
  return (
    <div className="directory-wrap">
      <table className="directory" aria-label="Agent directory">
        <thead>
          <tr>
            <th>Agent</th>
            <th>Role</th>
            <th>Reports to</th>
            <th>Responsibilities</th>
            <th>Scale</th>
          </tr>
        </thead>
        <tbody>
          {agents.map((agent) => (
            <tr key={agent.id}>
              <th scope="row">
                <AgentName agent={agent} workspace={workspace} navigate={navigate} />
              </th>
              <td>{agent.kind === 'sme' ? 'SME' : agent.managerId ? 'Manager' : 'Root manager'}</td>
              <td>
                <span className="directory-label" aria-hidden="true">
                  Reports to{' '}
                </span>
                {agent.managerId ? byId.get(agent.managerId)?.name : 'Owner'}
              </td>
              <td className="directory-responsibilities">{agent.responsibilities || '—'}</td>
              <td>
                <span className="directory-label" aria-hidden="true">
                  Scale{' '}
                </span>
                {agent.kind === 'sme' ? agent.scale : '—'}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
