import { describe, expect, it } from 'vitest';
import { formatRoute, parseRoute } from './routing';

describe('routing', () => {
  it('parses board and ticket routes for owner and sample workspaces', () => {
    expect(parseRoute('/')).toEqual({ kind: 'board', workspace: 'owner' });
    expect(parseRoute('/sample')).toEqual({ kind: 'board', workspace: 'sample' });
    expect(parseRoute('/sample/')).toEqual({ kind: 'board', workspace: 'sample' });
    expect(parseRoute('/owner/reviews')).toEqual({ kind: 'reviews', workspace: 'owner' });
    expect(parseRoute('/sample/reviews/')).toEqual({ kind: 'reviews', workspace: 'sample' });
    expect(parseRoute('/owner/tickets/AR-1')).toEqual({
      kind: 'ticket',
      workspace: 'owner',
      ticketKey: 'AR-1',
    });
    expect(parseRoute('/sample/tickets/NS-2/')).toEqual({
      kind: 'ticket',
      workspace: 'sample',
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
    expect(parseRoute('/sample////')).toEqual({ kind: 'board', workspace: 'sample' });
    expect(parseRoute('/owner/tickets/AR-1////')).toEqual({
      kind: 'ticket',
      workspace: 'owner',
      ticketKey: 'AR-1',
    });
    expect(parseRoute('/sample/teams/board-7///')).toEqual({
      kind: 'team',
      workspace: 'sample',
      boardId: 'board-7',
    });
  }, 20_000);

  it('formats routes consistently and round-trips through parseRoute', () => {
    const routes = [
      { kind: 'board', workspace: 'owner' },
      { kind: 'board', workspace: 'sample' },
      { kind: 'reviews', workspace: 'owner' },
      { kind: 'reviews', workspace: 'sample' },
      { kind: 'ticket', workspace: 'owner', ticketKey: 'AR-1' },
      { kind: 'ticket', workspace: 'sample', ticketKey: 'NS-1' },
      { kind: 'teams', workspace: 'owner' },
      { kind: 'team', workspace: 'sample', boardId: 'board-7' },
      { kind: 'agents', workspace: 'sample' },
      { kind: 'agent', workspace: 'owner', agentId: 'agent-42' },
    ] as const;

    expect(formatRoute(routes[0])).toBe('/');
    expect(formatRoute(routes[1])).toBe('/sample');
    expect(formatRoute(routes[2])).toBe('/owner/reviews');
    expect(formatRoute(routes[3])).toBe('/sample/reviews');
    expect(formatRoute(routes[4])).toBe('/owner/tickets/AR-1');
    expect(formatRoute(routes[5])).toBe('/sample/tickets/NS-1');

    expect(formatRoute(routes[6])).toBe('/owner/teams');
    expect(formatRoute(routes[7])).toBe('/sample/teams/board-7');
    expect(formatRoute(routes[8])).toBe('/sample/agents');
    expect(formatRoute(routes[9])).toBe('/owner/agents/agent-42');
    for (const route of routes) {
      expect(parseRoute(formatRoute(route))).toEqual(route);
    }
  });
});
