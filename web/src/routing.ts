import {
  portableSections,
  relaySections,
  type SettingsSection,
} from './features/organization/ownerSettings';
import { z } from 'zod';

export type WorkspaceKind = 'owner';
const AttemptTargetSchema = z.object({ id: z.uuid(), generation: z.int().positive() });
export type AttemptTarget = z.infer<typeof AttemptTargetSchema>;

function attemptTarget(search: string) {
  const params = new URLSearchParams(search);
  const ids = params.getAll('attemptId'),
    generations = params.getAll('generation');
  if (ids.length === 0 && generations.length === 0) return undefined;
  const [raw] = generations;
  if (ids.length !== 1 || generations.length !== 1 || !raw || !/^[1-9][0-9]*$/u.test(raw))
    return null;
  const parsed = AttemptTargetSchema.safeParse({ id: ids[0], generation: Number(raw) });
  return parsed.success ? parsed.data : null;
}

export type Route =
  | { kind: 'chat'; workspace: WorkspaceKind }
  | { kind: 'schedules'; workspace: WorkspaceKind }
  | { kind: 'board'; workspace: WorkspaceKind; agentId?: string }
  | { kind: 'rooms'; workspace: WorkspaceKind }
  | { kind: 'reviews'; workspace: WorkspaceKind }
  | { kind: 'settings'; workspace: WorkspaceKind; section?: SettingsSection }
  | { kind: 'teams'; workspace: WorkspaceKind }
  | { kind: 'team'; workspace: WorkspaceKind; boardId: string }
  | { kind: 'agents'; workspace: WorkspaceKind }
  | { kind: 'agent'; workspace: WorkspaceKind; agentId: string }
  | { kind: 'ticket'; workspace: WorkspaceKind; ticketKey: string; attempt?: AttemptTarget | null };

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function parseRoute(
  pathname: string,
  search = '',
  roomsEnabled = false,
  hostedRoot = false,
): Route {
  let end = pathname.length;
  while (end > 0 && pathname[end - 1] === '/') end -= 1;
  const normalized = pathname.slice(0, end) || '/';
  if (normalized === '/owner/settings') {
    const values = new URLSearchParams(search).getAll('section');
    const sections = hostedRoot ? portableSections : relaySections;
    const section = values.length === 1 ? sections.find((item) => item === values[0]) : undefined;
    return { kind: 'settings', workspace: 'owner', ...(section ? { section } : {}) };
  }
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
    const attempt = attemptTarget(search);
    return {
      kind: 'ticket',
      workspace,
      ticketKey: decodeSegment(rawKey),
      ...(attempt === undefined ? {} : { attempt }),
    };
  }
  if (roomsEnabled && normalized === '/' && new URLSearchParams(search).get('view') === 'rooms')
    return { kind: 'rooms', workspace: 'owner' };
  if (hostedRoot && normalized === '/owner/schedules')
    return { kind: 'schedules', workspace: 'owner' };
  if (hostedRoot && normalized === '/' && !new URLSearchParams(search).has('agentId'))
    return { kind: 'chat', workspace: 'owner' };
  const agentId = normalized === '/' ? new URLSearchParams(search).get('agentId') : null;
  return { kind: 'board', workspace: 'owner', ...(agentId ? { agentId } : {}) };
}

export function formatRoute(route: Route): string {
  if (route.kind === 'chat') return '/';
  if (route.kind === 'schedules') return '/owner/schedules';
  if (route.kind === 'rooms') return '/?view=rooms';
  if (route.kind === 'board') {
    return route.agentId ? '/?agentId=' + encodeURIComponent(route.agentId) : '/owner/tickets';
  }
  if (route.kind === 'reviews') return `/${route.workspace}/reviews`;
  if (route.kind === 'settings')
    return '/owner/settings' + (route.section ? '?section=' + route.section : '');
  if (route.kind === 'agents' || route.kind === 'teams') return `/${route.workspace}/${route.kind}`;
  if (route.kind === 'team')
    return `/${route.workspace}/teams/${encodeURIComponent(route.boardId)}`;
  if (route.kind === 'agent')
    return `/${route.workspace}/agents/${encodeURIComponent(route.agentId)}`;
  const ticket = `/${route.workspace}/tickets/${encodeURIComponent(route.ticketKey)}`;
  if (route.attempt === null) return ticket + '?attemptId=invalid';
  if (!route.attempt) return ticket;
  return (
    ticket +
    '?' +
    new URLSearchParams({
      attemptId: route.attempt.id,
      generation: String(route.attempt.generation),
    }).toString()
  );
}
