import type { Agent } from '../agents/agent';
import type { Actor } from './ticket';

interface ActorSwitcherProps {
  rootAgent: Agent;
  activeActor: Actor;
  onChange: (actor: Actor) => void;
}

export function ActorSwitcher({ rootAgent, activeActor, onChange }: ActorSwitcherProps) {
  return (
    <fieldset className="actor-switcher">
      <legend>Acting as</legend>
      <div className="actor-options" data-actor={activeActor.kind}>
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
        <label className={activeActor.kind === 'agent' ? 'actor-option active' : 'actor-option'}>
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
    </fieldset>
  );
}
