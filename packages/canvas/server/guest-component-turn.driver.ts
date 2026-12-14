// Run by server/guest-component-turn.test.ts as a process of its own, with a Record store in
// front of it. It is the container's half of a turn, with nothing stood in for: the real tool
// handlers a chat turn's model is given, the real bridge door the voice worker calls, the real
// platform RPC client, and the real bundler and sandbox that `call_component` ends in.
//
// A process of its own because the container's door to the store is resolved once, from the
// environment, when `server/components.ts` loads: the unit suite's own process has none.
//
// It prints one JSON object: what each step answered. The test reads that, and a file this process
// appends to whenever it starts a command process for a module (`open`: the file is bundled and
// run there, ADR-0020). Commands run in a sandbox that can write no file, so "was it run" is read
// from the start of the process that would run it.

import { appendFileSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';

import { z } from 'zod';

import { createStore } from '../src/store.ts';
import { createCanvasToolDefs } from './agent.ts';
import { handleRequest } from './bridge.ts';
import { huddleBridgeHeaders } from './voice-agent/guests.ts';

const Env = z.object({
  GUEST_MARK: z.string().min(1),
  GUEST_CHAT_CANVAS: z.string().min(1),
  GUEST_VOICE_CANVAS: z.string().min(1),
  GUEST_MEMBER_CANVAS: z.string().min(1),
  GUEST_BURST_CANVAS: z.string().min(1),
  GUEST_AUTHOR: z.string().min(1),
});
const env = Env.parse(process.env);

type Answer = { text: string; isError: boolean };
type Def = { name: string; handler: (args: never, extra: never) => Promise<{ content: Array<{ text?: string }>; isError?: boolean }> };

/** A module with one command, and a marker string the tests look for in what an agent is shown. */
const source = (name: string) => `import { z } from 'zod';
export const marker = 'source-marker:${name}';
export const commands = {
  bump: {
    args: z.object({}),
    run: (data) => ({ ...data, n: 1 }),
  },
};
export default function ${name}() { return null; }
`;

// Every command process the container starts, by the module it was started to open.
const realSpawn = Bun.spawn;
Bun.spawn = ((command: string[], options: Parameters<typeof Bun.spawn>[1]) => {
  const child = realSpawn(command, options) as ReturnType<typeof Bun.spawn>;
  const send = child.send.bind(child);
  child.send = (message: unknown) => {
    const m = message as { op?: string; file?: string };
    if (m.op === 'open' && m.file) appendFileSync(env.GUEST_MARK, `opened:${basename(m.file, '.tsx')}\n`);
    return send(message);
  };
  return child;
}) as typeof Bun.spawn;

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

const guestTurn = (canvasId: string) => turn(canvasId, env.GUEST_AUTHOR, true);
const memberTurn = (canvasId: string) => turn(canvasId, 'u_member', false);

/** A bridge call exactly as the huddle's worker makes it once a guest has been in its room. */
const voice = (canvasId: string, method: string, path: string, body: unknown) =>
  handleRequest(new Request(`http://localhost${path}`, { method, headers: huddleBridgeHeaders(canvasId, { seen: true }), body: JSON.stringify(body) }));

const out: Record<string, unknown> = {};

// The control: a canvas only a member has written on. Its command is run in a command process,
// so the marker file is shown to see one when there is one.
const control = memberTurn(env.GUEST_MEMBER_CANVAS);
out.memberWrite = await control.call('write_component', { module: 'ByMember', source: source('ByMember') });
out.memberCall = await control.placeAndCall('ByMember');

// Chat. A member wrote one module here; then a guest's turn writes another, places it and calls
// it, and a member's turn calls the guest's. The guest's turn then tries what it may not: write
// over the member's module, edit it, restore it, promote the guest's own.
out.chatMemberWrite = await memberTurn(env.GUEST_CHAT_CANVAS).call('write_component', { module: 'Sibling', source: source('ChatSibling') });
const guest = guestTurn(env.GUEST_CHAT_CANVAS);
out.chatGuestWrite = await guest.call('write_component', { module: 'ByGuest', source: source('ChatByGuest') });
out.chatGuestCallsOwn = await guest.placeAndCall('ByGuest');
out.chatMemberCallsGuests = await memberTurn(env.GUEST_CHAT_CANVAS).placeAndCall('ByGuest');
out.chatMemberCallsSibling = await memberTurn(env.GUEST_CHAT_CANVAS).placeAndCall('Sibling');
out.chatGuestEdit = await guest.call('edit_component', { module: 'ByGuest', old_string: 'n: 1', new_string: 'n: 2' });
out.chatGuestCallsAfterEdit = await guest.placeAndCall('ByGuest');
out.chatMemberLists = await memberTurn(env.GUEST_CHAT_CANVAS).call('list_components', {});
out.chatGuestWritesMembers = await guest.call('write_component', { module: 'Sibling', source: source('ChatTaken') });
out.chatGuestEditsMembers = await guest.call('edit_component', { module: 'Sibling', old_string: 'n: 1', new_string: 'n: 9' });
out.chatGuestRestoresMembers = await guest.call('restore_component', { module: 'Sibling', version: 1 });
out.chatGuestPromotes = await guest.call('promote_component', { module: 'ByGuest' });

// What a member's agent may do with what a guest wrote: read it, and run it (above). Promote it
// only once a member has changed it; the change is what makes it the member's.
const member = memberTurn(env.GUEST_CHAT_CANVAS);
out.chatMemberReadsGuests = await member.call('read_component', { module: 'ByGuest' });
out.chatMemberPromotesGuests = await member.call('promote_component', { module: 'ByGuest' });
out.chatMemberEditsGuests = await member.call('edit_component', { module: 'ByGuest', old_string: 'n: 2', new_string: 'n: 3' });
out.chatGuestWritesAfterMember = await guest.call('write_component', { module: 'ByGuest', source: source('ChatByGuest') });
out.chatMemberPromotes = await member.call('promote_component', { module: 'ByGuest' });

// Voice. The worker writes a component with a guest in its room (its own door, its own headers):
// a new module lands, its door refuses it a command call, a member's turn runs the new module,
// and its write over a member's module is refused like a guest's.
const wrote = await voice(env.GUEST_VOICE_CANVAS, 'PUT', '/api/components/ByVoice', { source: source('VoiceByVoice') });
out.voiceWriteStatus = wrote.status;
const called = await voice(env.GUEST_VOICE_CANVAS, 'POST', '/api/components/call', { id: 'shape:any', command: 'bump', args: {} });
out.voiceCallStatus = called.status;
out.voiceMemberCalls = await memberTurn(env.GUEST_VOICE_CANVAS).placeAndCall('ByVoice');
await memberTurn(env.GUEST_VOICE_CANVAS).call('write_component', { module: 'VoiceSibling', source: source('VoiceSibling') });
const overMember = await voice(env.GUEST_VOICE_CANVAS, 'PUT', '/api/components/VoiceSibling', { source: source('VoiceTaken') });
out.voiceOverMemberStatus = overMember.status;
out.voiceOverMemberText = await overMember.text();

// Saves to one component that overlap. Each is two steps (the Record, then the file); the test
// compares the file left on disk with the last version the store holds.
const versions = Array.from({ length: 12 }, (_, i) => `export default function Burst() { return null; } // save ${i}\n`);
const saved = await Promise.all(versions.map((v) => voice(env.GUEST_BURST_CANVAS, 'PUT', '/api/components/Burst', { source: v })));
out.burstStatuses = saved.map((r) => r.status);
out.burstFile = readFileSync(`src/canvas-${env.GUEST_BURST_CANVAS}/components/Burst.tsx`, 'utf8');

console.log(`GUEST_DRIVER_RESULT ${JSON.stringify(out)}`);
process.exit(0);
