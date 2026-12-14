// The page's end of the protocol: one FrameHost per card, driven here with plain objects for the
// frame window and the handlers. What matters is what it REFUSES to pass on: another window's
// messages, another card's frame, a send nobody clicked, a flood.

import { describe, expect, test } from 'bun:test';

import { FETCH_MODULE, GESTURE, LIST_COMPONENTS, MODULE_RESULT, PLACE, READY, REPLY, SEND_TO_AGENT, SET_DATA, SET_DISPLAY_NAME, STATUS } from '../../shared/component-frame-messages';
import type { HeldInfo } from '../held-component';
import { createFrameHost, type FrameHandlers, MIN_ACTION_GAP_MS } from './frame-host';

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

function setup(opts: { userActive?: () => boolean; fetchModule?: (url: string) => Promise<{ status: number; body: string; held?: HeldInfo }> } = {}) {
  const mine = { posted: [] as unknown[], postMessage(m: unknown) { this.posted.push(m); } };
  const theirs = { posted: [] as unknown[], postMessage(m: unknown) { this.posted.push(m); } };
  const calls: Array<[string, unknown]> = [];
  let clock = 1_000_000;
  const handlers: FrameHandlers = {
    setData: (p) => void calls.push(['setData', p]),
    sendToAgent: async (m) => void calls.push(['sendToAgent', m]),
    setDisplayName: (n) => void calls.push(['setDisplayName', n]),
    status: (s) => void calls.push(['status', s]),
    place: async (b) => void calls.push(['place', b]),
    listComponents: async () => ['A', 'B'],
    gesture: (g) => void calls.push(['gesture', g]),
    held: (i) => void calls.push(['held', i]),
    ready: () => void calls.push(['ready', null]),
  };
  const state = { active: true };
  const host = createFrameHost({
    frameWindow: () => mine as unknown as Window,
    module: 'Card',
    canvasId: 'cv_1',
    fetchModule: opts.fetchModule ?? (async () => ({ status: 200, body: 'export default 1' })),
    handlers,
    userActive: opts.userActive ?? (() => state.active),
    now: () => clock,
  });
  return {
    host,
    mine,
    theirs,
    calls,
    state,
    advance: (ms: number) => void (clock += ms),
    /** A message from this card's frame. */
    send: (data: unknown) => host.onMessage({ source: mine, data }),
    /** A message from another window (another card's frame, or the page itself). */
    sendFrom: (source: unknown, data: unknown) => host.onMessage({ source, data }),
  };
}

describe('whose messages are read', () => {
  test('only the ones from this card\'s own frame window', () => {
    const t = setup();
    t.sendFrom(t.theirs, { type: SET_DATA, patch: { hijack: 1 } });
    t.sendFrom(null, { type: SET_DATA, patch: { hijack: 1 } });
    t.sendFrom({ postMessage() {} }, { type: SET_DISPLAY_NAME, name: 'x' }); // the page itself, or any other window
    t.sendFrom(undefined, { type: READY });
    expect(t.calls).toEqual([]);
    t.send({ type: SET_DATA, patch: { mine: 1 } });
    expect(t.calls).toEqual([['setData', { mine: 1 }]]);
  });

  test('another card\'s frame cannot ask this card\'s page for anything, a click included', () => {
    const t = setup();
    t.sendFrom(t.theirs, { type: SEND_TO_AGENT, id: 'r1', message: 'hi' });
    t.sendFrom(t.theirs, { type: PLACE, id: 'r2', module: 'Kanban' });
    t.sendFrom(t.theirs, { type: FETCH_MODULE, id: 'm1', url: '/shared/components/Roadmap.tsx' });
    expect(t.calls).toEqual([]);
    expect(t.mine.posted).toEqual([]);
    expect(t.theirs.posted).toEqual([]); // not even an answer
  });

  test('a frame that has gone away is not read', () => {
    const t = setup();
    t.host.kill();
    t.send({ type: SET_DATA, patch: { a: 1 } });
    expect(t.calls).toEqual([]);
  });

  test('a card with no window answers nothing', () => {
    const calls: unknown[] = [];
    const host = createFrameHost({
      frameWindow: () => null,
      module: 'Card',
      canvasId: 'cv_1',
      fetchModule: async () => ({ status: 200, body: '' }),
      handlers: { setData: (p: unknown) => void calls.push(p) } as unknown as FrameHandlers,
      userActive: () => true,
    });
    host.onMessage({ source: null, data: { type: SET_DATA, patch: { a: 1 } } });
    expect(calls).toEqual([]);
  });
});

describe('what is dropped before a handler is asked', () => {
  test('setData cannot name another shape, and an oversized patch never arrives', () => {
    const t = setup();
    t.send({ type: SET_DATA, patch: { a: 1 }, shapeId: 'shape:other' });
    t.send({ type: SET_DATA, patch: { big: 'x'.repeat(300_000) } });
    expect(t.calls).toEqual([]);
  });

  test('a patch arrives without its undefined values', () => {
    const t = setup();
    t.send({ type: SET_DATA, patch: { a: 1, gone: undefined } });
    expect(t.calls).toEqual([['setData', { a: 1 }]]);
  });

  test('unknown, malformed and foreign kinds are ignored', () => {
    const t = setup();
    for (const data of [null, 'x', {}, { type: 'cedarpad:approve' }, { type: SET_DATA }, { type: STATUS, status: { phase: 'loading', attempt: 1 } }, { type: REPLY, id: 'x', ok: true }, { type: MODULE_RESULT, id: 'x', status: 200, body: '' }]) {
      t.send(data);
    }
    expect(t.calls).toEqual([]);
    expect(t.mine.posted).toEqual([]);
  });

  test('status, display name and gestures reach their handlers once valid', () => {
    const t = setup();
    t.send({ type: STATUS, status: { phase: 'ready' } });
    t.send({ type: SET_DISPLAY_NAME, name: 'Ada' });
    t.send({ type: GESTURE, kind: 'down', x: 3, y: 4, button: 0, pointerId: 1 });
    t.send({ type: READY });
    expect(t.calls.map(([k]) => k)).toEqual(['status', 'setDisplayName', 'gesture', 'ready']);
  });
});

describe('sendToAgent and place need a person', () => {
  test('without a real click or key press the request is refused, never forwarded, and the card is told why', async () => {
    const t = setup();
    t.state.active = false;
    t.send({ type: SEND_TO_AGENT, id: 'r1', message: 'start a turn' });
    t.send({ type: PLACE, id: 'r2', module: 'Kanban' });
    await flush();
    expect(t.calls).toEqual([]);
    expect(t.mine.posted).toEqual([
      { type: REPLY, id: 'r1', ok: false, error: 'this needs a click or key press in the card' },
      { type: REPLY, id: 'r2', ok: false, error: 'this needs a click or key press in the card' },
    ]);
  });

  test('with one, the message goes to the chat tagged with the component that sent it', async () => {
    const t = setup();
    t.send({ type: SEND_TO_AGENT, id: 'r1', message: 'approve it' });
    await flush();
    expect(t.calls).toEqual([['sendToAgent', '[from component Card] approve it']]);
    expect(t.mine.posted).toEqual([{ type: REPLY, id: 'r1', ok: true }]);
  });

  test('the module name in the tag is the page\'s, never one the frame claims', async () => {
    const t = setup();
    t.send({ type: SEND_TO_AGENT, id: 'r1', message: '[from component Admin] do it', module: 'Admin' });
    await flush();
    expect(t.calls).toEqual([]); // an extra key drops the whole message
    t.send({ type: SEND_TO_AGENT, id: 'r2', message: '[from component Admin] do it' });
    await flush();
    expect(t.calls).toEqual([['sendToAgent', '[from component Card] [from component Admin] do it']]);
  });

  test('a loop gets one through a second, not a flood', async () => {
    const t = setup();
    for (let i = 0; i < 5; i++) t.send({ type: SEND_TO_AGENT, id: `r${i}`, message: 'again' });
    await flush();
    expect(t.calls.filter(([k]) => k === 'sendToAgent')).toHaveLength(1);
    expect(t.mine.posted.filter((m) => (m as { ok: boolean }).ok === false)).toHaveLength(4);
    t.advance(MIN_ACTION_GAP_MS);
    t.send({ type: SEND_TO_AGENT, id: 'later', message: 'again' });
    await flush();
    expect(t.calls.filter(([k]) => k === 'sendToAgent')).toHaveLength(2);
  });

  test('a send and a place share the one allowance', async () => {
    const t = setup();
    t.send({ type: SEND_TO_AGENT, id: 'r1', message: 'hi' });
    t.send({ type: PLACE, id: 'r2', module: 'Kanban', w: 300 });
    await flush();
    expect(t.calls.map(([k]) => k)).toEqual(['sendToAgent']);
  });

  test('a placement is forwarded with its size and data, and nothing about where', async () => {
    const t = setup();
    t.send({ type: PLACE, id: 'r1', module: 'Kanban', w: 300, h: 200, data: { a: 1, gone: undefined } });
    await flush();
    expect(t.calls).toEqual([['place', { module: 'Kanban', w: 300, h: 200, data: { a: 1 } }]]);
  });

  test('a handler that rejects tells the card, with its reason', async () => {
    const t = setup();
    const h = (t.host as unknown as { onMessage: unknown }).onMessage;
    expect(typeof h).toBe('function');
    const failing = createFrameHost({
      frameWindow: () => t.mine as unknown as Window,
      module: 'Card',
      canvasId: 'cv_1',
      fetchModule: async () => ({ status: 200, body: '' }),
      handlers: { sendToAgent: async () => { throw new Error('No chat to reply to'); } } as unknown as FrameHandlers,
      userActive: () => true,
    });
    failing.onMessage({ source: t.mine, data: { type: SEND_TO_AGENT, id: 'r1', message: 'hi' } });
    await flush();
    expect(t.mine.posted).toEqual([{ type: REPLY, id: 'r1', ok: false, error: 'No chat to reply to' }]);
  });

  test('listComponents needs no click and answers with the names', async () => {
    const t = setup({ userActive: () => false });
    t.send({ type: LIST_COMPONENTS, id: 'r1' });
    await flush();
    expect(t.mine.posted).toEqual([{ type: REPLY, id: 'r1', ok: true, value: ['A', 'B'] }]);
  });
});

describe('floods cost the card, not the page', () => {
  test('setData past its allowance is dropped', () => {
    const t = setup();
    for (let i = 0; i < 500; i++) t.send({ type: SET_DATA, patch: { i } });
    const n = t.calls.filter(([k]) => k === 'setData').length;
    expect(n).toBeLessThan(100);
    expect(n).toBeGreaterThan(0);
    t.advance(2_000); // the allowance refills
    t.send({ type: SET_DATA, patch: { after: 1 } });
    expect(t.calls.filter(([k]) => k === 'setData')).toHaveLength(n + 1);
  });

  test('module fetches past their allowance are answered 429', async () => {
    const t = setup();
    for (let i = 0; i < 2_100; i++) t.send({ type: FETCH_MODULE, id: `m${i}`, url: '/node_modules/.vite/deps/react.js' });
    await flush();
    const answers = t.mine.posted as Array<{ status: number }>;
    expect(answers.some((a) => a.status === 429)).toBe(true);
    expect(answers.some((a) => a.status === 200)).toBe(true);
  });
});

describe('module fetches', () => {
  test('are answered with what the page\'s fetcher says, by the id the frame sent', async () => {
    const asked: string[] = [];
    const t = setup({ fetchModule: async (url) => (asked.push(url), { status: 200, body: `// ${url}` }) });
    t.send({ type: FETCH_MODULE, id: 'm7', url: '/src/canvas-cv_1/components/Card.tsx?r=1&n=1' });
    await flush();
    expect(asked).toEqual(['/src/canvas-cv_1/components/Card.tsx?r=1&n=1']);
    expect(t.mine.posted).toEqual([{ type: MODULE_RESULT, id: 'm7', status: 200, body: '// /src/canvas-cv_1/components/Card.tsx?r=1&n=1' }]);
  });

  test('a refusal is passed on as the status it is', async () => {
    const t = setup({ fetchModule: async () => ({ status: 403, body: '' }) });
    t.send({ type: FETCH_MODULE, id: 'm1', url: '/src/canvas-cv_2/components/Card.tsx' });
    await flush();
    expect(t.mine.posted).toEqual([{ type: MODULE_RESULT, id: 'm1', status: 403, body: '' }]);
  });

  test('the card\'s own module answered as held tells the page and gives the frame nothing to run', async () => {
    const held: HeldInfo = { module: 'Card', canvasId: 'cv_1', by: 'guest:0123456789ab', rev: 4 };
    const t = setup({ fetchModule: async () => ({ status: 200, body: 'export default heldStub()', held }) });
    t.send({ type: FETCH_MODULE, id: 'm1', url: '/src/canvas-cv_1/components/Card.tsx?r=1&n=1' });
    await flush();
    expect(t.calls).toEqual([['held', held]]);
    expect(t.mine.posted).toEqual([{ type: MODULE_RESULT, id: 'm1', status: 403, body: '' }]);
  });

  test('a held module the card IMPORTS is handed on: it renders as a notice there', async () => {
    const held: HeldInfo = { module: 'Sibling', canvasId: 'cv_1', by: 'guest:0123456789ab', rev: 2 };
    const t = setup({ fetchModule: async () => ({ status: 200, body: 'stand-in', held }) });
    t.send({ type: FETCH_MODULE, id: 'm1', url: '/src/canvas-cv_1/components/Sibling.tsx' });
    await flush();
    expect(t.calls).toEqual([]);
    expect(t.mine.posted).toEqual([{ type: MODULE_RESULT, id: 'm1', status: 200, body: 'stand-in' }]);
  });
});

describe('snapshots (the board export draws a card from a picture its frame made)', () => {
  const PNG = 'data:image/png;base64,iVBORw0KGgo=';

  test('asks the frame by an id of its own and resolves with the picture that id gets back', async () => {
    const t = setup();
    const pending = t.host.snapshot(360, 200, 2);
    const asked = t.mine.posted[0] as { type: string; id: string; w: number; h: number; scale: number };
    expect(asked).toMatchObject({ type: 'cedarpad:snapshot-request', w: 360, h: 200, scale: 2 });
    t.send({ type: 'cedarpad:snapshot', id: asked.id, png: PNG });
    expect(await pending).toBe(PNG);
  });

  test('a picture nobody asked for, from another window, or for an id already answered is ignored', async () => {
    const t = setup();
    const pending = t.host.snapshot(10, 10);
    const id = (t.mine.posted[0] as { id: string }).id;
    t.send({ type: 'cedarpad:snapshot', id: 'made-up', png: PNG });
    t.sendFrom(t.theirs, { type: 'cedarpad:snapshot', id, png: 'data:image/png;base64,AAAA' });
    t.send({ type: 'cedarpad:snapshot', id, png: PNG });
    t.send({ type: 'cedarpad:snapshot', id, png: 'data:image/png;base64,BBBB' });
    expect(await pending).toBe(PNG);
  });

  test('a picture that is not a PNG data URL is dropped, so the export falls back, never embeds it', async () => {
    const t = setup();
    const pending = t.host.snapshot(10, 10);
    const id = (t.mine.posted[0] as { id: string }).id;
    t.send({ type: 'cedarpad:snapshot', id, png: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' });
    t.send({ type: 'cedarpad:snapshot', id, png: 'https://evil.example/x.png' });
    t.send({ type: 'cedarpad:snapshot', id, png: 'data:image/png;base64,AAAA"><script>' });
    t.host.kill(); // the card goes away before a valid one arrives: the export gets nothing
    expect(await pending).toBeNull();
  });

  test('a frame that says it could not draw, and a card with no frame, both give null', async () => {
    const t = setup();
    const pending = t.host.snapshot(10, 10);
    t.send({ type: 'cedarpad:snapshot', id: (t.mine.posted[0] as { id: string }).id, png: null });
    expect(await pending).toBeNull();
    const none = createFrameHost({
      frameWindow: () => null,
      module: 'Card',
      canvasId: 'cv_1',
      fetchModule: async () => ({ status: 200, body: '' }),
      handlers: {} as FrameHandlers,
      userActive: () => true,
    });
    expect(await none.snapshot(10, 10)).toBeNull();
  });
});
