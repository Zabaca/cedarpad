// `cardIsAt`: whether a press a card reports is, for the board's select tool, a press on the card
// itself. The editor is a small model here: shapes in a stack that are hit the way tldraw's hit
// test hits them (a filled shape anywhere inside, a hollow outline only near its edge unless
// `hitInside`, a stroke only within the margin), selection handles as overlays, and a selection.
// What matters is that the question asked is the select tool's (its options, its order) and what
// follows from it for the cases that differ from a plain "is the card topmost".

import { describe, expect, test } from 'bun:test';

import { cardIsAt, type HitEditor } from './gestures';

/** A frame drawn at (100, 50) on the page, 400 x 300 in its own pixels, shown at half size. */
const frame = {
  offsetWidth: 400,
  offsetHeight: 300,
  getBoundingClientRect: () => ({ left: 100, top: 50, width: 200, height: 150 }),
} as unknown as HTMLIFrameElement;

type Pt = { x: number; y: number };
type Box = { x: number; y: number; w: number; h: number };
type Item =
  | { id: string; kind: 'filled'; box: Box; locked?: boolean }
  | { id: string; kind: 'hollow'; box: Box; locked?: boolean }
  | { id: string; kind: 'stroke'; from: Pt; to: Pt; locked?: boolean };

interface Options {
  hitInside?: boolean;
  hitLabels?: boolean;
  hitLocked?: boolean;
  margin?: number;
  renderingOnly?: boolean;
}

const inside = (p: Pt, b: Box) => p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h;
const distToBoxEdge = (p: Pt, b: Box) => {
  const dx = Math.min(Math.abs(p.x - b.x), Math.abs(p.x - (b.x + b.w)));
  const dy = Math.min(Math.abs(p.y - b.y), Math.abs(p.y - (b.y + b.h)));
  const withinX = p.x >= b.x - 1e-9 && p.x <= b.x + b.w + 1e-9;
  const withinY = p.y >= b.y - 1e-9 && p.y <= b.y + b.h + 1e-9;
  if (withinX && withinY) return Math.min(dx, dy);
  return Math.hypot(withinX ? 0 : dx, withinY ? 0 : dy);
};
const distToSegment = (p: Pt, a: Pt, b: Pt) => {
  const l2 = (b.x - a.x) ** 2 + (b.y - a.y) ** 2;
  const t = l2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * (b.x - a.x) + (p.y - a.y) * (b.y - a.y)) / l2));
  return Math.hypot(p.x - (a.x + t * (b.x - a.x)), p.y - (a.y + t * (b.y - a.y)));
};

/** The board: `items` bottom to top; `handles` are selection handles (overlays); `selected` ids. */
function board(opts: { items: Item[]; handles?: Pt[]; selected?: string[]; zoom?: number; selectLockedShapes?: boolean }) {
  const asked: { shapeAt: Array<{ page: Pt; options: Options }>; overlay: Array<{ page: Pt; margin: number | undefined }>; selectedAt: Pt[] } = {
    shapeAt: [],
    overlay: [],
    selectedAt: [],
  };
  const zoom = opts.zoom ?? 1;
  const editor = {
    // Page space is the client point moved by the camera: here 10 px left and up.
    screenToPage: (p: Pt) => ({ x: p.x - 10, y: p.y - 10 }) as never,
    getZoomLevel: () => zoom,
    options: { hitTestMargin: 8, selectLockedShapes: opts.selectLockedShapes ?? false },
    overlays: {
      getOverlayAtPoint: (page: Pt, margin?: number) => {
        asked.overlay.push({ page, margin });
        const m = margin ?? 0;
        return (opts.handles ?? []).some((h) => Math.hypot(page.x - h.x, page.y - h.y) <= m) ? ({ type: 'resize_handle' } as never) : null;
      },
    },
    getShapeAtPoint: (page: Pt, options: Options = {}) => {
      asked.shapeAt.push({ page, options });
      const margin = options.margin ?? 0;
      for (const item of [...opts.items].reverse()) {
        if (item.locked && !options.hitLocked) continue;
        let hit = false;
        if (item.kind === 'filled') hit = inside(page, item.box) || distToBoxEdge(page, item.box) <= margin;
        else if (item.kind === 'hollow') hit = distToBoxEdge(page, item.box) <= margin || (!!options.hitInside && inside(page, item.box));
        else hit = distToSegment(page, item.from, item.to) <= margin;
        if (hit) return { id: item.id } as never;
      }
      return undefined;
    },
    getSelectedShapeAtPoint: (page: Pt) => {
      asked.selectedAt.push(page);
      const item = opts.items.find((i) => (opts.selected ?? []).includes(i.id) && i.kind !== 'stroke' && inside(page, i.box));
      return item ? ({ id: item.id } as never) : undefined;
    },
  } as unknown as HitEditor;
  return { editor, asked };
}

// The card is at page (50, 40) .. (250, 190) in these tests: frame (200, 100) is page (190, 90).
const CARD: Item = { id: 'shape:card', kind: 'filled', box: { x: 50, y: 40, w: 200, h: 150 } };
/** A press at a page point, as frame pixels: the frame is shown at half size from client (100, 50),
 *  and the page is the client moved by (-10, -10). */
const press = (page: Pt) => ({ x: (page.x + 10 - 100) * 2, y: (page.y + 10 - 50) * 2 });
const hits = (b: ReturnType<typeof board>, page: Pt) => cardIsAt(b.editor, 'shape:card', frame, press(page));

describe('cardIsAt asks what the select tool asks', () => {
  test('through the frame\'s box and the camera, outside hollow shapes, over what is drawn, with the margin in screen pixels', () => {
    const b = board({ items: [CARD], zoom: 2 });
    expect(cardIsAt(b.editor, 'shape:card', frame, { x: 200, y: 100 })).toBe(true);
    // frame (200, 100) is client (100 + 100, 50 + 50) = (200, 100), then page (190, 90)
    expect(b.asked.shapeAt).toEqual([
      { page: { x: 190, y: 90 }, options: { hitInside: false, hitLabels: false, hitLocked: false, margin: 4, renderingOnly: true } },
    ]);
    // The overlay is asked first, at the same point and with the same margin (8 px at zoom 2 is 4).
    expect(b.asked.overlay).toEqual([{ page: { x: 190, y: 90 }, margin: 4 }]);
  });

  test('a locked shape counts as the select tool counts it, and the margin grows as the board zooms out', () => {
    const locked = board({ items: [CARD], selectLockedShapes: true, zoom: 0.5 });
    hits(locked, { x: 100, y: 100 });
    expect(locked.asked.shapeAt[0]?.options).toMatchObject({ hitLocked: true, margin: 16 });
  });

  test('a shape lying over the card takes the press, wherever it is filled', () => {
    const note: Item = { id: 'shape:note', kind: 'filled', box: { x: 150, y: 60, w: 80, h: 60 } };
    const b = board({ items: [CARD, note] });
    expect(hits(b, { x: 180, y: 90 })).toBe(false);
    expect(hits(b, { x: 80, y: 90 })).toBe(true);
  });

  test('a hollow outline over the card takes a press on its edge, and lets one through inside it', () => {
    const outline: Item = { id: 'shape:outline', kind: 'hollow', box: { x: 100, y: 60, w: 120, h: 80 } };
    const b = board({ items: [CARD, outline] });
    expect(hits(b, { x: 100, y: 100 })).toBe(false); // on its left edge
    expect(hits(b, { x: 103, y: 100 })).toBe(false); // within the 8 px margin of it
    expect(hits(b, { x: 160, y: 62 })).toBe(false); // near its top edge
    // Inside it, away from the edges, the select tool goes through to the card, so this does too.
    expect(hits(b, { x: 160, y: 100 })).toBe(true);
    // Outside it, on the card.
    expect(hits(b, { x: 70, y: 170 })).toBe(true);
  });

  test('an arrow or a line stroke within the margin takes the press, and one further off does not', () => {
    const arrow: Item = { id: 'shape:arrow', kind: 'stroke', from: { x: 60, y: 60 }, to: { x: 240, y: 60 } };
    const b = board({ items: [CARD, arrow] });
    expect(hits(b, { x: 150, y: 60 })).toBe(false); // on the stroke
    expect(hits(b, { x: 150, y: 67 })).toBe(false); // 7 px off it: within the margin
    expect(hits(b, { x: 150, y: 70 })).toBe(true); // 10 px off it
    // Zoomed out, the same screen margin reaches further in page units.
    const far = board({ items: [CARD, arrow], zoom: 0.5 });
    expect(hits(far, { x: 150, y: 70 })).toBe(false);
  });

  test('another selected shape\'s handle inside the card takes the press', () => {
    const other: Item = { id: 'shape:other', kind: 'hollow', box: { x: 10, y: 10, w: 100, h: 100 } };
    // Its bottom-right resize handle sits over the card.
    const b = board({ items: [other, CARD], handles: [{ x: 110, y: 110 }], selected: ['shape:other'] });
    expect(hits(b, { x: 110, y: 110 })).toBe(false);
    expect(hits(b, { x: 114, y: 110 })).toBe(false); // within the margin of the handle
    expect(hits(b, { x: 130, y: 110 })).toBe(true); // clear of it
    // No handle, no refusal.
    expect(hits(board({ items: [other, CARD], selected: ['shape:other'] }), { x: 110, y: 110 })).toBe(true);
  });

  test('falls back to a selected shape at the point when nothing else is hit, as the select tool does', () => {
    // Nothing is hit by the shape test (the card is not drawn there), the card is selected.
    const only = board({ items: [{ id: 'shape:card', kind: 'hollow', box: { x: 50, y: 40, w: 200, h: 150 } }], selected: ['shape:card'] });
    expect(hits(only, { x: 150, y: 100 })).toBe(true);
    expect(only.asked.selectedAt).toHaveLength(1);
    // Another shape that is selected there takes it.
    const beside = board({ items: [{ id: 'shape:other', kind: 'hollow', box: { x: 100, y: 60, w: 100, h: 100 } }, { id: 'shape:card', kind: 'hollow', box: { x: 50, y: 40, w: 200, h: 150 } }], selected: ['shape:other'] });
    expect(hits(beside, { x: 150, y: 100 })).toBe(false);
  });

  test('a point over nothing is not the card\'s either', () => {
    const b = board({ items: [] });
    expect(hits(b, { x: 150, y: 100 })).toBe(false);
  });
});
