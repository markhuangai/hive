import { useState } from 'react';
import { settingsGroups } from '../features/organization/ownerSettings';
import type { Route } from '../routing';

type Branch = 'Settings' | (typeof settingsGroups)[number]['name'];

export type SettingsMenu = ReturnType<typeof useSettingsMenu>;

export function useSettingsMenu(route: Route, portable: boolean) {
  const active =
    route.kind === 'settings' ? (route.section ?? (portable ? 'providers' : 'connections')) : null;
  const group = portable
    ? settingsGroups.find((g) => g.sections.some((s) => s === active))?.name
    : undefined;
  function reveal(previous: Set<Branch>) {
    const open = new Set(previous);
    if (active) open.add('Settings');
    if (group) open.add(group);
    return { route, open };
  }
  const [menu, setMenu] = useState(() => reveal(new Set()));
  // Only a navigation reveals the path. Polls must respect a manual collapse.
  if (menu.route !== route) setMenu(reveal(menu.open));
  function toggle(branch: Branch) {
    const open = new Set(menu.open);
    if (open.has(branch)) open.delete(branch);
    else open.add(branch);
    setMenu({ route, open });
  }
  return { active, group, open: menu.open, toggle };
}
