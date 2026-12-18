import { z } from 'zod';
import { AgentIdSchema } from '../features/agents/agent';
import { OrganizationSchema } from '../features/organization/reporting';
import { TicketActivitySchema, TicketKeySchema, TicketSchema } from '../features/tickets/ticket';
import { request } from './api';
import { Readiness, StartMode, StartSelector, WorkActionKind } from './start';

const actionId = z.string().min(1);
const actionTicket = TicketSchema.extend({ actionId, readiness: Readiness.nullish() });
const manualAction = actionTicket.extend({
  actionKind: WorkActionKind,
  readiness: Readiness,
  start: StartSelector.extend({ waitingForStart: z.boolean().optional() }),
});

const work = z
  .object({
    agentId: AgentIdSchema,
    active: z.number().int().nonnegative(),
    target: z.number().int().positive(),
    draining: z.boolean(),
    now: z.array(actionTicket),
    workingActionIds: z.array(actionId),
    startMode: StartMode,
    manual: z.array(manualAction).optional(),
    queue: z.array(actionTicket),
    waiting: z.array(
      TicketSchema.extend({
        waitKind: z.enum(['clarification', 'question', 'review']),
        waitKey: TicketKeySchema,
        blockerCount: z.number().int().nonnegative(),
      }),
    ),
    latest: z
      .object({
        kind: z.union([
          z.literal('reply'),
          ...TicketActivitySchema.options.map((activity) => activity.shape.kind),
        ]),
        key: TicketKeySchema,
        at: z.iso.datetime(),
      })
      .optional(),
  })
  .refine((row) => {
    const occupied = new Set(row.now.map((item) => item.actionId));
    return (
      row.active === row.now.length &&
      row.draining === row.active > row.target &&
      occupied.size === row.now.length &&
      new Set(row.workingActionIds).size === row.workingActionIds.length &&
      row.workingActionIds.every((id) => occupied.has(id))
    );
  });
const snapshot = z
  .object({ organization: OrganizationSchema, agents: z.array(work) })
  .refine(({ organization, agents }) => {
    const ids = new Set(agents.map((agent) => agent.agentId));
    return (
      ids.size === agents.length &&
      agents.length === organization.agents.length &&
      organization.agents.every((agent) => ids.has(agent.id))
    );
  });
async function loadOrganizationStatus() {
  try {
    const { organization, agents } = await request('/api/teams/status', snapshot);
    return {
      status: 'loaded' as const,
      organization,
      agents: new Map(
        agents.map((row) => {
          const manual = row.manual ?? [];
          // Manual rows describe the current occurrence, not the old claim or a free runner.
          // An exact selection is still pending until it is consumed by a real pickup.
          const selected = manual.filter(({ start }) => start.selected);
          const held = manual.filter(
            ({ start }) => !start.selected && start.selectable && (start.waitingForStart ?? true),
          );
          const blocked = manual.filter(({ start }) => !start.selected && !start.selectable);
          const manualIds = new Set(manual.map((item) => item.actionId));
          const workingIds = new Set(row.workingActionIds);
          const now = row.now.filter(
            (item) => workingIds.has(item.actionId) && !manualIds.has(item.actionId),
          );
          const retained = row.now.filter(
            (item) => !workingIds.has(item.actionId) && !manualIds.has(item.actionId),
          );
          // A retained Automatic follow-up or Retry stays in the existing slot. Only
          // exact, finalized per-action readiness can say it is queued for pickup.
          const queuedRetained = retained.filter(
            (item) =>
              row.startMode === 'automatic' &&
              item.readiness?.status === 'queued' &&
              item.readiness.actionId === item.actionId &&
              item.readiness.ticketKey === item.key,
          );
          const queuedIds = new Set(queuedRetained.map((item) => item.actionId));
          const waitingRetained = retained.filter((item) => !queuedIds.has(item.actionId));
          const worklist = [
            ...queuedRetained,
            ...row.queue.filter((item) => !manualIds.has(item.actionId)),
          ];
          return [
            row.agentId,
            {
              ...row,
              now,
              selected,
              held,
              blocked,
              queuedRetained,
              waitingRetained,
              status: now.length
                ? ('Working' as const)
                : selected.length
                  ? ('Selected for Start' as const)
                  : worklist.length
                    ? ('Ready' as const)
                    : held.length
                      ? ('Waiting for Start' as const)
                      : row.waiting.length || blocked.length || waitingRetained.length
                        ? ('Waiting' as const)
                        : ('Idle' as const),
              latest: row.latest,
              worklist,
              waits: row.waiting.map((ticket) => ({
                ticket,
                kind: ticket.waitKind,
                key: ticket.waitKey,
                actor: ticket.nextActor,
                blockers: { length: ticket.blockerCount },
              })),
            },
          ] as const;
        }),
      ),
    };
  } catch {
    return { status: 'failed' as const, failure: { errorType: 'read-failed' } };
  }
}
export type TeamRead = Awaited<ReturnType<typeof loadOrganizationStatus>>;
export type TeamWork =
  Extract<TeamRead, { status: 'loaded' }>['agents'] extends Map<unknown, infer Work> ? Work : never;

// Native/remote work does not emit the browser's cross-tab events. Observe the same
// owner-only aggregate while Teams is visible; keep at most one snapshot read in flight.
function observeOrganizationStatus(accept: (result: TeamRead) => void) {
  let stopped = false;
  let loading = false;
  let refreshAgain = false;
  let timer = 0;
  function refresh() {
    if (stopped || document.hidden) return;
    window.clearTimeout(timer);
    if (loading) {
      refreshAgain = true;
      return;
    }
    loading = true;
    refreshAgain = false;
    void loadOrganizationStatus().then((result) => {
      loading = false;
      if (stopped || document.hidden) return;
      if (refreshAgain) {
        refresh();
        return;
      }
      timer = window.setTimeout(refresh, 4_000);
      accept(result);
    });
  }
  function visibilityChanged() {
    if (document.hidden) window.clearTimeout(timer);
    else refresh();
  }
  window.addEventListener('hive:reconnected', refresh);
  window.addEventListener('hive:owner-controls-changed', refresh);
  window.addEventListener('online', refresh);
  document.addEventListener('visibilitychange', visibilityChanged);
  let updates: BroadcastChannel | undefined;
  try {
    updates = new BroadcastChannel('hive:work');
    updates.onmessage = refresh;
    updates.onmessageerror = refresh;
  } catch {
    // Polling also covers browsers without BroadcastChannel.
  }
  refresh();
  return () => {
    stopped = true;
    window.clearTimeout(timer);
    window.removeEventListener('hive:reconnected', refresh);
    window.removeEventListener('hive:owner-controls-changed', refresh);
    window.removeEventListener('online', refresh);
    document.removeEventListener('visibilitychange', visibilityChanged);
    updates?.close();
  };
}

export const teams = { observeOrganizationStatus };
