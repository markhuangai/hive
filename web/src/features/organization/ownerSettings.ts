import { createContext } from 'react';
import type { Route } from '../../routing';

export const settingsLabels = {
  providers: 'Providers',
  'mcp-connections': 'MCP connections',
  'environment-secrets': 'Environment secrets',
  'personal-codex-access': 'Personal Codex access',
  'scheduled-tasks': 'Scheduled tasks',
  'remote-runners': 'Remote runners',
  connections: 'Connections',
  'session-secrets': 'Session secrets',
  'organization-keys': 'Organization keys',
} as const;

export type SettingsSection = keyof typeof settingsLabels;

export const settingsGroups = [
  { name: 'Connections', sections: ['providers', 'mcp-connections'] },
  { name: 'Access', sections: ['environment-secrets', 'personal-codex-access'] },
  { name: 'Operations', sections: ['scheduled-tasks', 'remote-runners'] },
] as const satisfies readonly { name: string; sections: readonly SettingsSection[] }[];

export const relaySections = [
  'connections',
  'session-secrets',
  'organization-keys',
  'remote-runners',
] as const satisfies readonly SettingsSection[];
export const portableSections = settingsGroups.flatMap((group) => group.sections);

export const ActiveSettings = createContext<{
  section: SettingsSection;
  navigate: (route: Route) => void;
} | null>(null);
