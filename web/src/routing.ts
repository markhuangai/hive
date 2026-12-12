import type { WorkspaceKind } from './workspace/database';

export type Route =
  | { kind: 'board'; workspace: WorkspaceKind }
  | { kind: 'ticket'; workspace: WorkspaceKind; ticketKey: string };

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function parseRoute(pathname: string): Route {
  const normalized = pathname.replace(/\/+$/, '') || '/';
  if (normalized === '/sample') {
    return { kind: 'board', workspace: 'sample' };
  }
  const ticketMatch = /^\/(owner|sample)\/tickets\/([^/]+)$/.exec(normalized);
  if (ticketMatch !== null) {
    const workspace = ticketMatch[1] === 'sample' ? 'sample' : 'owner';
    const rawKey = ticketMatch[2] ?? '';
    return { kind: 'ticket', workspace, ticketKey: decodeSegment(rawKey) };
  }
  return { kind: 'board', workspace: 'owner' };
}

export function formatRoute(route: Route): string {
  if (route.kind === 'board') {
    return route.workspace === 'sample' ? '/sample' : '/';
  }
  return `/${route.workspace}/tickets/${encodeURIComponent(route.ticketKey)}`;
}
