import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { parseRoute } from './routing';
import './styles.css';
import type { WorkspaceKind } from './workspace/database';
import { openWorkspaceStore, type OpenResult } from './workspace/store';

const container = document.getElementById('root');
if (!container) {
  throw new Error('Missing #root element');
}

const openedWorkspaces = new Map<WorkspaceKind, Promise<OpenResult>>();

function openWorkspace(kind: WorkspaceKind): Promise<OpenResult> {
  let opened = openedWorkspaces.get(kind);
  if (!opened) {
    opened = openWorkspaceStore(kind);
    openedWorkspaces.set(kind, opened);
  }
  return opened;
}

void openWorkspace(parseRoute(window.location.pathname).workspace);

createRoot(container).render(
  <StrictMode>
    <App openWorkspace={openWorkspace} />
  </StrictMode>,
);
