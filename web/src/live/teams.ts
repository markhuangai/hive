import { z } from 'zod';
import { AgentIdSchema } from '../features/agents/agent';
import { OrganizationSchema } from '../features/organization/reporting';
import { TicketActivitySchema, TicketKeySchema, TicketSchema } from '../features/tickets/ticket';
import { request } from './api';

const work = z
  .object({
    agentId: AgentIdSchema,
    active: z.number().int().nonnegative(),
    target: z.number().int().positive(),
    draining: z.boolean(),
    now: z.array(TicketSchema),
    queue: z.array(TicketSchema),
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
  .refine((row) => row.active === row.now.length && row.draining === row.active > row.target);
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
        agents.map((row) => [
          row.agentId,
          {
            ...row,
            latest: row.latest,
            status: row.now.length
              ? ('Working' as const)
              : row.queue.length
                ? ('Ready' as const)
                : row.waiting.length
                  ? ('Waiting' as const)
                  : ('Idle' as const),
            worklist: row.queue,
            waits: row.waiting.map((ticket) => ({
              ticket,
              kind: ticket.waitKind,
              key: ticket.waitKey,
              actor: ticket.nextActor,
              blockers: { length: ticket.blockerCount },
            })),
          },
        ]),
      ),
    };
  } catch {
    return { status: 'failed' as const, failure: { errorType: 'read-failed' } };
  }
}
export type TeamRead = Awaited<ReturnType<typeof loadOrganizationStatus>>;
export type TeamWork =
  Extract<TeamRead, { status: 'loaded' }>['agents'] extends Map<unknown, infer Work> ? Work : never;

function onWorkChanged(listener: (id: string | null) => void) {
  const refresh = () => {
    listener('refresh');
  };
  window.addEventListener('hive:reconnected', refresh);
  let updates: BroadcastChannel | undefined;
  try {
    updates = new BroadcastChannel('hive:work');
    updates.onmessage = refresh;
    updates.onmessageerror = () => {
      listener(null);
    };
  } catch {
    listener(null);
  }
  return () => {
    window.removeEventListener('hive:reconnected', refresh);
    updates?.close();
  };
}

export const teams = { loadOrganizationStatus, onWorkChanged };
