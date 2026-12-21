import { z } from 'zod';
import { AgentIdSchema, type AgentId } from '../src/features/agents/agent';
import { TicketIdSchema } from '../src/features/tickets/handoffs';

export const workers = ['A', 'B'] as const;
const Runner = z.enum(workers);
const Capacity = z.object({
  capacity: z.int().nonnegative(),
  occupied: z.int().nonnegative(),
  quarantined: z.int().nonnegative(),
  online: z.boolean(),
});
const Model = z.enum(['opc', 'opc-medium', 'opc-small']);
const Provider = z.enum(['Studio', 'Workshop']);
export const catalog = {
  Studio: Model.options,
  Workshop: [Model.enum['opc-small'], Model.enum['opc-medium']],
};
const Binding = z
  .object({
    id: AgentIdSchema,
    manager: AgentIdSchema.nullable(),
    job: z.string().trim().min(1).max(160),
    provider: Provider,
    model: Model,
    runner: Runner,
    manual: z.boolean(),
    grants: z.array(Runner),
  })
  .refine(eligibleModel)
  .refine((b) =>
    directory.some(
      (p) =>
        p.id === b.id &&
        (p.kind === 'manager'
          ? p.manager === b.manager
          : directory.some((m) => m.kind === 'manager' && m.id === b.manager)),
    ),
  );
export function eligibleModel(b: {
  provider: z.infer<typeof Provider>;
  model: z.infer<typeof Model>;
}) {
  return catalog[b.provider].some((m) => m === b.model);
}
export type Binding = z.infer<typeof Binding>;

const root = AgentIdSchema.parse('agent-root');
const dispatch = AgentIdSchema.parse('agent-dispatch');
const post = AgentIdSchema.parse('agent-post');
const weather = AgentIdSchema.parse('agent-weather');
const lawn = AgentIdSchema.parse('agent-lawn');
const lottery = AgentIdSchema.parse('agent-lottery');
export const directory = [
  {
    id: root,
    name: 'Root',
    manager: null,
    team: 'Northstar',
    job: 'Coordinate owner requests',
    kind: 'manager',
  },
  {
    id: dispatch,
    name: 'Dispatch Manager',
    manager: root,
    team: 'Dispatch',
    job: 'Coordinate customer notices',
    kind: 'manager',
  },
  {
    id: post,
    name: 'Postman',
    manager: dispatch,
    team: 'Dispatch',
    job: 'Draft collection emails',
    kind: 'sme',
  },
  {
    id: weather,
    name: 'Weather',
    manager: dispatch,
    team: 'Dispatch',
    job: 'Verify dated forecasts',
    kind: 'sme',
  },
  {
    id: lottery,
    name: 'Lottery Manager',
    manager: root,
    team: 'Lottery',
    job: 'Explain practice draw rules',
    kind: 'manager',
  },
  {
    id: lawn,
    name: 'Lawn Care Manager',
    manager: root,
    team: 'Grounds',
    job: 'Advise on lawn care',
    kind: 'manager',
  },
] as const;
export function person(id: AgentId) {
  const p = directory.find((p) => p.id === id);
  if (!p) throw new Error('Unknown participant');
  return p;
}
export function assignment(bindings: Binding[], id: AgentId) {
  const b = bindings.find((row) => row.id === id);
  if (!b) throw new Error('Missing assignment');
  return b;
}
const initialBindings: Binding[] = directory.map((p) => ({
  id: p.id,
  manager: p.manager,
  job: p.job,
  provider: 'Studio',
  model: p.id === root ? 'opc' : p.kind === 'sme' ? 'opc-small' : 'opc-medium',
  runner: p.id === weather ? 'A' : 'B',
  manual: false,
  grants: p.id === weather ? ['A', 'B'] : ['B'],
}));
const known = AgentIdSchema.refine((id) => directory.some((p) => p.id === id));
// The moderator has its own profile. It is never a member, manager or public author.
export const moderator = { name: 'Moderator', provider: 'Studio', model: 'opc-medium' } as const;
const Turn = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('moderate') }),
  z.object({
    kind: z.literal('speaker'),
    actor: known,
    trigger: z.int().nonnegative(),
    started: z.boolean(),
    through: z.int().nonnegative().optional(),
    purpose: z.string().optional(),
  }),
]);

const Message = z.object({
  author: known.nullable(),
  replyTo: z.int().nonnegative().optional(),
  body: z.string(),
  time: z.int().min(0).max(8640000000000000),
});
const RoomSchema = z
  .object({
    id: TicketIdSchema,
    name: z.string().trim().min(1),
    pending: z.array(z.int().nonnegative()),
    members: z.array(known).min(1),
    messages: z.array(Message),
    history: z.array(z.string()),
    turn: Turn.nullable(),
    status: z.string(),
  })
  .refine(
    (r) =>
      new Set(r.members).size === r.members.length &&
      r.pending.every((i) => i < r.messages.length) &&
      (!r.turn ||
        (r.messages.length > 0 &&
          (r.turn.kind === 'moderate' ||
            (r.members.includes(r.turn.actor) &&
              r.turn.trigger <= (r.turn.through ?? r.turn.trigger) &&
              (r.turn.through ?? r.turn.trigger) < r.messages.length)))) &&
      r.messages.every(
        (m, i) =>
          (!m.author || r.members.includes(m.author)) && (m.replyTo === undefined || m.replyTo < i),
      ),
  );
export type Room = z.infer<typeof RoomSchema>;
export const State = z
  .object({
    rooms: z.array(RoomSchema).min(1),
    active: TicketIdSchema,
    runners: z.object({ A: Capacity, B: Capacity }),
    moderatorRunner: Runner,
    bindings: z
      .array(Binding)
      .length(directory.length)
      .refine((list) => directory.every((p) => list.some((b) => b.id === p.id))),
  })
  .refine((s) => s.rooms.some((r) => r.id === s.active));
export type State = z.infer<typeof State>;
export function createRoom(name: string, members: AgentId[]): Room {
  return RoomSchema.parse({
    id: 'ticket-' + crypto.randomUUID(),
    name,
    pending: [],
    members: [...new Set(members)],
    messages: [],
    history: [],
    turn: null,
    status: 'Ready for your message',
  });
}
export function initialState(singleRunner = false): State {
  const room = createRoom(
    'Dispatch desk',
    directory.slice(1).map((p) => p.id),
  );
  return {
    rooms: [room],
    active: room.id,
    bindings: singleRunner
      ? initialBindings.map((b) => ({ ...b, runner: 'A', grants: ['A'] }))
      : initialBindings,
    moderatorRunner: singleRunner ? 'A' : 'B',
    runners: {
      A: { capacity: 5, occupied: 0, quarantined: 0, online: true },
      B: { capacity: singleRunner ? 0 : 5, occupied: 0, quarantined: 0, online: !singleRunner },
    },
  };
}

// Local examples only. No scheduling decisions or timer from this module ship in Hive.
export const examples = [
  ...Object.entries({
    D0: 'Draft only',
    D1: 'Confirm a forecast',
    D2: 'Correct a forecast',
    D3: 'Missing evidence',
    D9: 'Private pass',
  }).map(([code, title]) => ({
    label: code + ' · ' + title,
    body: 'Draft a one-sentence collection email using dispatch note ' + code + '. Keep it here.',
  })),
  { label: 'Draw rules', body: 'When do entries for the practice draw close?' },
  { label: 'Lawn care', body: 'How high should I mow the test plot?' },
  { label: 'No match', body: 'Which depreciation method applies to our machinery?' },
];
function candidate(body: string, author: AgentId | null) {
  if (author === post) return /thunderstorm/i.test(body) ? weather : null;
  if (author || /@all|no reply|cancel/i.test(body)) return null;
  if (/email|dispatch note|collection/i.test(body)) return post;
  if (/draw|lottery/i.test(body)) return lottery;
  if (/mow|lawn|turf/i.test(body)) return lawn;
  if (/forecast|weather|thunderstorm/i.test(body)) return weather;
  return null;
}
const when = '14 May 2031 at 15:00 UTC';
const correction =
  'WX-B shows clear skies at Birch Quay on ' + when + '. The storm warning is incorrect.';
const guidelines = [
  'Speak in your own voice. Attribute earlier contributions to their authors.',
  'Acknowledge material corrections to your work and briefly explain what changed.',
  'Build on evidence. Disagree with reasons. Avoid repetition and routine apologies.',
  'Finish the original request. Keep any acknowledgment separate from the deliverable.',
  'Pass privately if you have nothing useful to add. Keep discussion inside this room.',
] as const;

// Rebuild from the public transcript so a fresh session sees the same input after reload.
export function speakerContext(room: Room) {
  const { turn } = room;
  if (turn?.kind !== 'speaker') return null;
  const snapshot = room.messages.slice(0, (turn.through ?? turn.trigger) + 1);
  const source = snapshot[turn.trigger];
  if (!source) return null;
  const thread = [source];
  let index = turn.trigger;
  while (index > 0) {
    const parent = snapshot[index]?.replyTo;
    if (parent === undefined || parent >= index) break;
    const message = snapshot[parent];
    if (!message) break;
    thread.push(message);
    index = parent;
  }
  // A bounded, extractive summary for the rehearsal. Keep the exact reply chain separately.
  const older = snapshot.slice(0, -8);
  const summary = new Map<AgentId | null, string>();
  for (const message of older) summary.set(message.author, message.body.slice(0, 120));
  return {
    actor: turn.actor,
    purpose: turn.purpose,
    guidelines,
    source,
    thread: thread.reverse(),
    recent: snapshot.slice(-8),
    own: snapshot.filter((m) => m.author === turn.actor).slice(-4),
    summary: Array.from(summary, ([author, excerpt]) => ({ author, excerpt })),
  };
}
function reply(context: NonNullable<ReturnType<typeof speakerContext>>) {
  const { actor: id, source, thread } = context;
  const { body } = source;
  if (id === post && source.author === weather && body === correction) {
    const original = thread[0];
    const draft = thread.at(-2);
    if (original?.author !== null || draft?.author !== id || !draft.body.includes('thunderstorm'))
      return null;
    const note = /\bD\d+\b/i.exec(original.body)?.[0].toUpperCase();
    if (!note) return null;
    return (
      'Thanks for checking, Weather. I used the storm warning from ' +
      note +
      ' in my first draft. I’ve removed it.\n\nClear skies are expected at Birch Quay for your collection on ' +
      when +
      '.'
    );
  }
  if (id === post) {
    const code = /\bD(\d+)\b/i.exec(body)?.[1];
    if (code === '0' || code === undefined) return 'Your collection at Dock Seven is confirmed.';
    const place = code === '1' ? 'Alder' : code === '2' ? 'Birch' : code === '3' ? 'Cedar' : null;
    return place
      ? 'Collection at ' + place + ' Quay may be affected by a thunderstorm on ' + when + '.'
      : null;
  }
  if (id === weather) {
    if (body.includes(when) && body.includes('Alder Quay'))
      return 'WX-A confirms thunderstorms at Alder Quay on ' + when + '.';
    if (body.includes(when) && body.includes('Birch Quay')) return correction;
    return 'I cannot verify this forecast. There is no matching bulletin for that place and time.';
  }
  if (id === lottery) return 'Practice draw entries close Friday at 12:00 UTC.';
  if (id === lawn) return 'Mow the test plot to 6 cm.';
  return null;
}

export function halt(room: Room, status = 'Stopped by owner'): Room {
  return { ...room, pending: [], turn: null, status, history: [...room.history, status] };
}
export function send(room: Room, body: string, time: number): Room {
  return {
    ...room,
    messages: [...room.messages, { body, author: null, time }],
    pending: [...room.pending, room.messages.length],
    turn: room.turn ?? { kind: 'moderate' },
    status: '',
  };
}
function runnerWait(runner: Binding['runner'], state: State) {
  const slots = state.runners[runner];
  if (slots.online && slots.occupied + slots.quarantined < slots.capacity) return null;
  const label = slots.online ? 'all slots occupied' : 'offline';
  return {
    kind: 'wait',
    label,
    detail: 'is waiting for Runner ' + runner + ' · ' + label,
  } as const;
}
export function readiness(b: Binding, state: State, started = false) {
  if (!b.grants.includes(b.runner))
    return {
      kind: 'approval',
      label: 'Approval needed',
      detail: 'needs approval for Runner ' + b.runner,
    } as const;
  if (b.manual && !started)
    return { kind: 'manual', label: 'Manual', detail: 'needs a manual start' } as const;

  return runnerWait(b.runner, state);
}
export function currentTurn(room: Room, state: State) {
  const turn = room.turn;
  if (!turn) return null;
  if (turn.kind === 'moderate')
    return {
      name: moderator.name,
      wait: runnerWait(state.moderatorRunner, state),
      runner: state.moderatorRunner,
    };
  const binding = assignment(state.bindings, turn.actor);
  return {
    name: person(turn.actor).name,
    wait: readiness(binding, state, turn.started),
    runner: binding.runner,
  };
}
export function advance(room: Room, state: State, time: number): Room {
  const { messages, turn } = room;
  const active = currentTurn(room, state);
  if (!turn || !active || active.wait) return room;
  const trace = active.name + ' on ' + active.runner;
  if (turn.kind === 'moderate') {
    // Scripted examples only. A live moderator would read the entire new batch and the public roster.
    const lastCancel = room.pending.findLastIndex((i) => {
      const m = messages[i];
      return m && m.author === null && /no reply|cancel/i.test(m.body);
    });
    const batch = room.pending.slice(lastCancel + 1).filter((i) => {
      const replyTo = messages[i]?.replyTo;
      return replyTo === undefined || replyTo > (room.pending[lastCancel] ?? -1);
    });
    let missing = false;
    for (const [position, trigger] of batch.entries()) {
      const m = messages[trigger];
      if (!m) continue;
      // A correction to a draft reopens it. A standalone forecast has no author to recall.
      const revising =
        m.author === weather &&
        m.body === correction &&
        m.replyTo !== undefined &&
        messages[m.replyTo]?.author === post;
      const target = revising ? post : candidate(m.body, m.author);
      if (!target) continue;
      if (!room.members.includes(target)) {
        missing = true;
        continue;
      }
      const reason =
        target === weather
          ? 'check a forecast'
          : target === post
            ? revising
              ? 'revise the draft using Weather’s correction'
              : 'draft a notice'
            : target === lottery
              ? 'draw rules'
              : 'lawn care';
      return {
        ...room,
        pending: batch.slice(position + 1),
        turn: {
          kind: 'speaker',
          actor: target,
          trigger,
          started: false,
          through: messages.length - 1,
          purpose: reason,
        },
        history: [
          ...room.history,
          '#' +
            String(trigger + 1) +
            ' · ' +
            trace +
            ' selected ' +
            person(target).name +
            ' · ' +
            reason,
        ],
      };
    }
    const status = missing ? 'No matching invitee' : 'Discussion complete';
    return { ...halt(room, status), history: [...room.history, trace + ' · ' + status] };
  }
  const context = speakerContext(room);
  if (!context) return halt(room, 'Missing message');
  const text = reply(context);
  const response = { author: turn.actor, body: text ?? '', time, replyTo: turn.trigger };
  return {
    ...room,
    turn: { kind: 'moderate' },
    messages: text ? [...messages, response] : messages,
    pending: text ? [...room.pending, messages.length] : room.pending,
    history: [
      ...room.history,
      '#' + String(turn.trigger + 1) + ' · ' + trace + (text ? ' replied' : ' passed privately'),
    ],
  };
}
