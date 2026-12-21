import { afterEach, expect, it, vi } from 'vitest';
import { newAgentId } from '../features/agents/agent';
import { ModeWrite, StartInput, selectStart, writeStartMode } from './start';
import { canApproveRunner, runnerDescription, RunnerInventorySchema, type Runner } from './runners';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function transport() {
  vi.stubGlobal('window', { sessionStorage: { getItem: () => null } });
  return vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected request'));
}

it('keeps Manual changes on the original agent, operation and expected revision', async () => {
  const send = transport();
  const agentId = newAgentId();
  const input = ModeWrite.parse({
    mode: 'manual',
    operationId: crypto.randomUUID(),
    expectedRevision: 2,
  });
  send.mockResolvedValueOnce(Response.json({ code: 'stale-revision' }, { status: 409 }));
  await expect(writeStartMode(agentId, input)).rejects.toMatchObject({
    code: 'stale-revision',
    unconfirmed: false,
  });
  expect(send).toHaveBeenCalledTimes(1);
  const [path, init] = send.mock.calls[0] ?? [];
  expect(path).toBe('/api/agents/' + agentId + '/start-mode');
  expect(init?.body).toBe(JSON.stringify(input));
  expect(new Headers(init?.headers).get('x-operation-id')).toBe(input.operationId);

  // An unrelated or malformed owner receipt cannot confirm the requested edit.
  send.mockResolvedValueOnce(Response.json({ ...input, agentId, revision: 2 }));
  await expect(writeStartMode(agentId, input)).rejects.toMatchObject({
    code: 'invalid-response',
    unconfirmed: true,
  });
  expect(send).toHaveBeenCalledTimes(2);
});

it('rejects a recovered Start envelope for another agent without transmitting it', async () => {
  const send = transport();
  const agentId = newAgentId();
  const input = StartInput.parse({
    ticketKey: 'NS-1',
    actionKind: 'assignment',
    actionId: 'action-fixture',
    agentId,
    occurrence: '9'.repeat(32),
    operationId: crypto.randomUUID(),
    expectedModeRevision: 2,
    expectedClaimId: 'activity-fixture',
    expectedGeneration: 4,
  });
  await expect(selectStart('/api/tickets/work/' + newAgentId(), input)).rejects.toMatchObject({
    code: 'invalid-input',
    unconfirmed: false,
  });
  expect(send).not.toHaveBeenCalled();
  send.mockResolvedValueOnce(
    Response.json({
      operationId: input.operationId,
      actionId: input.actionId,
      occurrence: 'a'.repeat(32),
      selected: true,
    }),
  );
  await expect(selectStart('/api/tickets/work/' + agentId, input)).rejects.toMatchObject({
    code: 'invalid-response',
    unconfirmed: true,
  });
  const [path, init] = send.mock.calls[0] ?? [];
  const { ticketKey, ...body } = input;
  expect(path).toBe('/api/tickets/' + ticketKey + '/start');
  expect(init?.body).toBe(JSON.stringify(body));
  expect(new Headers(init?.headers).get('x-operation-id')).toBe(input.operationId);
});

it('uses reserved-aware protocol availability, not apparently idle worker rows', () => {
  const idleHeartbeat: Runner = {
    id: crypto.randomUUID(),
    name: 'Workshop',
    epoch: 1,
    harness: 'claude',
    available: true,
    revoked: false,
    compatible: true,
    capacity: 2,
    occupied: 0,
    quarantined: 0,
    shell: true,
    workspace: true,
  };
  const inventory = RunnerInventorySchema.parse({
    runners: [idleHeartbeat],
    protocolAvailability: { messages: 'busy', responses: 'incompatible' },
  });
  expect(runnerDescription('claude', inventory.protocolAvailability, false)).toContain('busy');
  expect(runnerDescription('codex', inventory.protocolAvailability, false)).toContain(
    'No compatible runner',
  );
  expect(runnerDescription('claude', undefined, false)).toContain('not known');
  expect(
    runnerDescription('claude', { messages: 'available', responses: 'missing' }, false),
  ).toContain('has room');
  expect(canApproveRunner({ ...idleHeartbeat, workspace: false })).toBe(false);
  expect(canApproveRunner({ ...idleHeartbeat, compatible: false })).toBe(false);
  expect(canApproveRunner({ ...idleHeartbeat, revoked: true })).toBe(false);
});
