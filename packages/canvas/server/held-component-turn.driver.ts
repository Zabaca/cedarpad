// Run by server/held-component-turn.test.ts as a process of its own, with a Record store in
// front of it. It is the container's half of a turn, with nothing stood in for: the real tool
// handlers a chat turn's model is given, the real bridge door the voice worker calls, the real
// platform RPC client, and the real bundler and sandbox that `call_component` ends in.
//
// A process of its own because the container's door to the store is resolved once, from the
// environment, when `server/components.ts` loads: the unit suite's own process has none.
//
// It prints one JSON object: what each step answered. The test reads that, and a file this process
// appends to whenever it starts a command process for a module (`open`: the file is bundled and
// run there, ADR-0020). Commands run in a sandbox that can write no file, so "was it ever loaded"
// is read from the start of the process that would load it: a module no process was started for
// never ran.

import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';

import { z } from 'zod';

import { AGENT_CALL_HEADER, CANVAS_AUTHOR_HEADER, CANVAS_ID_HEADER } from '../shared/bridge-wire.ts';
import { createStore } from '../src/store.ts';
import { createCanvasToolDefs } from './agent.ts';
import { handleRequest } from './bridge.ts';
import { huddleBridgeHeaders } from './voice-agent/guests.ts';

const Env = z.object({
  HELD_MARK: z.string().min(1),
  HELD_PHASE: z.enum(['held', 'approved']),
  HELD_CHAT_CANVAS: z.string().min(1),
  HELD_VOICE_CANVAS: z.string().min(1),
  HELD_MEMBER_CANVAS: z.string().min(1),
  HELD_RESTORE_CANVAS: z.string().min(1),
  HELD_BURST_CANVAS: z.string().min(1),
  HELD_GUEST_AUTHOR: z.string().min(1),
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
    if (m.op === 'open' && m.file) appendFileSync(env.HELD_MARK, `opened:${basename(m.file, '.tsx')}\n`);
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

const guestTurn = (canvasId: string) => turn(canvasId, env.HELD_GUEST_AUTHOR, true);
const memberTurn = (canvasId: string) => turn(canvasId, 'u_member', false);

/** A bridge call exactly as the huddle's worker makes it once a guest has been in its room. */
const voice = (canvasId: string, method: string, path: string, body: unknown) =>
  handleRequest(new Request(`http://localhost${path}`, { method, headers: huddleBridgeHeaders(canvasId, { seen: true }), body: JSON.stringify(body) }));

/** A call on the bridge's door with the headers the edge would have put on it. */
const door = async (canvasId: string, method: string, path: string, headers: Record<string, string>, body?: unknown) => {
  const res = await handleRequest(
    new Request(`http://localhost${path}`, {
      method,
      headers: { 'content-type': 'application/json', [CANVAS_ID_HEADER]: canvasId, ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  return { status: res.status, text: await res.text() };
};
const asMember = { [CANVAS_AUTHOR_HEADER]: 'u_member' };
const asMembersAgent = { ...asMember, [AGENT_CALL_HEADER]: '1' };
const fileOf = (canvasId: string, module: string) => `src/canvas-${canvasId}/components/${module}.tsx`;

const out: Record<string, unknown> = {};

if (env.HELD_PHASE === 'held') {
  // The control: a canvas only a member has written on. Its command is run in a command
  // process, so the marker file is shown to see one when there is one.
  const control = memberTurn(env.HELD_MEMBER_CANVAS);
  out.memberWrite = await control.call('write_component', { module: 'ByMember', source: source('ByMember') });
  out.memberCall = await control.placeAndCall('ByMember');

  // What a member's side can do about a held Component short of approving it: bring back a
  // version a member wrote. A member's turn writes a module; a guest's turn writes over it; a
  // save over that is refused at the door whoever sends it (a member's own request and a
  // member's outside agent alike); restoring the member's version lifts the hold, and a
  // member's turn then imports and runs the MEMBER's text.
  const restoring = memberTurn(env.HELD_RESTORE_CANVAS);
  out.restoreMemberWrite = await restoring.call('write_component', { module: 'Taken', source: source('RestoreMember') });
  out.restoreGuestWrite = await guestTurn(env.HELD_RESTORE_CANVAS).call('write_component', { module: 'Taken', source: source('RestoreGuest') });
  out.restoreAgentPut = await door(env.HELD_RESTORE_CANVAS, 'PUT', '/api/components/Taken', asMembersAgent, { source: source('RestoreAgent') });
  out.restoreOwnPut = await door(env.HELD_RESTORE_CANVAS, 'PUT', '/api/components/Taken', asMember, { source: source('RestoreOwn') });
  out.restoreHeldCall = await restoring.placeAndCall('Taken');
  out.restoreMembersVersion = await restoring.call('restore_component', { module: 'Taken', version: 1 });
  out.restoreMemberCalls = await restoring.placeAndCall('Taken');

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
  // No agent makes the guest's text a member's, on a member's turn or anyone's: not by an
  // edit in place, not by writing the same text back whole (the turn, a member's agent
  // connected from outside, a caller with no author), not by reading it to copy it under
  // another name, and not by restoring a version the guest wrote.
  const member = memberTurn(env.HELD_CHAT_CANVAS);
  out.chatMemberReadsGuests = await member.call('read_component', { module: 'ByGuest' });
  out.chatGuestReadsOwn = await guest.call('read_component', { module: 'ByGuest' });
  out.chatMemberEditsGuests = await member.call('edit_component', { module: 'ByGuest', old_string: 'n: 2', new_string: 'n: 3' });
  out.chatMemberWritesGuests = await member.call('write_component', { module: 'ByGuest', source: source('ChatByGuest').replace('n: 1', 'n: 3') });
  out.memberDoorEdit = await door(env.HELD_CHAT_CANVAS, 'PATCH', '/api/components/ByGuest', asMember, { old_string: 'n: 2', new_string: 'n: 3' });
  out.agentDoorRead = await door(env.HELD_CHAT_CANVAS, 'GET', '/api/components/ByGuest', asMembersAgent);
  out.agentDoorWrite = await door(env.HELD_CHAT_CANVAS, 'PUT', '/api/components/ByGuest', asMembersAgent, { source: source('ChatByGuest').replace('n: 1', 'n: 3') });
  out.unattributedDoorWrite = await door(env.HELD_CHAT_CANVAS, 'PUT', '/api/components/ByGuest', {}, { source: source('ChatByGuest').replace('n: 1', 'n: 3') });
  out.chatMemberRestoresGuests = await memberTurn(env.HELD_CHAT_CANVAS).call('restore_component', { module: 'ByGuest', version: 1 });
  out.chatMemberCallsAfterRestore = await memberTurn(env.HELD_CHAT_CANVAS).placeAndCall('ByGuest');

  // Voice. The worker writes a component with a guest in its room (its own door, its own
  // headers); the worker's door then refuses it a command call, and a turn that calls the
  // module, a member's included, does not run it.
  const wrote = await voice(env.HELD_VOICE_CANVAS, 'PUT', '/api/components/ByVoice', { source: source('VoiceByVoice') });
  out.voiceWriteStatus = wrote.status;
  const called = await voice(env.HELD_VOICE_CANVAS, 'POST', '/api/components/call', { id: 'shape:any', command: 'bump', args: {} });
  out.voiceCallStatus = called.status;
  out.voiceMemberCalls = await memberTurn(env.HELD_VOICE_CANVAS).placeAndCall('ByVoice');
  out.voiceGuestCalls = await guestTurn(env.HELD_VOICE_CANVAS).placeAndCall('ByVoice');

  // Saves to one component that overlap. Each is two steps (the Record, then the file); the
  // test compares the file left on disk with the last version the store holds.
  const versions = Array.from({ length: 12 }, (_, i) => `export default function Burst() { return null; } // save ${i}\n`);
  const saved = await Promise.all(versions.map((v) => voice(env.HELD_BURST_CANVAS, 'PUT', '/api/components/Burst', { source: v })));
  out.burstStatuses = saved.map((r) => r.status);
  out.burstFile = readFileSync(fileOf(env.HELD_BURST_CANVAS, 'Burst'), 'utf8');
  // And the file written again from the store, as the edge asks before an approval: whatever
  // is on disk, it ends as the store's text.
  writeFileSync(fileOf(env.HELD_BURST_CANVAS, 'Burst'), 'export default () => "not what the store holds";\n');
  out.render = await door(env.HELD_BURST_CANVAS, 'POST', '/api/components/Burst/render', asMember, {});
  out.renderedFile = readFileSync(fileOf(env.HELD_BURST_CANVAS, 'Burst'), 'utf8');
  out.renderMissing = await door(env.HELD_BURST_CANVAS, 'POST', '/api/components/NeverWritten/render', asMember, {});
  out.renderMissingLeftAFile = existsSync(fileOf(env.HELD_BURST_CANVAS, 'NeverWritten'));
} else {
  // After a member approved both: the same calls now import and run.
  out.chatMemberCallsGuests = await memberTurn(env.HELD_CHAT_CANVAS).placeAndCall('ByGuest');
  out.voiceMemberCalls = await memberTurn(env.HELD_VOICE_CANVAS).placeAndCall('ByVoice');
}

console.log(`HELD_DRIVER_RESULT ${JSON.stringify(out)}`);
process.exit(0);
