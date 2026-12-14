// Register happy-dom (window/document/Element) BEFORE importing ComponentShape: it
// pulls in tldraw's runtime, which touches the DOM at module-eval. This side-effect
// import MUST stay first. See happydom-harness.ts.
import './happydom-harness.ts';

import { describe, expect, test } from 'bun:test';
import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Editor } from 'tldraw';

// React's `act` only flushes effects when this flag is set (we're a test renderer).
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { MAX_MERGED_DATA_BYTES } from '../shared/component-frame-messages';
import type { ComponentFrameProps } from './component-frame/ComponentFrame';
import { ComponentHost, EXPORT_PNG_BUDGET_CHARS, resetExportBudget, sameStatus, takeSnapshot } from './ComponentShape';
import type { ComponentShapeMeta } from './ComponentShape';
import type { CanvasShape } from './shapes';

// A minimal shape record + editor stub: the host only ever calls getShape / updateShape.
// updateShape REPLACES `meta` (tldraw partial semantics, since the host spreads the
// prior meta itself), so this mirrors the real editor closely enough for meta.status.
type Rec = { id: string; type: string; props: Record<string, unknown>; meta: ComponentShapeMeta };

function makeEditor(initial: Rec) {
  const shapes = new Map<string, Rec>([[initial.id, initial]]);
  let metaWrites = 0;
  const editor = {
    getShape: (id: string) => shapes.get(id),
    updateShape: (p: { id: string; props?: Record<string, unknown>; meta?: ComponentShapeMeta }) => {
      const cur = shapes.get(p.id);
      if (!cur) return;
      if (p.meta) metaWrites++;
      shapes.set(p.id, {
        ...cur,
        ...(p.props ? { props: { ...cur.props, ...p.props } } : {}),
        ...(p.meta ? { meta: p.meta } : {}),
      });
    },
  };
  return {
    editor: editor as unknown as Editor,
    status: () => shapes.get(initial.id)?.meta.status,
    data: () => shapes.get(initial.id)?.props.data as Record<string, unknown> | undefined,
    metaWrites: () => metaWrites,
  };
}

/** Stands in for the sandboxed frame: records what the host gave it and renders nothing. The
 *  frame's own messages arrive as calls to `props.handlers`, which is where the host takes over. */
function fakeFrame() {
  const seen: { current: ComponentFrameProps | null } = { current: null };
  const Frame = (props: ComponentFrameProps) => {
    seen.current = props;
    return React.createElement('div', { 'data-frame': props.module }, 'frame');
  };
  return { Frame, props: () => seen.current! };
}

function render(node: React.ReactElement) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  return {
    mount: () => act(async () => void root.render(node)),
    unmount: () =>
      act(async () => {
        root.unmount();
        container.remove();
      }),
  };
}

const shape = (id: string, module: string, data: Record<string, unknown> = {}): Rec => ({
  id,
  type: 'component',
  props: { w: 360, h: 260, module, data, rev: 0 },
  meta: {},
});

describe('ComponentHost meta.status seam', () => {
  test('mounting writes loading, then the frame saying it is ready writes ready, with no churn', async () => {
    const ed = makeEditor(shape('shape:test', 'Kpi')); // legacy/fresh shape: no status yet
    expect(ed.status()).toBeUndefined(); // an un-stamped shape is valid (optional field)
    const f = fakeFrame();
    const host = render(React.createElement(ComponentHost, { shapeId: 'shape:test', editor: ed.editor, module: 'Kpi', data: {}, rev: 0, Frame: f.Frame }));

    await host.mount();
    expect(ed.status()).toEqual({ phase: 'loading', attempt: 1 });

    await act(async () => f.props().handlers.status({ phase: 'ready' }));
    expect(ed.status()).toEqual({ phase: 'ready' });
    // The same report again is not a write.
    await act(async () => f.props().handlers.status({ phase: 'ready' }));
    expect(ed.metaWrites()).toBe(2);
    await host.unmount();
  });

  test('a load that ultimately fails is written as load_error with the frame\'s message', async () => {
    const ed = makeEditor(shape('shape:test', 'Ghost'));
    const f = fakeFrame();
    const host = render(React.createElement(ComponentHost, { shapeId: 'shape:test', editor: ed.editor, module: 'Ghost', data: {}, rev: 0, Frame: f.Frame }));
    await host.mount();
    await act(async () => f.props().handlers.status({ phase: 'load_error', message: 'Unable to load /x (404)', attempts: 6 }));
    expect(ed.status()).toEqual({ phase: 'load_error', message: 'Unable to load /x (404)', attempts: 6 });
    await host.unmount();
  });

  test('a component that throws on render is written as render_error with its source frame', async () => {
    const ed = makeEditor(shape('shape:test', 'Boom'));
    const f = fakeFrame();
    const host = render(React.createElement(ComponentHost, { shapeId: 'shape:test', editor: ed.editor, module: 'Boom', data: {}, rev: 0, Frame: f.Frame }));
    await host.mount();
    await act(async () => f.props().handlers.status({ phase: 'render_error', message: 'render boom', where: 'Boom.tsx:3' }));
    expect(ed.status()).toEqual({ phase: 'render_error', message: 'render boom', where: 'Boom.tsx:3' });
    await host.unmount();
  });

  test('a new revision is a new load: the card goes back to loading', async () => {
    const ed = makeEditor(shape('shape:test', 'Kpi'));
    const f = fakeFrame();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const el = (rev: number) => React.createElement(ComponentHost, { shapeId: 'shape:test', editor: ed.editor, module: 'Kpi', data: {}, rev, Frame: f.Frame });
    await act(async () => void root.render(el(0)));
    await act(async () => f.props().handlers.status({ phase: 'ready' }));
    expect(ed.status()).toEqual({ phase: 'ready' });
    await act(async () => void root.render(el(1)));
    expect(ed.status()).toEqual({ phase: 'loading', attempt: 1 });
    await act(async () => {
      root.unmount();
      container.remove();
    });
  });
});

// `view_canvas` draws each card from a picture its frame made. Each picture is capped where the
// message is read; this caps what one export takes from all the frames together.
describe('the board export takes a bounded amount from the frames', () => {
  const png = (chars: number) => `data:image/png;base64,${'A'.repeat(chars)}`;

  async function board(shapeIds: string[], size: number) {
    const frames = shapeIds.map((id) => {
      const Frame = (props: ComponentFrameProps) => {
        React.useEffect(() => {
          if (props.snapshotRef) props.snapshotRef.current = async () => png(size);
        }, []);
        return React.createElement('div', null, 'frame');
      };
      const ed = makeEditor(shape(id, 'Card'));
      return render(React.createElement(ComponentHost, { shapeId: id, editor: ed.editor, module: 'Card', data: {}, rev: 0, Frame }));
    });
    for (const f of frames) await f.mount();
    return frames;
  }

  test('a card is drawn from its frame\'s picture until the export has taken its budget, then as a box', async () => {
    resetExportBudget();
    const each = Math.floor(EXPORT_PNG_BUDGET_CHARS / 3) + 1_000; // three do not fit
    const ids = ['shape:b1', 'shape:b2', 'shape:b3', 'shape:b4'];
    const frames = await board(ids, each);
    const got = [];
    for (const id of ids) got.push(await takeSnapshot(id, 100, 100));
    expect(got.filter((g) => g !== null)).toHaveLength(2);
    expect(got[2]).toBeNull();
    expect(got[3]).toBeNull();
    for (const f of frames) await f.unmount();
  });

  test('a card with no frame up, or an unmounted one, gives nothing', async () => {
    resetExportBudget();
    expect(await takeSnapshot('shape:none', 100, 100)).toBeNull();
    const [only] = await board(['shape:gone'], 10);
    expect(await takeSnapshot('shape:gone', 100, 100)).toBe(png(10));
    await only!.unmount();
    expect(await takeSnapshot('shape:gone', 100, 100)).toBeNull();
  });

  test('a new window starts with the whole budget again', async () => {
    resetExportBudget();
    const [f] = await board(['shape:w1'], EXPORT_PNG_BUDGET_CHARS - 100);
    expect(await takeSnapshot('shape:w1', 1, 1, () => 1_000_000)).not.toBeNull();
    expect(await takeSnapshot('shape:w1', 1, 1, () => 1_000_001)).toBeNull(); // over budget, same window
    expect(await takeSnapshot('shape:w1', 1, 1, () => 1_100_000)).not.toBeNull(); // a later export
    await f!.unmount();
  });
});

describe('sameStatus: the idempotency guard', () => {
  test('treats an absent status as never-equal (the first write always lands)', () => {
    expect(sameStatus(undefined, { phase: 'ready' })).toBe(false);
  });

  test('equal phase + payload is a no-op; a differing payload is not', () => {
    expect(sameStatus({ phase: 'ready' }, { phase: 'ready' })).toBe(true);
    expect(sameStatus({ phase: 'loading', attempt: 1 }, { phase: 'loading', attempt: 1 })).toBe(true);
    // Same phase, different attempt (a retry) must still write.
    expect(sameStatus({ phase: 'loading', attempt: 1 }, { phase: 'loading', attempt: 2 })).toBe(false);
    // Different phase always writes.
    expect(sameStatus({ phase: 'loading', attempt: 1 }, { phase: 'ready' })).toBe(false);
  });
});

// tldraw validates `props.data` as JSON, and an `undefined` VALUE is not JSON — it throws
// and the whole tab falls over to "Something went wrong". `setData` therefore drops keys
// whose value is undefined rather than storing them.
describe('ComponentHost setData seam', () => {
  test('a patch with an undefined value stores the defined keys only, and clears nothing else', async () => {
    const ed = makeEditor(shape('shape:sd', 'Probe', { kept: 'before' }));
    const f = fakeFrame();
    const host = render(React.createElement(ComponentHost, { shapeId: 'shape:sd', editor: ed.editor, module: 'Probe', data: { kept: 'before' }, rev: 0, Frame: f.Frame }));
    await host.mount();

    await act(async () => f.props().handlers.setData({ answer: 42, pending: undefined } as never));

    expect(ed.data()).toEqual({ kept: 'before', answer: 42 });
    expect(Object.keys(ed.data()!)).toEqual(['kept', 'answer']); // no `pending` key at all
    await host.unmount();
  });

  test('a patch that would take the card past what the store holds is refused whole', async () => {
    const ed = makeEditor(shape('shape:sd', 'Probe', { kept: 'before' }));
    const f = fakeFrame();
    const host = render(React.createElement(ComponentHost, { shapeId: 'shape:sd', editor: ed.editor, module: 'Probe', data: { kept: 'before' }, rev: 0, Frame: f.Frame }));
    await host.mount();

    await act(async () => f.props().handlers.setData({ big: 'x'.repeat(MAX_MERGED_DATA_BYTES) }));

    expect(ed.data()).toEqual({ kept: 'before' });
    await host.unmount();
  });

  test('it writes to the shape the host was made for, and to no other', async () => {
    const ed = makeEditor(shape('shape:mine', 'Probe'));
    const other = makeEditor(shape('shape:other', 'Probe', { theirs: 1 }));
    const f = fakeFrame();
    const host = render(React.createElement(ComponentHost, { shapeId: 'shape:mine', editor: ed.editor, module: 'Probe', data: {}, rev: 0, Frame: f.Frame }));
    await host.mount();
    await act(async () => f.props().handlers.setData({ a: 1, shapeId: 'shape:other' }));
    expect(ed.data()).toEqual({ a: 1, shapeId: 'shape:other' }); // a key named shapeId is only data
    expect(other.data()).toEqual({ theirs: 1 });
    await host.unmount();
  });
});

// #211: who is looking rides alongside data into every rendered instance, without an address.
describe('ComponentHost gives the frame the viewer', () => {
  test('a guest here: id, kind and colour, no email, and the card\'s own data', async () => {
    const ed = makeEditor(shape('shape:idn', 'Probe', { x: 1 }));
    const f = fakeFrame();
    const host = render(React.createElement(ComponentHost, { shapeId: 'shape:idn', editor: ed.editor, module: 'Probe', data: { x: 1 }, rev: 0, Frame: f.Frame }));
    await host.mount();
    // The identity singleton resolves async (fetch fails here → guest); poll briefly.
    for (let i = 0; i < 20 && !f.props().viewer; i++) {
      await act(async () => void (await new Promise((r) => setTimeout(r, 10))));
    }
    const p = f.props();
    expect(p.data).toEqual({ x: 1 });
    expect(p.viewer?.kind).toBe('guest');
    expect(p.viewer?.id).toMatch(/^guest_/);
    expect(p.viewer?.color).toMatch(/^hsl\(/);
    expect(Object.keys(p.viewer ?? {})).not.toContain('email');
    expect(p.unguarded).toBe(false);
    await host.unmount();
  });
});

// The reply-target seam: the host's `sendToAgent` is bound to the chat THIS component is
// attached to (its inbound arrow), resolved fresh at send time. readShapes + post are injected
// so the real resolveReplyTarget runs against fixtures and the POST is observable.
describe('ComponentHost sendToAgent is link-bound', () => {
  const chatCard = (id: string, chatId: string): CanvasShape =>
    ({ type: 'chat', id, color: 'grey', x: 0, y: 0, w: 380, h: 460, title: '', chatId }) as CanvasShape;
  const comp = (id: string): CanvasShape =>
    ({ type: 'component', id, color: 'grey', x: 0, y: 0, w: 360, h: 260, module: 'Sender', data: {}, rev: 0 }) as CanvasShape;
  const link = (id: string, from: string, to: string): CanvasShape =>
    ({ type: 'arrow', id, color: 'grey', x1: 0, y1: 0, x2: 0, y2: 0, text: '', startShapeId: from, endShapeId: to }) as CanvasShape;

  test('posts a message into the chat the component is attached to', async () => {
    const ed = makeEditor(shape('shape:comp', 'Sender'));
    const shapes = [chatCard('shape:cardX', 'conv_abc'), comp('shape:comp'), link('shape:arr', 'shape:cardX', 'shape:comp')];
    const posts: Array<{ chatId: string; message: string }> = [];
    const f = fakeFrame();
    const host = render(
      React.createElement(ComponentHost, {
        shapeId: 'shape:comp',
        editor: ed.editor,
        module: 'Sender',
        data: {},
        rev: 0,
        Frame: f.Frame,
        readShapes: () => shapes,
        post: async (chatId: string, message: string) => void posts.push({ chatId, message }),
      }),
    );
    await host.mount();
    await act(async () => {
      await f.props().handlers.sendToAgent('hi there');
    });
    expect(posts).toEqual([{ chatId: 'conv_abc', message: 'hi there' }]);
    await host.unmount();
  });

  test('with no link and no focused chat, sending rejects and never POSTs', async () => {
    const ed = makeEditor(shape('shape:comp', 'Sender'));
    const shapes = [comp('shape:comp')]; // orphan: no chat, no arrow; getActiveChat() is ''
    const posts: string[] = [];
    const f = fakeFrame();
    const host = render(
      React.createElement(ComponentHost, {
        shapeId: 'shape:comp',
        editor: ed.editor,
        module: 'Sender',
        data: {},
        rev: 0,
        Frame: f.Frame,
        readShapes: () => shapes,
        post: async (chatId: string) => void posts.push(chatId),
      }),
    );
    await host.mount();
    let err: Error | null = null;
    await act(async () => {
      await f.props().handlers.sendToAgent('hi').catch((e: Error) => void (err = e));
    });
    expect(posts).toHaveLength(0);
    expect((err as unknown as Error)?.message).toMatch(/focus or attach a chat/i);
    await host.unmount();
  });
});
