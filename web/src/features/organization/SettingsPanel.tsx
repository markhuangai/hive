import { useContext, type ReactNode } from 'react';
import { WorkspaceLink } from './WorkspaceLink';
import { ActiveSettings, settingsLabels, type SettingsSection } from './ownerSettings';

export function ReturnToSection({ section }: { section: SettingsSection }) {
  const active = useContext(ActiveSettings);
  if (!active || active.section === section) return null;
  return (
    <WorkspaceLink
      to={{ kind: 'settings', workspace: 'owner', section }}
      navigate={active.navigate}
    >
      Return to {settingsLabels[section]}
    </WorkspaceLink>
  );
}

// Switching sections must not unmount a draft, an OAuth listener or a pending save.
export function SettingsPanel({
  section,
  savingSection,
  children,
}: {
  section: SettingsSection;
  savingSection?: SettingsSection | null;
  children: ReactNode;
}) {
  const active = useContext(ActiveSettings);
  if (!active) return children;
  const hidden = active.section !== section;
  return (
    <>
      <div className="owner-panel" hidden={hidden}>
        {children}
      </div>
      {/* ControlFeedback already links to this editor during a save. */}
      {hidden && savingSection !== section && (
        <p className="panel-attention" role="status">
          <span className="progress-label">Work in progress. </span>
          <ReturnToSection section={section} />
        </p>
      )}
    </>
  );
}
