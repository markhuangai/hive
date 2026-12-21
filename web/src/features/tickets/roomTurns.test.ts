import { expect, it } from 'vitest';
import {
  advance,
  createRoom,
  currentTurn,
  initialState,
  send,
  speakerContext,
  State,
} from '../../../review/scenario';

it('one free slot on the assigned runner can serve the moderator and both speakers in sequence', () => {
  const state = initialState(true);
  const room = state.rooms.at(0);
  if (!room) throw new Error('Missing review room');
  const slots = state.runners.A;
  slots.occupied = 4;
  slots.quarantined = 1;
  let next = send(room, 'Draft dispatch note D2', 1);
  expect(currentTurn(next, state)?.wait?.kind).toBe('wait');
  expect(advance(next, state, 2)).toBe(next);
  slots.quarantined = 0;
  for (const name of [
    'Moderator',
    'Postman',
    'Moderator',
    'Weather',
    'Moderator',
    'Postman',
    'Moderator',
  ]) {
    expect(currentTurn(next, state)).toMatchObject({ name, runner: 'A', wait: null });
    slots.occupied = 5;
    expect(advance(next, state, 3)).toBe(next);
    slots.occupied = 4;
    next = advance(next, state, 4);
  }
  expect(next.turn).toBeNull();
  expect(next.messages).toHaveLength(4);
  expect(next.messages.at(-2)?.body).toContain('WX-B');
  expect(next.messages.at(-1)?.body).toContain('Clear skies are expected at Birch Quay');
});

it('a direct forecast correction has no draft to revise', () => {
  const state = initialState(true);
  const room = state.rooms.at(0);
  if (!room) throw new Error('Missing review room');
  let next = send(room, 'Thunderstorm at Birch Quay on 14 May 2031 at 15:00 UTC?', 1);
  for (const name of ['Moderator', 'Weather', 'Moderator']) {
    expect(currentTurn(next, state)?.name).toBe(name);
    next = advance(next, state, 2);
  }
  expect(next.messages.at(-1)?.body).toContain('WX-B');
  expect(next.turn).toBeNull();
});

it('recovers the right draft outside recent history after reload and isolates the speaker snapshot', () => {
  const state = initialState(true);
  const room = state.rooms.at(0);
  if (!room) throw new Error('Missing review room');
  const original = 'Draft dispatch note D2';
  let next = send(room, original, 1);
  for (let i = 0; i < 3; i++) next = advance(next, state, 2);
  for (let i = 0; i < 12; i++) next = send(next, 'Aside ' + String(i), 3);
  next = advance(next, state, 4);
  next = advance(next, state, 5);
  const context = speakerContext(next);
  expect(context?.purpose).toContain('revise the draft');
  expect(context?.recent.map((m) => m.body)).not.toContain(original);
  expect(context?.thread.map((m) => m.body)).toEqual([
    original,
    expect.stringContaining('thunderstorm'),
    expect.stringContaining('WX-B'),
  ]);
  expect(context?.own).toEqual([next.messages[1]]);
  expect(context?.summary).toContainEqual({ author: null, excerpt: 'Aside 4' });
  expect(context?.guidelines).toContainEqual(
    expect.stringContaining('Acknowledge material corrections'),
  );
  const other = send(createRoom('Separate', room.members), 'Other room only', 1);
  state.rooms = [send(next, 'Later message', 6), other];
  const restored = State.parse(JSON.parse(JSON.stringify(state))).rooms[0];
  if (!restored) throw new Error('Missing restored room');
  expect(speakerContext(restored)).toEqual(context);
  expect(advance(restored, state, 7).messages.at(-1)?.body).toContain('D2 in my first draft');
  const separate = speakerContext(advance(other, state, 2));
  expect(separate).toBeNull();
  const fresh = speakerContext(advance(send(other, 'Draft D0 email', 8), state, 9));
  expect(fresh?.own).toEqual([]);
  expect(fresh?.summary).toEqual([]);
  expect(fresh?.recent.map((m) => m.body)).toEqual(['Other room only', 'Draft D0 email']);
});
