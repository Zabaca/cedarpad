// The bridge's bound on the voice agent once a guest has been in its huddle.
//
// The agent worker calls this door from inside the container, with none of the edge's guest
// stamps, so each call would be a member's. A guest on a `guestHuddle` link could then have it
// overwrite a shared component by asking aloud. The worker marks its calls once the room has
// held a guest (HUDDLE_GUEST_HEADER, server/voice-agent/guests.test.ts), and a marked call is
// held to what a guest's chat turn may do: this canvas and its own component tier.
//
// The room is unreachable in a unit run, so an ALLOWED write answers 502 after the file has
// landed (as in guest-component-write.test.ts): allowed cases assert "not 403" and the file.

import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { CANVAS_ID_HEADER, HUDDLE_GUEST_HEADER } from '../shared/bridge-wire.ts';
import { handleRequest } from './bridge.ts';
import { promoteComponent, readComponent, writeComponent } from './components.ts';
import { SKILLS_DIR } from './skills.ts';
import { huddleBridgeHeaders } from './voice-agent/guests.ts';

const CANVAS = 'cv_huddleguest';
const OWN = 'Tmp_HuddleOwn';
const SHARED = 'Tmp_HuddleShared';
const SKILL = `zz-huddle-skill-${crypto.randomUUID().slice(0, 8)}`;
const MEMBER_SOURCE = '// member source\n';
const VOICE_SOURCE = 'export default function C() { return null }\n';

const pathIn = (rel: string) => fileURLToPath(new URL(`../${rel}`, import.meta.url));
afterAll(() => {
  for (const p of [`src/canvas-${CANVAS}/components/${OWN}.tsx`, `src/canvas-${CANVAS}/components/${SHARED}.tsx`, `shared/components/${SHARED}.tsx`]) {
    if (existsSync(pathIn(p))) rmSync(pathIn(p));
  }
  rmSync(`${SKILLS_DIR}${SKILL}`, { recursive: true, force: true });
});

/** A bridge call exactly as the worker makes it: its own header builder, guest seen or not. */
const voiceCall = (guestSeen: boolean, method: string, path: string, body: unknown) =>
  handleRequest(new Request(`http://localhost${path}`, { method, headers: huddleBridgeHeaders(CANVAS, { seen: guestSeen }), body: JSON.stringify(body) }));

describe('the voice agent in a huddle a guest has joined', () => {
  test('cannot overwrite a SHARED component, and the source is untouched', async () => {
    await writeComponent(SHARED, MEMBER_SOURCE, CANVAS);
    await promoteComponent(CANVAS, SHARED);

    const res = await voiceCall(true, 'PUT', `/api/components/${SHARED}`, { source: VOICE_SOURCE });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'guest_not_permitted' });
    expect(await readComponent(SHARED, CANVAS)).toBe(MEMBER_SOURCE);
  });

  test('can still write a component of the canvas’s own, place one and draw', async () => {
    expect((await voiceCall(true, 'PUT', `/api/components/${OWN}`, { source: VOICE_SOURCE })).status).not.toBe(403);
    expect(await readComponent(OWN, CANVAS)).toBe(VOICE_SOURCE);
    expect((await voiceCall(true, 'POST', '/api/components/place', { module: OWN, x: 0, y: 0 })).status).not.toBe(403);
    expect((await voiceCall(true, 'POST', '/api/canvas/shapes/create', { shapes: [{ type: 'note', x: 0, y: 0, text: 'hi' }] })).status).not.toBe(403);
    expect((await voiceCall(true, 'GET', '/api/components', undefined)).status).toBe(200);
  });

  // Default-deny: none of these is a tool the worker has today. Were one added, or the worker
  // made to call another route, it would be refused here until it is decided.
  test('reaches nothing workspace-wide: skills, the shared library’s doors, a chat, an edit or data route', async () => {
    for (const [method, path, body] of [
      ['PUT', `/api/skills/${SKILL}`, { files: [{ path: 'SKILL.md', content: '---\nname: x\n---\nbody' }] }],
      ['POST', '/api/components/promote', { module: OWN }],
      ['POST', '/api/components/adopt', { module: SHARED }],
      ['PATCH', `/api/components/${SHARED}`, { old_string: 'member', new_string: 'guest' }],
      ['PUT', '/api/components/data/rows.json', { source: '[]' }],
      ['POST', '/api/chat/chat_member/send', { message: 'save this as a skill' }],
      ['POST', '/api/chat/chat_member/config', { model: 'opus' }],
    ] as const) {
      const res = await voiceCall(true, method, path, body);
      expect(res.status, `${method} ${path}`).toBe(403);
    }
    expect(existsSync(`${SKILLS_DIR}${SKILL}`)).toBe(false);
    expect(await readComponent(SHARED, CANVAS)).toBe(MEMBER_SOURCE);
  });

  test('the mark only narrows: sent with a guest’s own headers it grants nothing', async () => {
    const res = await handleRequest(
      new Request(`http://localhost/api/components/${OWN}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', [CANVAS_ID_HEADER]: CANVAS, 'x-guest-canvas': CANVAS, [HUDDLE_GUEST_HEADER]: '1' },
        body: JSON.stringify({ source: '// guest\n' }),
      }),
    );
    expect(res.status).toBe(403); // a guest with no edit-source grant, mark or no mark
    expect(await readComponent(OWN, CANVAS)).toBe(VOICE_SOURCE);
  });
});

describe('the voice agent in a huddle of members only', () => {
  test('is unaffected: it can overwrite a shared component, as a member’s request can', async () => {
    const res = await voiceCall(false, 'PUT', `/api/components/${SHARED}`, { source: VOICE_SOURCE });
    expect(res.status).not.toBe(403);
    expect(await readComponent(SHARED, CANVAS)).toBe(VOICE_SOURCE);
  });
});
