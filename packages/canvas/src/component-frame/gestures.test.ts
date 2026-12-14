// `cardIsAt`: whether a press a card reports lands on the card itself in the board, or on a shape
// that lies over it. The editor is a plain object here; what matters is the point it is asked about
// (the frame's own pixels, through the frame's box and the board's camera) and the id it answers.

import { describe, expect, test } from 'bun:test';

import { cardIsAt, type HitEditor } from './gestures';

/** A frame drawn at (100, 50) on the page, 400 x 300 in its own pixels, shown at half size. */
const frame = {
  offsetWidth: 400,
  offsetHeight: 300,
  getBoundingClientRect: () => ({ left: 100, top: 50, width: 200, height: 150 }),
} as unknown as HTMLIFrameElement;

function board(hit: (page: { x: number; y: number }) => string | undefined) {
  const asked: Array<{ page: { x: number; y: number }; opts: unknown }> = [];
  const editor = {
    // Page space is the client point moved by the camera: here 10 px left and up.
    screenToPage: (p: { x: number; y: number }) => ({ x: p.x - 10, y: p.y - 10 }) as never,
    getShapeAtPoint: (page: { x: number; y: number }, opts: unknown) => {
      asked.push({ page, opts });
      const id = hit(page);
      return id ? ({ id } as never) : undefined;
    },
  } as unknown as HitEditor;
  return { editor, asked };
}

describe('cardIsAt', () => {
  test('asks the board\'s own hit test about the point through the frame\'s box and the camera, with the inside of shapes counting', () => {
    const b = board(() => 'shape:card');
    expect(cardIsAt(b.editor, 'shape:card', frame, { x: 200, y: 100 })).toBe(true);
    // frame (200, 100) is client (100 + 100, 50 + 50) = (200, 100), then page (190, 90)
    expect(b.asked).toEqual([{ page: { x: 190, y: 90 }, opts: { hitInside: true, margin: 0 } }]);
  });

  test('a point where another shape is on top of the card is not the card\'s', () => {
    const b = board((p) => (p.x > 200 ? 'shape:chat' : 'shape:card'));
    expect(cardIsAt(b.editor, 'shape:card', frame, { x: 10, y: 10 })).toBe(true);
    expect(cardIsAt(b.editor, 'shape:card', frame, { x: 390, y: 10 })).toBe(false);
  });

  test('a point over nothing is not the card\'s either', () => {
    const b = board(() => undefined);
    expect(cardIsAt(b.editor, 'shape:card', frame, { x: 10, y: 10 })).toBe(false);
  });
});
