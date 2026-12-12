import { describe, expect, it } from 'vitest';
import { newAgentId } from '../agents/agent';
import { deriveTicketPrefix, newBoardId } from '../tickets/board';
import { newCompanyId } from './company';
import { applyOrganizationChange, validateOrganization, type Organization } from './reporting';

function company() {
  const companyId = newCompanyId();
  const rootAgentId = newAgentId();
  const boardId = newBoardId();
  const createdAt = new Date().toISOString();
  const prefix = deriveTicketPrefix('Atlas');
  const root = {
    kind: 'manager' as const,
    id: rootAgentId,
    companyId,
    managerId: null,
    name: 'Rowan',
    role: '',
    responsibilities: '',
    createdAt,
  };
  const board = {
    id: boardId,
    companyId,
    ownerAgentId: rootAgentId,
    teamName: 'Atlas',
    prefix,
    createdAt,
  };
  const issued = { boardId, prefix, issuedAt: createdAt };
  const org: Organization = {
    companyId,
    rootAgentId,
    boardId,
    orgRevision: 0,
    agents: [root],
    boards: [board],
    prefixes: [issued],
  };
  return { org, root, board, issued };
}

describe('reporting rules', () => {
  it('rejects a missing manager board, a second board, a board for an SME and a mismatched reservation', () => {
    const { org, root, board, issued } = company();
    const child = { ...root, id: newAgentId(), managerId: root.id };
    const second = { ...board, id: newBoardId(), prefix: deriveTicketPrefix('Finance') };
    const extra = {
      ...org,
      boards: [board, second],
      prefixes: [issued, { ...issued, boardId: second.id, prefix: second.prefix }],
    };
    expect(validateOrganization({ ...org, agents: [root, child] })).toMatchObject({
      reason: 'invalid-board',
    });
    for (const boards of [extra.boards, [second, board]]) {
      expect(validateOrganization({ ...extra, boards })).toMatchObject({ status: 'rejected' });
    }
    expect(
      validateOrganization({
        ...extra,
        agents: [root, { ...child, kind: 'sme', scale: 1 }],
        boards: [board, { ...second, ownerAgentId: child.id }],
      }),
    ).toMatchObject({ reason: 'invalid-board' });
    expect(
      validateOrganization({ ...org, prefixes: [{ ...issued, boardId: newBoardId() }] }),
    ).toMatchObject({ reason: 'invalid-board' });
  });

  it('preserves historical prefixes even when no current board uses them', () => {
    const { org, root, issued } = company();
    const prefix = deriveTicketPrefix('Finance');
    org.prefixes.push({ ...issued, prefix, boardId: newBoardId() });
    expect(validateOrganization(org)).toBeNull();
    expect(
      applyOrganizationChange(org, {
        actor: { kind: 'owner' },
        expectedRevision: 0,
        change: {
          kind: 'team',
          agentId: newAgentId(),
          managerId: root.id,
          teamName: 'Finance',
          prefix,
          name: 'Maya',
          role: 'Lead',
          responsibilities: 'Reporting',
        },
      }),
    ).toEqual({ status: 'rejected', reason: 'prefix-taken' });
  });
});
