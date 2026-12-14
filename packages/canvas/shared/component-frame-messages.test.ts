// The pad↔frame contract: what the page will read from a card's frame and what the frame will
// read from the page. The frame is hostile by assumption, so most of these are things it must
// NOT be able to say.

import { describe, expect, test } from 'bun:test';

import {
  dropUndefined,
  FETCH_MODULE,
  GESTURE,
  LIST_COMPONENTS,
  MAX_AGENT_MESSAGE_CHARS,
  MAX_MESSAGE_BYTES,
  MAX_SNAPSHOT_CHARS,
  MAX_SET_DATA_BYTES,
  MODULE_RESULT,
  OPEN_LINK,
  parseFrameMessage,
  parseHostMessage,
  PLACE,
  READY,
  RENDER,
  REPLY,
  SEND_TO_AGENT,
  SET_DATA,
  SET_DISPLAY_NAME,
  SNAPSHOT,
  SNAPSHOT_REQUEST,
  STATUS,
} from './component-frame-messages';

describe('frame to page: what a card can ask', () => {
  test('every kind it may send parses', () => {
    const ok: unknown[] = [
      { type: READY },
      { type: FETCH_MODULE, id: 'm1', url: '/src/canvas-cv_1/components/Card.tsx?r=1&n=2' },
      { type: SET_DATA, patch: { count: 3, nested: { a: [1, 'two', null, true] } } },
      { type: SEND_TO_AGENT, id: 'r1', message: 'hello' },
      { type: SET_DISPLAY_NAME, name: 'Ada' },
      { type: STATUS, status: { phase: 'ready' } },
      { type: STATUS, status: { phase: 'load_error', message: 'nope', attempts: 6 } },
      { type: STATUS, status: { phase: 'render_error', message: 'boom', where: 'Card.tsx:3' } },
      { type: PLACE, id: 'r2', module: 'Kanban', w: 400, h: 300, data: { a: 1 } },
      { type: LIST_COMPONENTS, id: 'r3' },
      { type: OPEN_LINK, url: 'https://example.com/' },
      { type: GESTURE, kind: 'down', x: 10, y: 12, button: 0, pointerId: 1, pointerType: 'mouse', shift: false },
      { type: GESTURE, kind: 'wheel', x: 10, y: 12, deltaX: 0, deltaY: -4, ctrl: true },
    ];
    for (const m of ok) expect(parseFrameMessage(m)).not.toBeNull();
  });

  test('setData names no shape: a key that tries to is not in the contract and drops the message', () => {
    // The page applies a patch to the card the frame belongs to, so there is nowhere to put
    // another shape's id: any extra key is a malformed message, never a redirected one.
    expect(parseFrameMessage({ type: SET_DATA, patch: { a: 1 }, shapeId: 'shape:other' })).toBeNull();
    expect(parseFrameMessage({ type: SET_DATA, patch: { a: 1 }, id: 'shape:other' })).toBeNull();
    expect(parseFrameMessage({ type: SET_DATA, target: 'shape:other', patch: {} })).toBeNull();
    // A key inside the patch is the card's own data and nothing else.
    expect(parseFrameMessage({ type: SET_DATA, patch: { shapeId: 'shape:other' } })).not.toBeNull();
  });

  test('a patch that is not plain JSON is dropped whole', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    for (const patch of [cyclic, { f: () => 1 }, { d: new Date() }, { m: new Map() }, { n: Number.NaN }, { n: Number.POSITIVE_INFINITY }, [1, 2], 'text', null]) {
      expect(parseFrameMessage({ type: SET_DATA, patch })).toBeNull();
    }
    expect(parseFrameMessage({ type: SET_DATA, patch: JSON.parse('{"__proto__":{"admin":true}}') })).toBeNull();
    const deep: Record<string, unknown> = {};
    let at = deep;
    for (let i = 0; i < 60; i++) at = at.x = {};
    expect(parseFrameMessage({ type: SET_DATA, patch: deep })).toBeNull();
  });

  test('a patch with an undefined value parses, and dropUndefined removes the key', () => {
    const m = parseFrameMessage({ type: SET_DATA, patch: { a: 1, gone: undefined } });
    expect(m).not.toBeNull();
    if (m?.type === SET_DATA) expect(Object.keys(dropUndefined(m.patch))).toEqual(['a']);
  });

  test('oversized messages are dropped, not trimmed', () => {
    expect(parseFrameMessage({ type: SET_DATA, patch: { big: 'x'.repeat(MAX_SET_DATA_BYTES) } })).toBeNull();
    expect(parseFrameMessage({ type: SET_DATA, patch: { ok: 'x'.repeat(MAX_SET_DATA_BYTES - 100) } })).not.toBeNull();
    expect(parseFrameMessage({ type: SEND_TO_AGENT, id: 'r1', message: 'x'.repeat(MAX_AGENT_MESSAGE_CHARS + 1) })).toBeNull();
    expect(parseFrameMessage({ type: SEND_TO_AGENT, id: 'r1', message: 'x'.repeat(MAX_AGENT_MESSAGE_CHARS) })).not.toBeNull();
    expect(parseFrameMessage({ type: SET_DISPLAY_NAME, name: 'x'.repeat(81) })).toBeNull();
    expect(parseFrameMessage({ type: FETCH_MODULE, id: 'm', url: `/${'a'.repeat(1100)}` })).toBeNull();
    expect(parseFrameMessage({ type: STATUS, status: { phase: 'render_error', message: 'x'.repeat(2_001), where: '' } })).toBeNull();
    expect(parseFrameMessage({ type: PLACE, id: 'r', module: 'K', data: { big: 'x'.repeat(300_000) } })).toBeNull();
    // Anything over a megabyte is dropped before it is looked at, whatever it claims to be.
    expect(parseFrameMessage({ type: READY, junk: 'x'.repeat(MAX_MESSAGE_BYTES) })).toBeNull();
  });

  test('unknown, foreign and malformed messages are dropped', () => {
    for (const m of [
      null,
      undefined,
      'cedarpad:ready',
      42,
      [],
      {},
      { type: 'cedarpad:approve', module: 'Card' },
      { type: 'cedarpad:fetch', url: '/api/canvases' },
      { type: RENDER, module: 'Card' }, // a page-to-frame kind: a frame cannot send it
      { type: REPLY, id: 'x', ok: true },
      { type: MODULE_RESULT, id: 'x', status: 200, body: '' },
      { type: READY, extra: 1 }, // strict: no extra keys
      { type: SEND_TO_AGENT, message: 'no id' },
      { type: SEND_TO_AGENT, id: 'r', message: '' },
      { type: OPEN_LINK, url: '' },
      { type: OPEN_LINK, url: 'https://example.com/', target: '_top' },
      { type: OPEN_LINK, url: `https://example.com/${'a'.repeat(2_100)}` },
      { type: SEND_TO_AGENT, id: 'r', message: 'hi', chatId: 'conv_other' }, // it names no chat
      { type: SEND_TO_AGENT, id: 'r', message: 'hi', trusted: true },
      { type: SET_DISPLAY_NAME, name: '' },
      { type: STATUS, status: { phase: 'loading', attempt: 1 } }, // `loading` is the page's own
      { type: STATUS, status: { phase: 'ready', extra: 1 } },
      { type: PLACE, id: 'r', module: '../../etc/passwd' },
      { type: PLACE, id: 'r', module: 'Kanban', x: 0, y: 0 }, // placement is the page's, beside the card
      { type: PLACE, id: 'r', module: 'Kanban', w: -1 },
      { type: PLACE, id: 'r', module: 'Kanban', w: Number.NaN },
      { type: GESTURE, kind: 'drag', x: 1, y: 1 },
      { type: GESTURE, kind: 'down', x: Number.NaN, y: 1 },
      { type: GESTURE, kind: 'down', x: 1, y: 1, target: 'shape:other' },
      { type: FETCH_MODULE, id: '', url: '/x' },
      { type: FETCH_MODULE, id: 'm', url: '' },
    ]) {
      expect(parseFrameMessage(m)).toBeNull();
    }
  });

  test('a message with a getter that throws or a hostile prototype does not take the parser down', () => {
    const trap = {
      get type(): string {
        throw new Error('trap');
      },
    };
    expect(() => parseFrameMessage(trap)).not.toThrow();
    expect(parseFrameMessage(Object.create({ type: READY }))).toBeNull();
  });
});

describe('snapshot messages', () => {
  test('only a base64 PNG data URL (or null) is accepted, and one past the cap is dropped', () => {
    const ok = { type: SNAPSHOT, id: 's1', png: 'data:image/png;base64,iVBORw0KGgo=' };
    expect(parseFrameMessage(ok)).not.toBeNull();
    expect(parseFrameMessage({ ...ok, png: null })).not.toBeNull();
    for (const png of ['data:image/svg+xml;base64,PHN2Zz4=', 'data:image/png,raw', 'https://example.com/a.png', 'data:image/png;base64,AA"onload="x', '', 7]) {
      expect(parseFrameMessage({ ...ok, png })).toBeNull();
    }
    expect(parseFrameMessage({ ...ok, png: `data:image/png;base64,${'A'.repeat(MAX_SNAPSHOT_CHARS)}` })).toBeNull();
    expect(parseFrameMessage({ ...ok, extra: 1 })).toBeNull();
  });

  test('the request names a size the page chose, within bounds', () => {
    const ask = { type: SNAPSHOT_REQUEST, id: 's1', w: 360, h: 200, scale: 2 };
    expect(parseHostMessage(ask)).not.toBeNull();
    for (const bad of [{ ...ask, w: 0 }, { ...ask, w: 4_001 }, { ...ask, scale: 3 }, { ...ask, h: 1.5 }]) expect(parseHostMessage(bad)).toBeNull();
  });
});

describe('page to frame', () => {
  const viewer = { id: 'user_1', name: 'Ada', color: 'hsl(1 65% 52%)', kind: 'user' as const };

  test('render, a module answer and a reply parse', () => {
    expect(parseHostMessage({ type: RENDER, module: 'Card', rev: 2, canvasId: 'cv_1', data: { a: 1 }, viewer, unguarded: false })).not.toBeNull();
    expect(parseHostMessage({ type: RENDER, module: 'Card', rev: 0, canvasId: 'default', data: {}, viewer: null, unguarded: true })).not.toBeNull();
    expect(parseHostMessage({ type: MODULE_RESULT, id: 'm1', status: 200, body: 'export default 1' })).not.toBeNull();
    expect(parseHostMessage({ type: REPLY, id: 'r1', ok: true, value: ['A', 'B'] })).not.toBeNull();
    expect(parseHostMessage({ type: REPLY, id: 'r1', ok: false, error: 'no' })).not.toBeNull();
  });

  test('the viewer carries no email, and a message that tries to is dropped', () => {
    expect(parseHostMessage({ type: RENDER, module: 'Card', rev: 0, canvasId: 'cv_1', data: {}, viewer: { ...viewer, email: 'a@example.com' }, unguarded: false })).toBeNull();
  });

  test('what a frame could send as if it were the page is dropped (a sibling frame can post to this window)', () => {
    for (const m of [
      null,
      'render',
      { type: READY },
      { type: SET_DATA, patch: {} },
      { type: RENDER, module: 'Card', rev: -1, canvasId: 'cv_1', data: {}, viewer: null, unguarded: false },
      { type: RENDER, module: 'Card', rev: 1, canvasId: 'cv_1', data: [], viewer: null, unguarded: false },
      { type: RENDER, module: 'Card', rev: 1, canvasId: 'cv_1', data: {}, viewer: null },
      { type: MODULE_RESULT, id: 'm', status: 99, body: '' },
      { type: REPLY, id: 'r', ok: 'yes' },
    ]) {
      expect(parseHostMessage(m)).toBeNull();
    }
  });
});
