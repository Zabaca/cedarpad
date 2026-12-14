// A Component a guest wrote runs for members like any other, and a guest still cannot write over
// what a member wrote or move anything into the shared library (canvas ADR-0021).
//
// `call_component` ends in bundling the module's file and running its commands in a sandbox
// (server/component-commands.ts), in the workspace container's own process, which serves every
// member of the workspace. The sandbox is what makes a guest's code safe to run there, so nothing
// holds it back: a guest's turn, a member's turn, and a Component the voice agent wrote all run
// it. What a guest's side may write is decided at the edge, on the store.
//
// This drives the container's real half (server/guest-component-turn.driver.ts, a process of
// its own) against the edge's real half: the platform RPC over a database built from the
// migrations. The driver leaves a line in a marker file whenever the container starts a command
// process to open a module, so "was run" is read from the file system, not from what a
// handler said.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createClient } from '@libsql/client';
import { HUDDLE_AUTHOR } from '../shared/guest-author.ts';
import { PLATFORM_RPC_PATH } from '../shared/platform-rpc.ts';
import { makeDb } from '../web-poc/lib/db/index.ts';
import * as canvasRegistry from '../web-poc/lib/db/queries/canvases.ts';
import { componentStore } from '../worker/component-store.ts';
import { handlePlatformRpc } from '../worker/platform-rpc.ts';
import { d1RecordStore } from '../worker/record-store.ts';

const SECRET = 'guest-turn-test-secret-not-a-real-one';
const WORKSPACE = 'ws_guestturn';
const GUEST = 'guest:0123456789ab';
const PACKAGE_DIR = fileURLToPath(new URL('..', import.meta.url));
const MIGRATIONS_DIR = fileURLToPath(new URL('../web-poc/lib/db/migrations', import.meta.url));

type Answer = { text: string; isError: boolean };
type Steps = Record<string, Answer> & {
  voiceWriteStatus?: number;
  voiceCallStatus?: number;
  voiceOverMemberStatus?: number;
  voiceOverMemberText?: string;
  burstStatuses?: number[];
  burstFile?: string;
};

let db: ReturnType<typeof makeDb>;
let edge: ReturnType<typeof Bun.serve>;
let scratch: string;
let mark: string;
let canvases: { chat: string; voice: string; member: string; burst: string };

beforeAll(async () => {
  rmSync(join(PACKAGE_DIR, 'shared', 'components', 'ByGuest.tsx'), { force: true });
  const client = createClient({ url: ':memory:' });
  for (const f of readdirSync(MIGRATIONS_DIR).filter((n) => n.endsWith('.sql')).sort()) {
    for (const part of readFileSync(`${MIGRATIONS_DIR}/${f}`, 'utf8').split('--> statement-breakpoint')) {
      const stmt = part.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n').trim();
      if (stmt) await client.execute(stmt);
    }
  }
  db = makeDb(client);
  const canvas = async (name: string) => (await canvasRegistry.create(db, { workspaceId: WORKSPACE, name })).id;
  canvases = {
    chat: await canvas('Chat'),
    voice: await canvas('Voice'),
    member: await canvas('Member'),
    burst: await canvas('Burst'),
  };
  edge = Bun.serve({
    port: 0,
    fetch: (req) =>
      new URL(req.url).pathname === PLATFORM_RPC_PATH
        ? handlePlatformRpc(req, { BETTER_AUTH_SECRET: SECRET } as never, { db })
        : new Response('not found', { status: 404 }),
  });
  scratch = mkdtempSync(join(tmpdir(), 'cedarpad-guest-turn-'));
  mark = join(scratch, 'mark');
});

// The promoted module is written to the shared library's folder on disk, which is the package's.
const SHARED_FILE = join(PACKAGE_DIR, 'shared', 'components', 'ByGuest.tsx');

afterAll(() => {
  edge?.stop(true);
  rmSync(SHARED_FILE, { force: true });
  if (scratch) rmSync(scratch, { recursive: true, force: true });
  for (const id of Object.values(canvases ?? {})) rmSync(join(PACKAGE_DIR, 'src', `canvas-${id}`), { recursive: true, force: true });
});

/** The container's half, as a process with this test's edge in front of it. */
async function container(): Promise<Steps> {
  const child = Bun.spawn([process.execPath, 'server/guest-component-turn.driver.ts'], {
    cwd: PACKAGE_DIR,
    env: {
      ...process.env,
      PLATFORM_RPC_ORIGIN: `http://127.0.0.1:${edge.port}`,
      BETTER_AUTH_SECRET: SECRET,
      WORKSPACE_KEY: '',
      CANVAS_WORKSPACE: WORKSPACE,
      GUEST_MARK: mark,
      GUEST_CHAT_CANVAS: canvases.chat,
      GUEST_VOICE_CANVAS: canvases.voice,
      GUEST_MEMBER_CANVAS: canvases.member,
      GUEST_BURST_CANVAS: canvases.burst,
      GUEST_AUTHOR: GUEST,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  const line = stdout.split('\n').find((l) => l.startsWith('GUEST_DRIVER_RESULT '));
  if (code !== 0 || !line) throw new Error(`the container half exited ${code}:\n${stderr}\n${stdout}`);
  return JSON.parse(line.slice('GUEST_DRIVER_RESULT '.length));
}

/** Which modules the container started a command process for, in order. */
const marks = () => (existsSync(mark) ? readFileSync(mark, 'utf8').split('\n').filter(Boolean) : []);
const store = () => componentStore(d1RecordStore(db));
const key = (canvasId: string | null, name: string) => ({ workspaceId: WORKSPACE, canvasId, name });

describe('a Component a guest wrote and the server', () => {
  test(
    'is run by call_component for a guest and for a member, and a guest writes over nothing a member wrote',
    async () => {
      const steps = await container();

      // The control: a member's module on a canvas no guest touched is run, which is what shows
      // the marker file would have caught anything else.
      expect(steps.memberWrite).toMatchObject({ isError: false });
      expect(steps.memberCall).toMatchObject({ isError: false });

      // Chat: the guest's turn wrote a module and its command runs, on the guest's turn and on a
      // member's, beside a member's own module in the same directory. Nothing is held back, and
      // the guest is not told that members see a placeholder.
      expect(steps.chatGuestWrite).toMatchObject({ isError: false });
      expect(steps.chatGuestWrite?.text).not.toContain('placeholder');
      for (const step of ['chatGuestCallsOwn', 'chatMemberCallsGuests', 'chatMemberCallsSibling', 'chatGuestCallsAfterEdit'] as const) {
        expect(steps[step], step).toMatchObject({ isError: false });
        expect(steps[step]?.text, step).toContain('Ran ');
      }
      expect(steps.chatGuestEdit).toMatchObject({ isError: false });
      // A member's agent is told which Components a guest wrote, the kind of writer and no more.
      expect(steps.chatMemberLists?.text).toContain('ByGuest (written by a guest)');
      expect(steps.chatMemberLists?.text).toMatch(/^Sibling$/m);
      expect(steps.chatMemberLists?.text).not.toContain('guest:');

      // What a guest's turn may not do, each refused with a reason and a way forward, and none
      // of them changed the member's module: write over it, edit it, restore it.
      for (const step of ['chatGuestWritesMembers', 'chatGuestEditsMembers', 'chatGuestRestoresMembers'] as const) {
        expect(steps[step]?.isError, step).toBe(true);
        expect(steps[step]?.text, step).toContain('written by a member');
        expect(steps[step]?.text, step).toContain('another name');
      }
      expect((await store().history(key(canvases.chat, 'Sibling'))).map((v) => v.createdBy)).toEqual(['u_member']);
      // Nor can it promote: not offered to a guest's turn, and refused by the handler.
      expect(steps.chatGuestPromotes?.isError).toBe(true);
      expect(steps.chatGuestPromotes?.text).toContain('not available in a guest conversation');

      // A member's agent reads what the guest wrote like any canvas text. It cannot put it in
      // the shared library until a member has changed it: the edit is what makes it theirs, and
      // from then on the guest is out of it. Then it moves.
      expect(steps.chatMemberReadsGuests).toMatchObject({ isError: false });
      expect(steps.chatMemberReadsGuests?.text).toContain('source-marker:ChatByGuest');
      expect(steps.chatMemberPromotesGuests?.isError).toBe(true);
      expect(steps.chatMemberPromotesGuests?.text).toContain('no member has changed it since');
      expect(steps.chatMemberEditsGuests).toMatchObject({ isError: false });
      expect(steps.chatGuestWritesAfterMember?.isError).toBe(true);
      expect(steps.chatGuestWritesAfterMember?.text).toContain('written by a member');
      expect(steps.chatMemberPromotes).toMatchObject({ isError: false });
      expect(await store().read(key(canvases.chat, 'ByGuest'))).toBeNull();
      expect(await d1RecordStore(db).head(key(null, 'ByGuest'))).toMatchObject({ updatedBy: 'u_member' });
      expect((await store().history(key(null, 'ByGuest'))).map((v) => v.createdBy)).toEqual(['u_member', 'u_member', GUEST, GUEST]);

      // Voice: the worker's write landed as the huddle's, its own door refuses it a command call,
      // a member's turn runs what it wrote, and its write over a member's module is refused.
      expect(steps.voiceWriteStatus).not.toBe(403);
      expect(await d1RecordStore(db).head(key(canvases.voice, 'ByVoice'))).toMatchObject({ updatedBy: HUDDLE_AUTHOR });
      expect(steps.voiceCallStatus).toBe(403);
      expect(steps.voiceMemberCalls).toMatchObject({ isError: false });
      expect(steps.voiceOverMemberStatus).toBe(400);
      expect(steps.voiceOverMemberText).toContain('written by a member');
      expect(await store().read(key(canvases.voice, 'VoiceSibling'))).toContain('VoiceSibling');

      // Twelve overlapping saves to one component: all accepted, twelve versions, and the file
      // on disk is the text of the LAST version the store holds, not of an earlier one. (The
      // statuses are the room's: this process has none to tell.)
      expect(steps.burstStatuses).toEqual(Array(12).fill(502));
      const burst = await store().read(key(canvases.burst, 'Burst'));
      expect(await store().history(key(canvases.burst, 'Burst'))).toHaveLength(12);
      expect(steps.burstFile).toBe(burst as string);

      // What the container started a process to run: the control, then the guest's module on the
      // guest's turn, on a member's turn, and after the guest's own edit; a member's module; and
      // the voice agent's module on a member's turn.
      expect(marks()).toEqual(['opened:ByMember', 'opened:ByGuest', 'opened:ByGuest', 'opened:Sibling', 'opened:ByGuest', 'opened:ByVoice']);
    },
    120_000,
  );
});
