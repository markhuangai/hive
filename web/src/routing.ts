export type WorkspaceKind = 'owner';

export type Route =
  | { kind: 'board'; workspace: WorkspaceKind }
  | { kind: 'reviews'; workspace: WorkspaceKind }
  | { kind: 'settings'; workspace: WorkspaceKind }
  | { kind: 'teams'; workspace: WorkspaceKind }
  | { kind: 'team'; workspace: WorkspaceKind; boardId: string }
  | { kind: 'agents'; workspace: WorkspaceKind }
  | { kind: 'agent'; workspace: WorkspaceKind; agentId: string }
  | { kind: 'ticket'; workspace: WorkspaceKind; ticketKey: string };

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function parseRoute(pathname: string): Route {
  let end = pathname.length;
  while (end > 0 && pathname[end - 1] === '/') end -= 1;
  const normalized = pathname.slice(0, end) || '/';
  if (normalized === '/owner/settings') return { kind: 'settings', workspace: 'owner' };
  const reviews = /^\/owner\/reviews$/.exec(normalized);
  if (reviews) {
    return { kind: 'reviews', workspace: 'owner' };
  }
  const organization = /^\/owner\/(teams|agents)(?:\/([^/]+))?$/.exec(normalized);
  if (organization) {
    const workspace = 'owner';
    const id = organization[2];
    if (organization[1] === 'teams')
      return id
        ? { kind: 'team', workspace, boardId: decodeSegment(id) }
        : { kind: 'teams', workspace };
    return id
      ? { kind: 'agent', workspace, agentId: decodeSegment(id) }
      : { kind: 'agents', workspace };
  }
  const ticketMatch = /^\/owner\/tickets\/([^/]+)$/.exec(normalized);
  if (ticketMatch !== null) {
    const workspace = 'owner';
    const rawKey = ticketMatch[1] ?? '';
    return { kind: 'ticket', workspace, ticketKey: decodeSegment(rawKey) };
  }
  return { kind: 'board', workspace: 'owner' };
}

export function formatRoute(route: Route): string {
  if (route.kind === 'board') {
    return '/';
  }
  if (route.kind === 'reviews') return `/${route.workspace}/reviews`;
  if (route.kind === 'settings' || route.kind === 'agents' || route.kind === 'teams')
    return `/${route.workspace}/${route.kind}`;
  if (route.kind === 'team')
    return `/${route.workspace}/teams/${encodeURIComponent(route.boardId)}`;
  if (route.kind === 'agent')
    return `/${route.workspace}/agents/${encodeURIComponent(route.agentId)}`;
  return `/${route.workspace}/tickets/${encodeURIComponent(route.ticketKey)}`;
}
