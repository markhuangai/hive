import { useId } from 'react';
import { WorkspaceLink } from '../features/organization/WorkspaceLink';
import {
  settingsGroups,
  settingsLabels,
  relaySections,
  type SettingsSection,
} from '../features/organization/ownerSettings';
import type { Route } from '../routing';
import type { SettingsMenu } from './settingsMenu';

function Arrow() {
  return (
    <svg
      aria-hidden="true"
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
    >
      <path d="m9 6 6 6-6 6" />
    </svg>
  );
}

export function SettingsNavigation({
  route,
  navigate,
  portable,
  menu,
  icon,
}: {
  route: Route;
  navigate: (route: Route) => void;
  portable: boolean;
  menu: SettingsMenu;
  icon: string;
}) {
  const id = useId();
  const selected = route.kind === 'settings';
  const current = selected && route.section;
  const { open, toggle, active, group } = menu;
  const expanded = open.has('Settings');
  const showChild = expanded && (!group || open.has(group));
  function link(section: SettingsSection) {
    return (
      <WorkspaceLink
        key={section}
        to={{ kind: 'settings', workspace: 'owner', section }}
        navigate={navigate}
        className={'nav-item settings-link' + (section === active ? ' is-active' : '')}
        current={showChild && section === current}
      >
        {settingsLabels[section]}
      </WorkspaceLink>
    );
  }
  return (
    <div className="settings-nav">
      <div className={'settings-entry' + (selected ? ' is-active' : '')}>
        <WorkspaceLink
          to={{ kind: 'settings', workspace: 'owner' }}
          navigate={navigate}
          current={selected && (!current || !showChild)}
          className={selected && !showChild ? 'nav-item is-active' : 'nav-item'}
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
            <path d={icon} />
          </svg>
          Settings
        </WorkspaceLink>
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={id}
          aria-label="Settings sections"
          onClick={() => {
            toggle('Settings');
          }}
        >
          <Arrow />
        </button>
      </div>
      <div id={id} hidden={!expanded} className="settings-children">
        {portable ? (
          settingsGroups.map(({ name, sections }) => {
            const shown = open.has(name);
            return (
              <div key={name}>
                <button
                  type="button"
                  className="settings-group"
                  aria-controls={id + name}
                  aria-expanded={shown}
                  onClick={() => {
                    toggle(name);
                  }}
                >
                  <Arrow />
                  {name}
                </button>
                <div id={id + name} className="settings-links" hidden={!shown}>
                  {sections.map(link)}
                </div>
              </div>
            );
          })
        ) : (
          <div className="settings-links">{relaySections.map(link)}</div>
        )}
      </div>
    </div>
  );
}
