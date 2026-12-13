// Run by server/held-component-turn.test.ts as a process of its own, with a Record store in
// front of it. It is the container's half of a turn, with nothing stood in for: the real tool
// handlers a chat turn's model is given, the real bridge door the voice worker calls, the real
// platform RPC client, and the real `import()` that `call_component` ends in.
//
// A process of its own because the container's door to the store is resolved once, from the
// environment, when `server/components.ts` loads: the unit suite's own process has none.
//
// It prints one JSON object: what each step answered. The test reads that, and a file every
// module under test appends its name to if its top level ever runs.

import { z } from 'zod';

import { CANVAS_ID_HEADER } from '../shared/bridge-wire.ts';
import { createStore } from '../src/store.ts';
import { createCanvasToolDefs } from './agent.ts';
import { handleRequest } from './bridge.ts';
import { huddleBridgeHeaders } from './voice-agent/guests.ts';

const Env = z.object({
  HELD_PHASE: z.enum(['held', 'approved']),
  HELD_CHAT_CANVAS: z.string().min(1),
  HELD_VOICE_CANVAS: z.string().min(1),
  HELD_MEMBER_CANVAS: z.string().min(1),
  HELD_GUEST_AUTHOR: z.string().min(1),
});
const env = Env.parse(process.env);

type Answer = { text: string; isError: boolean };
type Def = { name: string; handler: (args: never, extra: never) => Promise<{ content: Array<{ text?: string }>; isError?: boolean }> };

/** A module whose top level leaves a line in the marker file when it is imported, and whose
 *  one command leaves another when it is run. */
const source = (name: string) => `import { appendFileSync } from 'node:fs';
import { z } from 'zod';
appendFileSync(process.env.HELD_MARK, 'imported:${name}\\n');
export const commands = {
  bump: {
    args: z.object({}),
    run: (data) => {
      appendFileSync(process.env.HELD_MARK, 'ran:${name}\\n');
      return { ...data, n: 1 };
    },
  },
};
export default function ${name}() { return null; }
`;

/** One turn on one canvas: the tool handlers its model is given, over a document of its own. */
function turn(canvasId: string, author: string | null, guest: boolean) {
  const store = createStore([]);
  const defs = createCanvasToolDefs(store, undefined, undefined, canvasId, undefined, undefined, undefined, undefined, author, guest) as unknown as Def[];
  const call = async (name: string, args: unknown): Promise<Answer> => {
    const def = defs.find((d) => d.name === name);
    if (!def) return { text: `no tool ${name}`, isError: true };
    const out = await def.handler(args as never, undefined as never);
    return { text: out.content.map((c) => c.text ?? '').join(''), isError: out.isError === true };
  };
  /** Place an instance of `module` and call its one command, as the model would. */
  const placeAndCall = async (module: string): Promise<Answer> => {
    await call('place_component', { module, x: 0, y: 0 });
    const id = store.getState().shapes.find((s) => s.type === 'component' && s.module === module)?.id;
    return call('call_component', { id, command: 'bump' });
  };
  return { call, placeAndCall };
}

const guestTurn = (canvasId: string) => turn(canvasId, env.HELD_GUEST_AUTHOR, true);
const memberTurn = (canvasId: string) => turn(canvasId, 'u_member', false);

/** A bridge call exactly as the huddle's worker makes it once a guest has been in its room. */
const voice = (canvasId: string, method: string, path: string, body: unknown) =>
  handleRequest(new Request(`http://localhost${path}`, { method, headers: huddleBridgeHeaders(canvasId, { seen: true }), body: JSON.stringify(body) }));

const out: Record<string, unknown> = {};

if (env.HELD_PHASE === 'held') {
  // The control: a canvas only a member has written on. Its command is imported and run, so
  // the marker file is shown to see an import when there is one.
  const control = memberTurn(env.HELD_MEMBER_CANVAS);
  out.memberWrite = await control.call('write_component', { module: 'ByMember', source: source('ByMember') });
  out.memberCall = await control.placeAndCall('ByMember');

  // Chat. A member wrote one module here; then a guest's turn writes another, places it and
  // calls it; then the guest's turn and a member's turn each call the member's module, which
  // sits in the same directory as the guest's.
  out.chatMemberWrite = await memberTurn(env.HELD_CHAT_CANVAS).call('write_component', { module: 'Sibling', source: source('ChatSibling') });
  const guest = guestTurn(env.HELD_CHAT_CANVAS);
  out.chatGuestWrite = await guest.call('write_component', { module: 'ByGuest', source: source('ChatByGuest') });
  out.chatGuestCallsOwn = await guest.placeAndCall('ByGuest');
  out.chatGuestCallsSibling = await guest.placeAndCall('Sibling');
  out.chatMemberCallsGuests = await memberTurn(env.HELD_CHAT_CANVAS).placeAndCall('ByGuest');
  out.chatMemberCallsSibling = await memberTurn(env.HELD_CHAT_CANVAS).placeAndCall('Sibling');
  // An edit by the guest is a write by the guest too.
  out.chatGuestEdit = await guest.call('edit_component', { module: 'ByGuest', old_string: 'n: 1', new_string: 'n: 2' });
  out.chatGuestCallsAfterEdit = await guest.placeAndCall('ByGuest');
  // A member's turn cannot make the guest's text a member's short of approving it: not by an
  // edit in place, and not by restoring a version the guest wrote.
  out.chatMemberEditsGuests = await memberTurn(env.HELD_CHAT_CANVAS).call('edit_component', { module: 'ByGuest', old_string: 'n: 2', new_string: 'n: 3' });
  const patched = await handleRequest(
    new Request('http://localhost/api/components/ByGuest', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', [CANVAS_ID_HEADER]: env.HELD_CHAT_CANVAS, 'x-canvas-author': 'u_member' },
      body: JSON.stringify({ old_string: 'n: 2', new_string: 'n: 3' }),
    }),
  );
  out.memberDoorEditStatus = patched.status;
  out.chatMemberRestoresGuests = await memberTurn(env.HELD_CHAT_CANVAS).call('restore_component', { module: 'ByGuest', version: 1 });
  out.chatMemberCallsAfterRestore = await memberTurn(env.HELD_CHAT_CANVAS).placeAndCall('ByGuest');

  // Voice. The worker writes a component with a guest in its room (its own door, its own
  // headers); the worker's door then refuses it a command call, and a turn that calls the
  // module, a member's included, does not import it.
  const wrote = await voice(env.HELD_VOICE_CANVAS, 'PUT', '/api/components/ByVoice', { source: source('VoiceByVoice') });
  out.voiceWriteStatus = wrote.status;
  const called = await voice(env.HELD_VOICE_CANVAS, 'POST', '/api/components/call', { id: 'shape:any', command: 'bump', args: {} });
  out.voiceCallStatus = called.status;
  out.voiceMemberCalls = await memberTurn(env.HELD_VOICE_CANVAS).placeAndCall('ByVoice');
  out.voiceGuestCalls = await guestTurn(env.HELD_VOICE_CANVAS).placeAndCall('ByVoice');
} else {
  // After a member approved both: the same calls now import and run.
  out.chatMemberCallsGuests = await memberTurn(env.HELD_CHAT_CANVAS).placeAndCall('ByGuest');
  out.voiceMemberCalls = await memberTurn(env.HELD_VOICE_CANVAS).placeAndCall('ByVoice');
}

console.log(`HELD_DRIVER_RESULT ${JSON.stringify(out)}`);
process.exit(0);
