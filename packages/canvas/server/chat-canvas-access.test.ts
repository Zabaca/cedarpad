// Chats follow canvas access at the bridge. The edge stamps `x-canvas-allowed` (the canvases the
// session may open) on every `/api/chat/*` request; a chat bound to a canvas outside it is
// answered the same 404 as a chat that does not exist, on every chat route.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { broadcastChatEvent, chatHub, handleRequest, onSessionStart, setCanvasRoomOpener, setChatMadeShapeIds, setChatTurnDispatcher } from './bridge.ts';
import { createStore } from '../src/store.ts';
import type { CanvasShape } from '../src/shapes.ts';
import type { RemoteCanvasStore } from '../src/remote-store.ts';

const ALLOWED = JSON.stringify(['default', 'cv_mine']);
const as = (path: string, init: RequestInit = {}, allowed: string | null = ALLOWED) =>
  handleRequest(
    new Request(`http://localhost${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', ...(allowed === null ? {} : { 'x-canvas-allowed': allowed, 'x-canvas-hidden': '[]' }), ...(init.headers as Record<string, string>) },
    }),
  );
const post = (path: string, body: unknown = {}, headers: Record<string, string> = {}) =>
  as(path, { method: 'POST', body: JSON.stringify(body), headers });

let dispatched: string[] = [];
let restore: () => void = () => {};
beforeEach(() => {
  dispatched = [];
  chatHub.subscribe(({ enqueue() {}, close() {}, error() {} }) as unknown as ReadableStreamDefaultController);
  restore = setChatTurnDispatcher((chatId) => {
    dispatched.push(chatId);
  });
  // Bound without a session, so a transcript read answers from an empty history, not a disk.
  chatHub.bindCanvas('chat_mine', 'cv_mine');
  chatHub.bindCanvas('chat_theirs', 'cv_theirs');
});
afterEach(() => {
  restore();
  setCanvasRoomOpener(null);
  setChatMadeShapeIds(null);
  chatHub.resetForTests();
});

describe('a member reaches only chats on canvases they may open', () => {
  test('transcript: refused for the other canvas, answered for their own', async () => {
    expect((await as('/api/chat/chat_theirs/transcript')).status).toBe(404);
    expect((await as('/api/chat/chat_mine/transcript')).status).toBe(200);
  });

  test('send: refused and nothing dispatched for the other canvas, accepted for their own', async () => {
    expect((await post('/api/chat/chat_theirs/send', { message: 'hi' }, { 'x-canvas-id': 'cv_mine' })).status).toBe(404);
    expect(dispatched).toEqual([]);
    expect((await post('/api/chat/chat_mine/send', { message: 'hi' }, { 'x-canvas-id': 'cv_mine' })).status).toBe(202);
    expect(dispatched).toEqual(['chat_mine']);
  });

  test('send naming a canvas outside the list is refused', async () => {
    expect((await post('/api/chat/chat_new/send', { message: 'hi' }, { 'x-canvas-id': 'cv_theirs' })).status).toBe(404);
    expect(dispatched).toEqual([]);
  });

  test('fork: refused when the parent is on the other canvas, accepted for their own', async () => {
    expect((await post('/api/chat/child_1/fork', { from: 'chat_theirs' })).status).toBe(404);
    expect((await post('/api/chat/child_2/fork', { from: 'chat_mine' })).status).toBe(200);
  });

  test('config and interrupt follow the same rule', async () => {
    expect((await post('/api/chat/chat_theirs/config', { model: 'x' })).status).toBe(404);
    expect((await post('/api/chat/chat_theirs/interrupt')).status).toBe(404);
    expect((await post('/api/chat/chat_mine/interrupt')).status).toBe(200);
  });

  test('a request with no list is not restricted (it did not come through the edge)', async () => {
    expect((await as('/api/chat/chat_theirs/transcript', {}, null)).status).toBe(200);
  });

  test('a list that does not parse allows nothing', async () => {
    expect((await as('/api/chat/chat_mine/transcript', {}, 'not json')).status).toBe(404);
  });

  test('the canvas a send names is kept with the chat, so the rule still holds after a recycle', async () => {
    await post('/api/chat/chat_kept/send', { message: 'hi' }, { 'x-canvas-id': 'cv_mine' });
    chatHub.resetForTests(); // the live binding is gone; what was kept with the chat answers
    expect((await as('/api/chat/chat_kept/transcript', {}, JSON.stringify(['default']))).status).toBe(404);
    expect((await as('/api/chat/chat_kept/transcript')).status).toBe(200);
  });
});

describe('the shared chat stream', () => {
  test('a member stream carries the chats of canvases they may open and no others', async () => {
    const res = await as('/api/chat/stream');
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('subscribed');

    broadcastChatEvent('chat_theirs', { type: 'status', status: 'thinking' } as never);
    broadcastChatEvent('chat_mine', { type: 'status', status: 'thinking' } as never);

    const text = new TextDecoder().decode((await reader.read()).value);
    expect(text).toContain('chat_mine');
    expect(text).not.toContain('chat_theirs');
    await reader.cancel();
  });
});

// Chat meta persists to a gitignored folder between runs, so the chats below get ids no earlier run used.
const R = Math.random().toString(36).slice(2, 8);
const id = (name: string) => `${name}_${R}`;

// A chat from before chats kept their canvas has a conversation and no recorded canvas. It is not
// the default canvas's: it binds to the canvas a request names only when that canvas holds its card.
describe('a chat with a conversation and no recorded canvas', () => {
  const card = (id: string, chatId?: string): CanvasShape => ({ id, type: 'chat', x: 0, y: 0, w: 380, h: 460, title: 'chat', ...(chatId ? { chatId } : {}) }) as CanvasShape;
  /** Rooms by canvas id; the minimal producer shape, a chat shape and nothing else. */
  const rooms = (byCanvas: Record<string, CanvasShape[]>) =>
    setCanvasRoomOpener(async (canvasId) => {
      const inner = createStore(byCanvas[canvasId] ?? []);
      return { getState: inner.getState, upsert: inner.upsert, remove: inner.remove, clear: inner.clear, flush: async () => {} } as RemoteCanvasStore;
    });
  const transcript = (chatId: string, canvas?: string) => as(`/api/chat/${chatId}/transcript`, { headers: canvas ? { 'x-canvas-id': canvas } : {} });
  // Answered, not refused: an interrupt reads no session file, which a transcript read of a chat with a session does.
  const interrupt = (chatId: string, canvas?: string) => post(`/api/chat/${chatId}/interrupt`, {}, canvas ? { 'x-canvas-id': canvas } : {});

  test('reached from the canvas that holds its card, it binds there and is answered', async () => {
    const c = id('chat_old1');
    rooms({ cv_mine: [card(c)] });
    onSessionStart(c, 'sess_old1');
    expect(chatHub.canvasOf(c)).toBeUndefined();
    expect((await interrupt(c, 'cv_mine')).status).toBe(200);
    expect(chatHub.canvasOf(c)).toBe('cv_mine');
  });

  test('an attached card (props.chatId) holds the chat too', async () => {
    const c = id('chat_old2');
    rooms({ cv_mine: [card('shape:other', c)] });
    onSessionStart(c, 'sess_old2');
    expect((await interrupt(c, 'cv_mine')).status).toBe(200);
  });

  test('reached from another canvas, it is refused and stays unbound', async () => {
    const c = id('chat_old3');
    rooms({ cv_mine: [card(c)], default: [] });
    onSessionStart(c, 'sess_old3');
    expect((await transcript(c, 'default')).status).toBe(404);
    expect(chatHub.canvasOf(c)).toBeUndefined();
  });

  test('a request that names no canvas does not make it the default canvas', async () => {
    const c = id('chat_old4');
    rooms({ cv_mine: [card(c)] });
    onSessionStart(c, 'sess_old4');
    expect((await transcript(c)).status).toBe(404);
  });

  test('a canvas the list does not allow never reaches the room', async () => {
    const c = id('chat_old5');
    rooms({ cv_theirs: [card(c)] });
    onSessionStart(c, 'sess_old5');
    expect((await transcript(c, 'cv_theirs')).status).toBe(404);
  });

  test('a send reaches it only from the canvas that holds its card, and dispatches nothing otherwise', async () => {
    const c = id('chat_old6');
    rooms({ cv_mine: [card(c)], default: [] });
    onSessionStart(c, 'sess_old6');
    expect((await post(`/api/chat/${c}/send`, { message: 'hi' }, { 'x-canvas-id': 'default' })).status).toBe(404);
    expect(dispatched).toEqual([]);
    expect((await post(`/api/chat/${c}/send`, { message: 'hi' }, { 'x-canvas-id': 'cv_mine' })).status).toBe(202);
    expect(dispatched).toEqual([c]);
  });

  test('config and interrupt follow the same rule', async () => {
    const c = id('chat_old7');
    rooms({ cv_mine: [card(c)], default: [] });
    onSessionStart(c, 'sess_old7');
    expect((await post(`/api/chat/${c}/config`, { model: 'x' }, { 'x-canvas-id': 'default' })).status).toBe(404);
    expect((await post(`/api/chat/${c}/interrupt`, {}, { 'x-canvas-id': 'default' })).status).toBe(404);
    expect((await post(`/api/chat/${c}/interrupt`, {}, { 'x-canvas-id': 'cv_mine' })).status).toBe(200);
  });

  // Anyone who knows a chat's id can put a card for it on a canvas of their own, so a card on a canvas
  // the caller may open is only a claim: it binds when no canvas hidden from the caller holds one.
  const asAttacker = (chatId: string, hidden: string) =>
    as(`/api/chat/${chatId}/transcript`, { headers: { 'x-canvas-id': 'cv_mine', 'x-canvas-hidden': hidden } });

  test('a forged card on the caller\'s own canvas loses to the real card on a private canvas', async () => {
    const c = id('chat_old9');
    rooms({ cv_mine: [card(c)], cv_private: [card(c)] });
    onSessionStart(c, 'sess_old9');
    expect((await asAttacker(c, JSON.stringify(['cv_private']))).status).toBe(404);
    expect(chatHub.canvasOf(c)).toBeUndefined();
    expect((await post(`/api/chat/${c}/send`, { message: 'hi' }, { 'x-canvas-id': 'cv_mine', 'x-canvas-hidden': JSON.stringify(['cv_private']) })).status).toBe(404);
    expect(dispatched).toEqual([]);
  });

  test('the same card binds when only canvases the caller may open hold it', async () => {
    const c = id('chat_old10');
    rooms({ cv_mine: [card(c)], cv_private: [card(id('someone_elses_chat'))] });
    onSessionStart(c, 'sess_old10');
    expect((await post(`/api/chat/${c}/interrupt`, {}, { 'x-canvas-id': 'cv_mine', 'x-canvas-hidden': JSON.stringify(['cv_private']) })).status).toBe(200);
    expect(chatHub.canvasOf(c)).toBe('cv_mine');
  });

  test('a hidden room that cannot be read refuses', async () => {
    const c = id('chat_old11');
    setCanvasRoomOpener(async (canvasId) => {
      if (canvasId === 'cv_private') throw new Error('down');
      return { getState: createStore([card(c)]).getState, upsert: () => 0, remove: () => 0, clear: () => 0, flush: async () => {} } as RemoteCanvasStore;
    });
    onSessionStart(c, 'sess_old11');
    expect((await asAttacker(c, JSON.stringify(['cv_private']))).status).toBe(404);
    expect(chatHub.canvasOf(c)).toBeUndefined();
  });

  test('a request that carries no hidden list binds nothing', async () => {
    const c = id('chat_old12');
    rooms({ cv_mine: [card(c)] });
    onSessionStart(c, 'sess_old12');
    const res = await as(`/api/chat/${c}/transcript`, { headers: { 'x-canvas-id': 'cv_mine', 'x-canvas-hidden': 'not json' } });
    expect(res.status).toBe(404);
  });

  // A card is only a claim, so what the chat made vouches for one: its room holds a shape the chat's own
  // history says it made. The history here is the minimal producer shape, ids and nothing else.
  const nameCanvas = (chatId: string, canvas: string, allowed: string[], hidden: string[]) =>
    as(`/api/chat/${chatId}/interrupt`, { method: 'POST', body: '{}', headers: { 'x-canvas-id': canvas, 'x-canvas-hidden': JSON.stringify(hidden) } }, JSON.stringify(allowed));
  const note = (id: string): CanvasShape => ({ id, type: 'note', x: 0, y: 0, text: 'n', color: 'yellow' }) as CanvasShape;

  test('a forged card on a canvas hidden from the caller does not hold the real chat off', async () => {
    const c = id('chat_old13');
    rooms({ cv_mine: [card(c), note('shape:agent_made1')], cv_forged: [card(c)] });
    setChatMadeShapeIds(async () => new Set(['shape:agent_made1']));
    onSessionStart(c, 'sess_old13');
    expect((await nameCanvas(c, 'cv_mine', ['default', 'cv_mine'], ['cv_forged'])).status).toBe(200);
    expect(chatHub.canvasOf(c)).toBe('cv_mine');
  });

  test('a forged card on a canvas of the forger\'s own cannot take the chat from the canvas that holds the real one', async () => {
    const c = id('chat_old14');
    rooms({ cv_mine: [card(c), note('shape:agent_made2')], cv_forged: [card(c)] });
    setChatMadeShapeIds(async () => new Set(['shape:agent_made2']));
    onSessionStart(c, 'sess_old14');
    // The forger may open both canvases and names their own.
    expect((await nameCanvas(c, 'cv_forged', ['default', 'cv_mine', 'cv_forged'], [])).status).toBe(404);
    expect(chatHub.canvasOf(c)).toBeUndefined();
    const send = await as(`/api/chat/${c}/send`, { method: 'POST', body: JSON.stringify({ message: 'hi' }), headers: { 'x-canvas-id': 'cv_forged', 'x-canvas-hidden': '[]' } }, JSON.stringify(['default', 'cv_mine', 'cv_forged']));
    expect(send.status).toBe(404);
    expect(dispatched).toEqual([]);
    // The real one still binds, from the canvas that holds it.
    expect((await nameCanvas(c, 'cv_mine', ['default', 'cv_mine', 'cv_forged'], [])).status).toBe(200);
    expect(chatHub.canvasOf(c)).toBe('cv_mine');
  });

  test('a card whose canvas copies the chat\'s shapes cannot be told from the real one and binds nothing', async () => {
    const c = id('chat_old15');
    rooms({ cv_mine: [card(c), note('shape:agent_made3')], cv_forged: [card(c), note('shape:agent_made3')] });
    setChatMadeShapeIds(async () => new Set(['shape:agent_made3']));
    onSessionStart(c, 'sess_old15');
    expect((await nameCanvas(c, 'cv_mine', ['default', 'cv_mine'], ['cv_forged'])).status).toBe(404);
    expect(chatHub.canvasOf(c)).toBeUndefined();
  });

  test('a refused bind reads each canvas once, and the requests after it read none', async () => {
    const c = id('chat_old16');
    const opened: string[] = [];
    setCanvasRoomOpener(async (canvasId) => {
      opened.push(canvasId);
      const inner = createStore(canvasId === 'cv_mine' || canvasId === 'cv_p1' ? [card(c)] : []);
      return { getState: inner.getState, upsert: inner.upsert, remove: inner.remove, clear: inner.clear, flush: async () => {} } as RemoteCanvasStore;
    });
    onSessionStart(c, 'sess_old16');
    const hidden = ['cv_p1', 'cv_p2', 'cv_p3'];
    expect((await nameCanvas(c, 'cv_mine', ['default', 'cv_mine'], hidden)).status).toBe(404);
    expect(opened.sort()).toEqual(['cv_mine', 'cv_p1', 'cv_p2', 'cv_p3', 'default']); // one read per canvas of the workspace, once
    for (const route of ['interrupt', 'config']) {
      const res = await as(`/api/chat/${c}/${route}`, { method: 'POST', body: '{}', headers: { 'x-canvas-id': 'cv_mine', 'x-canvas-hidden': JSON.stringify(hidden) } });
      expect(res.status).toBe(404);
    }
    expect((await post(`/api/chat/${c}/send`, { message: 'hi' }, { 'x-canvas-id': 'cv_mine', 'x-canvas-hidden': JSON.stringify(hidden) })).status).toBe(404);
    expect((await nameCanvas(c, 'default', ['default', 'cv_mine'], hidden)).status).toBe(404);
    expect(opened).toHaveLength(5);
    expect(dispatched).toEqual([]);
  });

  test('a bind that succeeds is kept with the chat, so the requests after it read no canvas', async () => {
    const c = id('chat_old17');
    const opened: string[] = [];
    setCanvasRoomOpener(async (canvasId) => {
      opened.push(canvasId);
      const inner = createStore(canvasId === 'cv_mine' ? [card(c)] : []);
      return { getState: inner.getState, upsert: inner.upsert, remove: inner.remove, clear: inner.clear, flush: async () => {} } as RemoteCanvasStore;
    });
    onSessionStart(c, 'sess_old17');
    expect((await nameCanvas(c, 'cv_mine', ['default', 'cv_mine'], ['cv_p1'])).status).toBe(200);
    expect(opened).toHaveLength(3);
    expect((await nameCanvas(c, 'cv_mine', ['default', 'cv_mine'], ['cv_p1'])).status).toBe(200);
    expect((await nameCanvas(c, 'cv_mine', ['default'], ['cv_p1', 'cv_mine'])).status).toBe(404);
    expect(opened).toHaveLength(3);
  });

  test('a room that cannot be read refuses', async () => {
    const c = id('chat_old8');
    setCanvasRoomOpener(async () => {
      throw new Error('down');
    });
    onSessionStart(c, 'sess_old8');
    expect((await transcript(c, 'cv_mine')).status).toBe(404);
  });

  test('a chat with no conversation yet is not held back', async () => {
    expect((await transcript(id('chat_brand_new'))).status).toBe(200);
  });
});

// A chat's canvas is fixed once it has one. A member who may open two canvases cannot move a chat
// (someone else's, say) onto the one of their choosing by sending into it from there.
describe('a bound chat stays on its canvas', () => {
  const BOTH = JSON.stringify(['default', 'cv_mine', 'cv_other']);
  const send = (chatId: string, canvas: string, headers: Record<string, string> = {}) =>
    as(`/api/chat/${chatId}/send`, { method: 'POST', body: JSON.stringify({ message: 'hi' }), headers: { 'x-canvas-id': canvas, ...headers } }, BOTH);
  const card = (chatId: string): CanvasShape => ({ id: chatId, type: 'chat', x: 0, y: 0, w: 380, h: 460, title: 'chat' }) as CanvasShape;

  test('a send naming another canvas the member can open is refused, and nothing is rebound or dispatched', async () => {
    const c = id('chat_fixed1');
    expect((await send(c, 'cv_mine')).status).toBe(202); // an unbound chat binds on its first send
    expect(chatHub.canvasOf(c)).toBe('cv_mine');
    dispatched = [];
    const moved = await send(c, 'cv_other');
    expect(moved.status).toBe(403);
    expect(await moved.json()).toEqual({ error: 'chat_canvas_mismatch', chatId: c });
    expect(chatHub.canvasOf(c)).toBe('cv_mine');
    expect(dispatched).toEqual([]);
    chatHub.resetForTests(); // the live binding is gone; what was kept with the chat answers
    expect(chatHub.canvasOf(c)).toBe('cv_mine');
  });

  test('the chat\'s own canvas still gets its send', async () => {
    const c = id('chat_fixed2');
    expect((await send(c, 'cv_mine')).status).toBe(202);
    dispatched = [];
    expect((await send(c, 'cv_other')).status).toBe(403);
    expect((await send(c, 'cv_mine')).status).toBe(202);
    expect(dispatched).toEqual([c]);
    expect(chatHub.canvasOf(c)).toBe('cv_mine');
  });

  test('an unbound chat still binds on its first send, to the canvas that send names', async () => {
    const c = id('chat_fixed3');
    expect(chatHub.canvasOf(c)).toBeUndefined();
    expect((await send(c, 'cv_other')).status).toBe(202);
    expect(chatHub.canvasOf(c)).toBe('cv_other');
    expect(dispatched).toEqual([c]);
  });

  test('a chat bound from before chats kept their canvas (settled by its card) is fixed the same way', async () => {
    const c = id('chat_fixed4');
    setCanvasRoomOpener(async (canvasId) => {
      const inner = createStore(canvasId === 'cv_mine' ? [card(c)] : []);
      return { getState: inner.getState, upsert: inner.upsert, remove: inner.remove, clear: inner.clear, flush: async () => {} } as RemoteCanvasStore;
    });
    onSessionStart(c, 'sess_fixed4');
    expect((await send(c, 'cv_other')).status).toBe(404); // not its home, so it never binds there
    expect(chatHub.canvasOf(c)).toBeUndefined();
    expect((await send(c, 'cv_mine')).status).toBe(202);
    expect(chatHub.canvasOf(c)).toBe('cv_mine');
    dispatched = [];
    expect((await send(c, 'cv_other')).status).toBe(403);
    expect(chatHub.canvasOf(c)).toBe('cv_mine');
    expect(dispatched).toEqual([]);
  });

  test('a guest send naming a canvas other than the chat\'s is refused before the chat is marked a guest\'s', async () => {
    const c = id('chat_fixed5');
    expect((await send(c, 'cv_mine')).status).toBe(202);
    dispatched = [];
    expect((await send(c, 'cv_other', { 'x-guest-canvas': 'cv_other' })).status).toBe(403);
    expect(chatHub.isGuestChat(c)).toBe(false);
    expect(chatHub.canvasOf(c)).toBe('cv_mine');
    expect(dispatched).toEqual([]);
  });
});

describe('a fork', () => {
  test('lands on its parent canvas, so the rule holds for it after a recycle', async () => {
    const [parent, child] = [id('chat_parent'), id('chat_child')];
    chatHub.bindCanvas(parent, 'cv_mine');
    expect((await post(`/api/chat/${child}/fork`, { from: parent })).status).toBe(200);
    chatHub.resetForTests(); // the live binding is gone; what was kept with the child answers
    expect((await as(`/api/chat/${child}/transcript`, {}, JSON.stringify(['default']))).status).toBe(404);
    expect((await as(`/api/chat/${child}/transcript`)).status).toBe(200);
  });
});
