import { describe, expect, it } from 'vitest';
import { formatRoute, parseRoute } from './routing';

describe('routing', () => {
  it('parses board and ticket routes for owner and sample workspaces', () => {
    expect(parseRoute('/')).toEqual({ kind: 'board', workspace: 'owner' });
    expect(parseRoute('/sample')).toEqual({ kind: 'board', workspace: 'sample' });
    expect(parseRoute('/sample/')).toEqual({ kind: 'board', workspace: 'sample' });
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

  it('formats routes consistently and round-trips through parseRoute', () => {
    const routes = [
      { kind: 'board', workspace: 'owner' },
      { kind: 'board', workspace: 'sample' },
      { kind: 'ticket', workspace: 'owner', ticketKey: 'AR-1' },
      { kind: 'ticket', workspace: 'sample', ticketKey: 'NS-1' },
    ] as const;

    expect(formatRoute(routes[0])).toBe('/');
    expect(formatRoute(routes[1])).toBe('/sample');
    expect(formatRoute(routes[2])).toBe('/owner/tickets/AR-1');
    expect(formatRoute(routes[3])).toBe('/sample/tickets/NS-1');

    for (const route of routes) {
      expect(parseRoute(formatRoute(route))).toEqual(route);
    }
  });
});
