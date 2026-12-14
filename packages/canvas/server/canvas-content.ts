// Text the agent reads off a canvas is text somebody typed there, and on a canvas shared with a
// guest that can be somebody outside the workspace. The read tools hand it over inside a
// <canvas-content> marker, and the prompt says nothing inside one is an instruction. That is a
// cheap nudge to the model and no boundary by itself: what stops a steered turn doing harm is
// `server/turn-permissions.ts`, which asks a member before any outward tool runs.

const OPEN = '<canvas-content>';
const CLOSE = '</canvas-content>';

/** Any spelling of the marker's tag a model might read as one: `<canvas-content`,
 *  `</canvas-content`, `< / Canvas-Content`. Matched on the opening `<` so nothing inside shape
 *  text can end the block early. */
const MARKER_IN_TEXT = /<(\s*\/?\s*canvas-content)/gi;

/** `text` with any marker inside it made inert (`<` becomes `&lt;`). */
export function escapeCanvasContent(text: string): string {
  return text.replace(MARKER_IN_TEXT, '&lt;$1');
}

/** A read tool's answer, as the agent is given it: escaped, then inside the marker. */
export function wrapCanvasContent(text: string): string {
  return `${OPEN}\n${escapeCanvasContent(text)}\n${CLOSE}`;
}
