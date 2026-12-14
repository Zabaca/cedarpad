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
export type HitEditor = Pick<Editor, 'getShapeAtPoint' | 'screenToPage'>;

/** Whether the topmost shape of the board at a point of the frame is the card `shapeId`: a press
 *  where another shape lies over the card (a chat, a note, another card) would select and drag
 *  that shape, which the card has no say over. Uses the board's own hit test, so it agrees with
 *  what the select tool would pick. */
export function cardIsAt(editor: HitEditor, shapeId: string, frame: HTMLIFrameElement, point: { x: number; y: number }): boolean {
  const at = frameToClient(frame, point.x, point.y);
  const hit = editor.getShapeAtPoint(editor.screenToPage(at), { hitInside: true, margin: 0 });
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
