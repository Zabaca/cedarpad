// What the page does with a gesture a card's frame reports (`GESTURE` in
// shared/component-frame-messages.ts). A card sits on a tldraw board, and its frame is a
// separate document: a drag that starts on the card's background and a ctrl+wheel over it never
// reach the page. The frame sends them (only the ones a person's hardware made, and only where
// the card has not claimed the event) and this puts them back where tldraw would have seen
// them: a pointer gesture is dispatched to the editor in client space, a zoom is dispatched as
// a wheel event on the frame's own element, which bubbles to the board like any other.

import type { Editor, TLPointerEventInfo } from 'tldraw';

import type { Gesture } from '../../shared/component-frame-messages';

/** The slice of the editor this needs, so a test can drive it with a plain object. */
export type GestureEditor = Pick<Editor, 'dispatch'> & Partial<Pick<Editor, 'focus'>>;

const isMac = (): boolean => typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

/** Where a point of the frame's own document is on the page: through the frame's box, which a
 *  board's camera scales. */
export function frameToClient(frame: HTMLIFrameElement, x: number, y: number): { x: number; y: number } {
  const rect = frame.getBoundingClientRect();
  const sx = frame.offsetWidth > 0 ? rect.width / frame.offsetWidth : 1;
  const sy = frame.offsetHeight > 0 ? rect.height / frame.offsetHeight : 1;
  return { x: rect.left + x * sx, y: rect.top + y * sy };
}

/** The slice of the editor `cardIsAt` needs. */
export type HitEditor = Pick<Editor, 'getShapeAtPoint' | 'getSelectedShapeAtPoint' | 'screenToPage' | 'getZoomLevel'> & {
  overlays: Pick<Editor['overlays'], 'getOverlayAtPoint'>;
  options: Pick<Editor['options'], 'hitTestMargin' | 'selectLockedShapes'>;
};

/**
 * Whether a press at a point of the frame is, for the board's select tool, a press on the card
 * `shapeId`. A press where something else would take it (a chat, a note or another card over the
 * card, the edge of a hollow outline, an arrow's stroke, a selection handle) would select and
 * drag that instead, which the card has no say over.
 *
 * It asks what the select tool asks on a canvas pointer down (`Idle.onPointerDown` and
 * `getHitShapeOnCanvasPointerDown` in tldraw), in its order and with its options, so the two
 * agree on a shape's edge, a thin stroke, a locked shape and a selection:
 *  1. an overlay under the point (a selection or shape handle) takes the press: not the card's;
 *  2. else the shape under the point, without hits inside hollow shapes, with the hit-test margin
 *     in screen pixels (so it grows as the board zooms out), over what is drawn, locked shapes
 *     counting as the select tool counts them;
 *  3. else a selected shape at the point (a selection's bounds take a press nothing else did).
 */
export function cardIsAt(editor: HitEditor, shapeId: string, frame: HTMLIFrameElement, point: { x: number; y: number }): boolean {
  const at = frameToClient(frame, point.x, point.y);
  const page = editor.screenToPage(at);
  const margin = editor.options.hitTestMargin / editor.getZoomLevel();
  if (editor.overlays.getOverlayAtPoint(page, margin)) return false;
  const hit =
    editor.getShapeAtPoint(page, {
      hitInside: false,
      hitLabels: false,
      hitLocked: editor.options.selectLockedShapes,
      margin,
      renderingOnly: true,
    }) ?? editor.getSelectedShapeAtPoint(page);
  return hit?.id === shapeId;
}

export function dispatchGesture(editor: GestureEditor, frame: HTMLIFrameElement, g: Gesture): void {
  const at = frameToClient(frame, g.x, g.y);
  const keys = { shiftKey: !!g.shift, altKey: !!g.alt, ctrlKey: !!g.ctrl, metaKey: !!g.meta, accelKey: isMac() ? !!g.meta : !!g.ctrl };
  if (g.kind === 'wheel') {
    frame.dispatchEvent(
      new WheelEvent('wheel', { bubbles: true, cancelable: true, clientX: at.x, clientY: at.y, deltaX: g.deltaX ?? 0, deltaY: g.deltaY ?? 0, deltaMode: 0, ...keys }),
    );
    return;
  }
  if (g.kind === 'down') {
    // The press landed in the frame, so the frame holds the keyboard: hand it back to the board,
    // or Delete on the card it just selected would go to a document that does nothing with it.
    frame.blur();
    editor.focus?.();
  }
  const info: TLPointerEventInfo = {
    type: 'pointer',
    name: g.kind === 'down' ? 'pointer_down' : g.kind === 'move' ? 'pointer_move' : 'pointer_up',
    target: 'canvas',
    point: { x: at.x, y: at.y, z: 0.5 },
    pointerId: g.pointerId ?? 1,
    button: g.button ?? 0,
    isPen: g.pointerType === 'pen',
    ...keys,
  };
  editor.dispatch(info);
}
