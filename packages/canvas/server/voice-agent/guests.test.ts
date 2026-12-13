import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { CANVAS_ID_HEADER, HUDDLE_GUEST_HEADER, HUDDLE_GUEST_IDENTITY_PREFIX } from '../../shared/bridge-wire.ts';
import { huddleBridgeHeaders, watchHuddleGuests } from './guests.ts';

// The voice agent cannot tell whose voice asked. What it can know is who is in the room: a
// participant's identity comes from the token the edge minted, and a guest's starts with
// HUDDLE_GUEST_IDENTITY_PREFIX. Once a guest has been there, every bridge call the worker makes
// says so, and the bridge narrows it (server/huddle-guest-write.test.ts).

/** A room: who is in it, and a way to have someone join later. */
function room(present: string[]) {
  let joined: (identity: string) => void = () => {};
  const watch = watchHuddleGuests(present, (cb) => {
    joined = cb;
  });
  return { watch, join: (identity: string) => joined(identity) };
}

describe('watchHuddleGuests', () => {
  test('members only: no guest seen, and the bridge calls carry no mark', () => {
    const { watch, join } = room(['u_ada']);
    join('u_lee');
    expect(watch.seen).toBe(false);
    expect(huddleBridgeHeaders('cv_1', watch)).toEqual({ [CANVAS_ID_HEADER]: 'cv_1', 'content-type': 'application/json' });
  });

  test('a guest already in the room when the worker joins is seen', () => {
    const { watch } = room(['u_ada', `${HUDDLE_GUEST_IDENTITY_PREFIX}sl_1`]);
    expect(watch.seen).toBe(true);
    expect(huddleBridgeHeaders('cv_1', watch)[HUDDLE_GUEST_HEADER]).toBe('1');
  });

  test('a guest who joins later is seen from then on', () => {
    const { watch, join } = room(['u_ada']);
    expect(huddleBridgeHeaders('cv_1', watch)).not.toHaveProperty(HUDDLE_GUEST_HEADER);
    join(`${HUDDLE_GUEST_IDENTITY_PREFIX}sl_1`);
    expect(huddleBridgeHeaders('cv_1', watch)[HUDDLE_GUEST_HEADER]).toBe('1');
  });

  // There is no way to un-see one: what a guest asked for may still be on its way to a tool
  // call when they hang up, and a later member join must not clear it either.
  test('it stays marked after the guest has gone and others have come', () => {
    const { watch, join } = room([`${HUDDLE_GUEST_IDENTITY_PREFIX}sl_1`]);
    join('u_ada');
    join('cedar');
    expect(watch.seen).toBe(true);
    expect(Object.keys(watch)).toEqual(['seen']);
  });

  test('only the edge-minted prefix counts: a name that merely contains it does not', () => {
    const { watch, join } = room(['u_guest:1', 'Guest', 'cedar']);
    join('user:guest:x');
    expect(watch.seen).toBe(false);
  });
});

// main.ts joins a live room as it is imported, so it cannot run in a unit test. Its wiring is
// read instead: one fetch, whose headers are this module's, fed by the room's participants.
describe('the worker itself (server/voice-agent/main.ts)', () => {
  const main = readFileSync(fileURLToPath(new URL('./main.ts', import.meta.url)), 'utf8');

  test('makes its bridge calls through one fetch, with these headers', () => {
    expect(main.match(/\bfetch\(/g)).toHaveLength(1);
    expect(main).toContain('headers: { ...huddleBridgeHeaders(CANVAS, guests), ...(init?.headers ?? {}) }');
    expect(main).not.toContain('CANVAS_ID_HEADER');
  });

  test('starts marked, and watches the room it joined before the session that can call a tool starts', () => {
    expect(main).toContain('let guests: GuestWatch = { seen: true };');
    const watching = main.indexOf('guests = watchHuddleGuests(');
    expect(watching).toBeGreaterThan(main.indexOf('await room.connect('));
    expect(main.indexOf('await session.start(')).toBeGreaterThan(watching);
  });
});
