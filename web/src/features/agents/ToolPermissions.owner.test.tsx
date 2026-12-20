import { expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-react';
import { z } from 'zod';
import type { Runner } from '../../live/runners';
import { newCompanyId } from '../organization/company';
import { newAgentId } from './agent';
import { TicketPermission, ToolPermissions } from './ToolPermissions';

// Only the policy HTTP boundary is substituted. Consent, revision checks,
// receipt parsing, storage and refresh all use the real controls.
function policyHTTP(snapshot: () => object, nextRevision: () => number) {
  const writes: { operationId: string; body: unknown }[] = [];
  const unexpected: string[] = [];
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation((uri, init) => {
    if (uri === '/api/tool-policy') {
      if (init?.method === 'GET') return Promise.resolve(Response.json(snapshot()));
      if (init?.method === 'POST' && typeof init.body === 'string') {
        const operationId = z.uuid().parse(new Headers(init.headers).get('x-operation-id'));
        writes.push({ operationId, body: JSON.parse(init.body) as unknown });
        return Promise.resolve(Response.json({ operationId, revision: nextRevision() }));
      }
    }
    unexpected.push(typeof uri === 'string' ? uri : 'non-string route');
    return Promise.reject(new Error('Unexpected policy request'));
  });
  return {
    writes,
    unexpected,
    restore() {
      fetch.mockRestore();
    },
  };
}

test('owner consent is specific to the runner, harness and revision; revocation remains available without inventory', async () => {
  const props = { companyId: newCompanyId(), agentId: newAgentId() };
  const first: Runner = {
    id: crypto.randomUUID(),
    name: 'Studio',
    epoch: 1,
    harness: 'claude',
    available: true,
    compatible: true,
    workspace: true,
    shell: true,
    revoked: false,
    capacity: 1,
    occupied: 0,
    quarantined: 0,
  };
  const second: Runner = { ...first, id: crypto.randomUUID(), name: 'Archive', harness: 'codex' };
  const inventory = [
    first,
    second,
    { ...second, id: crypto.randomUUID(), name: 'Offline', available: false },
  ];
  const otherRule = {
    agentId: newAgentId(),
    runnerId: first.id,
    harness: first.harness,
    mode: 'native_networked',
    version: 1,
    approved: true,
  };
  const selectedRule = {
    ...otherRule,
    agentId: props.agentId,
    runnerId: second.id,
    harness: second.harness,
  };
  let revision = 4;
  const http = policyHTTP(
    () => ({
      revision,
      authorizations: revision === 6 ? [otherRule, selectedRule] : [otherRule],
      blockedTickets: ['NS-3'],
    }),
    () => ++revision,
  );
  const view = await render(
    <ToolPermissions {...props} runners={inventory} inventoryFailed={false} />,
  );
  try {
    const region = page.getByRole('region', { name: 'Tool permissions' });
    const runner = region.getByRole('combobox', { name: 'Enrolled runner' });
    const consent = region.getByRole('checkbox', { name: /Allow this agent to run commands/u });
    const authorize = region.getByRole('button', { name: 'Authorize native runtime' });
    const approvals = region.getByRole('list', { name: 'Approved native runtimes' });
    await expect.element(runner).toBeEnabled();
    await expect.element(approvals).not.toBeInTheDocument();
    await expect.element(region.getByRole('option', { name: /Offline/u })).not.toBeInTheDocument();
    await runner.selectOptions(first.id);
    await expect.element(authorize).toBeDisabled();
    await consent.click();
    await expect.element(authorize).toBeEnabled();
    await runner.selectOptions(second.id);
    await expect.element(consent).not.toBeChecked();
    await expect.element(authorize).toBeDisabled();
    await consent.click();
    await expect.element(authorize).toBeEnabled();
    revision = 5;
    await region.getByRole('button', { name: 'Refresh permissions' }).click();
    await expect.element(consent).not.toBeChecked();
    await expect.element(authorize).toBeDisabled();
    expect(http.writes).toHaveLength(0);

    await consent.click();
    await authorize.click();
    await expect.element(approvals).toMatchTextContent('Archive · Codex');
    await expect.element(approvals).toMatchTextContent(second.id);
    await expect.element(approvals).not.toMatchTextContent(first.id);
    await expect.element(runner).toHaveValue('');
    await expect.element(consent).not.toBeInTheDocument();
    expect(http.writes.map((entry) => entry.body)).toEqual([
      {
        kind: 'approveRuntime',
        agentId: props.agentId,
        runnerId: second.id,
        harness: 'codex',
        mode: 'native_networked',
        expectedRevision: 5,
        operationId: http.writes[0]?.operationId,
      },
    ]);

    await view.rerender(<ToolPermissions {...props} runners={undefined} inventoryFailed />);
    await expect
      .element(region.getByRole('alert'))
      .toHaveTextContent('Hive could not load enrolled runners.');
    await expect.element(approvals).toMatchTextContent('Enrolled runner · Codex');
    await expect.element(approvals).toMatchTextContent(second.id);
    await approvals.getByRole('button', { name: 'Revoke native runtime' }).click();
    await expect.element(region.getByText('Confirmed revision 7.')).toBeVisible();
    await expect.element(approvals).not.toBeInTheDocument();
    await view.rerender(<ToolPermissions {...props} runners={inventory} inventoryFailed={false} />);
    await runner.selectOptions(second.id);
    await expect.element(authorize).toBeDisabled();
    expect(http.writes).toHaveLength(2);
    expect(http.writes[1]?.body).toEqual({
      kind: 'revokeRuntime',
      agentId: props.agentId,
      runnerId: second.id,
      expectedRevision: 6,
      operationId: http.writes[1]?.operationId,
    });
    expect(http.writes[1]?.operationId).not.toBe(http.writes[0]?.operationId);
    expect(http.unexpected).toEqual([]);
  } finally {
    await view.unmount();
    http.restore();
  }
});

test('blocking native execution changes only the selected ticket and never grants a runtime', async () => {
  let revision = 8;
  const http = policyHTTP(
    () => ({
      revision,
      authorizations: [],
      blockedTickets: revision === 8 ? ['NS-2'] : ['NS-2', 'NS-1'],
    }),
    () => ++revision,
  );
  const view = await render(<TicketPermission companyId={newCompanyId()} ticketKey="NS-1" />);
  try {
    const region = page.getByRole('region', { name: 'Ticket permissions' });
    await region.getByRole('button', { name: 'Block native execution on this ticket' }).click();
    await expect
      .element(region.getByRole('button', { name: 'Remove ticket restriction' }))
      .toBeEnabled();
    await expect
      .element(region)
      .toMatchTextContent('Removing the restriction does not approve a runner or an agent.');
    expect(http.writes.map((entry) => entry.body)).toEqual([
      {
        kind: 'setTicketBlock',
        ticketKey: 'NS-1',
        blocked: true,
        expectedRevision: 8,
        operationId: http.writes[0]?.operationId,
      },
    ]);
    expect(http.unexpected).toEqual([]);
  } finally {
    await view.unmount();
    http.restore();
  }
});
