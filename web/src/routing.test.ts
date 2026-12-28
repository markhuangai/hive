import { describe, expect, it } from 'vitest';
import { formatRoute, parseRoute } from './routing';

describe('routing', () => {
  it('parses board and ticket routes for the owner', () => {
    expect(parseRoute('/', '', false, true)).toEqual({ kind: 'chat', workspace: 'owner' });
    expect(parseRoute('/owner/schedules', '', false, true)).toEqual({
      kind: 'schedules',
      workspace: 'owner',
    });
    expect(parseRoute('/')).toEqual({ kind: 'board', workspace: 'owner' });
    expect(parseRoute('/sample')).toEqual({ kind: 'board', workspace: 'owner' });
    expect(parseRoute('/owner/reviews')).toEqual({ kind: 'reviews', workspace: 'owner' });
    expect(parseRoute('/owner/settings')).toEqual({ kind: 'settings', workspace: 'owner' });
    expect(parseRoute('/owner/reviews/')).toEqual({ kind: 'reviews', workspace: 'owner' });
    expect(parseRoute('/owner/tickets/AR-1')).toEqual({
      kind: 'ticket',
      workspace: 'owner',
      ticketKey: 'AR-1',
    });
    expect(parseRoute('/owner/tickets/NS-2/')).toEqual({
      kind: 'ticket',
      workspace: 'owner',
      ticketKey: 'NS-2',
    });
    expect(parseRoute('/owner/tickets/not-a-key')).toEqual({
      kind: 'ticket',
      workspace: 'owner',
      ticketKey: 'not-a-key',
    });
    expect(parseRoute('/unknown/path')).toEqual({ kind: 'board', workspace: 'owner' });
  });

  it('handles all slashes and a long interior slash run in bounded time', () => {
    const started = performance.now();
    expect(parseRoute('/'.repeat(100_000) + 'x///')).toEqual({ kind: 'board', workspace: 'owner' });
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(parseRoute('/'.repeat(100_000))).toEqual({ kind: 'board', workspace: 'owner' });
    expect(parseRoute('/owner////')).toEqual({ kind: 'board', workspace: 'owner' });
    expect(parseRoute('/owner/tickets/AR-1////')).toEqual({
      kind: 'ticket',
      workspace: 'owner',
      ticketKey: 'AR-1',
    });
    expect(parseRoute('/owner/teams/board-7///')).toEqual({
      kind: 'team',
      workspace: 'owner',
      boardId: 'board-7',
    });
  }, 20_000);

  it('formats routes consistently and round-trips through parseRoute', () => {
    const routes = [
      { kind: 'board', workspace: 'owner' },
      { kind: 'reviews', workspace: 'owner' },
      { kind: 'ticket', workspace: 'owner', ticketKey: 'AR-1' },
      { kind: 'ticket', workspace: 'owner', ticketKey: 'NS-1' },
      { kind: 'teams', workspace: 'owner' },
      { kind: 'team', workspace: 'owner', boardId: 'board-7' },
      { kind: 'agents', workspace: 'owner' },
      { kind: 'agent', workspace: 'owner', agentId: 'agent-42' },
      { kind: 'settings', workspace: 'owner' },
    ] as const;

    expect(routes.map(formatRoute)).toEqual([
      '/owner/tickets',
      '/owner/reviews',
      '/owner/tickets/AR-1',
      '/owner/tickets/NS-1',
      '/owner/teams',
      '/owner/teams/board-7',
      '/owner/agents',
      '/owner/agents/agent-42',
      '/owner/settings',
    ]);
    for (const route of routes) {
      expect(parseRoute(formatRoute(route))).toEqual(route);
    }
  });
});

it('round-trips an exact owner attempt generation and never normalizes malformed targets to a run', () => {
  const path = '/owner/tickets/NS-2';
  const id = '2de216ca-1cc8-4a7f-aecb-a0797935a518';
  const ticket = { kind: 'ticket', workspace: 'owner', ticketKey: 'NS-2' } as const;
  const location = new URL(
    formatRoute({ ...ticket, attempt: { id, generation: 2 } }),
    'https://example.test',
  );
  expect(parseRoute(location.pathname, location.search)).toEqual({
    ...ticket,
    attempt: { id, generation: 2 },
  });
  for (const query of [
    '?attemptId=' + id,
    '?generation=2',
    '?attemptId=nope&generation=2',
    '?attemptId=' + id + '&generation=0',
    '?attemptId=' + id + '&generation=1e9',
    '?attemptId=' + id + '&generation=2&generation=3',
    '?attemptId=' + id + '&generation=9007199254740992',
  ])
    expect(parseRoute(path, query)).toEqual({ ...ticket, attempt: null });
});

it('keeps the room review address reloadable on the existing owner entry', () => {
  const room = { kind: 'rooms', workspace: 'owner' } as const;
  expect(formatRoute(room)).toBe('/?view=rooms');
  expect(parseRoute('/', '?view=rooms')).toEqual({ kind: 'board', workspace: 'owner' });
  expect(parseRoute('/', '?view=rooms', true)).toEqual(room);
});

it('round-trips only available owner sections, keeping the bare Settings fallback', () => {
  for (const portable of [true, false]) {
    const sections = portable
      ? [
          'providers',
          'mcp-connections',
          'environment-secrets',
          'personal-codex-access',
          'scheduled-tasks',
          'remote-runners',
        ]
      : ['connections', 'session-secrets', 'organization-keys', 'remote-runners'];
    const read = (search: string) => parseRoute('/owner/settings/', search, false, portable);
    for (const section of sections) {
      const search = '?section=' + section;
      expect(read(search)).toEqual({ kind: 'settings', workspace: 'owner', section });
      expect(formatRoute(read(search))).toBe('/owner/settings' + search);
    }
    for (const search of [
      '?section=wrong',
      '?section=remote-runners&section=remote-runners',
      portable ? '?section=organization-keys' : '?section=providers',
    ]) {
      expect(read(search)).toEqual(read(''));
    }
  }
});
