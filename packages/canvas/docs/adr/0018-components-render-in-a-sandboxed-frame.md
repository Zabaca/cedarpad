# 0018: Components render in a sandboxed frame with no session

Status: accepted (2026-12-14). Step A of the isolation ADR-0015's amendment names as the intended
end state ("what a guest writes is held for members"). The hold and the approval stay in place
until the later steps remove them; this ADR changes what an approved or member-written
Component can do.

## Context

A Component is JavaScript the pad used to `import()` into its own page: a same-origin frame of the
app, so every `fetch` it made carried the member's session and passed the edge's same-site check.
A Component could read the placeholder module for its next version, `POST` its own approval, read
every canvas the member can open, and start agent turns as the member. Anyone who can put code on a
canvas (a guest with `guest_edit_source`, a guest's agent turn, the voice agent in a huddle) could
reach all of that once a member approved it, and the approval card could only say so (ADR-0015:
"approval is full trust, not isolation").

## Decision

A Component renders in `<iframe sandbox="allow-scripts allow-forms allow-popups" srcdoc>`
(`src/component-frame/`). There is no `allow-same-origin`, so the frame's origin is opaque: no
cookies, no storage, no way into the page's DOM, and any request the card makes carries no
session. The page is the only thing between a card's code and the app, through three pieces:

- **One list of what a card may read** (`shared/component-module-paths.ts`). The frame has no
  network of its own to the app: its `import`s go through es-module-shims, whose `source` hook
  asks the page (`FETCH_MODULE`), and the page fetches with the viewer's session only for this
  canvas's own folder, the shared library named for this canvas, the platform tier, vite's
  pre-bundled dependencies and the few core files platform components import. The canvas is the
  page's, never the frame's. `component-module-paths.test.ts` walks the real source tree so the
  list cannot rot.
- **One message contract** (`shared/component-frame-messages.ts`, shaped like
  `dock-messages.ts`). Page to frame: `render`, `module-result`, `reply`, `snapshot-request`.
  Frame to page: `setData`, `sendToAgent`, `setDisplayName`, `status`, `place`, `listComponents`,
  `gesture`, `snapshot`, plus `ready` and `fetch-module`. Both sides parse with zod; an unknown,
  oversized or malformed message is dropped, never repaired, and a message names no shape (the
  page applies it to the card the frame belongs to). A page only reads a message whose
  `event.source` is that card's own frame window (`component-frame/frame-host.ts`).
- **A person's click for what acts as the member.** `sendToAgent` and `place` are forwarded only
  while the page has transient user activation and the frame holds focus (a script's `.click()`
  or `postMessage` activates nothing), at most one a second, and `sendToAgent` is prefixed
  `[from component X]` with the page's own module name. A card is told who is looking without the
  address (`viewerOf`), and `localStorage` inside it is an in-memory stand-in.

The guest gate answers vite module paths from the same list (`guestMayFetchModule`): before, a
guest could GET any `/src/` or `/@fs/` path, which included another canvas's private component
source (a test confirmed it first, then closed it).

## Consequences

- A hostile Component, approved or not, can no longer read the member's canvases, approve itself
  or start a turn without a click. `e2e/specs/component-frame-isolation.spec.ts` runs one that
  tries each and asserts every attempt fails while the card renders and `setData` works.
- What a click can still do as the member is small and shown on the approval card (a message into
  the chat the card is attached to, a component placed beside it). A card can also show anything,
  a phishing prompt included; the hold and the approval remain for that until they are removed.
- Memory and load time per card rise (each frame is its own realm that loads React and the
  card's imports): measured on headless chromium, about 16 MB and 40 ms more for a light card and
  about 43 MB and 120 ms more for one that imports mermaid, since tldraw only mounts the shapes
  in view.
- `view_canvas` draws a frame's content from a picture the frame makes of itself (its DOM with
  computed styles inline, drawn to a canvas) and sends the page as PNG pixels only; a frame that
  does not answer in time exports as its box and module name.
- Gestures that tldraw owns (a drag on a card's background, ctrl+wheel zoom) cannot reach the page
  from inside a frame; the frame forwards them as `gesture` messages and the page dispatches them
  to the editor (`component-frame/gestures.ts`).
- A frame is made again on every `rev` change (a Component edit bumps every placed card), which
  frees its module cache and is the same reload-everything an edit has always meant.
