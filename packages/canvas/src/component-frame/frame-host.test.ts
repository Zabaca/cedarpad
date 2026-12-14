// The page's end of the protocol: one FrameHost per card, driven here with plain objects for the
// frame window and the handlers. What matters is what it REFUSES to pass on: another window's
// messages, another card's frame, a send nobody clicked, a flood.

import { describe, expect, test } from 'bun:test';

import { FETCH_MODULE, GESTURE, LIST_COMPONENTS, OPEN_LINK, MODULE_RESULT, PLACE, READY, REPLY, SEND_TO_AGENT, SET_DATA, SET_DISPLAY_NAME, STATUS } from '../../shared/component-frame-messages';
import type { HeldInfo } from '../held-component';
import { createFrameHost, type FrameHandlers, GESTURE_MAX_MS, linkToOpen, MIN_ACTION_GAP_MS, registrableDomain } from './frame-host';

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
    openLink: (u) => void calls.push(['openLink', u]),
  };
  const state = { active: true, hitsCard: true };
  const host = createFrameHost({
    frameWindow: () => mine as unknown as Window,
    module: 'Card',
    canvasId: 'cv_1',
    frameSize: () => ({ w: 400, h: 300 }),
    pageOrigin: 'https://pad.example',
    pressHitsCard: () => state.hitsCard,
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
      frameSize: () => ({ w: 400, h: 300 }),
      pageOrigin: 'https://pad.example',
      pressHitsCard: () => true,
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
      frameSize: () => ({ w: 400, h: 300 }),
      pageOrigin: 'https://pad.example',
      pressHitsCard: () => true,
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
      frameSize: () => ({ w: 400, h: 300 }),
      pageOrigin: 'https://pad.example',
      pressHitsCard: () => true,
      fetchModule: async () => ({ status: 200, body: '' }),
      handlers: {} as FrameHandlers,
      userActive: () => true,
    });
    expect(await none.snapshot(10, 10)).toBeNull();
  });
});

// A gesture drives the page's editor on a card's say-so (tldraw's select tool drags, alt-clones or
// brush-selects whatever the point lands on, synced to everyone), so it is a person's act or it is
// nothing. The frame here is 400 x 300.
describe('gestures need a person and stay in the card', () => {
  const down = (x = 10, y = 10, pointerId = 1) => ({ type: GESTURE, kind: 'down', x, y, button: 0, pointerId });
  const move = (x = 500, y = 900, pointerId = 1) => ({ type: GESTURE, kind: 'move', x, y, pointerId });
  const up = (pointerId = 1) => ({ type: GESTURE, kind: 'up', x: 500, y: 900, pointerId });
  const kinds = (t: ReturnType<typeof setup>) => t.calls.filter(([k]) => k === 'gesture').map(([, g]) => (g as { kind: string }).kind);

  test('a card that was not clicked moves nothing: no press, no move, no release gets through', () => {
    const t = setup();
    t.state.active = false;
    t.send(down());
    t.send(move());
    t.send(up());
    expect(kinds(t)).toEqual([]);
  });

  test('a move or a release with no accepted press before it is dropped, even right after a click', () => {
    const t = setup();
    t.send(move());
    t.send(up());
    expect(kinds(t)).toEqual([]);
  });

  test('a press outside the card\'s own box is dropped: a card drags itself, not what is beside it', () => {
    const t = setup();
    for (const [x, y] of [[-1, 10], [10, -1], [401, 10], [10, 301], [5000, 5000]]) t.send(down(x, y));
    expect(kinds(t)).toEqual([]);
    t.send(down(400, 300)); // the corner is the card's
    expect(kinds(t)).toEqual(['down']);
  });

  test('after a clicked press inside the card, its moves (which may leave the box, the pointer is captured) and its release pass', () => {
    const t = setup();
    t.send(down());
    t.state.active = false; // activation lapses mid-drag: the drag is the person's still
    t.send(move(900, 900));
    t.send(up());
    expect(kinds(t)).toEqual(['down', 'move', 'up']);
    t.send(move()); // and after the release nothing more
    expect(kinds(t)).toEqual(['down', 'move', 'up']);
  });

  test('moves of another pointer are dropped, and a second press waits for the first release', () => {
    const t = setup();
    t.send(down(10, 10, 1));
    t.send(move(20, 20, 2));
    t.send(down(30, 30, 2));
    expect(kinds(t)).toEqual(['down']);
    t.send(up(1));
    t.send(down(30, 30, 2));
    expect(kinds(t)).toEqual(['down', 'up', 'down']);
  });

  test('a press that is never released expires, and a new press is then accepted', () => {
    const t = setup();
    t.send(down());
    t.advance(GESTURE_MAX_MS + 1);
    t.send(move());
    expect(kinds(t)).toEqual(['down']);
    t.send(down());
    expect(kinds(t)).toEqual(['down', 'down']);
  });

  test('the person\'s own release of a press that outlived its allowance still ends the drag, once', () => {
    const t = setup();
    t.send(down());
    t.advance(GESTURE_MAX_MS + 1);
    t.send(up());
    t.send(up());
    expect(kinds(t)).toEqual(['down', 'up']);
  });

  test('a press where another shape lies over the card is dropped, and so is the drag that would follow', () => {
    const t = setup();
    t.state.hitsCard = false; // the board's topmost shape at that point is not this card
    t.send(down(300, 200));
    t.send(move());
    t.send(up());
    expect(kinds(t)).toEqual([]);
    t.state.hitsCard = true;
    t.send(down(10, 10));
    expect(kinds(t)).toEqual(['down']);
  });

  test('the hit test is asked about the point the card named, in the frame\'s own pixels', () => {
    const asked: Array<{ x: number; y: number }> = [];
    const handlers = { gesture() {} } as unknown as FrameHandlers;
    const mine = { postMessage() {} };
    const host = createFrameHost({
      frameWindow: () => mine as unknown as Window,
      module: 'Card',
      canvasId: 'cv_1',
      frameSize: () => ({ w: 400, h: 300 }),
      pageOrigin: 'https://pad.example',
      pressHitsCard: (p) => (asked.push(p), true),
      fetchModule: async () => ({ status: 200, body: '' }),
      handlers,
      userActive: () => true,
    });
    host.onMessage({ source: mine, data: down(123, 45) });
    expect(asked).toEqual([{ x: 123, y: 45 }]);
  });

  test('a press carries no modifier key, a drag only shift, so a card cannot ask for a clone, an extended selection or a menu', () => {
    const t = setup();
    const gestures = () => t.calls.filter(([k]) => k === 'gesture').map(([, g]) => g as Record<string, unknown>);
    const mods = { shift: true, alt: true, ctrl: true, meta: true };
    t.send({ ...down(), ...mods });
    t.send({ ...move(), ...mods });
    t.send({ ...up(), ...mods });
    const [d, m, u] = gestures();
    for (const key of ['shift', 'alt', 'ctrl', 'meta']) expect(d).not.toHaveProperty(key);
    expect(m).toMatchObject({ kind: 'move', shift: true });
    expect(u).toMatchObject({ kind: 'up', shift: true });
    for (const g of [m, u]) for (const key of ['alt', 'ctrl', 'meta']) expect(g).not.toHaveProperty(key);
    // The point and the pointer still come through.
    expect(d).toMatchObject({ kind: 'down', x: 10, y: 10, pointerId: 1, button: 0 });
  });

  test('a wheel needs a live click as well as ctrl', () => {
    const t = setup();
    const wheel = { type: GESTURE, kind: 'wheel', x: 10, y: 10, deltaY: -5, ctrl: true };
    t.state.active = false;
    t.send(wheel);
    expect(kinds(t)).toEqual([]);
    t.state.active = true;
    t.send(wheel);
    expect(kinds(t)).toEqual(['wheel']);
    expect(t.calls.find(([k]) => k === 'gesture')?.[1]).toMatchObject({ ctrl: true }); // the zoom keeps its ctrl
  });

  test('a wheel passes only with ctrl and inside the card', () => {
    const t = setup();
    const wheel = (x: number, y: number, ctrl?: boolean) => ({ type: GESTURE, kind: 'wheel', x, y, deltaY: -5, ...(ctrl === undefined ? {} : { ctrl }) });
    t.send(wheel(10, 10));
    t.send(wheel(10, 10, false));
    t.send(wheel(500, 10, true));
    expect(kinds(t)).toEqual([]);
    t.send(wheel(10, 10, true));
    expect(kinds(t)).toEqual(['wheel']);
  });

  test('a flood of moves is cut, and a flood of wheels', () => {
    const t = setup();
    t.send(down());
    for (let i = 0; i < 2_000; i++) t.send(move(i, i));
    expect(kinds(t).length).toBeLessThan(400);
    const w = setup();
    for (let i = 0; i < 500; i++) w.send({ type: GESTURE, kind: 'wheel', x: 1, y: 1, deltaY: 1, ctrl: true });
    expect(kinds(w).length).toBeLessThan(60);
  });
});

// The frame has no `allow-popups`: a window a card opens is a top-level request carrying the
// member's Lax cookie, and the app has GET routes that act. A link a person clicks goes to the
// page, which opens only a plain web link to another site.
describe('links', () => {
  test('a click on a web link to another site is opened', () => {
    const t = setup();
    t.send({ type: OPEN_LINK, url: 'https://github.com/example/repo?tab=readme#top' });
    expect(t.calls).toEqual([['openLink', 'https://github.com/example/repo?tab=readme#top']]);
  });

  test('a link nobody clicked is not opened', () => {
    const t = setup();
    t.state.active = false;
    t.send({ type: OPEN_LINK, url: 'https://example.com/' });
    expect(t.calls).toEqual([]);
  });

  test('anything that is not a plain link to another site is not', () => {
    const origin = 'https://pad.example';
    for (const raw of [
      'https://pad.example/__recycle',
      'https://pad.example/',
      'http://pad.example/api/canvases',
      'https://sub.pad.example/x',
      'https://user:pw@example.com/',
      'javascript:alert(1)',
      'data:text/html,<script>1</script>',
      'blob:https://pad.example/x',
      'file:///etc/passwd',
      'about:srcdoc',
      '/__recycle',
      'not a url',
      '',
    ]) {
      expect(linkToOpen(raw, origin)).toBeNull();
    }
    expect(linkToOpen('https://example.com/a b', origin)).toBe('https://example.com/a%20b');
    expect(linkToOpen('http://example.com', origin)).toBe('http://example.com/');
    expect(linkToOpen('https://example.com/', 'not an origin')).toBeNull();
  });

  test('nothing under the app\'s registrable domain is opened: its apex, siblings and a trailing-dot spelling', () => {
    const origin = 'https://app.cedarpad.example';
    for (const raw of [
      'https://cedarpad.example/',
      'https://www.cedarpad.example/',
      'https://other.cedarpad.example/x',
      'https://a.b.cedarpad.example/x',
      'https://app.cedarpad.example./__recycle', // the same host to a resolver
      'https://CEDARPAD.EXAMPLE/',
      'http://cedarpad.example:8080/',
    ]) {
      expect(linkToOpen(raw, origin)).toBeNull();
    }
    expect(linkToOpen('https://notcedarpad.example/', origin)).toBe('https://notcedarpad.example/');
    expect(linkToOpen('https://cedarpad.example.evil.test/', origin)).toBe('https://cedarpad.example.evil.test/');
    expect(linkToOpen('https://github.com/x/y', origin)).toBe('https://github.com/x/y');
  });

  test('the registrable domain: two labels, three under a country code\'s second level, a literal or one label whole', () => {
    expect(registrableDomain('app.cedarpad.com')).toBe('cedarpad.com');
    expect(registrableDomain('cedarpad.com')).toBe('cedarpad.com');
    expect(registrableDomain('A.B.Example.CO.UK.')).toBe('example.co.uk');
    expect(registrableDomain('pad.example.com.au')).toBe('example.com.au');
    expect(registrableDomain('localhost')).toBe('localhost');
    expect(registrableDomain('127.0.0.1')).toBe('127.0.0.1');
    expect(registrableDomain('[::1]')).toBe('[::1]');
    // A page on a country-code second level: its siblings are refused, another registrant's is not.
    expect(linkToOpen('https://other.example.co.uk/', 'https://pad.example.co.uk')).toBeNull();
    expect(linkToOpen('https://another.co.uk/', 'https://pad.example.co.uk')).toBe('https://another.co.uk/');
    // A page on an address or localhost: a link to the same host is the app's own.
    expect(linkToOpen('http://localhost:3000/__recycle', 'http://localhost:5173')).toBeNull();
    expect(linkToOpen('http://127.0.0.1:3000/', 'http://127.0.0.1:5173')).toBeNull();
    expect(linkToOpen('https://example.test/', 'http://localhost:5173')).toBe('https://example.test/');
  });

  test('a loop of links is cut', () => {
    const t = setup();
    for (let i = 0; i < 20; i++) t.send({ type: OPEN_LINK, url: `https://example.com/${i}` });
    expect(t.calls.filter(([k]) => k === 'openLink').length).toBeLessThanOrEqual(3);
  });
});

describe('display names', () => {
  test('a card cannot rename the viewer in a loop', () => {
    const t = setup();
    for (let i = 0; i < 50; i++) t.send({ type: SET_DISPLAY_NAME, name: `n${i}` });
    expect(t.calls.filter(([k]) => k === 'setDisplayName').length).toBe(3);
    t.advance(4_000);
    t.send({ type: SET_DISPLAY_NAME, name: 'later' });
    expect(t.calls.filter(([k]) => k === 'setDisplayName').length).toBe(4);
  });
});
