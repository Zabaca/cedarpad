// Which turns are tainted, and who can answer their confirm cards, at the bridge's door
// (server/bridge.ts). The permission decision itself is in server/turn-permissions.test.ts and,
// under the real SDK, server/tainted-turn.test.ts; this is the wiring that decides a turn is
// tainted at all and keeps it so.
//
// A turn is tainted when the edge says its canvas is exposed to guests (x-canvas-exposed), when
// its chat has ever been tainted, or when a guest has spoken in it. A tainted turn marks its chat
// (`ChatMeta.tainted`), a send from a tainted turn marks the chat it lands in, and a fork carries
// the mark. The dispatcher is the last argument of `runChatTurn`: (…, viewer, author, guest, tainted).

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { chatHub, confirmBroker, handleRequest, onSessionStart, sendToChat, setChatTurnDispatcher } from './bridge.ts';

const AUTHOR = 11;
const GUEST = 12;
const TAINTED = 13;

const fakeSubscriber = (): ReadableStreamDefaultController => ({ enqueue() {}, close() {}, error() {} }) as unknown as ReadableStreamDefaultController;
const unique = (what: string) => `${what}_${crypto.randomUUID().slice(0, 8)}`;

/** A member's send, as the edge forwards it: its own author, and the exposed header only if the edge stamped it. */
const memberSend = (chatId: string, opts: { exposed?: boolean; canvas?: string } = {}) =>
  new Request(`http://localhost/api/chat/${chatId}/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-canvas-author': 'u_member', 'x-canvas-id': opts.canvas ?? 'cv_1', ...(opts.exposed ? { 'x-canvas-exposed': '1' } : {}) },
    body: JSON.stringify({ message: 'summarize the board' }),
  });

const guestSend = (chatId: string, canvas = 'cv_g') =>
  new Request(`http://localhost/api/chat/${chatId}/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-guest-canvas': canvas, 'x-canvas-id': canvas },
    body: JSON.stringify({ message: 'hi' }),
  });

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

const lastTainted = () => (dispatched.at(-1) as unknown[])[TAINTED];

describe('a send is tainted when the canvas is exposed, and the chat stays so', () => {
  test('an ordinary send on an unexposed canvas is not tainted', async () => {
    expect((await handleRequest(memberSend(unique('plain')))).status).toBe(202);
    expect(lastTainted()).toBeFalsy();
  });

  test('the edge’s x-canvas-exposed taints it, and it is still the member’s turn by the member', async () => {
    expect((await handleRequest(memberSend(unique('exposed'), { exposed: true }))).status).toBe(202);
    expect(lastTainted()).toBe(true);
    expect((dispatched.at(-1) as unknown[])[AUTHOR]).toBe('u_member');
    expect((dispatched.at(-1) as unknown[])[GUEST]).toBe(false);
  });

  test('only the value 1 counts', async () => {
    const req = memberSend(unique('odd'));
    req.headers.set('x-canvas-exposed', 'true');
    await handleRequest(req);
    expect(lastTainted()).toBeFalsy();
  });

  test('once tainted, every later send into the chat is, header or not', async () => {
    const chat = unique('sticky');
    await handleRequest(memberSend(chat, { exposed: true }));
    onSessionStart(chat, 'sess_1', 'cv_1');
    await handleRequest(memberSend(chat)); // the link was revoked and the edge says nothing now
    expect(dispatched).toHaveLength(2);
    expect(lastTainted()).toBe(true);
  });

  test('another chat is not tainted by it', async () => {
    await handleRequest(memberSend(unique('one'), { exposed: true }));
    await handleRequest(memberSend(unique('two')));
    expect(lastTainted()).toBeFalsy();
  });

  test('a guest’s send is tainted, and a member’s send into that conversation after it is too', async () => {
    const chat = unique('guest_chat');
    await handleRequest(guestSend(chat));
    expect(lastTainted()).toBe(true);
    onSessionStart(chat, 'sess_g', 'cv_g');
    await handleRequest(memberSend(chat, { canvas: 'cv_g' }));
    expect(lastTainted()).toBe(true);
    expect((dispatched.at(-1) as unknown[])[GUEST]).toBe(true); // a guest's turn, as before
  });
});

describe('a message from a tainted turn taints the chat it lands in', () => {
  test('send_message from a tainted turn: the target’s turn is tainted, by the same member, and stays so', async () => {
    const target = unique('target');
    expect(sendToChat(target, 'do the thing', 'cv_1', 'u_member', true)).toEqual({ ok: true });
    expect(lastTainted()).toBe(true);
    expect((dispatched.at(-1) as unknown[])[AUTHOR]).toBe('u_member');
    // The member opens that chat and writes in it: nothing says the canvas is exposed, and it is tainted.
    onSessionStart(target, 'sess_t', 'cv_1');
    await handleRequest(memberSend(target));
    expect(lastTainted()).toBe(true);
  });

  test('from a turn that is not tainted it is not', async () => {
    const target = unique('clean_target');
    sendToChat(target, 'do the thing', 'cv_1', 'u_member', false);
    expect(lastTainted()).toBeFalsy();
    sendToChat(target, 'again', 'cv_1', 'u_member');
    expect(lastTainted()).toBeFalsy();
  });

  test('a chat that was already tainted stays tainted when an untainted turn sends into it', async () => {
    const target = unique('already');
    await handleRequest(memberSend(target, { exposed: true }));
    sendToChat(target, 'later', 'cv_1', 'u_member', false);
    expect(lastTainted()).toBe(true);
  });

  test('a fork of a tainted chat is tainted', async () => {
    const parent = unique('parent');
    const child = unique('child');
    await handleRequest(memberSend(parent, { exposed: true }));
    onSessionStart(parent, 'sess_p', 'cv_1');
    const forked = await handleRequest(new Request(`http://localhost/api/chat/${child}/fork`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-canvas-author': 'u_member' }, body: JSON.stringify({ from: parent }) }));
    expect(forked.status).toBe(200);
    onSessionStart(child, 'sess_c', 'cv_1');
    await handleRequest(memberSend(child));
    expect(lastTainted()).toBe(true);
  });
});

describe('the answer to a confirm card', () => {
  const answer = (chat: string, id: string, headers: Record<string, string>, body: unknown = { id, allow: true }) =>
    handleRequest(new Request(`http://localhost/api/chat/${chat}/confirm`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }));
  const ask = (chat: string, starter = 'u_member') => {
    const cards: string[] = [];
    // The card goes out on the chat stream; a subscriber that records it is how a test sees its id.
    const sub = {
      enqueue: (chunk: Uint8Array) => {
        const frame = JSON.parse(new TextDecoder().decode(chunk).replace(/^data: /, '')) as { kind: string; id: string; decision?: string };
        if (frame.kind === 'confirm' && !frame.decision) cards.push(frame.id);
      },
      close() {},
      error() {},
    } as unknown as ReadableStreamDefaultController;
    chatHub.subscribe(sub);
    const decision = confirmBroker.ask(chat, starter, { tool: 'mcp__canvas__write_skill', summary: 's', signal: new AbortController().signal });
    return { decision, card: () => cards[0] as string };
  };

  test('the member who started the turn answers; it resolves the ask', async () => {
    const chat = unique('c_ok');
    const { decision, card } = ask(chat);
    const res = await answer(chat, card(), { 'x-canvas-author': 'u_member' });
    expect(res.status).toBe(200);
    expect(await decision).toBe('allow');
  });

  test('another member is 403 and the card stays open', async () => {
    const chat = unique('c_other');
    const { decision, card } = ask(chat);
    const res = await answer(chat, card(), { 'x-canvas-author': 'u_other' });
    expect(res.status).toBe(403);
    expect(confirmBroker.pending(chat)).toHaveLength(1);
    await answer(chat, card(), { 'x-canvas-author': 'u_member' }, { id: card(), allow: false });
    expect(await decision).toBe('deny');
  });

  test('a request with no author is 403', async () => {
    const chat = unique('c_none');
    const { decision, card } = ask(chat);
    expect((await answer(chat, card(), {})).status).toBe(403);
    confirmBroker.settle(chat);
    await decision;
  });

  test('a guest is refused outright, with the member’s id in the author header or without', async () => {
    const chat = unique('c_guest');
    const { decision, card } = ask(chat);
    const caps = JSON.stringify({ interact: true, editCanvas: true, editSource: true, chat: true, huddle: false });
    for (const author of ['u_member', 'guest:0123456789ab']) {
      const res = await answer(chat, card(), { 'x-guest-canvas': 'cv_g', 'x-guest-caps': caps, 'x-canvas-author': author });
      expect(res.status, author).toBe(403);
    }
    expect((await answer(chat, card(), { 'x-huddle-guest': '1', 'x-canvas-author': 'u_member' })).status).toBe(403);
    expect(confirmBroker.pending(chat)).toHaveLength(1);
    confirmBroker.settle(chat);
    await decision;
  });

  test('a card of another chat, or none, is 404; a body that is not an answer is 400', async () => {
    const chat = unique('c_404');
    const { decision, card } = ask(chat);
    expect((await answer(unique('elsewhere'), card(), { 'x-canvas-author': 'u_member' })).status).toBe(404);
    expect((await answer(chat, 'no-such-card', { 'x-canvas-author': 'u_member' })).status).toBe(404);
    expect((await answer(chat, card(), { 'x-canvas-author': 'u_member' }, { id: card() })).status).toBe(400);
    expect((await answer(chat, card(), { 'x-canvas-author': 'u_member' }, { id: card(), allow: 'yes' })).status).toBe(400);
    confirmBroker.settle(chat);
    await decision;
  });

  test('a tab that opens mid-turn gets the open cards with the transcript', async () => {
    const chat = unique('c_replay');
    const { decision, card } = ask(chat);
    const res = await handleRequest(new Request(`http://localhost/api/chat/${chat}/transcript`));
    const body = (await res.json()) as { confirms: Array<{ id: string; kind: string }> };
    expect(body.confirms.map((c) => c.id)).toEqual([card()]);
    confirmBroker.settle(chat);
    await decision;
  });

  test('a guest who reads the same chat is shown no card: it names what the agent was about to send', async () => {
    const chat = unique('c_guest_read');
    chatHub.bindCanvas(chat, 'cv_g');
    const { decision } = ask(chat);
    const res = await handleRequest(new Request(`http://localhost/api/chat/${chat}/transcript`, { headers: { 'x-guest-canvas': 'cv_g' } }));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { confirms: unknown[] }).confirms).toEqual([]);
    confirmBroker.settle(chat);
    await decision;
  });
});
