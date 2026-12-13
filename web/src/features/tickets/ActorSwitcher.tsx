import type { Organization } from '../organization/reporting';
import type { Agent } from '../agents/agent';
import type { Actor } from './ticket';

interface ActorSwitcherProps {
  rootAgent: Agent;
  organization: Organization;
  activeActor: Actor;
  onChange: (actor: Actor) => void;
}

export function ActorSwitcher({
  rootAgent,
  activeActor,
  onChange,
  organization,
}: ActorSwitcherProps) {
  const teams = organization.boards.filter((board) => board.ownerAgentId !== rootAgent.id);
  const smes = organization.agents.filter((agent) => agent.kind === 'sme');
  const teamActor =
    activeActor.kind === 'agent' && activeActor.agentId !== rootAgent.id
      ? activeActor.agentId
      : null;
  return (
    <fieldset className="actor-switcher">
      <legend>Acting as</legend>
      <div className="actor-options" data-actor={teamActor ? 'team' : activeActor.kind}>
        <span className="actor-thumb" aria-hidden="true" />
        <label className={activeActor.kind === 'owner' ? 'actor-option active' : 'actor-option'}>
          <input
            type="radio"
            name="workspace-actor"
            value="owner"
            checked={activeActor.kind === 'owner'}
            onChange={() => {
              onChange({ kind: 'owner' });
            }}
          />
          <span>Owner</span>
        </label>
        <label
          className={
            activeActor.kind === 'agent' && !teamActor ? 'actor-option active' : 'actor-option'
          }
        >
          <input
            type="radio"
            name="workspace-actor"
            value={rootAgent.id}
            checked={activeActor.kind === 'agent' && activeActor.agentId === rootAgent.id}
            onChange={() => {
              onChange({ kind: 'agent', agentId: rootAgent.id });
            }}
          />
          <span>{rootAgent.name} (Root manager)</span>
        </label>
      </div>
      {teams.length > 0 && (
        <select
          className="manager-select"
          aria-label="Team manager"
          value={teams.some((board) => board.ownerAgentId === teamActor) ? (teamActor ?? '') : ''}
          onChange={(event) => {
            const board = teams.find((item) => item.ownerAgentId === event.target.value);
            if (board) onChange({ kind: 'agent', agentId: board.ownerAgentId });
          }}
        >
          <option value="" disabled>
            Team manager
          </option>
          {teams.map((board) => (
            <option key={board.id} value={board.ownerAgentId}>
              {organization.agents.find((a) => a.id === board.ownerAgentId)?.name} ·{' '}
              {board.teamName}
            </option>
          ))}
        </select>
      )}
      {smes.length > 0 && (
        <select
          className="manager-select"
          aria-label="Subject-matter expert"
          value={smes.some((agent) => agent.id === teamActor) ? (teamActor ?? '') : ''}
          onChange={(event) => {
            const agent = smes.find((item) => item.id === event.target.value);
            if (agent) onChange({ kind: 'agent', agentId: agent.id });
          }}
        >
          <option value="" disabled>
            Subject-matter expert
          </option>
          {smes.map((agent) => (
            <option key={agent.id} value={agent.id}>
              {agent.name} ·{' '}
              {
                organization.boards.find((board) => board.ownerAgentId === agent.managerId)
                  ?.teamName
              }
            </option>
          ))}
        </select>
      )}
    </fieldset>
  );
}
