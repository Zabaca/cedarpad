// A Component a guest wrote is not run by the server either.
//
// `call_component` ends in bundling the module's file and running its commands in a sandbox
// (server/component-commands.ts), in the workspace container's own process, which serves every
// member of the workspace. The sandbox keeps what a Component runs from the container, but a
// guest's Component is still not run for anyone until a member approves it, so what holds it
// back from a member's browser has to hold it back there too, on a guest's turn and on a
// member's, written through a chat or through the voice agent.
//
// This drives the container's real half (server/held-component-turn.driver.ts, a process of
// its own) against the edge's real half: the platform RPC over a database built from the
// migrations. The driver leaves a line in a marker file whenever the container starts a command
// process to open a module, so "never loaded" is read from the file system, not from what a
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

const SECRET = 'held-turn-test-secret-not-a-real-one';
const WORKSPACE = 'ws_heldturn';
const GUEST = 'guest:0123456789ab';
const PACKAGE_DIR = fileURLToPath(new URL('..', import.meta.url));
const MIGRATIONS_DIR = fileURLToPath(new URL('../web-poc/lib/db/migrations', import.meta.url));

type Answer = { text: string; isError: boolean };
type DoorAnswer = { status: number; text: string };
type Steps = Record<string, Answer> & {
  voiceWriteStatus?: number;
  voiceCallStatus?: number;
  burstStatuses?: number[];
  burstFile?: string;
  renderedFile?: string;
  renderMissingLeftAFile?: boolean;
} & Partial<Record<'restoreAgentPut' | 'restoreOwnPut' | 'memberDoorEdit' | 'agentDoorRead' | 'agentDoorWrite' | 'unattributedDoorWrite' | 'render' | 'renderMissing', DoorAnswer>>;

let db: ReturnType<typeof makeDb>;
let edge: ReturnType<typeof Bun.serve>;
let scratch: string;
let mark: string;
let canvases: { chat: string; voice: string; member: string; restore: string; burst: string };

beforeAll(async () => {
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
    restore: await canvas('Restore'),
    burst: await canvas('Burst'),
  };
  edge = Bun.serve({
    port: 0,
    fetch: (req) =>
      new URL(req.url).pathname === PLATFORM_RPC_PATH
        ? handlePlatformRpc(req, { BETTER_AUTH_SECRET: SECRET } as never, { db })
        : new Response('not found', { status: 404 }),
  });
  scratch = mkdtempSync(join(tmpdir(), 'cedarpad-held-turn-'));
  mark = join(scratch, 'mark');
});

afterAll(() => {
  edge?.stop(true);
  if (scratch) rmSync(scratch, { recursive: true, force: true });
  for (const id of Object.values(canvases ?? {})) rmSync(join(PACKAGE_DIR, 'src', `canvas-${id}`), { recursive: true, force: true });
});

/** The container's half, as a process with this test's edge in front of it. */
async function container(phase: 'held' | 'approved'): Promise<Steps> {
  const child = Bun.spawn([process.execPath, 'server/held-component-turn.driver.ts'], {
    cwd: PACKAGE_DIR,
    env: {
      ...process.env,
      PLATFORM_RPC_ORIGIN: `http://127.0.0.1:${edge.port}`,
      BETTER_AUTH_SECRET: SECRET,
      WORKSPACE_KEY: '',
      CANVAS_WORKSPACE: WORKSPACE,
      HELD_PHASE: phase,
      HELD_MARK: mark,
      HELD_CHAT_CANVAS: canvases.chat,
      HELD_VOICE_CANVAS: canvases.voice,
      HELD_MEMBER_CANVAS: canvases.member,
      HELD_RESTORE_CANVAS: canvases.restore,
      HELD_BURST_CANVAS: canvases.burst,
      HELD_GUEST_AUTHOR: GUEST,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  const line = stdout.split('\n').find((l) => l.startsWith('HELD_DRIVER_RESULT '));
  if (code !== 0 || !line) throw new Error(`the container half exited ${code}:\n${stderr}\n${stdout}`);
  return JSON.parse(line.slice('HELD_DRIVER_RESULT '.length));
}

/** Which modules the container started a command process for, in order. */
const marks = () => (existsSync(mark) ? readFileSync(mark, 'utf8').split('\n').filter(Boolean) : []);
const store = () => componentStore(d1RecordStore(db));
const key = (canvasId: string, name: string) => ({ workspaceId: WORKSPACE, canvasId, name });

describe('a held Component and the server', () => {
  let held: Awaited<ReturnType<typeof container>>;

  test(
    'is never loaded or run by call_component: a guest chat turn, a member turn, or after the voice agent wrote it',
    async () => {
      held = await container('held');

      // The control: a member's module on a canvas with nothing held is loaded and run,
      // which is what shows the marker file would have caught the others.
      expect(held.memberWrite).toMatchObject({ isError: false });
      expect(held.memberCall).toMatchObject({ isError: false });

      // Chat: the guest's turn wrote it, and the store says a guest did.
      expect(held.chatGuestWrite?.isError).toBe(false);
      expect(held.chatGuestWrite?.text).toContain('until one of them approves it');
      for (const step of ['chatGuestCallsOwn', 'chatGuestCallsSibling', 'chatMemberCallsGuests', 'chatMemberCallsSibling', 'chatGuestCallsAfterEdit', 'chatMemberCallsAfterRestore'] as const) {
        expect(held[step]?.isError, step).toBe(true);
        expect(held[step]?.text, step).toContain('that no member has approved');
      }
      // No agent made it a member's. The edit and the whole rewrite are refused on a member's
      // turn, at the door for a member's outside agent and for a caller with no author, and
      // each is told what a PERSON can do, never to write it again.
      expect(held.chatGuestEdit?.isError).toBe(false);
      for (const step of ['chatMemberEditsGuests', 'chatMemberWritesGuests'] as const) {
        expect(held[step]?.isError, step).toBe(true);
        expect(held[step]?.text, step).toContain("waiting for a member's approval");
        expect(held[step]?.text, step).toContain('Approve button');
        expect(held[step]?.text, step).not.toContain('write_component');
      }
      for (const step of ['memberDoorEdit', 'agentDoorWrite', 'unattributedDoorWrite'] as const) {
        expect(held[step]?.status, step).toBe(400);
        expect(held[step]?.text, step).toContain('Approve button');
      }
      // Nor is its source shown to any agent but the guest's own, so it cannot be copied
      // under another name: the refusal carries none of the module's text.
      expect(held.chatGuestReadsOwn).toMatchObject({ isError: false });
      expect(held.chatGuestReadsOwn?.text).toContain('source-marker');
      expect(held.chatMemberReadsGuests?.isError).toBe(true);
      expect(held.chatMemberReadsGuests?.text).toContain('not shown to an agent');
      expect(held.chatMemberReadsGuests?.text).not.toContain('source-marker');
      expect(held.agentDoorRead?.status).toBe(409);
      expect(held.agentDoorRead?.text).not.toContain('source-marker');
      // The restore lands as the guest's, and every version is still the guest's: three, so
      // none of the refused writes left one.
      expect(held.chatMemberRestoresGuests?.isError).toBe(false);
      expect(await store().held(key(canvases.chat, 'ByGuest'))).toEqual({ by: GUEST, rev: 3 }); // written, edited, restored
      expect((await store().history(key(canvases.chat, 'ByGuest'))).map((v) => v.createdBy)).toEqual([GUEST, GUEST, GUEST]);

      // Voice: the worker's write landed as the huddle's, its own door refuses it a command
      // call, and no turn imports what it wrote.
      expect(held.voiceWriteStatus).not.toBe(403);
      expect(await store().held(key(canvases.voice, 'ByVoice'))).toEqual({ by: HUDDLE_AUTHOR, rev: 1 });
      expect(held.voiceCallStatus).toBe(403);
      for (const step of ['voiceMemberCalls', 'voiceGuestCalls'] as const) {
        expect(held[step]?.isError, step).toBe(true);
        expect(held[step]?.text, step).toContain('the voice agent, in a huddle a guest had joined');
      }

      // Short of approving, the hold lifts one way: restoring a version a member wrote. A save
      // over the held Component is refused whoever sends it, a member's own request included
      // (a refused write is a 400), nothing of the guest's ran meanwhile, and after the
      // restore what runs is the member's text.
      expect(held.restoreMemberWrite?.isError).toBe(false);
      expect(held.restoreGuestWrite?.isError).toBe(false);
      for (const step of ['restoreAgentPut', 'restoreOwnPut'] as const) {
        expect(held[step]?.status, step).toBe(400);
        expect(held[step]?.text, step).toContain('Approve button');
      }
      expect(held.restoreHeldCall?.isError).toBe(true);
      expect(held.restoreMembersVersion?.isError).toBe(false);
      expect(await store().held(key(canvases.restore, 'Taken'))).toBeNull();
      expect((await store().history(key(canvases.restore, 'Taken'))).map((v) => v.createdBy)).toEqual(['u_member', GUEST, 'u_member']);
      expect(held.restoreMemberCalls).toMatchObject({ isError: false });

      // Twelve overlapping saves to one component: all accepted, twelve versions, and the file
      // on disk is the text of the LAST version the store holds, not of an earlier one.
      expect(held.burstStatuses).toEqual(Array(12).fill(502));
      const burst = await store().read(key(canvases.burst, 'Burst'));
      expect(await store().history(key(canvases.burst, 'Burst'))).toHaveLength(12);
      expect(held.burstFile).toBe(burst as string);
      // Writing the file again from the store (what an approval asks first) puts the store's
      // text back over whatever was on disk, and makes no file for a module with no Record.
      expect(held.render).toMatchObject({ status: 200 });
      expect(JSON.parse(held.render?.text ?? '{}')).toEqual({ ok: true, rendered: true });
      expect(held.renderedFile).toBe(burst as string);
      expect(JSON.parse(held.renderMissing?.text ?? '{}')).toEqual({ ok: true, rendered: false });
      expect(held.renderMissingLeftAFile).toBe(false);

      // What the container started a process to run: the control and the member's restored
      // version (the module `Taken`, which is the member's text again), and nothing of a guest's.
      expect(marks()).toEqual(['opened:ByMember', 'opened:Taken']);
    },
    120_000,
  );

  test(
    "after a member's approval of that version the same call loads and runs it",
    async () => {
      expect(await store().approve({ ...key(canvases.chat, 'ByGuest'), rev: 3, userId: 'u_member' })).toEqual({ rev: 4 });
      expect(await store().approve({ ...key(canvases.voice, 'ByVoice'), rev: 1, userId: 'u_member' })).toEqual({ rev: 2 });

      const approved = await container('approved');

      // The command ran: the call answers only after its result was written to the instance.
      expect(approved.chatMemberCallsGuests).toMatchObject({ isError: false });
      expect(approved.chatMemberCallsGuests?.text).toContain('Ran ByGuest.bump');
      expect(approved.voiceMemberCalls).toMatchObject({ isError: false });
      expect(approved.voiceMemberCalls?.text).toContain('Ran ByVoice.bump');
      expect(marks().slice(2)).toEqual(['opened:ByGuest', 'opened:ByVoice']);
    },
    120_000,
  );
});
