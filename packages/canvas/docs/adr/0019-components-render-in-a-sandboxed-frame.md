# 0019: Components render in a sandboxed frame with no session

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

A Component renders in `<iframe sandbox="allow-scripts allow-forms" srcdoc>`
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
  `gesture`, `open-link`, `snapshot`, plus `ready` and `fetch-module`. Both sides parse with zod; an unknown,
  oversized or malformed message is dropped, never repaired, and a message names no shape (the
  page applies it to the card the frame belongs to). A page only reads a message whose
  `event.source` is that card's own frame window (`component-frame/frame-host.ts`).
- **A person's click for what acts as the member.** `sendToAgent` and `place` are forwarded only
  while the page has transient user activation and the frame holds focus (a script's `.click()`
  or `postMessage` activates nothing), at most one a second, and `sendToAgent` is prefixed
  `[from component X]` with the page's own module name. A card is told who is looking without the
  address (`viewerOf`), and `localStorage` inside it is an in-memory stand-in.
- **The gesture channel is gated the same way.** A `gesture` drives tldraw's tools as the member,
  so the page takes a `down` only while a person's click is live and the point is inside the
  card's own box, a `move` or `up` only for the pointer of an accepted `down` (at most 30
  seconds), and a `wheel` only with ctrl and inside the box, each under a rate limit. A card that
  posts gestures on its own moves nothing and does not take focus.
- **No `allow-popups`.** A window a card opens is a top-level request from an opaque origin that
  still carries the member's Lax cookie, and the app has GET routes that act (`/__recycle`
  destroys the workspace container). The frame cannot open windows; a link a person clicks in a
  card is handed to the page (`open-link`), which opens it in a new tab with `noopener` only when
  a click is live and it is a plain `http` or `https` link to another site (no credentials, not
  this app's own host or a subdomain of it). The edge also refuses `/__recycle` when the browser
  says another site started the request (`Sec-Fetch-Site`).
- **A module request keeps only the loader's own query keys** (`r`, `n`, `c`, `v`, `t`,
  `import`, with plain-token values); a dependency or core file is fetched under none, and one
  path is fetched under at most 200 spellings per page, so a card cannot make the shared dev
  server compile endless variants of one path.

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
  does not answer in time, or after one export has taken its budget of pictures (12 MB of PNG
  text in 20 seconds), exports as its box and module name.
- Gestures that tldraw owns (a drag on a card's background, ctrl+wheel zoom) cannot reach the page
  from inside a frame; the frame forwards them as `gesture` messages and the page dispatches them
  to the editor (`component-frame/gestures.ts`).
- A frame is made again on every `rev` change (a Component edit bumps every placed card), which
  frees its module cache and is the same reload-everything an edit has always meant.
