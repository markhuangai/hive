import { describe, expect, it } from 'vitest';
import { newAgentId } from '../agents/agent';
import { deriveTicketPrefix, newBoardId } from '../tickets/board';
import { newCompanyId } from './company';
import { OrganizationSchema, validateOrganization, type Organization } from './reporting';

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
    const { org, issued } = company();
    const prefix = deriveTicketPrefix('Finance');
    org.prefixes.push({ ...issued, prefix, boardId: newBoardId() });
    expect(validateOrganization(org)).toBeNull();
    expect(OrganizationSchema.parse(org).prefixes).toEqual(org.prefixes);
    expect(
      OrganizationSchema.safeParse({ ...org, prefixes: [...org.prefixes, issued] }).success,
    ).toBe(false);
  });
});

it('rejects a stored reporting cycle before rendering a live snapshot', () => {
  const { org, root, board, issued } = company();
  const child = { ...root, id: newAgentId(), managerId: root.id };
  child.managerId = child.id;
  const finance = {
    ...board,
    id: newBoardId(),
    ownerAgentId: child.id,
    prefix: deriveTicketPrefix('Finance'),
  };
  const data = {
    ...org,
    agents: [root, child],
    boards: [board, finance],
    prefixes: [issued, { ...issued, boardId: finance.id, prefix: finance.prefix }],
  };
  expect(OrganizationSchema.safeParse(data).success).toBe(false);
  child.managerId = root.id;
  expect(OrganizationSchema.safeParse(data).success).toBe(true);
});
