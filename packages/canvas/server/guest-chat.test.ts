// Guest chat confinement at the bridge (PRD #220 slice 6, ADR-0015).
//
// The edge stamps `x-guest-canvas: <canvasId>` on EVERY proxied guest request (the guest
// gate already confined the path set). Bridge-side this header means: member conversations
// are view-only (a guest send to an established, non-guest chat is 403), a guest may start
// and continue their OWN chats addressed to exactly that canvas, and the shared chat SSE
// delivers a guest only the frames of chats known to live on that canvas.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { broadcastChatEvent, chatHub, handleRequest, onSessionStart, sendToChat, setChatTurnDispatcher } from './bridge.ts';
import { UNKNOWN_GUEST_AUTHOR } from '../shared/guest-author.ts';

const guestSend = (chatId: string, canvas: string | null, guestCanvas = 'cv_g', body: unknown = { message: 'hi' }) =>
  new Request(`http://localhost/api/chat/${encodeURIComponent(chatId)}/send`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-guest-canvas': guestCanvas,
      ...(canvas ? { 'x-canvas-id': canvas } : {}),
    },
    body: JSON.stringify(body),
  });

const fakeSubscriber = (): ReadableStreamDefaultController =>
  ({ enqueue() {}, close() {}, error() {} }) as unknown as ReadableStreamDefaultController;

describe('guest sends (#220 slice 6)', () => {
  let restore: () => void = () => {};
  let dispatched: string[] = [];

  beforeEach(() => {
    dispatched = [];
    chatHub.subscribe(fakeSubscriber()); // sends need a subscriber (425 guard)
    restore = setChatTurnDispatcher((chatId) => {
      dispatched.push(chatId);
    });
  });
  afterEach(() => {
    restore();
    chatHub.resetForTests();
  });

  test("a guest starts their OWN chat on the link's canvas: 202, dispatched", async () => {
    const res = await handleRequest(guestSend(`guest_new_${Date.now()}`, 'cv_g'));
    expect(res.status).toBe(202);
    expect(dispatched).toHaveLength(1);
  });

  test('a guest send addressed to ANOTHER canvas — or to none — is 403, nothing dispatched', async () => {
    for (const canvas of ['cv_other', null]) {
      const res = await handleRequest(guestSend('guest_stray', canvas));
      expect(res.status).toBe(403);
    }
    expect(dispatched).toEqual([]);
  });

  test('a guest send into an ESTABLISHED member conversation is 403 (view-only), nothing dispatched', async () => {
    onSessionStart('member_chat_1', 'sess_member_1', 'cv_g');
    const res = await handleRequest(guestSend('member_chat_1', 'cv_g'));
    expect(res.status).toBe(403);
    expect(dispatched).toEqual([]);
  });

  test('a guest CAN continue the chat they started (it is theirs, not view-only)', async () => {
    const chatId = `guest_mine_${Date.now()}`;
    await handleRequest(guestSend(chatId, 'cv_g'));
    // The first turn established a session for it — a member chat would now be locked.
    onSessionStart(chatId, 'sess_guest_1', 'cv_g');
    const res = await handleRequest(guestSend(chatId, 'cv_g'));
    expect(res.status).toBe(202);
    expect(dispatched).toEqual([chatId, chatId]);
  });
});

// A guest's turn is dispatched AS a guest's turn: that flag is what leaves `write_skill`, the
// shared library and cross-chat messaging out of its agent's tools (GUEST_DENIED_TOOLS,
// server/agent.ts). It is the dispatcher's last argument, set from the edge-stamped header and
// from nothing a guest can write.
describe('a guest send is dispatched as a guest turn', () => {
  let restore: () => void = () => {};
  let dispatched: unknown[][] = [];

  beforeEach(() => {
    dispatched = [];
    chatHub.subscribe(fakeSubscriber());
    restore = setChatTurnDispatcher((...args) => {
      dispatched.push(args);
    });
  });
  afterEach(() => {
    restore();
    chatHub.resetForTests();
  });

  const GUEST_ARG = 12; // runChatTurn(chatId, message, …, viewer, author, guest)

  test('the turn carries guest = true, a guest author, and no viewer or external MCP tokens', async () => {
    const res = await handleRequest(guestSend(`guest_flag_${Date.now()}`, 'cv_g'));
    expect(res.status).toBe(202);
    expect(dispatched).toHaveLength(1);
    const args = dispatched[0] as unknown[];
    expect(args[GUEST_ARG]).toBe(true);
    expect(args.slice(8, 11)).toEqual([undefined, undefined, undefined]); // mcpTokens, opt-outs, viewer
    // The author is a guest's mark even when the edge stamped none: what the turn's agent
    // writes is then bounded as a guest's (shared/guest-author.ts), never a member's or nobody's.
    expect(args[11]).toBe(UNKNOWN_GUEST_AUTHOR);
  });

  test('the turn is by the link the edge stamped', async () => {
    const req = guestSend(`guest_link_${Date.now()}`, 'cv_g');
    req.headers.set('x-canvas-author', 'guest:0123456789ab');
    await handleRequest(req);
    expect((dispatched[0] as unknown[])[11]).toBe('guest:0123456789ab');
  });

  test('a guest cannot claim to be a member: a member-shaped author on a guest request is not kept', async () => {
    const req = guestSend(`guest_claim_${Date.now()}`, 'cv_g');
    req.headers.set('x-canvas-author', 'u_member');
    req.headers.set('x-canvas-viewer', 'u_member');
    await handleRequest(req);
    const args = dispatched[0] as unknown[];
    expect(args[GUEST_ARG]).toBe(true);
    expect(args[10]).toBeUndefined();
    expect(args[11]).toBe(UNKNOWN_GUEST_AUTHOR);
  });

  test('a member send is not a guest turn', async () => {
    const res = await handleRequest(
      new Request(`http://localhost/api/chat/member_flag_${Date.now()}/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-canvas-id': 'cv_g', 'x-canvas-author': 'u_member' },
        body: JSON.stringify({ message: 'hi' }),
      }),
    );
    expect(res.status).toBe(202);
    const args = dispatched[0] as unknown[];
    expect(args[GUEST_ARG]).toBe(false);
    expect(args[11]).toBe('u_member');
  });
});

// The skill upload route is the other way a skill is written. The edge gate denies it to a
// guest (worker/guest-gate.test.ts); this door refuses for itself, whatever the link grants.
describe('a guest cannot upload a skill through the bridge', () => {
  test('PUT /api/skills/:name with a guest header is 403 under every capability, and writes nothing', async () => {
    const { existsSync } = await import('node:fs');
    const { SKILLS_DIR } = await import('./skills.ts');
    const skill = `zz-guest-put-${crypto.randomUUID().slice(0, 8)}`;
    const everything = JSON.stringify({ interact: true, editCanvas: true, editSource: true, chat: true, huddle: true });
    for (const caps of [undefined, everything]) {
      const res = await handleRequest(
        new Request(`http://localhost/api/skills/${skill}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json', 'x-guest-canvas': 'cv_g', ...(caps ? { 'x-guest-caps': caps } : {}) },
          body: JSON.stringify({ files: [{ path: 'SKILL.md', content: '---\nname: x\n---\nbody' }] }),
        }),
      );
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'guest_not_permitted' });
    }
    expect(existsSync(`${SKILLS_DIR}${skill}`)).toBe(false);
  });
});

describe('guest chat stream filtering (#220 slice 6)', () => {
  afterEach(() => {
    chatHub.resetForTests();
  });

  test("a guest stream receives frames ONLY for chats known to live on the link's canvas", async () => {
    // Bind two chats to canvases at session start (the same call the turn makes).
    onSessionStart('stream_mine', 'sess_sm', 'cv_g');
    onSessionStart('stream_other', 'sess_so', 'cv_other');

    const res = await handleRequest(
      new Request('http://localhost/api/chat/stream', { headers: { 'x-guest-canvas': 'cv_g' } }),
    );
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const first = await reader.read(); // ': subscribed' comment frame
    expect(new TextDecoder().decode(first.value)).toContain('subscribed');

    broadcastChatEvent('stream_other', { type: 'status', status: 'thinking' } as never);
    broadcastChatEvent('stream_mine', { type: 'status', status: 'thinking' } as never);
    broadcastChatEvent('unmapped_chat', { type: 'status', status: 'thinking' } as never);

    // The ONLY data frame delivered must be stream_mine's — if the filter leaked, the
    // first read after 'subscribed' would be stream_other's frame instead.
    const frame = await reader.read();
    const text = new TextDecoder().decode(frame.value);
    expect(text).toContain('stream_mine');
    expect(text).not.toContain('stream_other');
    await reader.cancel();
  });
});

// A turn resumes its conversation's session, so what was said in it before steers what the
// agent does next. In a conversation a guest has spoken in, that includes the guest. So the
// conversation stays a guest's: whoever sends into it next, the turn is run as the guest's
// (the guest's mark on what it writes, which holds it from members; a guest turn's tools; no
// connected tools and no viewer), and a fork of it is a guest's conversation too.
describe("a conversation a guest has spoken in stays a guest's", () => {
  let restore: () => void = () => {};
  let dispatched: unknown[][] = [];
  const LINK = 'guest:0123456789ab';

  beforeEach(() => {
    dispatched = [];
    chatHub.subscribe(fakeSubscriber());
    restore = setChatTurnDispatcher((...args) => {
      dispatched.push(args);
    });
  });
  afterEach(() => {
    restore();
    chatHub.resetForTests();
  });

  const memberSend = (chatId: string) =>
    handleRequest(
      new Request(`http://localhost/api/chat/${encodeURIComponent(chatId)}/send`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-canvas-id': 'cv_g',
          'x-canvas-author': 'u_member',
          'x-canvas-viewer': 'u_member',
        },
        body: JSON.stringify({ message: 'tidy that component up' }),
      }),
    );
  const guestSpeaksIn = async (chatId: string) => {
    const req = guestSend(chatId, 'cv_g');
    req.headers.set('x-canvas-author', LINK);
    expect((await handleRequest(req)).status).toBe(202);
    onSessionStart(chatId, `sess_${chatId}`, 'cv_g');
  };
  /** [mcpTokens, mcp opt-outs, viewer, author, guest] of the last dispatched turn. */
  const lastTurn = () => (dispatched.at(-1) as unknown[]).slice(8, 13);

  test("a member's send into it starts a guest's turn, by the guest's link", async () => {
    const chatId = `guest_then_member_${crypto.randomUUID()}`;
    await guestSpeaksIn(chatId);
    expect((await memberSend(chatId)).status).toBe(202);
    expect(lastTurn()).toEqual([undefined, undefined, undefined, LINK, true]);
  });

  // The in-memory "this is a guest's chat" set is lost when the container recycles; the mark
  // is kept with the conversation's settings, which are not.
  test('it is still so after the in-memory chat maps are gone', async () => {
    const chatId = `guest_recycled_${crypto.randomUUID()}`;
    await guestSpeaksIn(chatId);
    chatHub.resetForTests();
    chatHub.subscribe(fakeSubscriber());
    expect((await memberSend(chatId)).status).toBe(202);
    expect(lastTurn().slice(3)).toEqual([LINK, true]);
  });

  test("a message another chat's agent sends into it starts a guest's turn too", async () => {
    const chatId = `guest_messaged_${crypto.randomUUID()}`;
    await guestSpeaksIn(chatId);
    expect(sendToChat(chatId, '[from shape:other] please rewrite it', 'cv_g', 'u_member')).toEqual({ ok: true });
    expect(lastTurn().slice(3)).toEqual([LINK, true]);
  });

  test("a fork of it is a guest's conversation: a member's send into the fork is a guest's turn", async () => {
    const parent = `guest_parent_${crypto.randomUUID()}`;
    const child = `guest_child_${crypto.randomUUID()}`;
    await guestSpeaksIn(parent);
    const forked = await handleRequest(
      new Request(`http://localhost/api/chat/${child}/fork`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-canvas-author': 'u_member' },
        body: JSON.stringify({ from: parent }),
      }),
    );
    expect(forked.ok).toBe(true);
    expect((await memberSend(child)).status).toBe(202);
    expect(lastTurn().slice(3)).toEqual([LINK, true]);
  });

  test("a member's own conversation is untouched: their send is theirs, with their viewer", async () => {
    const chatId = `member_only_${crypto.randomUUID()}`;
    expect((await memberSend(chatId)).status).toBe(202);
    const [, , viewer, author, guest] = lastTurn();
    expect([viewer, author, guest]).toEqual(['u_member', 'u_member', false]);
    expect(sendToChat(chatId, 'hello', 'cv_g', 'u_member')).toEqual({ ok: true });
    expect(lastTurn().slice(3)).toEqual(['u_member', false]);
  });
});
