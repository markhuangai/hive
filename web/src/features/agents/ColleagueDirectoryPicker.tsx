import { useState } from 'react';
import type { Agent, AgentId } from './agent';
import type { Organization } from '../organization/reporting';
import { resolveQuestionRoute, type QuestionRouteResolution } from '../tickets/ticket';

interface ColleagueDirectoryPickerProps {
  organization: Organization;
  requesterAgentId: AgentId;
  selectedAgentId: AgentId | null;
  idPrefix: string;
  onSelect: (
    agentId: AgentId,
    route: Extract<QuestionRouteResolution, { supported: true }>,
  ) => void;
}

function teamNameForAgent(organization: Organization, agent: Agent): string {
  const managerId = agent.kind === 'manager' ? agent.id : agent.managerId;
  return organization.boards.find((b) => b.ownerAgentId === managerId)?.teamName ?? 'Company';
}

export function ColleagueDirectoryPicker({
  organization,
  requesterAgentId,
  selectedAgentId,
  idPrefix,
  onSelect,
}: ColleagueDirectoryPickerProps) {
  const [query, setQuery] = useState('');
  const trimmed = query.trim().toLowerCase();

  // Deduplicate by agent.id so a scaled SME appears exactly once.
  const seen = new Set<AgentId>();
  const colleagues: Agent[] = [];
  for (const agent of organization.agents.toSorted((a, b) => a.name.localeCompare(b.name))) {
    if (agent.id === requesterAgentId || seen.has(agent.id)) continue;
    seen.add(agent.id);
    if (trimmed) {
      const team = teamNameForAgent(organization, agent).toLowerCase();
      const haystack =
        `${agent.name} ${agent.role} ${agent.responsibilities} ${team}`.toLowerCase();
      if (!haystack.includes(trimmed)) continue;
    }
    colleagues.push(agent);
  }

  return (
    <div className="colleague-picker">
      <div className="field">
        <label htmlFor={`${idPrefix}-colleague-search`}>Search colleagues</label>
        <input
          id={`${idPrefix}-colleague-search`}
          type="search"
          value={query}
          placeholder="Search by name, team, or responsibility…"
          onChange={(event) => {
            setQuery(event.target.value);
          }}
        />
      </div>

      {colleagues.length === 0 ? (
        <p className="muted-note">No matching colleagues found.</p>
      ) : (
        <ul className="directory-results" role="listbox" aria-label="Colleague directory results">
          {colleagues.map((agent) => {
            const route = resolveQuestionRoute(organization, requesterAgentId, agent.id);
            const team = teamNameForAgent(organization, agent);
            const routeLabel = route.supported
              ? route.mode === 'request-via-manager'
                ? `Routed via ${route.routingManager.name} → ${route.receivingManager.name}`
                : route.routeKind === 'to-own-manager'
                  ? 'Direct to your manager'
                  : `Direct to ${route.receivingManager.name} (${team})`
              : 'Unavailable (not own manager or sibling team)';
            const isSelected = selectedAgentId === agent.id;
            return (
              <li
                key={agent.id}
                className={
                  route.supported
                    ? isSelected
                      ? 'directory-result-item is-selected'
                      : 'directory-result-item'
                    : 'directory-result-item is-unavailable'
                }
              >
                <button
                  type="button"
                  role="option"
                  className="directory-option-btn"
                  aria-selected={isSelected}
                  disabled={!route.supported}
                  onClick={() => {
                    if (route.supported) onSelect(agent.id, route);
                  }}
                >
                  <span>
                    <strong>{agent.name}</strong> · {team}
                    {agent.kind === 'sme' ? ` · Scale ${String(agent.scale)}` : ''}
                    {agent.responsibilities ? ` · ${agent.responsibilities}` : ''}
                  </span>
                  <span className="chip">{routeLabel}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
