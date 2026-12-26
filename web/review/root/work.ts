import { z } from 'zod';
import { TicketKeySchema, type TicketKey } from '../../src/features/tickets/handoffs';
import {
  describeTiming,
  deliveryOptions,
  ScheduleDetailsSchema,
  zones,
  type ScheduleDetails,
} from '../../src/features/tickets/root/schedule';
import { deliveryOf, interpret, titleOf } from './calendar';

export const examples = {
  calendar: [
    'Check website traffic every Monday',
    'Every Monday at 9 AM, compare website traffic with last week. If traffic drops significantly, send me a summary with recommendations. Otherwise, close quietly.',
  ],
  ticket: [
    'Ask Finance to review overdue invoices',
    'Ask Finance to review overdue invoices and send me the follow-up plan for approval.',
  ],
  chat: ['How do reviews work?', 'How do reviews work?'],
} as const;

const teamSchema = z.enum(['Finance', 'Marketing', 'Operations']);
export const teams = {
  Finance: ['Finance manager', 'Billing manager', 'Billing analyst'],
  Marketing: ['Marketing manager', 'Web analyst'],
  Operations: ['Operations manager', 'Operations analyst'],
} satisfies Record<z.infer<typeof teamSchema>, string[]>;

function requestedTeam(text: string) {
  return (
    teamSchema.options.find((team) =>
      new RegExp(
        '\\b(?:ask|have|tell|need|want|like|assign to|for|delegate to|send to|task to|ticket to) (?:the )?(?:team )?' +
          team +
          '\\b',
        'i',
      ).test(text),
    ) ?? null
  );
}

export const scenarios = [
  'Report a finding',
  'No significant change',
  'Root asks for a correction',
  'Manager handles it directly',
] as const;
export type Scenario = (typeof scenarios)[number];

const scheduleSchema = z.object({
  id: z.int().positive(),
  status: z.enum(['Draft', 'Active', 'Paused', 'Canceled', 'Completed']),
  details: ScheduleDetailsSchema.refine(
    (details) =>
      zones.includes(details.zone) &&
      (details.team === null || teamSchema.safeParse(details.team).success),
  ),
});

const ticketSchema = z.object({
  key: TicketKeySchema,
  title: z.string(),
  instructions: z.string(),
  opened: z.iso.datetime(),
  schedule: z.int().positive().nullable(),
  team: teamSchema,
  delivery: z.enum(deliveryOptions),
  scenario: z.enum(scenarios),
  revision: z.int().positive(),
  history: z.array(z.string()),
  stage: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('working'), step: z.int().nonnegative() }),
    z.object({ kind: z.literal('approval') }),
    z.object({
      kind: z.literal('closed'),
      outcome: z.enum(['Summary sent', 'Closed quietly', 'Approved by you']),
    }),
  ]),
});

const reviewSchema = z.object({
  automatic: z.boolean(),
  dark: z.boolean(),
  clarification: z.object({ before: z.string(), after: z.string() }).nullable(),
  schedules: z.array(scheduleSchema),
  tickets: z.array(ticketSchema),
  messages: z.array(
    z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('owner'), text: z.string() }),
      z.object({ kind: z.literal('root'), text: z.string() }),
      z.object({ kind: z.literal('schedule'), id: z.int().positive() }),
      z.object({ kind: z.literal('ticket'), key: TicketKeySchema }),
    ]),
  ),
});
export type ReviewState = z.infer<typeof reviewSchema>;
export type Schedule = z.infer<typeof scheduleSchema>;
export type Ticket = z.infer<typeof ticketSchema>;

export const storageKey = 'hive:root-review:v1';
export function loadReview(): ReviewState {
  try {
    const result = reviewSchema.safeParse(JSON.parse(sessionStorage.getItem(storageKey) ?? 'null'));
    if (result.success) return result.data;
  } catch {
    // Embedded previews can run with storage disabled.
  }
  return {
    automatic: false,
    dark: false,
    clarification: null,
    schedules: [],
    tickets: [],
    messages: [],
  };
}

export function mayCloseQuietly(text: string) {
  if (
    /\b(never|do not|don’t|don't|cannot|can't)\s+(?:close|dismiss|stay silent)|\balways (?:report|notify)\b/i.test(
      text,
    )
  )
    return false;
  return /\b(dismiss|quietly|stay silent|only (?:report|notify)|no (?:update|report|message)|don't (?:notify|report))\b/i.test(
    text,
  );
}

export function report(ticket: Ticket) {
  const subject = titleOf(ticket.instructions);
  if (ticket.scenario === 'No significant change') {
    return subject === 'Website traffic'
      ? 'Traffic stayed within 1% of last week. Your instructions only call for an update after a significant drop.'
      : 'The team found no exceptions. Your instructions allow me to close routine results quietly.';
  }
  if (subject === 'Website traffic')
    return 'Visits fell 18% this week, from 10,000 to 8,200. Most of the drop came from mobile search. I recommend checking the landing page after Friday’s release.';
  if (subject === 'Overdue invoices')
    return 'Three invoices totaling $4,280 are overdue. The team matched them to the payment ledger. I recommend sending reminders today and following up on Friday.';
  return (
    ticket.team +
    ' checked the brief and flagged one outstanding item. I recommend having the manager follow up today.'
  );
}

function steps(ticket: Ticket) {
  const route = teams[ticket.team];
  const manager = route[0] ?? '';
  const handlers = ticket.scenario === 'Manager handles it directly' ? [manager] : route;
  return [
    ...handlers.map((handler, index) =>
      index === 0
        ? manager +
          (ticket.revision === 1
            ? ' is reviewing the brief'
            : ' is reviewing the requested changes')
        : (handlers[index - 1] ?? manager) + ' delegated to ' + handler,
    ),
    (handlers.at(-1) ?? manager) + ' submitted revision ' + String(ticket.revision),
    ...handlers
      .slice(0, -1)
      .reverse()
      .map((person) => person + ' approved revision ' + String(ticket.revision)),
  ];
}

export function ticketStatus(ticket: Ticket) {
  if (ticket.stage.kind === 'closed') return ticket.stage.outcome;
  if (ticket.stage.kind === 'approval') return 'Needs your approval';
  const step = ticket.stage.step;
  return steps(ticket)[step] ?? 'Root is reviewing the result';
}

function commission(
  state: ReviewState,
  instructions: string,
  now: Date,
  schedule?: Schedule,
  scenario: Scenario = 'Report a finding',
) {
  if (
    schedule &&
    (schedule.status !== 'Active' ||
      state.tickets.some((t) => t.schedule === schedule.id && t.stage.kind !== 'closed'))
  )
    return;
  const team = teamSchema.parse(
    schedule?.details.team ??
      requestedTeam(instructions) ??
      (/finance|invoices?|billing|revenue/i.test(instructions)
        ? 'Finance'
        : /traffic|marketing|website|campaign|visits/i.test(instructions)
          ? 'Marketing'
          : 'Operations'),
  );
  const number = state.tickets.filter((t) => t.team === team).length + 1;
  const key = TicketKeySchema.parse(
    { Finance: 'FIN', Marketing: 'MKT', Operations: 'OPS' }[team] + '-' + String(number),
  );
  const ticket: Ticket = {
    key,
    title: schedule?.details.title ?? titleOf(instructions),
    instructions,
    team,
    schedule: schedule?.id ?? null,
    scenario,
    delivery: schedule?.details.delivery ?? deliveryOf(instructions),
    opened: now.toISOString(),
    revision: 1,
    history: ['Root assigned ' + key + ' to the ' + team + ' manager'],
    stage: { kind: 'working', step: 0 },
  };
  state.tickets.push(ticket);
  // Consume a one-time occurrence at dispatch, before the schedule can change.
  if (schedule?.details.repeat === 'Once') schedule.status = 'Completed';
  if (!schedule) state.messages.push({ kind: 'ticket', key });
}

function revise(ticket: Ticket, feedback: string) {
  ticket.history.push(feedback + ' · Returned to the ' + ticket.team + ' manager');
  ticket.revision++;
  ticket.stage = { kind: 'working', step: 0 };
}

function advance(state: ReviewState, ticket: Ticket) {
  if (ticket.stage.kind !== 'working') return;
  const event = steps(ticket)[ticket.stage.step];
  if (event) {
    ticket.history.push(event);
    ticket.stage.step++;
    return;
  }
  if (ticket.scenario === 'Root asks for a correction' && ticket.revision === 1) {
    revise(ticket, 'Root requested the missing comparison for revision 1');
    return;
  }
  ticket.history.push('Root approved revision ' + String(ticket.revision));
  const quiet = ticket.scenario === 'No significant change' && mayCloseQuietly(ticket.instructions);
  ticket.stage = quiet
    ? { kind: 'closed', outcome: 'Closed quietly' }
    : ticket.delivery === 'Approval request'
      ? { kind: 'approval' }
      : { kind: 'closed', outcome: 'Summary sent' };
  if (quiet) ticket.history.push(report(ticket));
  if (
    ticket.schedule &&
    !quiet &&
    !state.messages.some((m) => m.kind === 'ticket' && m.key === ticket.key)
  ) {
    state.messages.push({ kind: 'ticket', key: ticket.key });
  }
}

function scheduleTask(state: ReviewState, details: ScheduleDetails) {
  const id = state.schedules.length + 1;
  state.clarification = null;
  state.schedules.push({ id, status: state.automatic ? 'Active' : 'Draft', details });
  state.messages.push({ kind: 'schedule', id });
}

const discussion = /^(?:(?:I|we) (?:need|want|would like)|(?:I|we)['’]d like)\b/i;

function chat(state: ReviewState, text: string, now: Date) {
  const previous = state.messages.findLast((message) => message.kind === 'owner');
  state.messages.push({ kind: 'owner', text });
  const reply = (answer: string) => state.messages.push({ kind: 'root', text: answer });
  const pending = state.clarification;
  state.clarification = null;
  if (/^(?:what|which|show|list|how|when)\b.*\bschedules?\b/i.test(text)) {
    const active = state.schedules.filter((item) => item.status === 'Active');
    reply(
      active.length
        ? active.map((s) => s.details.title + ' · ' + describeTiming(s.details)).join('\n')
        : 'You have no active schedules. Tell me what to check and when, and I’ll set one up.',
    );
    return;
  }
  if (/^(?:please )?(?:do not|don['’]t|never)\b/i.test(text)) {
    reply('I haven’t scheduled any new work.');
    return;
  }
  if (
    /^(?:how|what|why|when|is|does|who)\b.*\b(?:every|each|weekly|monthly|daily|tomorrow)\b/i.test(
      text,
    )
  ) {
    reply(
      'For a recurring check, each run creates a team ticket. I review the result and follow your reporting instructions.',
    );
    return;
  }
  const combined =
    pending && !/^(?:cancel|stop)$/i.test(text) && !text.endsWith('?')
      ? pending.before + text.replace(/^at /i, '') + pending.after
      : text;
  // Only owner-directed work supplies context. Background results must never
  // change which task a follow-up like “do that every Monday” refers to.
  const previousBrief =
    previous &&
    (discussion.test(previous.text) ||
      state.tickets.some(
        (ticket) => ticket.schedule === null && ticket.instructions === previous.text,
      ))
      ? previous.text
      : undefined;
  const interpretation = interpret(combined, now, previousBrief);
  if (interpretation.kind === 'clarify') {
    state.clarification = { before: interpretation.before, after: interpretation.after };
    reply(interpretation.question);
  } else if (interpretation.kind === 'schedule') {
    scheduleTask(state, {
      ...interpretation.details,
      team: requestedTeam(interpretation.details.instructions),
    });
  } else if (/\b(in progress|status|working on|update me)\b/i.test(text)) {
    const open = state.tickets.filter((t) => t.stage.kind !== 'closed');
    reply(
      open.length
        ? open.map((t) => t.key + ' · ' + ticketStatus(t)).join('\n')
        : 'All clear. No tickets are waiting on a team or on you.',
    );
  } else if (
    /^(?:please |can you |could you )?(?:ask|check|delegate|review|investigate|audit|find|research|prepare|compare|send|create|have|tell|analyze|analyse|run|get)\b/i.test(
      text,
    )
  ) {
    commission(state, text, now);
  } else if (discussion.test(text)) {
    reply('When should the team do this?');
  } else if (/review|approval/i.test(text)) {
    reply(
      'I brief the team manager first. If they delegate, each manager reviews the same ticket on its way back. I check the result last and follow your instructions on whether to share it or ask for approval.',
    );
  } else if (pending && /^(cancel|stop)$/i.test(text)) {
    reply('Canceled. No schedule was created.');
  } else {
    reply(
      'I can answer questions about reviews, brief a team, or set up a recurring check. Try “Ask Finance to check overdue invoices” or “Every Friday at 3 PM, check website traffic.”',
    );
  }
}

type Action =
  | { type: 'chat'; text: string; now: Date }
  | { type: 'setting'; setting: 'automatic' | 'dark' }
  | { type: 'save'; schedule: Schedule }
  | { type: 'run'; id: number; scenario: Scenario; now: Date }
  | { type: 'review'; key: TicketKey; revision: number; changes?: string }
  | { type: 'tick' };

export function updateReview(previous: ReviewState, action: Action): ReviewState {
  const state = structuredClone(previous);
  switch (action.type) {
    case 'chat':
      chat(state, action.text, action.now);
      break;
    case 'setting':
      state[action.setting] = !state[action.setting];
      break;
    case 'save':
      state.schedules = state.schedules.map((s) =>
        s.id === action.schedule.id ? action.schedule : s,
      );
      break;
    case 'run': {
      const schedule = state.schedules.find((s) => s.id === action.id);
      if (schedule)
        commission(state, schedule.details.instructions, action.now, schedule, action.scenario);
      break;
    }
    case 'tick':
      for (const ticket of state.tickets) advance(state, ticket);
      break;
    case 'review': {
      const ticket = state.tickets.find((t) => t.key === action.key);
      if (ticket?.stage.kind !== 'approval' || ticket.revision !== action.revision) break;
      if (action.changes !== undefined) {
        if (action.changes.trim())
          revise(
            ticket,
            'You requested changes to revision ' +
              String(ticket.revision) +
              ' · ' +
              action.changes.trim(),
          );
      } else {
        ticket.history.push('You approved revision ' + String(ticket.revision));
        ticket.stage = { kind: 'closed', outcome: 'Approved by you' };
      }
      break;
    }
  }
  return state;
}
