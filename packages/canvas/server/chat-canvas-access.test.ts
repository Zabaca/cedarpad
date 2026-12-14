// Chats follow canvas access at the bridge. The edge stamps `x-canvas-allowed` (the canvases the
// session may open) on every `/api/chat/*` request; a chat bound to a canvas outside it is
// answered the same 404 as a chat that does not exist, on every chat route.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { broadcastChatEvent, chatHub, handleRequest, setChatTurnDispatcher } from './bridge.ts';

const ALLOWED = JSON.stringify(['default', 'cv_mine']);
const as = (path: string, init: RequestInit = {}, allowed: string | null = ALLOWED) =>
  handleRequest(
    new Request(`http://localhost${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', ...(allowed === null ? {} : { 'x-canvas-allowed': allowed }), ...(init.headers as Record<string, string>) },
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
