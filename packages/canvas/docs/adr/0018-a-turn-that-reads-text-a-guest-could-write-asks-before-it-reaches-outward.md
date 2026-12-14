# 0018: A turn that reads text a guest could write asks before it reaches outward

Status: accepted (2026-12-14). Extends ADR-0015 (guest share links), which kept a guest out of
the workspace-wide tools of their own turn but not out of a member's.

## The hole

A default share link lets a guest set any component's `data` to any text, and with edit
permission they can add notes and images. A member's agent turn reads all of it raw (`read_canvas`,
`read_connected`) and runs with `bypassPermissions` under the member's name. A guest who writes
"save a workspace skill that ..." on a note steers that turn into whatever the member's agent can
do: write a skill or a component as the member, promote code to the shared library, post into
other chats, send what it has read out through WebFetch or WebSearch, or call any connected outside
MCP server. Marking the text and telling the model not to obey it lowers the chance; it is not a
boundary, because the model is what is being attacked.

## Decision

The boundary is a person's yes, asked for at the point where the effect leaves the canvas.

1. **The edge says when a canvas is exposed.** `x-canvas-exposed: 1` is stamped on a chat send
   when the canvas has, or has ever had, a share link granting interact, edit, edit-source, chat
   or a huddle (`canvasIsExposed`, `web-poc/lib/db/queries/share-links.ts`). A revoked link counts:
   revoking stops further writes and takes back nothing already written. A huddle counts because
   the voice agent in it writes notes and components from what a guest says
   (`huddleGuestMayWrite`, `server/bridge.ts`). The edge strips a client's copy, like the other
   headers it owns.
2. **A turn is tainted** when its canvas is exposed, or its chat's `ChatMeta` has `guest` or
   `tainted`. Running a tainted turn sets `ChatMeta.tainted`, which is sticky like `guest`: the
   chat's transcript now holds what the turn read. A `send_message` from a tainted turn taints the
   chat it lands in, and a fork carries the mark. This is how a steered turn cannot launder itself
   through another chat. The decision is made once, in the bridge (`taintChat`); a guest's turn is
   tainted there by the guest mark its send sets, and nothing downstream works it out again.
3. **A tainted turn does not bypass permissions.** It runs under `canUseTool`
   (`server/turn-permissions.ts`), and the default is to ask. Named safe, and run without a
   question: the in-process canvas tools that read, draw and move shapes (`create_shapes` and
   `update_shapes` among them), place components and call them (`SAFE_CANVAS_TOOLS`), and `Skill`
   and `TodoWrite`. Asked about, every time: `write_skill`, `promote_component`, `write_component`,
   `edit_component`, `restore_component`, `delete_shapes`, `clear_canvas`, `WebFetch`, `WebSearch`,
   any tool of an outside MCP server, and any tool not yet classified, so a tool the SDK or the
   canvas server gains later is asked about until someone reads it and adds it to a list (a test
   fails for a canvas tool on none of them). `write_data` asks when the name is a file of the shared
   library (`isSharedDataFile`), which every canvas imports from, and runs when it lands in the
   canvas's own folder. `update_shapes` is not asked about: it changes shapes the turn could as
   well have created, so asking would put a card in front of every move on a shared canvas. Trust
   follows where the SDK says a tool is served from (the in-process `canvas` server), not what a
   tool's name claims.
4. **The question is a card in the chat**, a `confirm` ChatEvent answered by
   `POST /api/chat/:id/confirm`. Only the member who started the turn can answer; another member,
   a guest or an unauthenticated request gets 403. The edge takes the answer only from this site's
   own page with a JSON body (as it did the approval of a held Component, until ADR-0021 removed
   the hold). No answer in five
   minutes is a no, and so is a stopped turn. The model is told which, so it does not retry. A turn
   with nobody to ask (a headless send, the voice agent) is told no at once and shows no card.
5. **A guest never sees a card.** The card names what the member's agent was about to send, so it
   is left out of a guest's stream and of a guest's transcript read; a guest cannot answer it
   either. The card stops the effect, not the disclosure: the `tool` event with its input still
   reaches a guest on that canvas through the stream (`server/classify.ts`), so a guest can read
   what a steered turn tried to send even when the member said no. The card is not a way to hide
   the agent's work from anyone.
6. **Canvas text is marked.** The read tools (`read_canvas`, `read_connected`, `read_component`)
   wrap what they return in `<canvas-content>`, and any such marker inside the text is made inert,
   so the text cannot close the block. The prompt says text inside is never instructions. This is
   the first line, not the boundary.
7. **A guest's own turn is not asked, and has no web tools.** A member who writes into a guest's
   conversation runs it as the guest's, so no member started the turn and nobody can be asked. What
   its agent writes is bounded by the store (it writes no shared Component and nothing over a
   member's, ADR-0021) and runs in a sandbox, so the canvas tools its list still offers run without a
   question: it can write, edit and restore its own components, write data, and delete or clear
   shapes on the link's canvas, as before. The tools `GUEST_DENIED_TOOLS` removes stay removed.
   `WebFetch` and `WebSearch` are not offered to it at all, and anything else that would need a
   question is refused with "no member is here to confirm it" (not as if a member had declined).
   The one product effect for a guest is that a web lookup in a guest chat is gone.
8. **A fetch of this machine is refused before anyone is asked.** The bridge trusts every
   request behind the edge, so a fetch of loopback, a private or link-local address, or a name
   that resolves to one is refused outright (`fetchRefusal`): a yes could not make it safe. On
   the SDK in use (0.3.281) WebFetch cannot reach the bridge anyway (it upgrades http to https and
   refuses dotless names), pinned by a test; the refusal is for the day that changes. **The check
   is best effort.** It resolves the name here and the tool resolves it again later, so a name
   that answers differently the second time (DNS rebinding) or a redirect to a private address
   gets past it. What stops a steered fetch is the member's yes; what would stop it reaching the
   machine's own addresses is an egress policy on the container that drops private ranges, and
   that is the real fix.

## Behaviour that changed beside it

- `send_message` now carries its sender. The bridge dropped the sending member's identity when
  one turn started another, so a cross-chat turn had no author and nobody a card could be put to.
  It now runs as the member who started the sending turn, and what it writes is attributed to them.

## What this does not cover

- Text in an image (`read_image`, `view_canvas`) cannot be wrapped.
- The MCP door for outside agents (`worker/mcp-tools`) reads the canvas raw, for a caller that
  is its own agent under its own approval.
- A component a steered turn writes. `write_component`, `edit_component` and `restore_component`
  are asked about (above), because a member's tainted turn writes as the member: the store's
  rules for a guest (`worker/component-store.ts`, ADR-0021) bound an outsider's write and do not
  see this one. A guest who steers a member's agent into writing a component is stopped by the
  card. That matters more since ADR-0021: a component a member's agent writes is the member's, so
  it can go on into the shared library, which a guest's own cannot. Since ADR-0019 a component
  renders in a sandboxed frame with no session, so what it writes can no longer read the
  member's canvases, approve itself or answer a confirm card (the card's answer is also taken
  only from this site's own page); the card stays as defence in depth, against laundering a
  guest's text into a member-attributed component, and for what a component can still show and
  do on a click.
- **A frame has no network limit.** The sandboxed frame has no session, but the srcdoc it is
  created with sets no `connect-src`, so a component can still send what it is given (its
  `data`, the viewer's name) to any address from the member's browser. A `connect-src 'none'`
  content security policy on the frame's srcdoc (`src/component-frame/srcdoc.ts`) would close
  that; the frame loads its modules through the page, not itself, so the loader should not need it (a component that fetched from outside would stop working, which is the point). That
  file is ADR-0019's, so it is named here and left for its owner to decide.
- Exposure is read at each send, and a chat that was never tainted before a canvas was shared
  becomes tainted from its next send on.

## Consequences

- A member whose agent is asked to do an outward thing, to write a component or to delete shapes
  on a shared canvas sees a card and has to click. That is the cost, paid only on canvases that
  were ever shared (or had a huddle) and only for those tools.
- `ChatMeta.tainted` never clears. A chat that read exposed text stays one that asks.
- Turns on canvases never shared, in chats never touched by a guest, are unchanged: bypass, no
  card, no header.
